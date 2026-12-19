import { z } from 'zod'
import { stockPreparationIntentPrompt } from '../multitable/stock-preparation-intent'
import { runPublicQianTurn, runShortcutCore, type ShortcutCoreOutcome, type ShortcutRequestContext } from './ai-bulk-shared'
import { AiProviderClient, type AiPreflightResult } from './ai-provider-client'
import { AI_CONFIRM_LIVE_REQUESTS_ENV, AI_ENABLED_ENV, AI_LOCAL_PROVIDER, resolveAiProviderReadiness } from './ai-provider-readiness'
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
// from a caller. The local chat gateway handles its own envelope.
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

type Operation = QianUse | 'summary' | 'details'
interface PublicTurn {
  ctx: ShortcutRequestContext
  prompt: string
  stillAllowed: () => Promise<boolean>
}

// The deployment opt-in is independent of existing board and platform AI switches.
// Evaluate it again at dispatch so disabling public access also stops queued requests.
function publicModelsEnabled(): boolean {
  return process.env.STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED === 'true'
}

function permitsOperation(target: QianTarget, operation: Operation, prompt: string) {
  const profile = target.custom
  if (!publicModelsEnabled() || !profile?.cloudAuthorized || target.destination?.scope !== 'cloud') return false
  if (operation === 'quick') return profile.quick
  if (!profile.chat) return false
  if (operation === 'summary' || operation === 'details') {
    return profile.results && (operation === 'summary' || profile.details)
  }
  if (!prompt.startsWith(chatPrefix)) return false
  const parsed = JSON.parse(prompt.slice(chatPrefix.length))
  return Array.isArray(parsed.history) && (parsed.history.length === 0 || (profile.history && parsed.history.length <= 3))
}

// The constructor stays private to this module. A grant is scoped to the exact
// model, user, application context, purpose and text of one authorized request.
export type PublicQianClient = QianClient
class QianClient extends AiProviderClient {
  transientFailure = false
  constructor(
    private center: QianCenter, private target: QianTarget, private use: Operation, private timeout?: number,
    private grant?: PublicTurn,
  ) {
    super({
      fetchFn: async (url, init) => {
        const options: RequestInit = { ...init, redirect: 'error' }
        const endpoint = target.custom && destination(center, target.custom.baseUrl)
        if (target.custom && (!endpoint || endpoint.scope === 'unapproved' ||
            endpoint.scope !== target.destination?.scope || url !== endpoint.baseUrl + '/v1/chat/completions')) {
          throw new Error('Model unavailable')
        }
        if (target.custom) {
          const body = JSON.parse(String(options.body))
          const prompt = body.messages[0].content
          if (endpoint.scope === 'cloud') {
            // Check again after the quota reservation. An intervening edit,
            // key rotation, reassignment or permission loss cancels this turn.
            if (!grant || !this.permitsPublicTurn(grant.ctx, prompt, endpoint.baseUrl) || !await grant.stillAllowed()) {
              throw new Error('Authorization expired')
            }
            const current = await loadQianCenter(grant.ctx.pool.query.bind(grant.ctx.pool), center.actor)
            if (!publicModelsEnabled() || current.vault.revision !== center.vault.revision ||
                destination(current, target.custom.baseUrl)?.scope !== 'cloud') throw new Error('Model changed')
          }
          if (use === 'chat') body.messages = chatMessages(prompt)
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

  permitsPublicTurn(ctx: ShortcutRequestContext, prompt: string, baseUrl?: string): boolean {
    return !!this.grant && this.grant.ctx === ctx && this.grant.prompt === prompt &&
      this.center.actor.userId === ctx.userId && (!baseUrl || this.target.destination?.baseUrl === baseUrl) &&
      permitsOperation(this.target, this.use, prompt) && process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED === 'true' &&
      process.env.BUSINESS_ASSISTANT_ENABLED === 'true'
  }

  protected override permitsTestBridge(): boolean {
    return !this.target.custom && this.center.testOwner
  }

  override preflight(): AiPreflightResult {
    const env = environment(this.target)
    const blocked = { ok: false, message: 'Model unavailable for this operation.' } as const
    if (!this.target[this.use === 'quick' ? 'quick' : 'chat']) return blocked
    if (this.target.custom) {
      const endpoint = destination(this.center, this.target.custom.baseUrl)
      if (!endpoint || endpoint.scope === 'unapproved' ||
          endpoint.scope !== this.target.destination?.scope) return blocked
    } else if (!this.center.testOwner || process.env.MULTITABLE_AI_MODEL !== testModel ||
      env.MULTITABLE_AI_PROVIDER !== AI_LOCAL_PROVIDER) return blocked
    let pre: AiPreflightResult
    if (this.target.destination?.scope === 'cloud') {
      // A customer pays their own provider directly. We meter real tokens and
      // enforce user limits, but this is not a purchase on the platform account.
      // Never substitute our key, provider URL or an alias from a price table.
      if (!publicModelsEnabled() || !this.target.custom?.cloudAuthorized || !this.target.custom.apiKey ||
          env[AI_ENABLED_ENV]?.trim() !== '1' || env[AI_CONFIRM_LIVE_REQUESTS_ENV]?.trim() !== '1') return blocked
      pre = { ok: true, provider: 'openai', model: this.target.model,
        caps: resolveAiProviderReadiness(env).caps, price: { inputUsdPerMTok: 0, outputUsdPerMTok: 0 } }
    } else {
      if (this.use === 'summary' || this.use === 'details') return blocked
      pre = super.preflight(env)
      if ('message' in pre) return pre
      const routing = authorizeAiRoute(pre.provider, 'business', env)
      if (!routing.allowed || routing.tier !== 'local') return blocked
    }
    const { caps } = pre
    const { settings } = this.center.vault
    const duration = this.use === 'quick' ? caps.requestTimeoutMs : AI_LOCAL_CHAT_TIMEOUT_MS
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
  const quick = selectedQianModel(center, 'quick')
  const cloudQuick = !!quick && quick.destination?.scope === 'cloud' && ready(quick, center)
  const fallback = settings.fallbackModel ? catalog.get(settings.fallbackModel) : undefined
  const summary = {
    canManage, chatEnabled, cloudChat, chatLabel: chat?.label ?? '—',
    chatFallbackLabel: !cloudChat && chatEnabled && fallback?.custom && fallback.chat &&
      fallback.destination?.scope === 'private' && ready(fallback, center) ? fallback.label : null,
    cloudQuick, quickLabel: quick?.label ?? '—',
    cloudHistory: cloudChat && !!chat?.custom?.history,
    cloudResults: cloudChat && !!chat?.custom?.results,
    cloudDetails: cloudChat && !!chat?.custom?.results && !!chat.custom.details,
    ...(cloudQuick ? { quickCloudModelId: publicModelConsentId(center, quick, 'quick'),
      quickCloudHost: new URL(quick.destination!.baseUrl).host } : {}),
    ...(cloudChat && chat ? { cloudModelId: publicModelConsentId(center, chat, 'chat'),
      cloudHost: new URL(chat.destination!.baseUrl).host } : {}),
  }
  if (!canManage) return summary
  const models = [...catalog.values()].map(target => {
    const available = ready(target, center)
    const { id, label, model, quick, chat, custom } = target
    const scope = target.destination?.scope ?? 'unapproved'
    return { id, label, model, quick, chat,
      provider: custom ? 'custom' : 'local',
      ready: available, reason: available ? null : 'blocked',
      ...(custom ? { custom: { baseUrl: custom.baseUrl, timeoutSeconds: custom.timeoutSeconds, hasKey: true, scope,
        cloudAuthorized: custom.cloudAuthorized, history: custom.history, results: custom.results, details: custom.details } } : {}),
    }
  })
  return { ...summary, managementScope: 'organization', testOwner, settings, revision, updatedAt, limits: qianLimits(), models }
}

export async function probeQianModel(id: string, center: QianCenter, ctx: ShortcutRequestContext,
  stillAllowed: () => Promise<boolean>) {
  const target = qianCatalog(center).get(id)
  if (!target || !ready(target, center)) return null
  // A local classifier can answer an intent without ever invoking the chat model.
  const use = target.chat ? 'chat' : 'quick'
  const local = id === 'qian-local'
  const prompt = use === 'chat' ? qianChatPrompt('请只回答 OK', []) : stockPreparationIntentPrompt(
    local ? '作废行不算，咱还有多少行备料明细' : '小千，帮我数数采购未回复的有多少条')
  const client = new QianClient(center, target, use, 50_000, { ctx, prompt, stillAllowed })
  const result = target.destination?.scope === 'cloud'
    ? await runPublicQianTurn(client, ctx, prompt)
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
  use: Operation | 'brief', ctx: QianRequest, prompt: string, canRetry: () => Promise<boolean>,
): Promise<ShortcutCoreOutcome> {
  const blocked = { kind: 'blocked', message: 'Model unavailable for this operation.' } as const
  const query = ctx.pool.query.bind(ctx.pool)
  const localBoardRequest = (use === 'quick' || use === 'brief') && !ctx.cloudModelId
  const runLocalBoard = () => {
    const local = new AiProviderClient()
    const pre = local.preflight()
    if ('message' in pre || pre.provider !== AI_LOCAL_PROVIDER) return blocked
    return runShortcutCore(local, ctx, prompt)
  }
  if (!ctx.tenantId) {
    // A session can also lack an organization when membership is ambiguous
    // or inactive. Only accounts with no organization links may use the
    // original deployment-local path without a scoped session.
    if (!localBoardRequest || !ctx.userId) return blocked
    const links = await query('SELECT 1 FROM user_orgs WHERE user_id = $1 LIMIT 1', [ctx.userId])
    return links.rows.length === 0 ? runLocalBoard() : blocked
  }
  const actor = { userId: ctx.userId, tenantId: ctx.tenantId }
  const center = await loadQianCenter(query, actor)
  const lane = use === 'quick' || use === 'brief' ? 'quick' : 'chat'
  const target = selectedQianModel(center, lane)
  // Existing board deployments use the governed local shortcut until the
  // organization saves its first profile. Never use it to service a public
  // confirmation, a chat request or a deliberate 'none' assignment.
  if (!target && localBoardRequest && center.vault.revision === 'initial') return runLocalBoard()
  if (!target || (use === 'brief' && target.id !== 'qian-chat')) return blocked
  if (target.destination?.scope === 'cloud') {
    if (use === 'brief' || !ctx.cloudModelId || ctx.cloudModelId !== publicModelConsentId(center, target, lane) ||
        !permitsOperation(target, use, prompt)) return blocked
    const client = new QianClient(center, target, use, undefined, { ctx, prompt, stillAllowed: canRetry })
    return runPublicQianTurn(client, ctx, prompt)
  }
  if (ctx.cloudModelId || use === 'summary' || use === 'details') return blocked
  const client = new QianClient(center, target, lane)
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

import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { redactString } from '../multitable/automation-log-redact'
import type { QueryFn } from '../multitable/permission-service'
import { stockPreparationIntentPrompt } from '../multitable/stock-preparation-intent'
import { runShortcutCore, type ShortcutCoreOutcome, type ShortcutRequestContext } from './ai-bulk-shared'
import { AiProviderClient, type AiPreflightResult } from './ai-provider-client'
import { AI_LOCAL_PROVIDER, resolveAiProviderReadiness } from './ai-provider-readiness'
import { authorizeAiRoute } from './ai-routing-policy'
import { AI_LOCAL_CHAT_TIMEOUT_MS } from './ai-usage-ledger'
import { readQianSettings, type QianSettings, type QianSnapshot } from './stock-prep-model-settings'

const providers = { deepseek: 'DeepSeek', grok: 'Grok', kimi: 'Kimi', openai: 'OpenAI', local: 'Local' } as const
const defaultId = 'deepseek-495'
const defaultModel = 'deepseek-v4.1-flash-495'
const localId = 'qian-local'
type Use = 'quick' | 'chat'
type Target = {
  id: string
  provider: keyof typeof providers
  model: string
  quick: boolean
  chat: boolean
  // Present on operator-mounted profiles only. Never spread a Target into a DTO.
  connection?: { baseUrl: string; apiKey?: string }
}
type Catalog = Map<string, Target>
const profile = z.object({
  provider: z.enum(['deepseek', 'grok', 'kimi', 'openai', 'local']),
  model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$/).refine(v =>
    redactString(v) === v && !v.startsWith('sk-') && ![defaultModel, 'qian-local-v1'].includes(v)),
  quick: z.boolean(),
  chat: z.boolean(),
  baseUrl: z.string().url().max(512).refine(value => {
    const u = new URL(value)
    return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash
  }),
  apiKey: z.string().min(1).max(2048).regex(/^[!-~]+$/).optional(),
}).strict().refine(v => v.quick || v.chat)

// Every additional model is a deployment-owned, private OpenAI-compatible
// service. Never accept hostnames, file paths, request headers or credentials
// from the browser or system_configs. Missing profiles never become selectable.
export async function qianCatalog(): Promise<Catalog> {
  const catalog: Catalog = new Map([
    [defaultId, { id: defaultId, model: defaultModel, provider: 'deepseek', quick: true, chat: true }],
    [localId, { id: localId, model: 'qian-local-v1', provider: 'local', quick: true, chat: false }],
  ])
  const ids = (process.env.STOCK_PREP_ASSISTANT_MODELS ?? '').split(',').map(id => id.trim()).filter(Boolean)
  if (ids.length > 16 || new Set(ids).size !== ids.length) return catalog
  for (const id of ids) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(id) || catalog.has(id) || id.startsWith('absent-')) continue
    try {
      const raw = await readFile('/etc/metasheet/qian-models/' + id + '.json', 'utf8')
      if (raw.length > 8192) continue
      const { baseUrl, apiKey, provider, model, quick, chat } = profile.parse(JSON.parse(raw))
      catalog.set(id, { id, provider, model, quick, chat, connection: { baseUrl, apiKey } })
    } catch { /* invalid or unmounted profiles are unavailable */ }
  }
  return catalog
}

function label(target?: Target): string {
  if (!target) return '—'
  if (target.id === defaultId) return 'DeepSeek · 495'
  if (target.id === localId) return '小千本地分类器'
  return providers[target.provider] + ' · ' + target.model
}

export function qianLimits() {
  const { caps } = resolveAiProviderReadiness(process.env)
  return { dailyTokens: caps.tenantDailyTokenCap, weeklyTokens: caps.tenantWeeklyTokenCap }
}

function environment(target: Target) {
  const env = { ...process.env, MULTITABLE_AI_MODEL: target.model }
  return target.connection ? {
    ...env, MULTITABLE_AI_BASE_URL: target.connection.baseUrl,
    // A keyless secondary must never inherit credentials from 495.
    MULTITABLE_AI_API_KEY: target.connection.apiKey ?? '',
  } : env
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
  constructor(private target: Target, private use: Use, private settings: QianSettings, private timeout?: number) {
    super({
      fetchFn: async (url, init) => {
        const options: RequestInit = { ...init, redirect: 'error' }
        if (target.connection && use === 'chat') {
          const body = JSON.parse(String(options.body))
          body.messages = chatMessages(body.messages[0].content)
          options.body = JSON.stringify(body)
        }
        let response: Response
        try {
          response = await fetch(url, options)
        } catch {
          this.transientFailure = true
          throw new Error('Model transport failed')
        }
        this.transientFailure = [502, 503, 504].includes(response.status)
        if (target.connection && response.ok) {
          const payload = await response.json()
          const result = privateReply.safeParse(payload)
          // Preserve chargeable usage even on a refused tool/partial reply.
          if (!result.success || result.data.model !== target.model) {
            const usage = z.object({ usage: z.unknown() }).safeParse(payload)
            return Response.json(usage.success ? usage.data : {}, { status: 502 })
          }
          return Response.json(result.data)
        }
        return response
      },
    })
  }

  override preflight(): AiPreflightResult {
    const env = environment(this.target)
    const pre = super.preflight(env)
    if ('message' in pre) return pre
    // Recheck the deployment identity at dispatch as well as at reservation.
    // The shared shortcut gate additionally checks the deployment's own route.
    if (process.env.MULTITABLE_AI_MODEL !== defaultModel || pre.provider !== AI_LOCAL_PROVIDER ||
        !this.target[this.use] || !authorizeAiRoute(pre.provider, 'business', env).allowed) {
      return { ok: false, message: 'Model unavailable for this operation.' }
    }
    const { caps } = pre
    const duration = this.use === 'chat' ? AI_LOCAL_CHAT_TIMEOUT_MS : caps.requestTimeoutMs
    return { ...pre, caps: {
      ...caps,
      requestTimeoutMs: Math.min(this.timeout ?? duration, duration),
      tenantDailyTokenCap: Math.min(this.settings.dailyTokens ?? Infinity, caps.tenantDailyTokenCap),
      tenantWeeklyTokenCap: Math.min(this.settings.weeklyTokens ?? Infinity, caps.tenantWeeklyTokenCap),
    } }
  }

  override complete(input: { prompt: string }) {
    return super.complete(input, environment(this.target))
  }
}

function ready(target: Target, settings: QianSettings) {
  return new QianClient(target, target.quick ? 'quick' : 'chat', settings).preflight().ok
}

export function acceptsQianSettings(s: QianSettings, catalog: Catalog) {
  const limits = qianLimits()
  if ((s.dailyTokens !== null && s.dailyTokens > limits.dailyTokens) ||
      (s.weeklyTokens !== null && s.weeklyTokens > limits.weeklyTokens)) return false
  const primary = catalog.get(s.defaultModel)
  if (!primary?.quick || !primary.chat || !ready(primary, s)) return false
  const fallback = s.fallbackModel ? catalog.get(s.fallbackModel) : null
  if (s.fallbackModel && (!fallback || !ready(fallback, s))) return false
  for (const use of ['quick', 'chat'] as const) {
    const target = catalog.get((use === 'quick' ? s.quickModel : s.chatModel) ?? s.defaultModel)
    if (!target?.[use] || !ready(target, s) || (fallback?.[use] && target.id === fallback.id)) return false
  }
  return true
}

export function describeQianModels(snapshot: QianSnapshot, catalog: Catalog, canManage: boolean) {
  const { settings } = snapshot
  const chat = catalog.get(settings.chatModel ?? settings.defaultModel)
  const fallback = settings.fallbackModel && catalog.get(settings.fallbackModel)
  const summary = { canManage, chatLabel: label(chat), chatFallbackLabel: fallback && fallback.chat ? label(fallback) : null }
  if (!canManage) return summary
  const models = [...catalog.values()].map(target => {
    const available = ready(target, settings)
    return { id: target.id, label: label(target), provider: target.provider, model: target.model,
      quick: target.quick, chat: target.chat, ready: available, reason: available ? null : 'blocked' }
  })
  for (const provider of ['grok', 'kimi', 'openai'] as const) {
    if (!models.some(m => m.provider === provider)) {
      models.push({ id: 'absent-' + provider, label: providers[provider], provider, model: null,
        quick: false, chat: false, ready: false, reason: 'not_configured' })
    }
  }
  return { ...summary, ...snapshot, limits: qianLimits(), models }
}

export async function probeQianModel(id: string, settings: QianSettings, ctx: ShortcutRequestContext) {
  const target = (await qianCatalog()).get(id)
  if (!target || !ready(target, settings)) return null
  const use = target.quick ? 'quick' : 'chat'
  const local = id === localId
  // The 495 probe exercises a real model vote, not a local classifier hit.
  const prompt = use === 'chat' ? qianChatPrompt('请只回答 OK', []) : stockPreparationIntentPrompt(
    local ? '作废行不算，咱还有多少行备料明细' : '小千，帮我数数采购未回复的有多少条')
  const result = await runShortcutCore(new QianClient(target, use, settings, 50_000), ctx, prompt)
  if (result.kind === 'quota_exhausted') return 'quota'
  const expected = use === 'chat' ? 'OK' : local ? 'active_rows' : 'unanswered_purchases'
  return result.kind === 'charged' && result.result.status === 'succeeded' && result.result.text?.trim() === expected &&
    (local || (result.usage.promptTokens > 0 && result.usage.completionTokens > 0))
}

export async function runQianModel(
  use: Use | 'brief', ctx: ShortcutRequestContext, prompt: string, canRetry: () => Promise<boolean>,
): Promise<ShortcutCoreOutcome> {
  const query: QueryFn = ctx.pool.query.bind(ctx.pool)
  const { settings, revision } = await readQianSettings(query)
  const catalog = await qianCatalog()
  // Procurement briefs use the pinned one-sentence 495 grammar.
  const target = catalog.get(use === 'brief' ? defaultId :
    (use === 'quick' ? settings.quickModel : settings.chatModel) ?? settings.defaultModel)
  const lane = use === 'chat' ? 'chat' : 'quick'
  if (!target?.[lane]) return { kind: 'blocked', message: 'Model unavailable for this operation.' }
  const start = Date.now()
  const client = new QianClient(target, lane, settings)
  const result = await runShortcutCore(client, ctx, prompt)
  const fallback = settings.fallbackModel && catalog.get(settings.fallbackModel)
  // Never retry a refusal, unsafe input, quota failure, charged request, or
  // ambiguous classification. Reserve and settle a fresh attempt for backup.
  if (!client.transientFailure || use === 'brief' || !fallback || !fallback[lane] || target.id === fallback.id ||
      result.kind !== 'generation_failed_before_usage' || result.code !== 'AI_PROVIDER_ERROR') return result
  const budget = lane === 'chat' ? AI_LOCAL_CHAT_TIMEOUT_MS : resolveAiProviderReadiness(process.env).caps.requestTimeoutMs
  if (Date.now() - start >= budget || !(await canRetry()) || (await readQianSettings(query)).revision !== revision) return result
  const remaining = budget - (Date.now() - start)
  if (remaining < 1000) return result
  return runShortcutCore(new QianClient(fallback, lane, settings, remaining), ctx, prompt)
}

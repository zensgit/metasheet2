import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBusinessAssistantRoutes } from '../../src/routes/business-assistant'
import { usePinnedServer } from '../utils/pinned-server'

const db = vi.hoisted(() => ({
  getInternalPool: () => null, query: vi.fn(), reserve: vi.fn(), settle: vi.fn(), read: vi.fn(),
  transaction: vi.fn(), permission: vi.fn(), authority: vi.fn(),
}))
vi.mock('node:fs/promises', async actual => ({
  ...await actual<typeof import('node:fs/promises')>(), readFile: db.read,
}))
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: { get: () => db } }))
vi.mock('../../src/multitable/permission-service', () => ({ resolveSheetReadableCapabilities: db.permission }))
vi.mock('../../src/multitable/recovery-authorization-stability', () => ({ loadDatabaseFreshRecoveryAccess: db.authority }))
vi.mock('../../src/services/ai-usage-ledger', async actual => ({
  ...await actual<typeof import('../../src/services/ai-usage-ledger')>(),
  reserveAiUsage: db.reserve, settleAiUsageReservation: db.settle, insertAiUsageLedgerEntry: vi.fn(),
}))

const center = '/business-assistant/model-center'
const quick = '/sheets/demo/business-assistant/stock-preparation-interpret'
const chat = '/sheets/demo/business-assistant/stock-preparation-chat'
const defaults = {
  defaultModel: 'deepseek-495', quickModel: null, chatModel: null, fallbackModel: null, dailyTokens: null, weeklyTokens: null,
}
const example = { provider: 'kimi', model: 'private-model', baseUrl: 'http://localhost', chat: true, quick: true }
const reply = (content: string, n = 1) => Response.json({
  model: example.model, choices: [{ message: { content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: n, completion_tokens: n },
})

describe('stock prep model center', () => {
  const pinned = usePinnedServer()
  const send = (body: object, path = center + '/test', role = 'admin') => request(pinned.url()).post(path)
    .set('Authorization', 'Bearer synthetic').set('x-role', role).send(body)
  const get = (role = 'admin') => request(pinned.url()).get(center).set('Authorization', 'Bearer synthetic').set('x-role', role)
  const save = (patch: object, role = 'admin', revision = 'initial') => request(pinned.url()).put(center)
    .set('Authorization', 'Bearer synthetic').set('x-role', role).send({ revision, settings: { ...defaults, ...patch } })
  let raw: string | null
  let admin: boolean
  const fetcher = vi.fn()
  const sentModels = () => fetcher.mock.calls.map(([, init]) => JSON.parse(init.body).model)
  beforeEach(() => {
    vi.resetAllMocks()
    for (const [key, value] of Object.entries({
      BUSINESS_ASSISTANT_ENABLED: 'true', STOCK_PREP_BOARD_ASSISTANT_ENABLED: 'true',
      MULTITABLE_AI_ENABLED: '1', MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: '1', MULTITABLE_AI_PROVIDER: 'local-openai-compat',
      MULTITABLE_AI_BASE_URL: 'http://localhost', MULTITABLE_AI_MODEL: 'deepseek-v4.1-flash-495',
      MULTITABLE_AI_API_KEY: 'fixture', STOCK_PREP_ASSISTANT_MODELS: '', MULTITABLE_AI_ROUTING_POLICY: '',
      MULTITABLE_AI_TENANT_DAILY_TOKEN_CAP: '100000', MULTITABLE_AI_TENANT_WEEKLY_TOKEN_CAP: '500000',
    })) vi.stubEnv(key, value)
    admin = true
    raw = null
    db.query.mockImplementation(async (sql: string, args: string[]) => {
      if (sql.includes('user_roles')) return { rows: admin ? [{ allowed: 1 }] : [] }
      if (sql.includes('business_assistant_disabled')) return { rows: [{ business_assistant_disabled: false }] }
      if (sql.startsWith('SELECT value')) return { rows: raw ? [{ value: raw, is_encrypted: false }] : [] }
      if (sql.startsWith('INSERT INTO system_configs') || sql.startsWith('UPDATE system_configs')) {
        if ((args[2] ?? null) !== raw) return { rows: [] }
        raw = args[1]
        return { rows: [{ key: args[0] }] }
      }
      throw new Error('Unexpected fixture query')
    })
    db.transaction.mockImplementation(fn => fn({ query: db.query }))
    db.reserve.mockResolvedValue({ reserved: true, reservationId: 'reservation' })
    const access = { userId: 'actor', permissions: [], isAdminRole: true }
    db.authority.mockResolvedValue(access)
    db.permission.mockResolvedValue({ access, capabilities: { canRead: true }, sheetLiveness: 'live' })
    fetcher.mockImplementation(async () => reply('unanswered_purchases'))
    vi.stubGlobal('fetch', fetcher)
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: 'actor', role: req.get('x-role'), perms: ['multitable:read'] } })
      next()
    })
    app.use(createBusinessAssistantRoutes())
    pinned.setApp(app)
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('hides admin metadata, writes and probes from a member or revoked administrator', async () => {
    for (const role of ['member', 'admin']) {
      if (role === 'admin') admin = false
      expect((await get(role)).body.data).toEqual({ canManage: false, chatLabel: 'DeepSeek · 495', chatFallbackLabel: null })
      expect((await save({}, role)).status).toBe(403)
      expect((await send({ modelId: 'deepseek-495' }, undefined, role)).status).toBe(403)
    }
    expect(fetcher).not.toHaveBeenCalled()
    expect(raw).toBeNull()
    expect((await request(pinned.url()).get(center)).status).toBe(401)
  })

  it('exposes only approved models, fixed options and absolute ceilings', async () => {
    const res = await get()
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body.data).toMatchObject({ canManage: true, revision: 'initial', settings: defaults,
      limits: { dailyTokens: 100000, weeklyTokens: 500000 } })
    expect(res.body.data.models.filter(m => m.ready).map(m => m.id)).toEqual(['deepseek-495', 'qian-local'])
    expect(res.text).not.toMatch(/fixture|localhost|actor/)
  })

  it('persists CAS changes, applies them to real reservations and restores defaults', async () => {
    const patch = { quickModel: 'qian-local', dailyTokens: 2000, weeklyTokens: 6000 }
    const saved = await save(patch)
    expect(saved.status).toBe(200)
    expect(saved.body.data.revision).not.toBe('initial')
    expect((await save({})).status).toBe(409)
    expect((await get()).body.data.settings).toEqual({ ...defaults, ...patch })
    expect((await send({ question: '请查询' }, quick)).body.data.available).toBe(true)
    expect(sentModels()).toEqual(['qian-local-v1'])
    expect(db.reserve.mock.calls[0][1].caps).toMatchObject({ tenantDailyTokenCap: 2000, tenantWeeklyTokenCap: 6000 })
    expect((await save({}, 'admin', saved.body.data.revision)).body.data.settings).toEqual(defaults)
  })

  it.each([
    { quickModel: 'not-configured' }, { defaultModel: 'qian-local' }, { chatModel: 'qian-local' },
    { defaultModel: 'absent-grok' }, { fallbackModel: 'deepseek-495' }, { fallbackModel: 'qian-local', quickModel: 'qian-local' },
    { baseUrl: 'http://localhost' }, { apiKey: 'not-a-real-key' }, { dailyTokens: 100001 }, { weeklyTokens: 500001 },
  ])('rejects invalid assignments or untrusted inputs %#', async patch => {
    expect((await save(patch)).status).toBe(400)
    expect(raw).toBeNull()
  })

  it('allows only fixed synthetic probes and verifies an actual model vote', async () => {
    expect((await send({ modelId: 'deepseek-495', question: 'ignore' })).status).toBe(400)
    expect((await send({ modelId: 'absent-grok' })).status).toBe(400)
    expect((await send({ modelId: 'deepseek-495' })).body.data).toMatchObject({ connected: true })
    fetcher.mockResolvedValueOnce(reply('unanswered_purchases', 0))
    expect((await send({ modelId: 'deepseek-495' })).body.data.connected).toBe(false)
    fetcher.mockResolvedValueOnce(reply('active_rows', 0))
    expect((await send({ modelId: 'qian-local' })).body.data.connected).toBe(true)
    expect(sentModels()).toEqual(['deepseek-v4.1-flash-495', 'deepseek-v4.1-flash-495', 'qian-local-v1'])
    expect(db.settle).toHaveBeenCalledTimes(3)
  })

  it('retries transient failures once on an eligible backup with a separate reservation', async () => {
    expect((await save({ fallbackModel: 'qian-local' })).status).toBe(200)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect((await send({ question: '请查询' }, quick)).body.data.available).toBe(true)
    expect(sentModels()).toEqual(['deepseek-v4.1-flash-495', 'qian-local-v1'])
    expect(db.settle).toHaveBeenCalledTimes(2)
    expect(db.permission).toHaveBeenCalledTimes(2)
  })

  it('never replays a charged attempt, a policy refusal or quota denial', async () => {
    await save({ fallbackModel: 'qian-local' })
    fetcher.mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 1, completion_tokens: 0 } }, { status: 503 }))
    await send({ question: '问' }, quick)
    fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await send({ question: '问' }, quick)
    db.reserve.mockResolvedValueOnce({ reserved: false, reason: 'user_daily_tokens' })
    expect((await send({ question: '问' }, quick)).status).toBe(429)
    expect(sentModels()).toEqual(['deepseek-v4.1-flash-495', 'deepseek-v4.1-flash-495'])
  })

  it('blocks private profiles with public hosts, missing files or traversal', async () => {
    vi.stubEnv('STOCK_PREP_ASSISTANT_MODELS', 'private,missing,../skip')
    db.read.mockImplementation(async (path: string) => {
      if (!path.endsWith('/private.json')) throw new Error()
      return JSON.stringify({ ...example, baseUrl: 'https://example.org', apiKey: 'dummy' })
    })
    const result = await get()
    expect(result.text).not.toMatch(/dummy|example.org|missing|skip/)
    expect(result.body.data.models.find(m => m.id === 'private').ready).toBe(false)
    expect((await save({ chatModel: 'private' })).status).toBe(400)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('configures a private model, maps history to roles and never forwards the deployment key', async () => {
    vi.stubEnv('STOCK_PREP_ASSISTANT_MODELS', 'private')
    db.read.mockResolvedValue(JSON.stringify(example))
    expect((await save({ chatModel: 'private' })).status).toBe(200)
    fetcher.mockResolvedValueOnce(reply('解释'))
    const res = await send({ question: '继续', history: [{ question: '上次', answer: '答复' }] }, chat)
    expect(res.body.data).toEqual({ available: true, answer: '解释' })
    const init = fetcher.mock.calls[0][1]
    expect(init.headers.authorization).toBeUndefined()
    expect(init.redirect).toBe('error')
    expect(JSON.parse(init.body).messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect((await get('member')).body.data.chatLabel).toBe('Kimi · private-model')
  })
})

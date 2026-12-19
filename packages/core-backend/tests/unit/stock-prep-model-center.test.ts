import { createHash, randomBytes } from 'node:crypto'
import express, { type Request } from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBusinessAssistantRoutes } from '../../src/routes/business-assistant'
import { usePinnedServer } from '../utils/pinned-server'

// Only storage, the network and sheet authorization are fakes. The real model
// router, encryption, endpoint validation and reservation flow all run here.
const db = vi.hoisted(() => ({
  analysis: vi.fn(), getInternalPool: () => null, query: vi.fn(), reserve: vi.fn(), settle: vi.fn(), custom: vi.fn(),
  transaction: vi.fn(), permission: vi.fn(), authority: vi.fn(),
}))
vi.mock('../../src/services/qian-purchase-analysis', async actual => ({
  ...await actual<typeof import('../../src/services/qian-purchase-analysis')>(), buildQianPurchaseAnalysis: db.analysis,
}))
vi.mock('../../src/services/qian-endpoints', async actual => ({
  ...await actual<typeof import('../../src/services/qian-endpoints')>(), qianFetch: db.custom,
}))
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: { get: () => db } }))
vi.mock('../../src/multitable/permission-service', () => ({ resolveSheetReadableCapabilities: db.permission }))
vi.mock('../../src/multitable/recovery-authorization-stability', () => ({ loadDatabaseFreshRecoveryAccess: db.authority }))
vi.mock('../../src/services/ai-usage-ledger', async actual => ({
  ...await actual<typeof import('../../src/services/ai-usage-ledger')>(),
  reserveAiUsage: db.reserve, settleAiUsageReservation: db.settle, insertAiUsageLedgerEntry: vi.fn(),
}))

const center = '/business-assistant/model-center'
const models = center + '/models'
const quick = '/sheets/demo/business-assistant/stock-preparation-interpret'
const chat = '/sheets/demo/business-assistant/stock-preparation-chat'
const defaults = {
  defaultModel: 'none', quickModel: null, chatModel: null, fallbackModel: null, dailyTokens: null, weeklyTokens: null,
}
const origin = 'https://assistant.internal'
const profile = {
  label: '自带模型', model: 'private-model', baseUrl: origin + '/v1', chat: true, quick: true, timeoutSeconds: 30,
}
const key = randomBytes(24).toString('hex')
const backupKey = randomBytes(16).toString('hex')
const byId = (id: string) => models + '/' + id
const hash = (input: string[]) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const policyKey = 'qian_model_policy:v1:' + hash(['organization', 'org'])
const reply = (content: string, n = 1, model = profile.model) => Response.json({
  model, choices: [{ message: { content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: n, completion_tokens: n },
})

describe('stock prep model center', () => {
  const pinned = usePinnedServer()
  const raw = new Map<string, { value: string; is_encrypted: boolean }>()
  let admin: boolean
  let member: boolean
  let tenant: string
  let user: string
  let role: string
  const builtIn = vi.fn()
  const auth = () => ({ Authorization: 'Bearer synthetic', 'x-role': role, 'x-tenant': tenant, 'x-user': user })
  const get = () => request(pinned.url()).get(center).set(auth())
  const post = (path: string, body: object) => request(pinned.url()).post(path).set(auth()).send(body)
  const probe = (modelId: string) => post(center + '/test', { modelId })
  const save = (patch: object, revision = 'initial') => request(pinned.url()).put(center)
    .set(auth()).send({ revision, settings: { ...defaults, ...patch } })
  const add = (revision = 'initial', patch: object = {}) => post(models, { revision, ...profile, apiKey: key, ...patch })
  const edit = (id: string, revision: string, patch: object = {}) => request(pinned.url()).put(byId(id))
    .set(auth()).send({ revision, ...profile, ...patch })
  const remove = (id: string, revision: string) => request(pinned.url()).delete(byId(id)).set(auth()).send({ revision })
  const sentModels = () => db.custom.mock.calls.map(([, init]) => JSON.parse(init.body).model)
  const allowTester = () => raw.set(policyKey, { is_encrypted: false, value: JSON.stringify({ tester: hash(['org', user]) }) })

  async function create(revision = 'initial', patch: object = {}) {
    const res = await add(revision, patch)
    expect(res.status).toBe(200)
    expect(res.text.includes(key)).toBe(false)
    const { data } = res.body
    const model = data.models.find(m => m.model === ('model' in patch ? patch.model : profile.model))
    expect(model?.id).toMatch(/^byo-[0-9a-f]{32}$/)
    return { id: model.id as string, revision: data.revision as string, model }
  }

  async function withFallback() {
    const first = await create()
    const second = await create(first.revision, { label: '备用', model: 'backup-model', apiKey: backupKey })
    const res = await save({ defaultModel: first.id, fallbackModel: second.id }, second.revision)
    expect(res.status).toBe(200)
    return { first, second, revision: res.body.data.revision as string }
  }

  beforeEach(() => {
    vi.resetAllMocks()
    for (const [name, value] of Object.entries({
      BUSINESS_ASSISTANT_ENABLED: 'true', STOCK_PREP_BOARD_ASSISTANT_ENABLED: 'true',
      STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED: 'true',
      MULTITABLE_AI_ENABLED: '1', MULTITABLE_AI_CONFIRM_LIVE_REQUESTS: '1', MULTITABLE_AI_PROVIDER: 'local-openai-compat',
      MULTITABLE_AI_BASE_URL: 'http://test-host.internal', MULTITABLE_AI_MODEL: 'qian-chat-v1',
      MULTITABLE_AI_API_KEY: 'deployment-only', STOCK_PREP_ASSISTANT_ENDPOINTS: origin, MULTITABLE_AI_ROUTING_POLICY: '',
      MULTITABLE_AI_TENANT_DAILY_TOKEN_CAP: '100000', MULTITABLE_AI_TENANT_WEEKLY_TOKEN_CAP: '500000',
      ENCRYPTION_KEY: randomBytes(32).toString('hex'), ENCRYPTION_SALT: randomBytes(16).toString('hex'),
    })) vi.stubEnv(name, value)
    admin = true
    member = true
    tenant = 'org'
    user = 'actor'
    role = 'admin'
    raw.clear()
    db.query.mockImplementation(async (sql: string, args: string[] = []) => {
      if (sql.startsWith('SET TRANSACTION')) return { rows: [] }
      if (sql.includes('user_roles')) return { rows: admin && member ? [{ allowed: 1 }] : [] }
      if (sql.includes('user_orgs')) return { rows: member ? [{ user_id: args[0] }] : [] }
      if (sql.includes('business_assistant_disabled')) return { rows: [{ business_assistant_disabled: false }] }
      if (sql.startsWith('SELECT value')) return { rows: raw.has(args[0]) ? [raw.get(args[0])] : [] }
      if (sql.startsWith('INSERT INTO system_configs') || sql.startsWith('UPDATE system_configs')) {
        if (raw.get(args[0])?.value !== args[2]) return { rows: [] }
        raw.set(args[0], { value: args[1], is_encrypted: true })
        return { rows: [{ key: args[0] }] }
      }
      throw new Error('Unexpected fixture query')
    })
    db.transaction.mockImplementation(fn => fn({ query: db.query }))
    db.reserve.mockResolvedValue({ reserved: true, reservationId: 'reservation' })
    db.authority.mockImplementation(async (_query, userId) => ({
      userId, permissions: ['multitable:read'], isAdminRole: role === 'admin',
    }))
    db.permission.mockImplementation(async (req: Request) => ({
      access: { userId: req.user?.id, permissions: [], isAdminRole: role === 'admin', authenticatedTenantId: req.authenticatedTenantId },
      capabilities: { canRead: true }, sheetLiveness: 'live',
    }))
    builtIn.mockImplementation(async () => reply('unanswered_purchases'))
    db.custom.mockImplementation(async (_base, init) => {
      const { model, messages } = JSON.parse(init.body)
      return reply(messages.at(-1).content === '请只回答 OK' ? 'OK' : 'unanswered_purchases', 1, model)
    })
    vi.stubGlobal('fetch', builtIn)
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const tenantId = req.get('x-tenant')
      Object.assign(req, {
        authenticatedTenantId: tenantId,
        user: { id: req.get('x-user'), role: req.get('x-role'), tenantId, perms: ['multitable:read'] },
      })
      next()
    })
    app.use(createBusinessAssistantRoutes())
    pinned.setApp(app)
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('hides admin metadata and refuses writes and probes from members and revoked administrators', async () => {
    for (const mode of ['member', 'admin']) {
      role = mode
      if (role === 'admin') admin = false
      const summary = (await get()).body.data
      expect(summary).toMatchObject({ canManage: false, chatEnabled: false })
      expect(summary).not.toHaveProperty('models')
      expect(summary).not.toHaveProperty('settings')
      expect((await save({})).status).toBe(403)
      expect((await add()).status).toBe(403)
      expect((await probe('qian-chat')).status).toBe(403)
    }
    expect(builtIn).not.toHaveBeenCalled()
    expect(db.custom).not.toHaveBeenCalled()
    expect(raw.size).toBe(0)
    expect((await request(pinned.url()).get(center)).status).toBe(401)
  })

  it('fails closed without a tenant or after membership is revoked', async () => {
    tenant = ''
    expect((await get()).status).toBe(403)
    tenant = 'org'
    member = false
    expect((await get()).status).toBe(403)
    expect((await add()).status).toBe(403)
    expect((await post(chat, { question: '问' })).status).toBe(403)
    expect(raw.size).toBe(0)
  })

  it('provides no model by default, even when deployment AI and historical defaults are present', async () => {
    raw.set('stock_prep_model_settings', { value: JSON.stringify({ defaultModel: 'qian-chat' }), is_encrypted: false })
    const res = await get()
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body.data).toMatchObject({ canManage: true, managementScope: 'organization', revision: 'initial',
      testOwner: false, chatEnabled: false, settings: defaults, limits: { dailyTokens: 100000, weeklyTokens: 500000 } })
    expect(res.text).not.toMatch(/qian-chat|qian-local|deployment-only|test-host|actor/)
    for (const path of [quick, chat]) await post(path, { question: '问' })
    expect(db.reserve).not.toHaveBeenCalled()
    expect(builtIn).not.toHaveBeenCalled()
    expect(db.custom).not.toHaveBeenCalled()
  })

  it('keeps pre-organization accounts on the local board only, with normal usage accounting', async () => {
    tenant = ''
    member = false
    vi.stubEnv('MULTITABLE_AI_MODEL', 'fixture-board-v1')
    const question = '采购还没回复的有哪些？'
    const result = await post(quick, { question })
    expect(result.body.data).toEqual({ available: true, intent: 'unanswered_purchases' })
    await post('/sheets/demo/business-assistant/procurement-brief', { focus: 'soon' })
    await post(chat, { question })
    await post(quick, { question, cloudConsent: true, cloudModelId: 'a'.repeat(64) })
    expect((await get()).status).toBe(403)
    expect(builtIn).toHaveBeenCalledTimes(2)
    expect(db.reserve).toHaveBeenCalledTimes(2)
    expect(db.settle).toHaveBeenCalledTimes(2)
    expect(db.custom).not.toHaveBeenCalled()
    expect(db.query.mock.calls.some(([sql]) => sql.includes('system_configs'))).toBe(false)
  })

  it('does not fall back on missing organization claims for linked accounts or scoped test models', async () => {
    tenant = ''
    vi.stubEnv('MULTITABLE_AI_MODEL', 'fixture-board-v1')
    const question = '采购还没回复的有哪些？'
    await post(quick, { question })
    await post('/sheets/demo/business-assistant/procurement-brief', { focus: 'soon' })
    expect(db.query.mock.calls.some(([sql, args]) => sql.includes('user_orgs') &&
      !sql.includes('is_active') && args.length === 1 && args[0] === user)).toBe(true)
    member = false
    vi.stubEnv('MULTITABLE_AI_MODEL', 'qian-local-v1')
    await post(quick, { question })
    expect(builtIn).not.toHaveBeenCalled()
    expect(db.reserve).not.toHaveBeenCalled()
    expect(db.custom).not.toHaveBeenCalled()
  })

  it('preserves existing local interpretation and briefs only until an organization opts into model settings', async () => {
    vi.stubEnv('STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED', undefined)
    vi.stubEnv('MULTITABLE_AI_MODEL', 'fixture-board-v1')
    await post(quick, { question: '采购还没回复的有哪些？' })
    await post('/sheets/demo/business-assistant/procurement-brief', { focus: 'soon' })
    expect(builtIn).toHaveBeenCalledTimes(2)
    for (const [, init] of builtIn.mock.calls) {
      expect(JSON.parse(init.body).model).toBe('fixture-board-v1')
    }
    await post(chat, { question: '通用问答' })
    await post(quick, { question: '查询', cloudConsent: true, cloudModelId: 'a'.repeat(64) })
    await create()
    await post(quick, { question: '查询' })
    expect(builtIn).toHaveBeenCalledTimes(2)
    expect(db.custom).not.toHaveBeenCalled()
  })

  it('restricts test models by both org and user and keeps them out of enterprise assignments', async () => {
    allowTester()
    const data = (await get()).body.data
    expect(data).toMatchObject({ testOwner: true, chatEnabled: true, settings: defaults })
    expect(data.models.filter(m => m.ready).map(m => m.id)).toEqual(['qian-chat', 'qian-local'])
    for (const patch of [{ defaultModel: 'qian-chat' }, { quickModel: 'qian-local' }, { fallbackModel: 'qian-chat' }]) {
      expect((await save(patch)).status).toBe(400)
    }
    await post(quick, { question: '请查询' })
    expect(builtIn).toHaveBeenCalledOnce()
    for (const [u, t] of [['other', 'org'], ['actor', 'different-org']]) {
      user = u
      tenant = t
      expect((await get()).text).not.toMatch(/qian-chat|qian-local/)
      expect((await probe('qian-chat')).status).toBe(400)
      await post(quick, { question: '查询' })
      await post(chat, { question: '通用问答' })
    }
    expect(builtIn).toHaveBeenCalledOnce()
    expect(db.custom).not.toHaveBeenCalled()
  })

  it('tests each local connection with a fixed prompt for its own task and requires chat usage', async () => {
    allowTester()
    expect((await post(center + '/test', { modelId: 'qian-chat', question: 'ignore' })).status).toBe(400)
    expect((await probe('absent-model')).status).toBe(400)
    builtIn.mockResolvedValueOnce(reply('OK'))
    expect((await probe('qian-chat')).body.data).toMatchObject({ connected: true })
    expect(JSON.parse(builtIn.mock.calls[0][1].body).messages[0].content).toBe(
      'Qian general chat v1.\n' + JSON.stringify({ question: '请只回答 OK', history: [] }),
    )
    builtIn.mockResolvedValueOnce(reply('OK', 0))
    expect((await probe('qian-chat')).body.data.connected).toBe(false)
    builtIn.mockResolvedValueOnce(reply('active_rows', 0))
    expect((await probe('qian-local')).body.data.connected).toBe(true)
    expect(builtIn.mock.calls.map(([, init]) => JSON.parse(init.body).model)).toEqual([
      'qian-chat-v1', 'qian-chat-v1', 'qian-local-v1',
    ])
    expect(db.settle).toHaveBeenCalledTimes(3)
  })

  it('creates encrypted credentials, edits display metadata, rotates the key, and deletes an unused model', async () => {
    const custom = await create()
    expect(custom.model).toMatchObject({ label: profile.label, ready: true, provider: 'custom',
      custom: { hasKey: true, scope: 'private', timeoutSeconds: 30 } })
    expect(raw.size).toBe(1)
    const row = [...raw.values()][0]
    expect(row.is_encrypted).toBe(true)
    expect(row.value.includes(key)).toBe(false)
    expect(row.value.includes(profile.baseUrl)).toBe(false)
    const renamed = await edit(custom.id, custom.revision, { label: '改名', timeoutSeconds: 60 })
    expect(renamed.status).toBe(200)
    expect(renamed.text.includes(key)).toBe(false)
    expect(renamed.body.data.models.find(m => m.id === custom.id).label).toBe('改名')
    expect((await probe(custom.id)).body.data.connected).toBe(true)
    expect(new Headers(db.custom.mock.calls[0][1].headers).get('authorization') === 'Bearer ' + key).toBe(true)
    const rotatedKey = randomBytes(16).toString('hex')
    const rotated = await edit(custom.id, renamed.body.data.revision, { apiKey: rotatedKey, model: 'renamed' })
    expect(rotated.status).toBe(200)
    expect(rotated.text.includes(rotatedKey)).toBe(false)
    expect((await probe(custom.id)).body.data.connected).toBe(true)
    expect(new Headers(db.custom.mock.calls[1][1].headers).get('authorization') === 'Bearer ' + rotatedKey).toBe(true)
    expect((await remove(custom.id, custom.revision)).status).toBe(409)
    const deleted = await remove(custom.id, rotated.body.data.revision)
    expect(deleted.status).toBe(200)
    expect((await get()).text).not.toContain(custom.id)
    expect((await probe(custom.id)).status).toBe(400)
    expect(builtIn).not.toHaveBeenCalled()
  })

  it('never transfers a stored key to another model or URL without new input', async () => {
    const { id, revision } = await create()
    for (const patch of [{ model: 'another-model' }, { baseUrl: 'https://other.internal/v1' }]) {
      const rejected = await edit(id, revision, patch)
      expect(rejected.status).toBe(400)
      expect(rejected.body.error.code).toBe('MODEL_KEY_REQUIRED')
    }
    expect((await get()).body.data.revision).toBe(revision)
    expect(db.custom).not.toHaveBeenCalled()
  })

  it('isolates stored settings, model IDs, keys and test actions across organizations', async () => {
    const first = await create()
    expect((await save({ defaultModel: first.id }, first.revision)).status).toBe(200)
    tenant = 'other-org'
    const second = await get()
    expect(second.body.data.settings).toEqual(defaults)
    expect(second.text).not.toContain(first.id)
    expect(second.text).not.toContain(profile.label)
    expect((await probe(first.id)).status).toBe(400)
    expect((await edit(first.id, 'initial')).status).toBe(404)
    expect((await remove(first.id, 'initial')).status).toBe(404)
    expect((await save({ defaultModel: first.id })).status).toBe(400)
    await post(chat, { question: '问' })
    expect(db.custom).not.toHaveBeenCalled()
    expect((await add('initial', { label: '另一个组织' })).status).toBe(200)
    expect(raw.size).toBe(2)
    tenant = 'org'
    const again = await get()
    expect(again.body.data.settings.defaultModel).toBe(first.id)
    expect(again.text).not.toContain('另一个组织')
  })

  it('shares one revision between credential and assignment changes and protects every in-use profile', async () => {
    const { first, second, revision } = await withFallback()
    expect((await save({}, second.revision)).status).toBe(409)
    expect((await add('initial')).status).toBe(409)
    for (const id of [first.id, second.id]) {
      expect((await edit(id, revision)).status).toBe(409)
      expect((await remove(id, revision)).status).toBe(409)
    }
    expect((await get()).body.data.revision).toBe(revision)
  })

  it('prefers enterprise assignments even for the tester, and keeps the unassigned lane off', async () => {
    allowTester()
    const { id, revision } = await create()
    const saved = await save({ chatModel: id }, revision)
    expect(saved.status).toBe(200)
    expect((await post(quick, { question: '查询' })).body.data.available).toBe(false)
    db.custom.mockResolvedValueOnce(reply('企业模型答复'))
    expect((await post(chat, { question: '提问' })).body.data.answer).toBe('企业模型答复')
    expect(sentModels()).toEqual([profile.model])
    expect(builtIn).not.toHaveBeenCalled()
  })

  it.each(['quickModel', 'chatModel'])('protects an active %s assignment until unassigned', async lane => {
    const { id, revision } = await create()
    const assigned = await save({ [lane]: id }, revision)
    expect(assigned.status).toBe(200)
    const current = assigned.body.data.revision
    expect((await edit(id, current)).status).toBe(409)
    expect((await remove(id, current)).status).toBe(409)
    const removed = await save({}, current)
    expect(removed.status).toBe(200)
    expect((await remove(id, removed.body.data.revision)).status).toBe(200)
  })

  it('applies ceilings to reservations and restores no enterprise model on reset', async () => {
    const { id, revision } = await create()
    const patch = { quickModel: id, dailyTokens: 2000, weeklyTokens: 6000 }
    const saved = await save(patch, revision)
    expect(saved.status).toBe(200)
    expect(saved.body.data.revision).not.toBe(revision)
    expect((await get()).body.data.settings).toEqual({ ...defaults, ...patch })
    expect((await post(quick, { question: '请查询' })).body.data.available).toBe(true)
    expect(sentModels()).toEqual([profile.model])
    expect(db.reserve.mock.calls[0][1].caps).toMatchObject({ tenantDailyTokenCap: 2000, tenantWeeklyTokenCap: 6000 })
    expect((await save({}, saved.body.data.revision)).body.data.settings).toEqual(defaults)
  })

  it.each([
    { quickModel: 'not-configured' }, { defaultModel: 'qian-local' }, { chatModel: 'qian-local' },
    { defaultModel: 'absent-model' }, { fallbackModel: 'qian-chat' }, { fallbackModel: 'qian-local', quickModel: 'qian-local' },
    { baseUrl: 'https://model.invalid' }, { apiKey: 'not-a-real-key' }, { dailyTokens: 100001 }, { weeklyTokens: 500001 },
  ])('rejects invalid assignments or untrusted inputs %#', async patch => {
    expect((await save(patch)).status).toBe(400)
    expect(raw.size).toBe(0)
  })

  it('requires an approved exact endpoint for probes, assignments and runtime use', async () => {
    const custom = await create('initial', { baseUrl: origin + '/different', quick: false })
    expect(custom.model).toMatchObject({ ready: false, custom: { scope: 'unapproved' } })
    expect((await probe(custom.id)).status).toBe(400)
    expect((await save({ chatModel: custom.id }, custom.revision)).status).toBe(400)
    const second = await create(custom.revision, { label: '可用', model: 'second' })
    expect((await save({ defaultModel: second.id }, second.revision)).status).toBe(200)
    vi.stubEnv('STOCK_PREP_ASSISTANT_ENDPOINTS', '')
    await post(quick, { question: '查询' })
    expect(db.custom).not.toHaveBeenCalled()
    expect(builtIn).not.toHaveBeenCalled()
  })

  it('blocks client-supplied deployment policy, embedded credentials, and the reserved gateway', async () => {
    for (const patch of [{ tester: true }, { endpoints: [origin] }, { baseUrl: 'https://user@other.invalid' },
      { baseUrl: origin + '/../unsafe' }, { model: 'qian-chat-v1' }, { model: 'qian-local-v1' },
      { baseUrl: 'http://test-host.internal/v1' }, { baseUrl: 'http://external.example' }, { apiKey: '' }]) {
      expect((await add('initial', patch)).status).toBe(400)
    }
    expect(raw.size).toBe(0)
    expect(db.custom).not.toHaveBeenCalled()
  })

  it('retries transient failures once on an eligible backup with a separate reservation and key', async () => {
    await withFallback()
    db.custom.mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect((await post(quick, { question: '请查询' })).body.data.available).toBe(true)
    expect(sentModels()).toEqual([profile.model, 'backup-model'])
    expect(new Headers(db.custom.mock.calls[1][1].headers).get('authorization') === 'Bearer ' + backupKey).toBe(true)
    expect(db.settle).toHaveBeenCalledTimes(2)
    expect(db.permission).toHaveBeenCalledTimes(2)
  })

  it('never replays a charged attempt, a policy refusal or quota denial', async () => {
    await withFallback()
    db.custom.mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 1, completion_tokens: 0 } }, { status: 503 }))
    await post(quick, { question: '问' })
    db.custom.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await post(quick, { question: '问' })
    db.reserve.mockResolvedValueOnce({ reserved: false, reason: 'user_daily_tokens' })
    expect((await post(quick, { question: '问' })).status).toBe(429)
    expect(sentModels()).toEqual([profile.model, profile.model])
  })

  it('withholds reflected API keys from users and usage records', async () => {
    const { id, revision } = await create()
    expect((await save({ chatModel: id }, revision)).status).toBe(200)
    db.custom.mockResolvedValueOnce(reply('回显 ' + key))
    const denied = await post(chat, { question: '提问' })
    expect(denied.text.includes(key)).toBe(false)
    expect(denied.body.data).toEqual({ available: false, answer: '' })
    expect(db.settle).toHaveBeenCalledOnce()
    expect(JSON.stringify(db.settle.mock.calls).includes(key)).toBe(false)
  })

  const baseUrl = 'https://assistant.example'
  const model = 'vendor/enterprise-v73:instruct'
  const cloud = { baseUrl, model, cloudAuthorized: true }
  const source = {
    sheetId: 'demo', viewId: 'view', projectNo: 'example', purchaseOption: 'purchase',
    fieldId: 'type', projectFieldId: 'project', intent: 'unfinished_purchases', filters: {},
  }
  const analysis = '/business-assistant/purchase-analysis'
  async function assignPublic(patch: object = {}) {
    const custom = await create('initial', { ...cloud, ...patch })
    const assigned = await save({ defaultModel: custom.id }, custom.revision)
    expect(assigned.status).toBe(200)
    return assigned.body.data
  }

  it('permits a customer-funded model without operator enrollment, but requires the enterprise and user grants', async () => {
    vi.stubEnv('STOCK_PREP_ASSISTANT_ENDPOINTS', '')
    vi.stubEnv('MULTITABLE_AI_MODEL', '')
    vi.stubEnv('MULTITABLE_AI_API_KEY', '')
    vi.stubEnv('MULTITABLE_AI_BASE_URL', '')
    vi.stubEnv('MULTITABLE_AI_PROVIDER', '')
    expect((await add('initial', { baseUrl, model, quick: true })).status).toBe(400)
    const custom = await create('initial', { ...cloud, quick: false })
    expect(custom.model).toMatchObject({ ready: true, custom: { scope: 'cloud' } })
    for (const patch of [{ quickModel: custom.id }, { fallbackModel: custom.id }]) {
      expect((await save(patch, custom.revision)).status).toBe(400)
    }
    const assigned = await save({ chatModel: custom.id }, custom.revision)
    expect(assigned.status).toBe(200)
    const stale = assigned.body.data.cloudModelId
    expect((await save({ chatModel: custom.id, dailyTokens: 2000 }, assigned.body.data.revision)).status).toBe(200)
    role = 'member'
    user = 'reader'
    const { cloudModelId, cloudChat } = (await get()).body.data
    expect(cloudChat).toBe(true)
    expect(cloudModelId).toMatch(/^[a-f0-9]{64}$/)
    expect(cloudModelId).not.toBe(stale)
    const question = '什么是零库存？'
    const confirmed = { question, cloudConsent: true, cloudModelId }
    expect((await post(chat, { question, cloudConsent: true })).status).toBe(400)
    expect((await post(chat, { question, cloudModelId })).status).toBe(400)
    expect((await post(chat, { ...confirmed, history: [{ question: '历史', answer: '记录' }] })).body.data.available).toBe(false)
    await post(chat, { question })
    await post(chat, { ...confirmed, cloudModelId: stale })
    await post(quick, { question })
    expect(db.custom).not.toHaveBeenCalled()
    expect(db.reserve).not.toHaveBeenCalled()
    db.custom.mockResolvedValueOnce(reply('答复', 2, model))
    expect((await post(chat, confirmed)).body.data).toEqual({ available: true, answer: '答复' })
    expect(db.custom).toHaveBeenCalledOnce()
    const [url, init, scope] = db.custom.mock.calls[0]
    expect([url, scope]).toEqual([baseUrl, 'cloud'])
    expect(JSON.parse(init.body)).toEqual({ model, max_tokens: expect.any(Number), messages: [{ role: 'system', content: expect.any(String) }, { role: 'user', content: question }] })
    expect(db.reserve.mock.calls[0][1]).toMatchObject({
      subjectKey: user, userId: user, provider: 'openai', model, recordId: null, fieldId: null, action: 'suggest',
    })
    expect(builtIn).not.toHaveBeenCalled()
  })

  it('binds public intent consent to the user, model version and purpose; never sends rows', async () => {
    const assigned = await assignPublic()
    expect(assigned).toMatchObject({
      cloudChat: true, cloudQuick: true, cloudHost: 'assistant.example', quickCloudHost: 'assistant.example',
      cloudHistory: false, cloudResults: false, cloudDetails: false,
    })
    expect(assigned.cloudModelId).not.toBe(assigned.quickCloudModelId)
    const question = '哪几笔外购还没有回复'
    const confirmed = { question, cloudConsent: true, cloudModelId: assigned.quickCloudModelId }
    expect((await post(quick, { ...confirmed, rows: [] })).status).toBe(400)
    expect((await post(quick, { ...confirmed, cloudConsent: false })).status).toBe(400)
    expect((await post(quick, { ...confirmed, question: '密码=demo' })).status).toBe(400)
    await post(quick, { question })
    await post(quick, { ...confirmed, cloudModelId: assigned.cloudModelId })
    user = 'another'
    role = 'member'
    await post(quick, confirmed)
    expect(db.custom).not.toHaveBeenCalled()
    const { quickCloudModelId } = (await get()).body.data
    const valid = { ...confirmed, cloudModelId: quickCloudModelId }
    expect((await post(quick, valid)).body.data).toEqual({ available: true, intent: 'unanswered_purchases' })
    const [url, init, scope] = db.custom.mock.calls[0]
    expect([url, scope]).toEqual([baseUrl, 'cloud'])
    const payload = JSON.parse(init.body)
    expect(payload.messages).toHaveLength(1)
    expect(payload.messages[0].content).toContain(question)
    expect(init.body).not.toContain(key)
    expect(init.body).not.toMatch(/sheetId|projectNo|userId|apiKey|cloudModelId|history/)
    db.custom.mockResolvedValueOnce(reply('DROP TABLE', 1, model))
    expect((await post(quick, valid)).body.data).toEqual({ available: false, intent: 'clarify' })
  })

  it('sends only authorized bounded history as ordered chat roles', async () => {
    const assigned = await assignPublic({ history: true })
    const history = [{ question: '解释采购', answer: '采购是获取物料的过程' }]
    const turn = { question: '缩短一点', history, cloudConsent: true, cloudModelId: assigned.cloudModelId }
    expect((await post(chat, { ...turn, history: Array(4).fill(history[0]) })).status).toBe(400)
    expect((await post(chat, { ...turn, history: [{ ...history[0], role: 'system' }] })).status).toBe(400)
    expect((await post(chat, { ...turn, history: [{ ...history[0], answer: '密码:demo' }] })).status).toBe(400)
    expect(db.custom).not.toHaveBeenCalled()
    db.custom.mockResolvedValueOnce(reply('获取物料', 3, model))
    expect((await post(chat, turn)).body.data.answer).toBe('获取物料')
    expect(JSON.parse(db.custom.mock.calls[0][1].body).messages).toEqual([
      { role: 'system', content: expect.any(String) },
      { role: 'user', content: history[0].question }, { role: 'assistant', content: history[0].answer },
      { role: 'user', content: turn.question },
    ])
    expect(db.settle.mock.calls[0][2]).toMatchObject({ promptTokens: 3, completionTokens: 3, estimatedCostUsd: 0 })
  })

  it('requires a grant for each level of procurement analysis and only transmits the rebuilt snapshot', async () => {
    const assigned = await assignPublic({ results: true })
    const data = { source, mode: 'summary', cloudConsent: true, cloudModelId: assigned.cloudModelId }
    db.analysis.mockResolvedValue('restricted counts only')
    expect((await post(analysis, { ...data, rows: [] })).status).toBe(400)
    expect((await post(analysis, { ...data, cloudConsent: false })).status).toBe(400)
    expect((await post(analysis, { ...data, mode: 'details' })).status).toBe(403)
    expect(db.custom).not.toHaveBeenCalled()
    db.custom.mockResolvedValueOnce(reply('核对交期', 2, model))
    expect((await post(analysis, data)).body.data).toEqual({ available: true, answer: '核对交期' })
    expect(JSON.parse(db.custom.mock.calls[0][1].body).messages).toEqual([{ role: 'user', content: 'restricted counts only' }])
    expect(db.custom.mock.calls[0][1].body).not.toContain(source.projectNo)
  })

  it('will not send a stale or denied snapshot before dispatch or return one after permission loss', async () => {
    const assigned = await assignPublic({ results: true, details: true })
    const data = { source, mode: 'details', cloudConsent: true, cloudModelId: assigned.cloudModelId }
    db.analysis.mockResolvedValueOnce('').mockResolvedValueOnce('limited').mockResolvedValueOnce('changed')
    expect((await post(analysis, data)).status).toBe(403)
    await post(analysis, data)
    expect(db.custom).not.toHaveBeenCalled()
    db.analysis.mockResolvedValueOnce('limited').mockResolvedValueOnce('limited').mockResolvedValueOnce('')
    db.custom.mockResolvedValueOnce(reply('保密结果', 1, model))
    const response = await post(analysis, data)
    expect(response.status).toBe(403)
    expect(response.text).not.toContain('保密结果')
    expect(db.custom).toHaveBeenCalledOnce()
    db.analysis.mockResolvedValue('limited')
    db.custom.mockResolvedValueOnce(reply('确认状态', 2, model))
    expect((await post(analysis, data)).body.data.answer).toBe('确认状态')
  })

  it('rechecks the grant after reserving the quota and never retries with the test bridge', async () => {
    allowTester()
    const assigned = await assignPublic({ history: true })
    db.reserve.mockImplementationOnce(async () => {
      expect((await save({}, assigned.revision)).status).toBe(200)
      return { reserved: true, reservationId: 'reservation' }
    })
    await post(chat, { question: '请问什么是采购', cloudConsent: true, cloudModelId: assigned.cloudModelId })
    expect(db.reserve).toHaveBeenCalledOnce()
    expect(db.custom).not.toHaveBeenCalled()
    expect(builtIn).not.toHaveBeenCalled()
    expect(db.settle).toHaveBeenCalledOnce()
  })

  it.each([undefined, '', 'false', 'TRUE', '1', ' true '])('requires literal deployment approval for every public call (%s)', async value => {
    const assigned = await assignPublic()
    vi.stubEnv('STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED', value)
    const { chatEnabled, cloudChat, models } = (await get()).body.data
    expect({ chatEnabled, cloudChat }).toEqual({ chatEnabled: false, cloudChat: false })
    expect(models[0].ready).toBe(false)
    expect((await probe(assigned.settings.defaultModel)).status).toBe(400)
    await post(chat, { question: '什么是采购？', cloudConsent: true, cloudModelId: assigned.cloudModelId })
    expect(db.custom).not.toHaveBeenCalled()
    expect(db.reserve).not.toHaveBeenCalled()
  })

  it('honors a deployment opt-out during quota reservation', async () => {
    const assigned = await assignPublic()
    db.reserve.mockImplementationOnce(async () => {
      vi.stubEnv('STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED', 'false')
      return { reserved: true, reservationId: 'reservation' }
    })
    await post(chat, { question: '什么是采购？', cloudConsent: true, cloudModelId: assigned.cloudModelId })
    expect(db.reserve).toHaveBeenCalledOnce()
    expect(db.custom).not.toHaveBeenCalled()
    expect(builtIn).not.toHaveBeenCalled()
  })

  it('keeps approved private connections usable without a public opt-in', async () => {
    vi.stubEnv('STOCK_PREP_ASSISTANT_PUBLIC_MODELS_ENABLED', undefined)
    const { id, revision } = await create()
    expect((await save({ chatModel: id }, revision)).status).toBe(200)
    db.custom.mockResolvedValueOnce(reply('本地答复'))
    expect((await post(chat, { question: '什么是采购？' })).body.data.answer).toBe('本地答复')
    expect(db.custom.mock.calls[0][2]).toBe('private')
  })

  it('blocks the public test and user requests when live requests are disabled', async () => {
    const assigned = await assignPublic()
    vi.stubEnv('MULTITABLE_AI_CONFIRM_LIVE_REQUESTS', '0')
    expect((await probe(assigned.settings.defaultModel)).status).toBe(400)
    await post(chat, { question: '请问什么是采购', cloudConsent: true, cloudModelId: assigned.cloudModelId })
    expect(db.custom).not.toHaveBeenCalled()
    expect(db.reserve).not.toHaveBeenCalled()
  })

  it('uses the enterprise key for members without revealing the credential or admin metadata', async () => {
    allowTester()
    const { id, revision } = await create()
    expect((await save({ chatModel: id }, revision)).status).toBe(200)
    user = 'member'
    role = 'member'
    const summary = await get()
    expect(summary.body.data).toMatchObject({ canManage: false, chatEnabled: true, chatLabel: profile.label })
    expect(summary.text).not.toMatch(/custom|revision|\.internal|apiKey|private-model/)
    expect(summary.text.includes(key)).toBe(false)
    expect((await edit(id, revision)).status).toBe(403)
    expect((await remove(id, revision)).status).toBe(403)
    expect((await probe(id)).status).toBe(403)
    db.custom.mockResolvedValueOnce(reply('解释'))
    const res = await post(chat, { question: '继续', history: [{ question: '上次', answer: '答复' }] })
    expect(res.body.data).toEqual({ available: true, answer: '解释' })
    const [base, init, scope] = db.custom.mock.calls[0]
    expect(base).toBe(origin)
    expect(scope).toBe('private')
    expect(init.redirect).toBe('error')
    expect(new Headers(init.headers).get('authorization') === 'Bearer ' + key).toBe(true)
    expect(JSON.parse(init.body).messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(builtIn).not.toHaveBeenCalled()
  })
})

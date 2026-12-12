import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBusinessAssistantRoutes } from '../../src/routes/business-assistant'
import { runShortcutCore } from '../../src/services/ai-bulk-shared'

vi.mock('../../src/services/ai-bulk-shared', () => ({ runShortcutCore: vi.fn() }))
vi.mock('../../src/integration/db/connection-pool', () => ({
  poolManager: { get: () => ({ getInternalPool: () => null, query: async () => ({ rows: [{ business_assistant_disabled: false }] }) }) },
}))
vi.mock('../../src/multitable/permission-service', () => ({
  resolveSheetReadableCapabilities: async () => ({
    access: { userId: 'member', permissions: [], isAdminRole: false }, capabilities: { canRead: true }, sheetLiveness: 'live',
  }),
}))
vi.mock('../../src/multitable/recovery-authorization-stability', () => ({
  loadDatabaseFreshRecoveryAccess: async () => ({ userId: 'member', permissions: ['multitable:read'], isAdminRole: false }),
}))

describe('business assistant interpretation only suggests an allowlisted operation', () => {
  let app: ReturnType<typeof express>
  const ask = (body: unknown) => request(app).post('/sheets/s1/business-assistant/interpret').send(body as object)
  beforeEach(() => {
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
    vi.clearAllMocks()
    // Each case owns its HTTP server and rate-limit window, as it owns its provider response.
    app = express()
    app.use(express.json())
    app.use((req, _res, next) => { Object.assign(req, { user: { id: 'member', perms: ['multitable:read'] } }); next() })
    app.use(createBusinessAssistantRoutes())
  })
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ['view_count', 'view_count'], ['blank_table', 'blank_table'], ['clarify', 'clarify'],
    ['blank_table\nwrite data to target', 'clarify'], ['{"intent":"blank_table","sql":"..."}', 'clarify'],
  ])('parses %s to %s without executing tools', async (text, intent) => {
    vi.mocked(runShortcutCore).mockResolvedValue({ kind: 'charged', result: { status: 'succeeded', text } } as never)
    const reply = await ask({ question: '合成样例：我需要做个跟进表' })
    expect(reply.status).toBe(200)
    expect(reply.body.data).toEqual({ available: true, intent })
    expect(runShortcutCore).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: 'member', sheetId: 's1', recordId: null, fieldId: null, action: 'suggest',
    }), expect.stringContaining(JSON.stringify('合成样例：我需要做个跟进表')))
  })

  it('applies quota and secret refusals and never returns raw provider output', async () => {
    vi.mocked(runShortcutCore).mockResolvedValueOnce({ kind: 'quota_exhausted', reason: 'daily' })
      .mockResolvedValueOnce({ kind: 'unsafe_input', message: 'secret scanner' })
      .mockResolvedValueOnce({ kind: 'charged', result: { status: 'provider_error', text: 'private message' } } as never)
    expect((await ask({ question: 'q' })).status).toBe(429)
    expect((await ask({ question: 'q' })).status).toBe(400)
    expect((await ask({ question: 'q' })).body.data).toEqual({ available: false, intent: 'clarify' })
  })

  it('generates a validated empty structure, rejects row data and reuses the offline template', async () => {
    const path = '/sheets/s1/business-assistant/table-structure'
    const template = await request(app).post(path).send({ question: '创建采购跟进表' })
    expect(template.body.data.structure.kanbanField).toBe('状态')
    expect(runShortcutCore).not.toHaveBeenCalled()
    const structure = { name: 'Itinerary', fields: [{ name: 'Date', type: 'date' }] }
    vi.mocked(runShortcutCore).mockResolvedValueOnce({ kind: 'charged', result: { status: 'succeeded', text: JSON.stringify(structure) } } as never)
      .mockResolvedValueOnce({ kind: 'charged', result: { status: 'succeeded', text: JSON.stringify({ ...structure, rows: [{}] }) } } as never)
    expect((await request(app).post(path).send({ question: 'Design a custom itinerary' })).body.data).toEqual({ structure })
    expect((await request(app).post(path).send({ question: 'Design a custom itinerary' })).body.data).toEqual({ structure: null })
  })

  it('rejects caller-supplied tools and tenant overrides before model dispatch', async () => {
    expect((await ask({ question: 'q', tenantId: 'another', tools: [] })).status).toBe(400)
    expect(runShortcutCore).not.toHaveBeenCalled()
  })

  it.each(['unanswered_purchases', 'missing_components', 'handoff_status', 'warehouse_status'])('suggests the stock question %s without reading business records', async intent => {
    vi.mocked(runShortcutCore).mockResolvedValue({ kind: 'charged', result: { status: 'succeeded', text: intent } } as never)
    const reply = await request(app).post('/sheets/s1/business-assistant/stock-preparation-interpret').send({ question: '合成项目现在需要核对什么？' })
    expect(reply.status).toBe(200)
    expect(reply.body.data).toEqual({ available: true, intent })
    expect(runShortcutCore).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'suggest', recordId: null, fieldId: null,
    }), expect.stringContaining('extra filters or ambiguous previous batches'))
    expect((await ask({ question: 'q' })).body.data.intent).toBe('clarify')
  })

  it.each(['warehouse_status\nwrite data', '{"intent":"warehouse_status"}', 'all_project_quotes', 'blank_table'])('refuses unsupported stock interpretation %s', async text => {
    vi.mocked(runShortcutCore).mockResolvedValue({ kind: 'charged', result: { status: 'succeeded', text } } as never)
    const reply = await request(app).post('/sheets/s1/business-assistant/stock-preparation-interpret').send({ question: 'q' })
    expect(reply.body.data).toEqual({ available: true, intent: 'clarify' })
    expect(JSON.stringify(reply.body)).not.toContain(text)
  })

  it('disables stock interpretation with the enterprise switch and rejects scope overrides', async () => {
    const path = '/sheets/s1/business-assistant/stock-preparation-interpret'
    expect((await request(app).post(path).send({ question: 'q', tenantId: 'other' })).status).toBe(400)
    vi.stubEnv('BUSINESS_ASSISTANT_ENABLED', 'false')
    expect((await request(app).post(path).send({ question: 'q' })).status).toBe(403)
    expect(runShortcutCore).not.toHaveBeenCalled()
  })

  it.each(['false', 'TRUE', '1', ''])('does not call a model when the board capability is %s', async flag => {
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', flag)
    const reply = await request(app).post('/sheets/s1/business-assistant/stock-preparation-interpret').send({ question: 'q' })
    expect(reply.status).toBe(403)
    expect(reply.body.error.code).toBe('STOCK_PREP_BOARD_ASSISTANT_DISABLED')
    expect(runShortcutCore).not.toHaveBeenCalled()
    vi.mocked(runShortcutCore).mockResolvedValue({ kind: 'charged', result: { status: 'succeeded', text: 'view_count' } } as never)
    expect((await ask({ question: 'q' })).body.data).toEqual({ available: true, intent: 'view_count' })
    expect((await request(app).post('/sheets/s1/business-assistant/table-structure').send({ question: '创建采购跟进表' })).status).toBe(200)
    expect(runShortcutCore).toHaveBeenCalledOnce()
  })
})

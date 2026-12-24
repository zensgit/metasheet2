/** iPaaS S4-d — the HTTP side of the steps preview: who gets in, what is handed on, and no-store on every answer. */
import { request as httpRequest } from 'node:http'
import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { StepsPreviewError } from '../../src/integration/automation-steps-preview'
import { createAutomationRoutes } from '../../src/routes/automation'
import { usePinnedServer } from '../utils/pinned-server'

const resolveSheetCapabilities = vi.hoisted(() => vi.fn())
vi.mock('../../src/multitable/permission-service', async (importOriginal) => ({ ...await importOriginal<object>(), resolveSheetCapabilities }))
const readPickedRow = vi.hoisted(() => vi.fn())
vi.mock('../../src/integration/automation-picked-row', async (importOriginal) => ({ ...await importOriginal<object>(), readPickedRow }))
vi.mock('../../src/integration/db/connection-pool', () => {
  const client = { query: vi.fn(), getInternalPool: () => null }
  return { poolManager: { get: () => client } }
})

const PATH = '/api/multitable/sheets/sheet_a/automations/rule_a/steps-preview'
const previewSteps = vi.fn()
const pinned = usePinnedServer()
function serve(tenant: string | undefined, service: unknown = { previewSteps }) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'actor_1' } }, tenant === undefined ? {} : { authenticatedTenantId: tenant })
    next()
  })
  app.use('/api/multitable', createAutomationRoutes(service as never))
  pinned.setApp(app)
}
const post = (body: object = {}) => request(pinned.url()).post(PATH).set('x-tenant-id', 'forged').send(body)

beforeEach(() => {
  resolveSheetCapabilities.mockReset().mockResolvedValue({ capabilities: { canManageAutomation: true }, sheetLiveness: 'live' })
  previewSteps.mockReset().mockResolvedValue({ outcome: 'completed', reason: 'ok', steps: [], columns: ['a'], rows: [{ a: 1 }] })
  serve('tenant_1')
})

describe('POST steps-preview', () => {
  it('hands on the path, the verified tenant and the body, and answers no-store', async () => {
    const res = await post({ recordId: 'rec_1' })
    expect([res.status, res.headers['cache-control']]).toEqual([200, 'no-store'])
    expect(res.body).toEqual({ ok: true, preview: { outcome: 'completed', reason: 'ok', steps: [], columns: ['a'], rows: [{ a: 1 }] } })
    const [scope, body, options] = previewSteps.mock.calls[0]
    expect(scope).toEqual({ actorId: 'actor_1', tenantId: 'tenant_1', sheetId: 'sheet_a', ruleId: 'rule_a' })
    expect(body).toEqual({ recordId: 'rec_1' })
    expect(options.clientSignal).toBeInstanceOf(AbortSignal)
    // The row is read as this request's person, from the sheet in the path.
    readPickedRow.mockResolvedValue({ item: 'x' })
    expect(await options.readRow('rec_1', { item: 'fld_1' })).toEqual({ item: 'x' })
    const [req, asked] = readPickedRow.mock.calls[0]
    expect(req.user).toEqual({ id: 'actor_1' })
    expect(asked).toEqual({ sheetId: 'sheet_a', recordId: 'rec_1', columns: { item: 'fld_1' } })
  })

  it.each<[string, () => void, number]>([
    ['no automation right', () => resolveSheetCapabilities.mockResolvedValue({ capabilities: { canManageAutomation: false }, sheetLiveness: 'live' }), 403],
    ['a sheet in the bin', () => resolveSheetCapabilities.mockResolvedValue({ capabilities: { canManageAutomation: true }, sheetLiveness: 'deleted' }), 404],
    ['rights that cannot be read', () => resolveSheetCapabilities.mockRejectedValue(new Error('SENTINEL')), 503],
    ['a session without a tenant', () => serve(undefined), 403],
    ['no service yet', () => serve('tenant_1', null), 503],
  ])('%s never reaches the service', async (_name, arrange, status) => {
    arrange()
    const res = await post()
    expect([res.status, res.headers['cache-control']]).toEqual([status, 'no-store'])
    expect(JSON.stringify(res.body)).not.toContain('SENTINEL')
    expect(previewSteps).not.toHaveBeenCalled()
  })

  it('a page closed while the rights are being read never reaches the service', async () => {
    let release = () => {}
    let entered = () => {}
    const inside = new Promise<void>((resolve) => { entered = resolve })
    resolveSheetCapabilities.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ capabilities: { canManageAutomation: true }, sheetLiveness: 'live' })
      entered()
    }))
    const client = httpRequest(`${pinned.url()}${PATH}`, { method: 'POST' })
    const gone = new Promise((resolve) => { client.on('error', resolve) })
    client.end()
    await inside
    client.destroy(new Error('closed'))
    await gone
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(previewSteps).not.toHaveBeenCalled()
  })

  it.each([
    [new StepsPreviewError('DISABLED'), 404, 'STEPS_PREVIEW_DISABLED'],
    [new StepsPreviewError('INPUT'), 400, 'STEPS_PREVIEW_INPUT'],
    [new StepsPreviewError('DENIED'), 403, 'STEPS_PREVIEW_DENIED'],
    [new Error('SENTINEL host'), 503, 'STEPS_PREVIEW_UNAVAILABLE'],
  ])('a refusal is a fixed code: %s', async (error, status, code) => {
    previewSteps.mockRejectedValue(error)
    const res = await post()
    expect([res.status, res.body.error.code, res.headers['cache-control']]).toEqual([status, code, 'no-store'])
    expect(JSON.stringify(res.body)).not.toContain('SENTINEL')
  })
})

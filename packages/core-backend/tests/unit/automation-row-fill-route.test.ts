import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RowWriteBackError } from '../../src/integration/automation-row-writeback'
import { StepsPreviewError } from '../../src/integration/automation-steps-preview'
import { SyntheticPreviewError } from '../../src/integration/automation-synthetic-preview'
import { createAutomationRoutes } from '../../src/routes/automation'
import { usePinnedServer } from '../utils/pinned-server'

const resolveSheetCapabilities = vi.hoisted(() => vi.fn())
const readPickedRow = vi.hoisted(() => vi.fn())
const createRowFillService = vi.hoisted(() => vi.fn())
vi.mock('../../src/integration/automation-row-fill', async (original) => ({ ...await original<object>(), createRowFillService }))
vi.mock('../../src/multitable/permission-service', async (original) => ({ ...await original<object>(), resolveSheetCapabilities }))
vi.mock('../../src/integration/automation-picked-row', () => ({ readPickedRow }))
vi.mock('../../src/routes/univer-meta', () => ({ buildRecordPatchContext: vi.fn(), createManualRecordWriter: vi.fn() }))
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: { get: () => ({ query: vi.fn(), getInternalPool: () => null }) } }))

const flags = [
  'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED', 'AUTOMATION_STEP_OUTPUTS_ENABLED',
  'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED', 'INTEGRATION_AUTOMATION_ROW_FILL_ENABLED',
]
const pinned = usePinnedServer()
const sheet = '/api/multitable/sheets/sheet_a'
const path = `${sheet}/row-fills`
const picked = { recordId: 'rec_1' }
const offer = {
  ready: true, recordVersion: 3, digest: 'a'.repeat(64), row: [{ fieldId: 'fld_item', value: 'A' }],
  changes: [{ fieldId: 'fld_qty', current: null, value: 4 }],
}
const confirmation = { ...picked, recordVersion: offer.recordVersion, digest: offer.digest }
const list = () => request(pinned.url()).get(path).set('x-tenant-id', 'forged')
const fill = (body: object = picked) => request(pinned.url()).post(`${path}/rule_a`).set('x-tenant-id', 'forged').send(body)
const confirm = (body: object = confirmation) => request(pinned.url()).post(`${path}/rule_a/confirm`).set('x-tenant-id', 'forged').send(body)
const preview = () => request(pinned.url()).post(`${sheet}/automations/rule_a/steps-preview`).send({})
const listRowFills = vi.fn()
const runRowFill = vi.fn()
const previewSteps = vi.fn()
let actorId: string | undefined
let tenantId: string | undefined

beforeEach(() => {
  for (const key of flags) vi.stubEnv(key, 'true')
  actorId = 'editor_1'
  tenantId = 'tenant_1'
  resolveSheetCapabilities.mockReset().mockResolvedValue({ capabilities: { canEditRecord: true, canManageAutomation: false }, sheetLiveness: 'live' })
  readPickedRow.mockReset().mockResolvedValue({ item: 'A' })
  listRowFills.mockReset().mockResolvedValue([{ id: 'rule_a', name: '' }])
  runRowFill.mockReset().mockImplementation(async (_scope, body) => 'digest' in body
    ? { written: { recordVersion: 4 } }
    : { fill: offer })
  previewSteps.mockReset().mockResolvedValue({ outcome: 'completed', reason: 'ok', steps: [] })
  createRowFillService.mockReset().mockReturnValue({ listRowFills, runRowFill })
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { Object.assign(req, { user: { id: actorId }, authenticatedTenantId: tenantId }); next() })
  app.use('/api/multitable', createAutomationRoutes({ previewSteps } as never))
  pinned.setApp(app)
})
afterEach(() => { vi.unstubAllEnvs() })

function expectRefusal(res: request.Response, status: number, code: string) {
  expect([res.status, res.headers['cache-control']]).toEqual([status, 'no-store'])
  expect(res.body).toEqual({ ok: false, error: { code, message: expect.any(String) } })
  expect(JSON.stringify(res.body)).not.toContain('SENTINEL')
}

describe('row fills', () => {
  it('allows a sheet editor to list, read and confirm with the verified session, while the full preview stays closed', async () => {
    const results = [await list(), await fill(), await confirm()]
    for (const res of results) expect([res.status, res.headers['cache-control']]).toEqual([200, 'no-store'])
    expect(results.map((res) => res.body)).toEqual([
      { ok: true, rules: [{ id: 'rule_a', name: '' }] },
      { ok: true, fill: offer },
      { ok: true, written: { recordVersion: 4 } },
    ])
    const scope = { actorId: 'editor_1', tenantId: 'tenant_1', sheetId: 'sheet_a' }
    const options = expect.objectContaining({
      req: expect.objectContaining({ user: { id: 'editor_1' } }), clientSignal: expect.any(AbortSignal),
    })
    expect(createRowFillService).toHaveBeenCalledWith({ previewSteps }, expect.any(Function))
    expect(listRowFills).toHaveBeenCalledWith(scope, options)
    expect(runRowFill).toHaveBeenNthCalledWith(1, { ...scope, ruleId: 'rule_a' }, picked, options)
    expect(runRowFill).toHaveBeenNthCalledWith(2, { ...scope, ruleId: 'rule_a' }, confirmation, options)
    const { req, writeBack } = runRowFill.mock.calls[0][2]
    const columns = { item: 'fld_item' }
    expect(await writeBack.readRow(picked.recordId, columns)).toEqual({ item: 'A' })
    expect(readPickedRow).toHaveBeenCalledWith(req, { ...picked, sheetId: 'sheet_a', columns, fill: true }, expect.anything())
    expect((await preview()).status).toBe(403)
    expect(previewSteps).not.toHaveBeenCalled()
  })

  it.each<[string, () => void, number, string]>([
    ['no user', () => { actorId = undefined }, 403, 'DENIED'],
    ['no verified tenant', () => { tenantId = undefined }, 403, 'DENIED'],
    ['no edit right', () => resolveSheetCapabilities.mockResolvedValue({ capabilities: { canEditRecord: false, canManageAutomation: true }, sheetLiveness: 'live' }), 403, 'DENIED'],
    ['deleted sheet', () => resolveSheetCapabilities.mockResolvedValue({ capabilities: { canEditRecord: true }, sheetLiveness: 'deleted' }), 404, 'NOT_FOUND'],
    ['failed lookup', () => resolveSheetCapabilities.mockRejectedValue(new Error('SENTINEL')), 503, 'UNAVAILABLE'],
  ])('refuses all three routes before the service for %s', async (_name, arrange, status, code) => {
    arrange()
    for (const route of [list, fill, confirm]) expectRefusal(await route(), status, `ROW_FILL_${code}`)
    expect(createRowFillService).not.toHaveBeenCalled()
    expect(listRowFills).not.toHaveBeenCalled()
    expect(runRowFill).not.toHaveBeenCalled()
  })

  it('accepts only the picked id or the exact confirmation for its route', async () => {
    for (const body of [{}, { recordId: 1 }, { recordId: ' r' }, { recordId: 'r'.repeat(257) }, { ...picked, actorId: 'SENTINEL' }, confirmation]) {
      expectRefusal(await fill(body), 400, 'ROW_FILL_INPUT')
    }
    for (const body of [picked, { ...confirmation, digest: 'bad' }, { ...confirmation, recordVersion: 0 }, { ...confirmation, values: ['SENTINEL'] }]) {
      expectRefusal(await confirm(body), 400, 'ROW_WRITEBACK_INPUT')
    }
    expect(runRowFill).not.toHaveBeenCalled()
  })

  it.each<[Error, number, string]>([
    [new StepsPreviewError('DISABLED'), 404, 'DISABLED'],
    [new StepsPreviewError('DENIED'), 403, 'DENIED'],
    [new StepsPreviewError('NOT_FOUND'), 404, 'NOT_FOUND'],
    [new StepsPreviewError('NOT_PREVIEWABLE'), 404, 'NOT_FOUND'],
    [new StepsPreviewError('CANCELLED'), 409, 'CANCELLED'],
    [new StepsPreviewError('INACTIVE'), 503, 'UNAVAILABLE'],
    [new Error('SENTINEL'), 503, 'UNAVAILABLE'],
  ])('returns a fixed refusal for %s', async (error, status, code) => {
    runRowFill.mockRejectedValue(error)
    expectRefusal(await fill(), status, `ROW_FILL_${code}`)
    expectRefusal(await confirm(), status, `ROW_FILL_${code}`)
  })

  it('preserves write-back refusals on confirmation', async () => {
    runRowFill.mockRejectedValue(new RowWriteBackError('CHANGED'))
    expectRefusal(await confirm(), 409, 'ROW_WRITEBACK_CHANGED')
  })

  it('uses the same denial when the locked membership check refuses the list', async () => {
    listRowFills.mockRejectedValueOnce(new SyntheticPreviewError('DENIED'))
    expectRefusal(await list(), 403, 'ROW_FILL_DENIED')
  })

  it('shares one preview allowance per person and checks all four switches before charging it', async () => {
    for (const key of flags) {
      vi.stubEnv(key, 'TRUE')
      for (const route of [list, fill, confirm]) expectRefusal(await route(), 404, 'ROW_FILL_DISABLED')
      vi.stubEnv(key, 'true')
    }
    expect(resolveSheetCapabilities).not.toHaveBeenCalled()
    resolveSheetCapabilities.mockResolvedValue({ capabilities: { canEditRecord: true, canManageAutomation: true }, sheetLiveness: 'live' })
    for (let i = 0; i < 17; i++) expect((await preview()).status).toBe(200)
    for (const route of [list, fill, confirm]) expect((await route()).status).toBe(200)
    for (const route of [list, fill, confirm]) expectRefusal(await route(), 429, 'RATE_LIMITED')
    expect((await preview()).status).toBe(429)
    actorId = 'editor_2'
    expect((await fill()).status).toBe(200)
  })
})

/** iPaaS R-115 ② — writing a previewed row back: what is offered, what a confirmation may write, and what it refuses. */
import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest'
import { RecordFieldForbiddenError, RecordNotFoundError, RecordValidationError, VersionConflictError } from '../../src/multitable/record-write-service'
import { changesOf, digestOf, storedValue } from '../../src/integration/automation-row-writeback'
import { parseCallConnectionRequest } from '../../src/multitable/automation-call-connection'
import { FIELD_HUMAN_WRITE_LOCK_PROPERTY_KEY } from '../../src/multitable/human-write-lock'
import { createAutomationRoutes } from '../../src/routes/automation'
import { usePinnedServer } from '../utils/pinned-server'

const host = vi.hoisted(() => ({
  resolveSheetCapabilities: vi.fn(), buildRecordPatchContext: vi.fn(), patchRecords: vi.fn(), readPickedRow: vi.fn(), query: vi.fn(), ensureRecordWriteAllowed: vi.fn(),
}))
vi.mock('../../src/multitable/permission-service', async (importOriginal) => ({ ...await importOriginal<object>(), resolveSheetCapabilities: host.resolveSheetCapabilities, ensureRecordWriteAllowed: host.ensureRecordWriteAllowed }))
vi.mock('../../src/routes/univer-meta', () => ({ buildRecordPatchContext: host.buildRecordPatchContext, createManualRecordWriter: () => ({ patchRecords: host.patchRecords }) }))
vi.mock('../../src/integration/automation-picked-row', () => ({ readPickedRow: host.readPickedRow }))
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: { get: () => ({ query: host.query, getInternalPool: () => null }) } }))

const FLAG = 'INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED'
const PATH = '/api/multitable/sheets/sheet_a/automations/rule_a/steps-preview'
const previewSteps = vi.fn()
const pinned = usePinnedServer()
const result = (rows: object[] = [{ code: 'NEW', qty: 2 }], extra: object = {}) => ({
  outcome: 'completed', reason: 'ok', steps: [], columns: ['code', 'qty'], rows, writeBack: { fld_qty: 'qty', fld_code: 'code' }, rowFields: ['fld_item'], ...extra,
})
const post = (path: string, body: object) => request(pinned.url()).post(`${PATH}${path}`).send(body)
const offer = async () => (await post('', { recordId: 'rec_1' })).body.preview.writeBack
const confirm = async (change: object = {}) => {
  const { recordVersion, digest } = await offer()
  return post('/write-back', { recordId: 'rec_1', recordVersion, digest, ...change })
}
const open = { visible: true, readOnly: false }

beforeEach(() => {
  vi.stubEnv(FLAG, 'true')
  host.query.mockReset().mockResolvedValue({ rows: [{ version: 7 }] })
  host.ensureRecordWriteAllowed.mockReset().mockReturnValue(true)
  host.resolveSheetCapabilities.mockReset().mockResolvedValue({
    access: { userId: 'actor_1' }, capabilities: { canManageAutomation: true, canEditRecord: true }, sheetScope: undefined, sheetLiveness: 'live',
  })
  host.buildRecordPatchContext.mockReset().mockResolvedValue({
    fields: [{ id: 'fld_code', type: 'string', property: {} }, { id: 'fld_qty', type: 'number', property: {} }],
    fieldPermissions: { fld_code: open, fld_qty: open }, fieldById: new Map(), readableEchoFields: [], readableEchoFieldIds: new Set(), attachmentFields: [],
  })
  host.readPickedRow.mockReset().mockResolvedValue({ fld_item: 'A-1', fld_code: 'OLD', fld_qty: 1 })
  host.patchRecords.mockReset().mockResolvedValue({ updated: [{ recordId: 'rec_1', version: 8 }] })
  previewSteps.mockReset().mockImplementation(async () => result())
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { Object.assign(req, { user: { id: 'actor_1' }, authenticatedTenantId: 'tenant_1' }); next() })
  app.use('/api/multitable', createAutomationRoutes({ previewSteps } as never))
  pinned.setApp(app)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('the offer', () => {
  it('shows each field with its present and its new value, and writes nothing', async () => {
    expect(await offer()).toEqual({
      ready: true, recordVersion: 7, digest: expect.stringMatching(/^[0-9a-f]{64}$/), row: [{ fieldId: 'fld_item', value: 'A-1' }],
      changes: [{ fieldId: 'fld_code', column: 'code', value: 'NEW', current: 'OLD' }, { fieldId: 'fld_qty', column: 'qty', value: 2, current: 1 }],
    })
    expect(host.patchRecords).not.toHaveBeenCalled()
  })

  it('takes the version before anything is read', async () => {
    const order: string[] = []
    host.query.mockImplementation(async () => { order.push('version'); return { rows: [{ version: 7 }] } })
    previewSteps.mockImplementation(async () => { order.push('read'); return result() })
    await offer()
    expect(order.slice(0, 2)).toEqual(['version', 'read'])
  })

  it.each([['no row', []], ['two rows', [{ code: 'A', qty: 1 }, { code: 'B', qty: 2 }]]])('%s: nothing to confirm', async (_name, rows) => {
    previewSteps.mockResolvedValue(result(rows))
    expect(await offer()).toEqual({ ready: false, reason: 'not_one_row' })
  })

  it.each<[string, () => void]>([
    ['a sheet the person may not edit', () => host.resolveSheetCapabilities.mockResolvedValue({ access: { userId: 'actor_1' }, capabilities: { canManageAutomation: true, canEditRecord: false }, sheetLiveness: 'live' })],
    ['a field that is read-only for them', () => host.buildRecordPatchContext.mockResolvedValue({ fields: [], fieldPermissions: { fld_code: open, fld_qty: { visible: true, readOnly: true } } })],
    ['a column only the system writes', () => host.buildRecordPatchContext.mockResolvedValue({ fields: [{ id: 'fld_code', type: 'string', property: { [FIELD_HUMAN_WRITE_LOCK_PROPERTY_KEY]: 'plm_system' } }], fieldPermissions: { fld_code: open, fld_qty: open } })],
    ['a field they may not see', () => host.buildRecordPatchContext.mockResolvedValue({ fields: [], fieldPermissions: { fld_code: open } })],
    ['a row someone else made, where they may edit only their own', () => host.ensureRecordWriteAllowed.mockReturnValue(false)],
    ['a row someone else locked', () => host.query.mockResolvedValue({ rows: [{ version: 7, locked: true, locked_by: 'u_else', created_by: 'u_else' }] })],
    ['a present value they may not read', () => host.readPickedRow.mockResolvedValue(null)],
  ])('%s: not offered, and no value of the sheet is shown', async (_name, arrange) => {
    arrange()
    expect(await offer()).toEqual({ ready: false, reason: 'not_writable' })
  })

  it('a value the field would have to guess at is not offered, and the field is named', async () => {
    previewSteps.mockResolvedValue(result([{ code: 'NEW', qty: '0012.50' }]))
    expect(await offer()).toEqual({ ready: false, reason: 'wrong_kind', fieldIds: ['fld_qty'] })
  })

  it('a rule without write-back gets the plain preview', async () => {
    previewSteps.mockResolvedValue(result(undefined, { writeBack: undefined }))
    expect(await offer()).toBeUndefined()
  })
})

describe('the confirmation', () => {
  it.each(['true', 'false'])('reads again and writes as the creator at the offered version with row fill set to %s', async (value) => {
    vi.stubEnv('INTEGRATION_AUTOMATION_ROW_FILL_ENABLED', value)
    const res = await confirm()
    expect([res.status, res.headers['cache-control'], res.body]).toEqual([200, 'no-store', { ok: true, written: { recordVersion: 8 } }])
    expect(previewSteps).toHaveBeenCalledTimes(2)
    const [input] = host.patchRecords.mock.calls[0]
    expect(input).toMatchObject({ sheetId: 'sheet_a', actorId: 'actor_1' })
    expect([...input.changesByRecord]).toEqual([['rec_1', [
      { fieldId: 'fld_code', value: 'NEW', expectedVersion: 7 }, { fieldId: 'fld_qty', value: 2, expectedVersion: 7 },
    ]]])
  })

  it.each<[string, () => void]>([
    ['the source changed', () => previewSteps.mockResolvedValue(result([{ code: 'LATER', qty: 2 }]))],
    ['the rule writes elsewhere now', () => previewSteps.mockResolvedValue(result(undefined, { writeBack: { fld_code: 'qty', fld_qty: 'code' } }))],
    ['the second read did not finish', () => previewSteps.mockResolvedValue({ outcome: 'failed', reason: 'source_error', steps: [] })],
  ])('writes nothing when %s', async (_name, arrange) => {
    const { recordVersion, digest } = await offer()
    arrange()
    const res = await post('/write-back', { recordId: 'rec_1', recordVersion, digest })
    expect([res.status, res.body.error.code]).toEqual([409, 'ROW_WRITEBACK_CHANGED'])
    expect(host.patchRecords).not.toHaveBeenCalled()
  })

  it.each([['another version', { recordVersion: 8 }], ['another row', { recordId: 'rec_2' }], ['a made-up digest', { digest: 'a'.repeat(64) }]])('the digest covers %s', async (_name, change) => {
    expect((await confirm(change)).body.error.code).toBe('ROW_WRITEBACK_CHANGED')
    expect(host.patchRecords).not.toHaveBeenCalled()
  })

  it('a right lost since the preview writes nothing', async () => {
    const { recordVersion, digest } = await offer()
    host.resolveSheetCapabilities.mockResolvedValue({ access: { userId: 'actor_1' }, capabilities: { canManageAutomation: true, canEditRecord: false }, sheetLiveness: 'live' })
    const res = await post('/write-back', { recordId: 'rec_1', recordVersion, digest })
    expect([res.status, res.body.error.code]).toEqual([403, 'ROW_WRITEBACK_FORBIDDEN'])
    expect(host.patchRecords).not.toHaveBeenCalled()
  })

  it.each<[Error, number, string]>([
    [new VersionConflictError('rec_1', 9), 409, 'CHANGED'],
    [new RecordNotFoundError('SENTINEL'), 409, 'CHANGED'],
    [new RecordFieldForbiddenError('SENTINEL', 'fld_code'), 403, 'FORBIDDEN'],
    [new RecordValidationError('Invalid select option for fld_code: SENTINEL'), 422, 'REFUSED'],
    [new Error('SENTINEL'), 503, 'UNAVAILABLE'],
  ])('a refused write is a fixed code without the value: %s', async (error, status, code) => {
    host.patchRecords.mockRejectedValue(error)
    const res = await confirm()
    expect([res.status, res.body.error.code]).toEqual([status, `ROW_WRITEBACK_${code}`])
    expect(JSON.stringify(res.body)).not.toContain('SENTINEL')
  })

  it.each([
    ['an extra key', { values: { fld_code: 'X' } }], ['a version as text', { recordVersion: '7' }], ['a short digest', { digest: 'ab' }], ['a padded id', { recordId: ' rec_1' }],
  ])('%s is refused before anything is read', async (_name, change) => {
    const { recordVersion, digest } = await offer()
    previewSteps.mockClear()
    const res = await post('/write-back', { recordId: 'rec_1', recordVersion, digest, ...change })
    expect([res.status, res.body.error.code]).toEqual([400, 'ROW_WRITEBACK_INPUT'])
    expect(previewSteps).not.toHaveBeenCalled()
  })

  it.each(['', 'TRUE', '1', ' true'])('with the switch at %j nothing is read or written', async (value) => {
    const { recordVersion, digest } = await offer()
    previewSteps.mockClear()
    vi.stubEnv(FLAG, value)
    const res = await post('/write-back', { recordId: 'rec_1', recordVersion, digest })
    expect([res.status, res.body.error.code]).toEqual([404, 'ROW_WRITEBACK_DISABLED'])
    expect(previewSteps).not.toHaveBeenCalled()
  })
})

describe('the parts', () => {
  it.each<[string, unknown, unknown]>([
    ['number', 12.5, 12.5], ['number', '12.5', undefined], ['currency', '0012.50', undefined], ['currency', 12.5, 12.5],
    ['boolean', false, false], ['boolean', 'false', undefined], ['boolean', 0, undefined],
    ['string', 7, '7'], ['string', true, undefined], ['email', 'not an address', undefined], ['number', null, null], ['boolean', null, null],
    // A day as the grid keeps it, whatever clock time or spelling came with it.
    ['date', '2026-12-23', '2026-12-23'], ['date', '2026/12/3', '2026-12-03'], ['date', '2026-12-23 23:30:05', '2026-12-23'],
    ['date', '2026-12-23T16:00:00.000Z', '2026-12-24'], ['date', 'soon', undefined], ['date', '2026-02-30', undefined], ['date', 20261223, undefined],
    ['date', '2026-12-25 16：30：05+00', '2026-12-26'], ['date', '2026-12-25T15:59:59.999999Z', '2026-12-25'], ['date', '9999-12-31T23:59:59.999Z', undefined],
    ['date', '', null], ['date', ' ', null], ['date', null, null], ['date', '\u000B', undefined],
    // One of the field's own choices; the empty choice is the empty text.
    ['select', 'A', 'A'], ['select', 1, '1'], ['select', 'B', undefined], ['select', 'A ', undefined], ['select', '', ''], ['select', null, ''],
  ])('%s takes %j as %j', (type, value, stored) => {
    expect(storedValue({ id: 'f', type, property: { options: [{ value: 'A' }, { value: 1 }] } }, value as never)).toBe(stored)
  })

  it('the digest does not depend on the order the rule lists its fields in', () => {
    const at = { ruleId: 'r', recordId: 'x', recordVersion: 1 }
    const reversed = result(undefined, { writeBack: { fld_code: 'code', fld_qty: 'qty' } })
    expect(digestOf(at, changesOf(result() as never))).toBe(digestOf(at, changesOf(reversed as never)))
    expect(digestOf(at, [{ fieldId: 'a', value: 1 }])).not.toBe(digestOf(at, [{ fieldId: 'a', value: '1' }]))
  })

  const parse = (writeBack: unknown) => parseCallConnectionRequest({ operation: { kind: 'read_source_config', configId: 'cfg' }, rowInput: { columns: { item: 'fld_item' }, writeBack } }, 'c')
  it('the rule keeps field to column', () => {
    expect(parse({ fld_a: 'code' })).toMatchObject({ request: { rowInput: { columns: { item: 'fld_item' }, writeBack: { fld_a: 'code' } } } })
    expect(parse(undefined)).toMatchObject({ request: { rowInput: { columns: { item: 'fld_item' } } } })
  })
  it.each([[{}], [[]], ['x'], [{ fld_a: 'no spaces' }], [{ fld_a: 3 }], [{ ' f': 'code' }], [Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, 'code']))]])('refuses %j', (value) => {
    expect(parse(value)).toHaveProperty('error')
  })
})

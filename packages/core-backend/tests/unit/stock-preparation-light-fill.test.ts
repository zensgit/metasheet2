import type { Request, Response } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QueryFn, RecordPatchInput, RecordWriteService } from '../../src/multitable/record-write-service'
import type { HandoffConfig } from '../../src/multitable/stock-preparation-row-handoff'
import { projectLightFillProgress } from '../../src/multitable/stock-preparation-light-fill'
import { stockPreparationRowHandoffsRouter } from '../../src/routes/stock-preparation-row-handoffs'
import type { RecordPatchRouteContext } from '../../src/routes/univer-meta'

// Exercise the registered POST and both access checks without a listener, deployment config or DB.
const ports = vi.hoisted(() => ({
  query: vi.fn<Parameters<QueryFn>, ReturnType<QueryFn>>(),
  auth: vi.fn(),
  denied: vi.fn(),
  grants: vi.fn(),
}))
vi.mock('../../src/integration/db/connection-pool', () => ({
  poolManager: {
    get: () => ({
      query: ports.query,
      transaction: (work: (tx: { query: QueryFn }) => Promise<unknown>) => work({ query: ports.query }),
    }),
  },
}))
vi.mock('../../src/multitable/permission-service', async (original) => ({
  ...(await original<typeof import('../../src/multitable/permission-service')>()),
  resolveSheetReadableCapabilities: ports.auth,
  loadDeniedRecordIds: ports.denied,
  loadRecordPermissionScopeMap: ports.grants,
}))
vi.mock('../../src/multitable/provisioning', () => ({
  DEFAULT_OBJECT_VIEW_LOGICAL_ID: 'default',
  getObjectViewId: () => 'view',
  getObjectFieldId: (project: string, object: string, key: string) => project + '/' + object + '/' + key,
}))
vi.mock('../../src/services/task-notification-dingtalk', () => ({}))
vi.mock('../../src/services/ApprovalProductService', () => ({}))
vi.mock('../../src/multitable/automation-approval-bridge-service', () => ({}))
vi.mock('../../src/multitable/automation-executor', () => ({}))
vi.mock('../../src/db/pg', () => ({}))
vi.mock('../../src/rbac/service', () => ({}))
vi.mock('../../src/multitable/recovery-authorization-stability', () => ({}))
vi.mock('../../src/services/approval-instance-readability', () => ({}))

const object = 'plm_stock_preparation_sandbox_p_' + 'a'.repeat(24)
const col = (key: string) => 'project/' + object + '/' + key
const unavailable = { status: 200, body: { ok: true, data: { available: false } } }
type RecordFixture = {
  id: string
  version: number
  created_by: string
  data: Record<string, unknown>
  locked?: boolean
  locked_by?: string
}

function fixture() {
  vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
  const auth = {
    access: {
      userId: 'operator', permissions: ['stock-prep:read', 'stock-prep:operate'],
      isAdminRole: false, authenticatedTenantId: 'tenant',
    },
    capabilities: { canRead: true, canEditRecord: true },
    sheetLiveness: 'live',
    sheetScope: { hasAssignments: true, canWriteOwn: true, canWrite: true },
  }
  const config: HandoffConfig = {
    configured: true, tenantId: 'tenant',
    steps: [
      { key: 'prep_entry', handlerUserIds: ['initiator'], editableFieldKeys: ['ignored'] },
      { key: 'process', handlerUserIds: ['operator', 'partner'], editableFieldKeys: ['notes', 'leadTimeDays'] },
      { key: 'planning', handlerUserIds: ['planner'], editableFieldKeys: ['demandDate', 'procurementDone'] },
    ],
  }
  const fields: RecordPatchRouteContext['fields'] = [
    { id: col('notes'), name: 'Private name', type: 'string' },
    { id: col('leadTimeDays'), name: 'Days', type: 'number' },
    { id: col('demandDate'), name: 'Date', type: 'date' },
    { id: col('procurementDone'), name: 'Check', type: 'boolean' },
  ]
  const ctx: RecordPatchRouteContext = {
    fields, readableEchoFields: [...fields], readableEchoFieldIds: new Set(fields.map((f) => f.id)),
    fieldById: new Map(fields.map((f) => [f.id, { type: f.type, readOnly: false, hidden: false }])),
    fieldPermissions: Object.fromEntries(fields.map((f, index) => [f.id, { visible: true, readOnly: index >= 2 }])),
    attachmentFields: [],
  }
  const rows: RecordFixture[] = [
    { id: 'first', version: 5, created_by: 'operator', data: {
      [col('notes')]: 'Confidential input', [col('leadTimeDays')]: 0,
      [col('demandDate')]: '2026-02-29', [col('procurementDone')]: true,
    } },
    { id: 'second', version: 4, created_by: 'other', data: {
      [col('notes')]: '  ', [col('leadTimeDays')]: 2,
      [col('demandDate')]: '2028-02-29', [col('procurementDone')]: false,
    } },
  ]
  const state = {
    host: true, member: true, target: { object_id: object, sheet_id: 'sheet', project_no: 'order', status: 'active', tenant_id: 'tenant' },
    denied: new Set<string>(), grants: new Map<string, { accessLevel: string }>(), failDeny: false,
  }
  ports.auth.mockResolvedValue(auth)
  ports.grants.mockResolvedValue(state.grants)
  ports.denied.mockResolvedValue(state.denied)
  ports.query.mockImplementation(async (sql, params) => {
    if (sql.startsWith('SET TRANSACTION')) return { rows: [] }
    if (sql.includes('FROM plugin_multitable_object_registry')) return {
      rows: state.host ? [{ object_id: object, project_id: 'project', plugin_name: 'plugin-integration-core' }] : [],
    }
    if (sql.includes('FROM integration_stock_prep_project_target')) return { rows: [state.target] }
    if (sql.includes('FROM user_orgs')) return { rows: state.member ? [{}] : [] }
    if (sql.includes('row_level_read_permissions_enabled')) {
      if (state.failDeny) throw new Error('Simulated unavailable read policy')
      return { rows: [{ enabled: true }] }
    }
    if (sql.includes('FROM meta_records r')) {
      const selected = params![1] as string[]
      return { rows: selected.flatMap((id) => rows.filter((row) => row.id === id)) }
    }
    throw new Error('Unexpected query')
  })
  const context = vi.fn(async (): Promise<RecordPatchRouteContext | null> => ctx)
  const writer = vi.fn<[], RecordWriteService>(() => { throw new Error('Unexpected write') })
  const notify = vi.fn<[], Promise<void>>(async () => { throw new Error('Unexpected notification') })
  const set = vi.fn()
  const router = stockPreparationRowHandoffsRouter({ context, withhold: async () => undefined, writer, notify, config: () => config, writeError: () => null })
  function call(method: 'GET' | 'POST', url: string, body?: unknown) {
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = { method, url, body } as Request
      const res = {
        locals: {}, statusCode: 200, set,
        status(code: number) { this.statusCode = code; return this },
        json(result: unknown) { resolve({ status: this.statusCode, body: result }) },
      }
      router(req, res as unknown as Response, (error) => reject(error ?? new Error('Unmatched progress route')))
    })
  }
  const request = (body: unknown = { recordIds: ['first', 'second'] }) =>
    call('POST', '/sheets/sheet/stock-prep-fill-progress', body)
  return { state, auth, ctx, config, rows, context, writer, notify, set, request, call }
}

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

describe('light fill projection', () => {
  it.each([
    ['string', ['value'], [null, undefined, ' ', '\t', false, 0]],
    ['longText', ['  note  '], ['\n', {}, []]],
    ['boolean', [false, true], [0, 'false', null]],
    ['number', [0, 2.5, -3], [' ', '2kg', true, null, NaN, Infinity, -Infinity]],
    ['date', ['2028-02-29', '2026-12-18T16:00:00Z'], ['2026-02-29', '2026-13-01', ' ', null, 'invalid']],
    ['select', ['valid'], ['retired', '', null, ['valid']]],
  ] as const)('treats only valid %s cell values as present', (type, valid, invalid) => {
    const values = [...valid, ...invalid]
    const rows = values.map((value, index) => ({ id: String(index), version: 1, data: { field: value } }))
    const fields = [{ id: 'field', type, leadTimeDays: false, options: new Set(['valid']) }]
    const data = projectLightFillProgress('sheet', [{ stepKey: 'process', mine: true, fields }], rows, 'Asia/Shanghai')
    expect(data.roles?.[0].pendingIds).toEqual(rows.slice(valid.length).map(({ id }) => id))
  })

  it('reads only a bounded selection in one read-only snapshot and exposes no values or people', async () => {
    const { request, writer, notify, set } = fixture()
    const response = await request({ recordIds: [' second ', 'first', 'second', 'missing'] })
    expect(response).toEqual({ status: 200, body: { ok: true, data: {
      available: true, sheetId: 'sheet', rows: [{ id: 'second', version: 4 }, { id: 'first', version: 5 }],
      roles: [
        { stepKey: 'process', mine: true, fieldIds: [col('notes'), col('leadTimeDays')], pendingIds: ['second'] },
        { stepKey: 'planning', mine: false, fieldIds: [col('demandDate'), col('procurementDone')], pendingIds: ['first'] },
      ],
    } } })
    expect(ports.auth).toHaveBeenCalledTimes(2)
    expect(set).toHaveBeenCalledWith('Cache-Control', 'private, no-store')
    expect(ports.denied).toHaveBeenCalledWith(ports.query, 'sheet', 'operator', ['second', 'first', 'missing'])
    const queries = ports.query.mock.calls.map(([sql]) => sql.trim())
    expect(queries.filter((sql) => !sql.startsWith('SELECT'))).toEqual(['SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY'])
    expect(queries.join(' ')).not.toMatch(/FOR UPDATE|INSERT INTO|DELETE FROM|pg_advisory/i)
    const [sql, params] = ports.query.mock.calls.find(([query]) => query.includes('FROM meta_records r'))!
    expect(params).toEqual(['sheet', ['second', 'first', 'missing'], col('projectNo'), 'order', col('active'),
      [col('notes'), col('leadTimeDays'), col('demandDate'), col('procurementDone')]])
    expect(sql).toContain('r.sheet_id=$1 AND r.id=ANY($2::text[])')
    expect(sql).toContain("r.data -> $3::text = to_jsonb($4::text) AND r.data -> $5::text = 'true'::jsonb")
    expect(sql).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM multitable_record_approval_submissions a\s*WHERE a.sheet_id=r.sheet_id AND a.record_id=r.id AND a.status IN \('creating','pending','approved'\)/)
    expect(sql).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM stock_prep_row_handoff_items i\s*WHERE i.sheet_id=r.sheet_id AND i.record_id=r.id AND i.status <> 'withdrawn' AND i.project_sealed_at IS NULL\)/)
    expect(writer).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it('admits a read-only initiator with stock-prep operate and no assigned columns', async () => {
    const { auth, ctx, request } = fixture()
    auth.access.userId = 'initiator'
    auth.capabilities.canEditRecord = false
    for (const permission of Object.values(ctx.fieldPermissions)) permission.readOnly = true
    expect(await request()).toMatchObject({ body: { data: { available: true, roles: [{ mine: false }, { mine: false }] } } })
  })

  it('requires every field of every assigned role, including an allowed single choice', async () => {
    const { rows, config, ctx, request } = fixture()
    config.steps[2].handlerUserIds.push('operator')
    for (const permission of Object.values(ctx.fieldPermissions)) permission.readOnly = false
    ctx.fields[0].type = 'select'
    ctx.fieldById.set(col('notes'), { type: 'select', readOnly: false, hidden: false, options: ['valid'] })
    rows[0].data[col('notes')] = 'valid'
    rows[1].data[col('notes')] = 'retired'
    rows[0].data[col('leadTimeDays')] = -1
    expect(await request()).toMatchObject({ body: { data: { roles: [
      { mine: true, pendingIds: ['first', 'second'] }, { mine: true, pendingIds: ['first'] },
    ] } } })
  })
})

describe('single choice in light fill and sequential handoffs', () => {
  const key = 'stockPreparationStatus'
  const id = col(key)
  function selection() {
    const { config, ctx, rows, request, call, writer, notify } = fixture()
    config.steps.splice(2)
    config.steps[1].editableFieldKeys = [key]
    const field = { id, name: 'Status', type: 'select' as const }
    const guard = { type: field.type, readOnly: false, hidden: false, options: ['ready', 'waiting'] }
    ctx.fields.push(field)
    ctx.readableEchoFields.push(field)
    ctx.readableEchoFieldIds.add(id)
    ctx.fieldPermissions[id] = { visible: true, readOnly: false }
    ctx.fieldById.set(id, guard)
    rows[0].data[id] = 'retired'
    rows[1].data[id] = 'ready'

    const batchId = '12345678-1234-4000-8000-123456789012'
    const path = '/sheets/sheet/stock-prep-handoffs/' + batchId
    const query = ports.query.getMockImplementation()!
    ports.query.mockImplementation(async (sql, params) => {
      if (sql.includes('SAVEPOINT record_link_row_auth_perms') || sql.includes('FROM record_permissions')) return { rows: [] }
      if (sql.includes('FROM meta_fields')) return { rows: ctx.fields.filter(f => (params![1] as string[]).includes(f.id)) }
      if (sql.includes('FROM meta_records r')) return query(sql, params)
      if (sql.includes('FROM meta_sheets')) return { rows: [{ deleted_at: null }] }
      if (sql.includes('FROM stock_prep_row_handoffs')) return { rows: [{
        id: batchId, creator: 'initiator', steps: config.steps, step_index: 1, status: 'open', version: 1,
      }] }
      if (sql.includes('FROM stock_prep_row_handoff_items')) return { rows: [
        { record_id: 'first', status: 'active', version: 1, outcomes: {} },
        { record_id: 'second', status: 'active', version: 1, outcomes: { process: { status: 'saved' } } },
      ] }
      if (/stock_prep_row_handoff_(events|notices|flows)|pg_advisory_xact_lock|set_config|^UPDATE stock_prep_row_handoff/.test(sql))
        return { rows: [] }
      return query(sql, params)
    })
    const patchRecords = vi.fn(async (input: RecordPatchInput) => input.preWriteGuard!(ports.query))
    writer.mockReturnValue({ patchRecords } as unknown as RecordWriteService)
    notify.mockResolvedValue(undefined)
    const detail = () => call('GET', path)
    const save = (value: string, fieldId = id) => call('POST', path + '/rows/first', {
      operationId: '23456789-1234-4000-8000-123456789012', action: 'save', expectedVersion: 1,
      recordVersion: 5, data: { [fieldId]: value },
    })
    const correct = (recordVersion: number) => call('POST', path + '/rows/second', {
      operationId: '34567891-1234-4000-8000-123456789012', action: 'correct', expectedVersion: 1,
      targetStepKey: 'process', reason: '复核', recordVersion, data: { [id]: 'waiting' },
    })
    return { ctx, config, guard, request, detail, save, correct, patchRecords, call, path }
  }

  it('offers the same configured choice for fill, handling and correction without promoting retired values', async () => {
    const { request, detail } = selection()
    expect(await request()).toMatchObject({ body: { data: { roles: [{ fieldIds: [id], pendingIds: ['first'] }] } } })
    const field = { id, type: 'select', options: ['ready', 'waiting'] }
    expect(await detail()).toMatchObject({ status: 200, body: { data: { rows: [
      { editableFields: [{ ...field, value: 'retired' }] },
      { correctableSteps: [{ stepKey: 'process', editableFields: [{ ...field, value: 'ready' }] }] },
    ] } } })
  })

  it.each(['ready', ''])('passes a valid choice or explicit clear through the writer and its transaction guard (%#)', async value => {
    const { save, patchRecords } = selection()
    expect((await save(value)).status).toBe(200)
    expect(patchRecords.mock.calls[0][0].changesByRecord.get('first')).toEqual([{ fieldId: id, value, expectedVersion: 5 }])
  })

  it('corrects the selected value only on the reviewed material version', async () => {
    const { correct, patchRecords } = selection()
    expect(await correct(3)).toMatchObject({ status: 409, body: { error: { code: 'STOCK_PREP_HANDOFF_MATERIAL_CHANGED' } } })
    expect((await correct(4)).status).toBe(200)
    expect(patchRecords.mock.calls[1][0].changesByRecord.get('second')).toEqual([
      { fieldId: id, value: 'waiting', expectedVersion: 4 },
    ])
  })

  it('refuses a submitted retired option without echoing it', async () => {
    const { save, patchRecords } = selection()
    const reply = await save('retired')
    expect(reply).toMatchObject({ status: 422, body: { error: { code: 'VALIDATION_ERROR' } } })
    expect(JSON.stringify(reply.body)).not.toContain('retired')
    expect(patchRecords).not.toHaveBeenCalled()
  })

  it('rechecks options if the choice is retired before the transaction guard', async () => {
    const { save, patchRecords, guard } = selection()
    patchRecords.mockImplementationOnce(async input => {
      guard.options = ['waiting']
      await input.preWriteGuard!(ports.query)
    })
    expect((await save('ready')).status).toBe(422)
  })

  it.each(['save', 'correct'])('locks all changed fields in order before the material for %s', async action => {
    const { call, config, path } = selection()
    config.steps[1].editableFieldKeys!.push('notes')
    const save = action === 'save'
    const response = await call('POST', path + '/rows/' + (save ? 'first' : 'second'), {
      operationId: '12345678-1234-4000-8000-123456789099', action, expectedVersion: 1,
      ...(save ? { recordVersion: 5 } : { recordVersion: 4, targetStepKey: 'process', reason: '复核' }),
      data: { [id]: 'waiting', [col('notes')]: 'Checked' },
    })
    expect(response.status).toBe(200)
    const calls = ports.query.mock.calls
    const fields = calls.findIndex(([sql]) => /FROM meta_fields .*ORDER BY id FOR SHARE/.test(sql))
    const record = calls.findIndex(([sql]) => sql.includes('FOR UPDATE OF r'))
    expect(fields).toBeGreaterThanOrEqual(0)
    expect(fields).toBeLessThan(record)
    expect(calls[fields][1]).toEqual(['sheet', [id, col('notes')]])
  })

  it.each(['no options', 'read-only', 'system', 'hidden', 'no permission', 'masked'])('omits %s choices but keeps other fields usable', async scenario => {
    const { config, ctx, guard, detail, save } = selection()
    config.steps[1].editableFieldKeys!.push('notes', 'demandDate')
    ctx.fields[2].type = ctx.fieldById.get(col('demandDate'))!.type = 'multiSelect'
    ctx.fieldPermissions[col('demandDate')].readOnly = false
    if (scenario === 'no options') guard.options = []
    if (scenario === 'read-only') ctx.fieldPermissions[id].readOnly = true
    if (scenario === 'system') guard.readOnly = true
    if (scenario === 'hidden') guard.hidden = true
    if (scenario === 'no permission') delete ctx.fieldPermissions[id]
    if (scenario === 'masked') ctx.readableEchoFieldIds.delete(id)
    const notes = [{ id: col('notes') }]
    expect(await detail()).toMatchObject({ status: 200, body: { data: { rows: [
      { editableFields: notes }, { correctableSteps: [{ editableFields: notes }] },
    ] } } })
    expect((await save('ready')).status).toBe(403)
    expect((await save('new note', col('notes'))).status).toBe(200)
  })
})

describe('light fill isolation', () => {
  it.each([{}, { recordIds: [] }, { recordIds: [' '] }, { recordIds: ['a\0b'] }, { recordIds: [2] },
    { recordIds: ['a'.repeat(256)] }, { recordIds: Array(201).fill('first') }, { recordIds: ['first'], tenantId: 'tenant' },
  ])('rejects malformed or unbounded requests before reading fields (%#)', async (body) => {
    const { request, context } = fixture()
    expect(await request(body)).toMatchObject({ status: 400, body: { ok: false, error: { code: 'VALIDATION_ERROR' } } })
    expect(context).not.toHaveBeenCalled()
  })

  it('accepts a 200-id page and omits missing, invisible and unrequested rows from every role', async () => {
    const { request, state } = fixture()
    state.denied.add('first')
    const response = await request({ recordIds: ['first', 'second', ...Array.from({ length: 198 }, (_, i) => String(i))] })
    expect(response).toMatchObject({ body: { data: { rows: [{ id: 'second', version: 4 }],
      roles: [{ pendingIds: ['second'] }, { pendingIds: [] }] } } })
    expect(JSON.stringify(response)).not.toContain('first')
    expect(await request({ recordIds: ['missing', 'first'] })).toEqual(unavailable)
  })

  it('excludes write-own denials and locks for a filler and respects explicit record grants', async () => {
    const { auth, rows, state, request } = fixture()
    auth.sheetScope.canWrite = false
    expect(await request()).toMatchObject({ body: { data: { rows: [{ id: 'first' }], roles: [{ pendingIds: [] }, { pendingIds: ['first'] }] } } })
    state.grants.set('second', { accessLevel: 'write' })
    rows[1].locked = true
    rows[1].locked_by = 'other'
    expect(await request({ recordIds: ['second'] })).toEqual(unavailable)
    rows[1].locked_by = 'operator'
    expect(await request({ recordIds: ['second'] })).toMatchObject({ body: { data: { rows: [{ id: 'second' }] } } })
  })

  it('hides the summary rather than dropping an eligible row with no usable version', async () => {
    const { rows, request } = fixture()
    rows[1].version = -1
    expect(await request()).toEqual(unavailable)
  })

  it('does not query cells if the whole page is denied', async () => {
    const { request, state } = fixture()
    state.denied.add('first').add('second')
    expect(await request()).toEqual(unavailable)
    expect(ports.query.mock.calls.some(([sql]) => sql.includes('FROM meta_records'))).toBe(false)
  })

  it.each(['disabled', 'unregistered', 'archived', 'object mismatch', 'other tenant config', 'unconfigured',
    'only entry', 'entry approval', 'completion cc', 'read only', 'no read', 'unassigned admin', 'not a participant',
  ])('does not read field metadata for %s', async (scenario) => {
    const { state, auth, config, request, context } = fixture()
    switch (scenario) {
      case 'disabled': vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'false'); break
      case 'unregistered': state.host = false; break
      case 'archived': state.target.status = 'archived'; break
      case 'object mismatch': state.target.object_id = 'other'; break
      case 'other tenant config': config.tenantId = 'other'; break
      case 'unconfigured': config.configured = false; break
      case 'only entry': config.steps.splice(1); break
      case 'entry approval': config.entryFlow = { templateId: 'approval', releaseOn: 'human_approved', nodeKey: 'review' }; break
      case 'completion cc': config.completionCc = { templateId: 'copy' }; break
      case 'read only': auth.access.permissions = ['stock-prep:read']; break
      case 'no read': auth.access.permissions = ['stock-prep:operate']; break
      case 'unassigned admin': auth.access.isAdminRole = true; auth.access.userId = 'admin'; break
      case 'not a participant': auth.access.userId = 'unknown'; break
    }
    expect(await request()).toEqual(unavailable)
    expect(context).not.toHaveBeenCalled()
  })

  it.each(['fieldless role', 'partial role', 'duplicate assignment', 'duplicate step', 'duplicate field', 'no fields', 'hidden', 'masked', 'system',
    'my field read-only', 'my sheet read-only', 'formula', 'rich text', 'unconfigured select',
  ])('does not read records with ambiguous or inaccessible fields (%s)', async (scenario) => {
    const { auth, config, ctx, request, context } = fixture()
    const field = ctx.fields[2]
    const guard = ctx.fieldById.get(field.id)!
    switch (scenario) {
      case 'fieldless role': delete config.steps[2].editableFieldKeys; break
      case 'partial role': config.steps[1].editableFieldKeys!.push('missing'); break
      case 'duplicate assignment': config.steps[2].editableFieldKeys!.push('notes'); break
      case 'duplicate step': config.steps[2].key = config.steps[1].key; break
      case 'duplicate field': ctx.readableEchoFields.push(field); break
      case 'no fields': context.mockResolvedValue(null); break
      case 'hidden': ctx.fieldPermissions[field.id].visible = false; break
      case 'masked': ctx.readableEchoFieldIds.delete(field.id); break
      case 'system': guard.readOnly = true; break
      case 'my field read-only': ctx.fieldPermissions[col('notes')].readOnly = true; break
      case 'my sheet read-only': auth.capabilities.canEditRecord = false; break
      case 'formula': field.type = guard.type = 'formula'; break
      case 'rich text': field.type = guard.type = 'longText'; field.property = { rich: true }; break
      case 'unconfigured select': field.type = guard.type = 'select'; break
    }
    expect(await request()).toEqual(unavailable)
    expect(ports.denied).not.toHaveBeenCalled()
    expect(ports.query.mock.calls.some(([sql]) => sql.includes('FROM meta_records'))).toBe(false)
  })

  it.each([['anonymous', 401], ['no sheet read', 403], ['dead sheet', 404], ['wrong tenant', 403], ['nonmember', 403]] as const)(
    'applies the existing sheet and membership guards to %s', async (scenario, status) => {
      const { auth, state, request, context } = fixture()
      if (scenario === 'anonymous') auth.access.userId = ''
      if (scenario === 'no sheet read') auth.capabilities.canRead = false
      if (scenario === 'dead sheet') auth.sheetLiveness = 'deleted'
      if (scenario === 'wrong tenant') auth.access.authenticatedTenantId = 'other'
      if (scenario === 'nonmember') state.member = false
      expect(await request()).toMatchObject({ status, body: { ok: false } })
      expect(context).not.toHaveBeenCalled()
    },
  )

  it('rechecks the actor and current permissions in the snapshot', async () => {
    const { auth, request, context } = fixture()
    ports.auth.mockResolvedValueOnce(auth).mockResolvedValueOnce({ ...auth, access: { ...auth.access, userId: 'partner' } })
    expect(await request()).toEqual(unavailable)
    ports.auth.mockResolvedValueOnce(auth).mockResolvedValueOnce({ ...auth, access: { ...auth.access, permissions: [] } })
    expect(await request()).toEqual(unavailable)
    expect(context).not.toHaveBeenCalled()
  })

  it('does not read records if the row read policy is unavailable', async () => {
    const { request, state } = fixture()
    state.failDeny = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await request()).toEqual({ status: 500, body: { ok: false, error: { code: 'INTERNAL_ERROR', message: '暂时无法处理备料交接' } } })
      expect(ports.query.mock.calls.some(([sql]) => sql.includes('FROM meta_records'))).toBe(false)
      expect(log.mock.calls).toEqual([['[stock-prep-row-handoff]', 'Error']])
    } finally { log.mockRestore() }
  })
})

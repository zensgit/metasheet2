import type { Request, Response } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QueryFn } from '../../src/multitable/record-write-service'
import { createStockPreparationExportDates, stockPreparationRowHandoffsRouter } from '../../src/routes/stock-preparation-row-handoffs'
import type { RecordPatchRouteContext } from '../../src/routes/univer-meta'

// AOI-17: the row handoff routes that project stored values of managed columns (the detail's row label, the effective
// demand dates, the approval flow context) pass the column set through the injected `withhold` dependency, which under
// ATTENDANCE_SESSION_ORG_ENFORCE_V1 removes the fields whose values come from an attendance mirror the session's
// organization may not read (switch off: a no-op). Driven through the registered routes, without a listener or a DB.
const ports = vi.hoisted(() => ({
  query: vi.fn<Parameters<QueryFn>, ReturnType<QueryFn>>(),
  auth: vi.fn(),
  grants: vi.fn(),
  requestAccess: vi.fn(),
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
  resolveSheetCapabilitiesForAccess: ports.auth,
  loadRecordPermissionScopeMap: ports.grants,
}))
vi.mock('../../src/multitable/access', async (original) => ({
  ...(await original<typeof import('../../src/multitable/access')>()),
  resolveRequestAccess: ports.requestAccess,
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
vi.mock('../../src/multitable/recovery-authorization-stability', () => ({
  loadDatabaseFreshRecoveryAccess: async (_q: unknown, userId: string) => ({
    userId, permissions: ['approvals:read', 'stock-prep:read', 'stock-prep:operate'], isAdminRole: false,
  }),
}))
vi.mock('../../src/services/approval-instance-readability', () => ({ canReadApprovalInstance: async () => true }))

const object = 'plm_stock_preparation_sandbox_p_' + 'a'.repeat(24)
const col = (key: string) => 'project/' + object + '/' + key
const BATCH = '12345678-1234-4000-8000-123456789012'
const INSTANCE = '87654321-4321-4000-8000-210987654321'
const VALUE = 'aoi17 handoff stored value'
const DATE = '2026-12-01'
type Computed = 'lookup' | 'rollup' | 'formula'

/** A project sheet whose component name and demand date columns are now of type `type`, their stored values in the row;
 *  `withheld`: the injected withhold removes those two columns. */
function world(type: Computed, withheld: boolean, dateRows?: Record<string, unknown>[]) {
  vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', 'true')
  const access = { userId: 'operator', permissions: ['approvals:read', 'stock-prep:read', 'stock-prep:operate'], isAdminRole: false, authenticatedTenantId: 'tenant' }
  ports.auth.mockResolvedValue({
    access, capabilities: { canRead: true, canEditRecord: true }, sheetLiveness: 'live',
    sheetScope: { hasAssignments: true, canWriteOwn: true, canWrite: true },
  })
  ports.requestAccess.mockResolvedValue(access)
  ports.grants.mockResolvedValue(new Map())
  const computed = [col('componentName'), col('demandDate')]
  const fields: RecordPatchRouteContext['fields'] = [
    { id: col('componentName'), name: 'Component', type },
    { id: col('demandDate'), name: 'Demand date', type },
    { id: col('leadTimeDays'), name: 'Lead time', type: 'number' },
  ]
  if (dateRows) fields.push({ id: col('path'), name: 'Path', type: 'string' })
  const ctx: RecordPatchRouteContext = {
    fields, readableEchoFields: [...fields], readableEchoFieldIds: new Set(fields.map((f) => f.id)),
    fieldById: new Map(fields.map((f) => [f.id, { type: f.type, readOnly: false, hidden: false }])),
    fieldPermissions: Object.fromEntries(fields.map((f) => [f.id, { visible: true, readOnly: false }])),
    attachmentFields: [],
  }
  const data = { [col('componentName')]: VALUE, [col('demandDate')]: DATE, [col('leadTimeDays')]: 0, [col('active')]: true }
  ports.query.mockImplementation(async (sql) => {
    if (sql.startsWith('SET TRANSACTION')) return { rows: [] }
    if (sql.includes('FROM plugin_multitable_object_registry')) return { rows: [{ object_id: object, project_id: 'project', plugin_name: 'plugin-integration-core' }] }
    if (sql.includes('FROM integration_stock_prep_project_target')) return { rows: [{ object_id: object, sheet_id: 'sheet', project_no: 'order', status: 'active', tenant_id: 'tenant' }] }
    if (sql.includes('FROM user_orgs')) return { rows: [{}] }
    if (sql.includes('row_level_read_permissions_enabled')) return { rows: [{ enabled: false }] }
    if (sql.includes('stock_prep_manual_parent_links')) {
      if (dateRows) return { rows: dateRows }
      return { rows: [{ id: 'first', created_by: 'operator', identity: null, active: true, path: null, manual_date: DATE, lead: 0, code: null, name: VALUE, parent_code: null, parent_name: null, linked: false, parent_id: null }] }
    }
    if (sql.includes('FROM meta_records r')) return { rows: [{ id: 'first', version: 1, created_by: 'operator', data, approval: false }] }
    if (sql.includes('JOIN stock_prep_row_handoffs h')) return { rows: [{ id: BATCH, sheet_id: 'sheet', view_id: 'view', tenant_id: 'tenant', project_no: 'order' }] }
    if (sql.includes('FROM stock_prep_row_handoffs')) {
      return { rows: [{ id: BATCH, sheet_id: 'sheet', tenant_id: 'tenant', project_no: 'order', creator: 'operator', status: 'open', version: 1, step_index: 1,
        steps: [{ key: 'submit', handlerUserIds: ['operator'] }, { key: 'process', handlerUserIds: ['operator'] }] }] }
    }
    if (sql.includes('FROM stock_prep_row_handoff_items')) return { rows: [{ record_id: 'first', version: 1, outcomes: {}, status: 'active' }] }
    if (sql.includes('stock_prep_row_handoff_flows') || sql.includes('stock_prep_row_handoff_events') || sql.includes('stock_prep_row_handoff_notices')) return { rows: [] }
    throw new Error('Unexpected query: ' + sql.replace(/\s+/g, ' ').slice(0, 160))
  })
  const withhold = vi.fn(async (_req: Request, _query: QueryFn, _sheetId: string, ids: Set<string>) => {
    if (withheld) for (const id of computed) ids.delete(id)
  })
  const reads = { context: async () => ctx, withhold }
  const router = stockPreparationRowHandoffsRouter({
    ...reads,
    writer: () => { throw new Error('Unexpected write') },
    writeError: (res, error) => res.status(500).json({ error: String(error) }),
  } as Parameters<typeof stockPreparationRowHandoffsRouter>[0])
  const call = (method: 'GET' | 'POST', url: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = { method, url, body, headers: {} } as Request
    const res = {
      locals: {}, statusCode: 200, set: () => undefined,
      status(code: number) { this.statusCode = code; return this },
      json(result: unknown) { resolve({ status: this.statusCode, body: result }) },
    }
    router(req, res as unknown as Response, (error) => reject(error ?? new Error('Unmatched route ' + url)))
  })
  /** Which of the route's replies carry the stored values, and what the withhold was asked about. */
  const read = async () => {
    const detail = await call('GET', `/sheets/sheet/stock-prep-handoffs/${BATCH}`)
    const dates = await call('POST', '/sheets/sheet/stock-prep-effective-demand-dates', { recordIds: ['first'] })
    const flow = await call('GET', `/stock-prep-flow-context/${INSTANCE}`)
    const carries = (reply: { body: unknown }, value: string) => JSON.stringify(reply.body).includes(value)
    return {
      status: [detail.status, dates.status, flow.status],
      label: (detail.body?.data?.rows as Array<{ displayName: unknown }> | undefined)?.map((row) => row.displayName) ?? null,
      dates: { available: dates.body?.data?.available ?? null, carries: carries(dates, DATE) },
      flow: {
        fields: ((flow.body?.data?.fields ?? []) as Array<{ id: string }>).map((field) => field.id),
        carries: carries(flow, VALUE) || carries(flow, DATE),
      },
      asked: withhold.mock.calls.map((args) => ({ sheetId: args[2], fields: args[4] === ctx.fields })),
    }
  }
  return { read, reads }
}

describe('project workbook date reader', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  const target = { tenantId: 'tenant', sheetId: 'sheet', projectNo: 'order' }
  const instant = '2026-12-24T16:30:00Z'
  const rows = [
    { id: 'child', version: 3, active: true, path: '["parent","child"]', lead: 2 },
    { id: 'parent', version: 4, active: true, path: '["parent"]', manual_date: '2026-12-25' },
    { id: 'linked', version: 1, active: true, linked: true, parent_id: 'parent', lead: 1 },
    { id: 'orphan', version: 1, active: true, linked: true, parent_id: null, lead: 1 },
  ]
  const versions = rows.map<[string, number]>(row => [row.id, row.version])

  it('exports the same written day in date cells and in demand dates derived from a full-width clock', async () => {
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Shanghai')
    const raw = '2026-09-17T16：00Z'
    const tree = [rows[0], { ...rows[1], manual_date: raw }, ...rows.slice(2)]
    const dates = createStockPreparationExportDates(world('formula', false, tree).reads)({} as Request, target)
    expect(dates.formatDateOnly(raw)).toBe('2026-09-17')
    expect(dates.formatDateOnly('2026-09-17T１６:００Z')).toBe('2026-09-17')
    expect(dates.formatDateOnly('2026-09-17 16：00:00+00')).toBe('2026-09-17')
    expect(dates.formatDateOnly('2026-09-17T16:00Z')).toBe('2026-09-18')
    expect(dates.formatDateOnly('2026-09-17T26：00Z')).toBeNull()
    const result = await dates.readDemandDates(['child', 'parent'], versions)
    expect(result.dates.map(d => [d.recordId, d.effectiveDemandDate])).toEqual([
      ['child', '2026-09-15'], ['parent', '2026-09-17'],
    ])
  })

  it('uses the grid tree beyond the requested rows, including linked and virtual parents', async () => {
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Shanghai')
    const datesFor = createStockPreparationExportDates(world('formula', false, rows).reads)
    const dates = datesFor({} as Request, target)
    expect(dates.formatDateOnly(instant)).toBe('2026-12-25')
    const ids = [...Array.from({ length: 200 }, (_, i) => String(i)), 'child', 'linked', 'orphan']
    const result = await dates.readDemandDates(ids, versions)
    expect(result.dates.map(d => [d.effectiveDemandDate, d.status])).toEqual([
      ['2026-12-23', 'calculated'], ['2026-12-24', 'calculated'], [null, 'needs_review'],
    ])
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'America/Los_Angeles')
    const other = datesFor({} as Request, target)
    expect(other.formatDateOnly(instant)).toBe('2026-12-24')
    expect(other.formatDateOnly('2026-12-25')).toBe('2026-12-25')
  })

  it('refuses changes to the printed child, its unprinted parent or the set of rows', async () => {
    for (const changed of [
      [{ ...rows[0], version: 4, lead: 5 }, ...rows.slice(1)],
      [rows[0], { ...rows[1], version: 5, manual_date: '2026-12-28' }, ...rows.slice(2)],
      rows.filter(row => row.id !== 'parent'),
      [...rows, { id: 'extra', version: 1, active: true }],
    ]) {
      const dates = createStockPreparationExportDates(world('formula', false, changed).reads)({} as Request, target)
      expect(await dates.readDemandDates(['child'], versions)).toMatchObject({ rowsChanged: true, dates: [] })
    }
  })

  it.each(['disabled', 'no host', 'no project'])('needs only registration data for a shared workbook (%s)', async state => {
    for (const port of Object.values(ports)) port.mockReset()
    vi.stubEnv('MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED', state === 'disabled' ? 'false' : 'true')
    ports.query.mockImplementation(async sql => {
      if (state === 'no project' && sql.includes('FROM plugin_multitable_object_registry')) {
        return { rows: [{ object_id: object, project_id: 'project', plugin_name: 'plugin-integration-core' }] }
      }
      return { rows: [] }
    })
    const dates = createStockPreparationExportDates({ context: vi.fn(), withhold: vi.fn() })({} as Request, target)
    await expect(dates.readDemandDates(['child'], versions)).resolves.toMatchObject({ applicable: false, dates: [] })
  })

  it('distinguishes an unregistered sheet from a failed registry read', async () => {
    const dates = createStockPreparationExportDates(world('formula', false, rows).reads)({} as Request, target)
    const query = ports.query.getMockImplementation()!
    for (const table of ['plugin_multitable_object_registry', 'integration_stock_prep_project_target']) {
      for (const failed of [false, true]) {
        ports.query.mockImplementation(async (sql, params) => {
          if (!sql.includes(table)) return query(sql, params)
          if (failed) throw new Error('synthetic read error')
          return { rows: [] }
        })
        const result = dates.readDemandDates(['child'], versions)
        if (failed) await expect(result).rejects.toThrow()
        else await expect(result).resolves.toMatchObject({ applicable: false, dates: [] })
      }
    }
  })

  it('never calculates through a withheld demand field or a different project or tenant', async () => {
    for (const [withheld, scope] of [[true, target], [false, { ...target, projectNo: 'other' }],
      [false, { ...target, tenantId: 'other' }]] as const) {
      const dates = createStockPreparationExportDates(world('formula', withheld, rows).reads)({} as Request, scope)
      expect(await dates.readDemandDates(['child'], versions)).toMatchObject({ available: false, dates: [] })
    }
  })
})

describe('AOI-17 row handoffs: managed columns now of a computed type, withheld through the injected withhold', () => {
  const asked = [{ sheetId: 'sheet', fields: true }, { sheetId: 'sheet', fields: true }, { sheetId: 'sheet', fields: true }]

  it.each(['lookup', 'rollup', 'formula'] as const)('a %s column the withhold leaves is read: the row label, the demand date and the flow context carry it', async (type) => {
    const { asked: _asked, ...seen } = await world(type, false).read()
    expect(seen).toEqual({
      status: [200, 200, 200], label: [VALUE], dates: { available: true, carries: true },
      flow: { fields: [col('componentName'), col('demandDate'), col('leadTimeDays')], carries: true },
    })
  })

  it.each(['lookup', 'rollup', 'formula'] as const)('a %s column the withhold removes reaches no reply: no row label, no demand date, not in the flow context', async (type) => {
    const seen = await world(type, true).read()
    expect(seen).toEqual({
      status: [200, 200, 200], label: [null], dates: { available: false, carries: false },
      flow: { fields: [col('leadTimeDays')], carries: false }, asked,
    })
  })
})

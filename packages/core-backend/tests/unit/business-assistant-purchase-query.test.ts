import { afterEach, describe, expect, it, vi } from 'vitest'
import { assistantPurchaseQuerySchema, deliveryBounds, purchaseSignals, queryAssistantPurchases } from '../../src/multitable/business-assistant-purchase-query'
import { assistantFollowUpSourceSchema } from '../../src/multitable/business-assistant-procurement-source'
import { getObjectFieldId } from '../../src/multitable/provisioning'
import { resolveProcurementFieldBindings } from '../../src/multitable/stock-preparation-procurement-bindings'

// The query schema and field binding tests do not need a mounted router or a database.
vi.mock('../../src/routes/univer-meta', () => ({}))
vi.mock('../../src/multitable/business-assistant-procurement-source', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/multitable/business-assistant-procurement-source')>(),
  resolveAssistantProcurementContext: async () => ({
    view: { name: 'Synthetic' }, fieldMap: new Map(), display: {}, viewPermission: {}, options: ['外购'],
    bindings: { ext_amount_cny: 'amount', ext_delivery_date: 'delivery', ext_supplier: 'vendor', makeOrBuy: 'choice', procurementReplyDate: 'day', procurementDone: 'done' },
  }),
  loadProcurementViewRows: async () => ({
    fitsDraftWindow: true,
    rows: Object.entries({
      literal: '2026-12-13', slash: '2026/12/13', local: '2026年12月13日',
      start: '2026-12-12T16:00:00.000Z', end: Date.parse('2026-12-13T15:59:59.999Z'),
      before: '2026-12-12T15:59:59.999Z', after: '2026-12-13T16:00:00.000Z',
      invalid: '2026-12-32', empty: null,
    }).map(([id, day]) => ({ id, data: {
      choice: '外购', done: false, day, vendor: 'Star',
      delivery: id === 'start' ? '2026-12-15' : id === 'end' ? '2026-12-16' : '2026-12-20',
      amount: id === 'start' ? 0.1 : id === 'end' ? 0.2 : null,
    } })),
  }),
}))

describe('purchase query input', () => {
  const source = {
    sheetId: 'sheet', viewId: 'view', projectNo: 'SYN', purchaseOption: '外购', intent: 'all_purchases',
  }
  const input = { ...source, fieldId: 'choice', projectFieldId: 'project', filters: {} }

  it('leaves read-only selections out of both branches of the follow-up source schema', () => {
    expect(assistantPurchaseQuerySchema.parse(input)).toEqual(input)
    expect(assistantFollowUpSourceSchema.safeParse(source).success).toBe(false)
    expect(assistantFollowUpSourceSchema.safeParse({ ...input, intent: 'unanswered_purchases' }).success).toBe(false)
    expect(assistantFollowUpSourceSchema.safeParse({ ...source, intent: 'unanswered_purchases' }).success).toBe(true)
  })

  it('accepts exact dates, single endpoints, leap days and trimmed supplier names', () => {
    for (const filters of [
      { replyDateFrom: '0001-01-01' }, { replyDateTo: '9999-12-31' },
      { replyDateFrom: '2024-02-29', replyDateTo: '2024-02-29' }, { supplier: 'a'.repeat(120) },
    ]) {
      expect(assistantPurchaseQuerySchema.parse({ ...input, filters }).filters).toEqual(filters)
    }
    const trimmed = assistantPurchaseQuerySchema.parse({ ...input, filters: { supplier: '  Star Co.  ' } })
    expect(trimmed.filters.supplier).toBe('Star Co.')
  })

  it.each([
    { deliveryFrom: '2026-02-29' }, { deliveryFrom: '2026-12-20', deliveryTo: '2026-12-19' },
    { sumCny: false }, { sumCny: 'true' },
    { supplier: '' }, { supplier: ' ' }, { supplier: '星河\n' }, { supplier: 'a'.repeat(121) },
    { replyDateFrom: '0000-01-01' }, { replyDateTo: '2026-02-29' }, { replyDateTo: '2026-01-01T00:00:00Z' },
    { replyDateFrom: '2026/12/13' }, { replyDateTo: 1797091200000 },
    { replyDateFrom: '2026-01-02', replyDateTo: '2026-01-01' }, { dueDate: '2026-01-01' },
    { supplier: '星河', supplierFieldId: 'alternate' },
  ])('rejects malformed or unsupported filters %j', filters => {
    expect(assistantPurchaseQuerySchema.safeParse({ ...input, filters }).success).toBe(false)
  })

  it.each([{ filters: undefined }, { limit: 500 }, { offset: 200 }, { intent: 'bom_occurrence' }, { fieldId: '' }])(
    'rejects unsupported query shape %j', patch => {
      expect(assistantPurchaseQuerySchema.safeParse({ ...input, ...patch }).success).toBe(false)
    },
  )
})

describe('purchase reply dates use the calendar day shown in the grid', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([
    ['Asia/Shanghai', ['literal', 'slash', 'local', 'start', 'end']],
    ['America/New_York', ['literal', 'slash', 'local', 'end', 'after']],
  ] as const)('filters and previews stored dates in %s', async (zone, ids) => {
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', zone)
    const day = '2026-12-13'
    const result = await queryAssistantPurchases(vi.fn(), { userId: 'reader', permissions: [], isAdminRole: false }, {
      sheetId: 'sheet', viewId: 'view', projectNo: 'SYN', purchaseOption: '外购', intent: 'unfinished_purchases',
      fieldId: 'choice', projectFieldId: 'project', filters: { replyDateFrom: day, replyDateTo: day },
    })
    expect(result.matched).toBe(ids.length)
    expect(result.rows.map(row => [row.id, row.replyDate])).toEqual(ids.map(id => [id, day]))
  })
})

describe('supplier binding is limited to the registered customer-pack column', () => {
  const project = 'SYN:integration-core'
  const object = 'plm_stock_preparation_main'
  const query = async () => ({ rows: [{ project_id: project, object_id: object, plugin_name: 'plugin-integration-core' }] })
  const id = getObjectFieldId(project, object, 'ext_supplier')
  const stamp = { ownership: 'human_preserved', preserveOnRefresh: true, extension: true, packId: 'synthetic', packVersion: 1 }
  const column = { id, type: 'string', property: { stockPreparation: stamp } }
  const allowed = new Set([id])

  it('leaves the supplier out of default and BOM projections and requires the exact readable physical field', async () => {
    for (const purpose of ['procurement', 'bomReview', 'bomOccurrence'] as const) {
      expect(await resolveProcurementFieldBindings(query, 'sheet', [column], allowed, purpose)).toEqual({})
    }
    expect(await resolveProcurementFieldBindings(query, 'sheet', [column], allowed, 'purchaseQuery')).toEqual({ ext_supplier: id })
    expect(await resolveProcurementFieldBindings(query, 'sheet', [column], new Set(), 'purchaseQuery')).toEqual({})
    const lookalike = { ...column, id: getObjectFieldId(project, object, 'ext_vendor'), name: '供应商' }
    expect(await resolveProcurementFieldBindings(query, 'sheet', [lookalike], new Set([lookalike.id]), 'purchaseQuery')).toEqual({})
    expect(await resolveProcurementFieldBindings(query, 'sheet', [{ ...column, type: 'number' }], allowed, 'purchaseQuery')).toEqual({})
  })

  it.each([['ext_amount_cny', 'number'], ['ext_delivery_date', 'date']])('limits %s to visible registered read bindings', async (key, type) => {
    const id = getObjectFieldId(project, object, key)
    const fields = [{ ...column, id, type }]
    expect(await resolveProcurementFieldBindings(query, 'sheet', fields, new Set([id]), 'purchaseQuery')).toEqual({ [key]: id })
    expect(await resolveProcurementFieldBindings(query, 'sheet', fields, new Set(), 'purchaseQuery')).toEqual({})
    expect(await resolveProcurementFieldBindings(query, 'sheet', fields, new Set([id]))).toEqual({})
  })

  it.each([
    { ownership: 'plm_system' }, { preserveOnRefresh: false }, { extension: false },
    { packId: '' }, { packId: 'unregistered id' }, { packVersion: 0 }, { packVersion: '1' },
  ])('rejects incorrect provenance %j', async patch => {
    const field = { ...column, property: { stockPreparation: { ...stamp, ...patch } } }
    expect(await resolveProcurementFieldBindings(query, 'sheet', [field], allowed, 'purchaseQuery')).toEqual({})
  })
})

it('sums exact cents on confirmed supplier matches using the promised date, never the reply date', async () => {
  vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
  try {
    const read = (to: string, supplier = 'Star') => queryAssistantPurchases(vi.fn(), { userId: 'reader', permissions: [], isAdminRole: false }, {
      sheetId: 'sheet', viewId: 'view', projectNo: 'SYN', purchaseOption: '外购', intent: 'all_purchases',
      fieldId: 'choice', projectFieldId: 'project',
      filters: { supplier, deliveryFrom: '2026-12-15', deliveryTo: to, sumCny: true },
    })
    expect(await read('2026-12-16')).toMatchObject({ matched: 2, amountCnyCents: 30, canSaveView: false })
    expect(await read('2026-12-16', 'Other')).toMatchObject({ matched: 0, amountCnyCents: 0 })
    expect(await read('2026-12-20')).toMatchObject({ amountCnyCents: null })
  } finally { vi.unstubAllEnvs() }
})

it('resolves Monday weeks, year rollover, leap days and overdue through yesterday', () => {
  expect(deliveryBounds('thisWeek', '2026-12-20')).toEqual({ from: '2026-12-14', to: '2026-12-20' })
  expect(deliveryBounds('nextWeek', '2026-12-28')).toEqual({ from: '2027-01-04', to: '2027-01-10' })
  expect(deliveryBounds('monthEnd', '2028-02-01')).toEqual({ from: '2028-02-29', to: '2028-02-29' })
  expect(deliveryBounds('throughMonthEnd', '2026-12-14')).toEqual({ from: '2026-12-14', to: '2026-12-31' })
  expect(deliveryBounds('overdue', '2026-01-01')).toEqual({ to: '2025-12-31' })
})

it('aggregates only rows due before the current business day', async () => {
  vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
  vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Shanghai')
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-15T16:00:00Z'))
  try {
    const result = await queryAssistantPurchases(vi.fn(), { userId: 'reader', permissions: [], isAdminRole: false }, {
      sheetId: 'sheet', viewId: 'view', projectNo: 'SYN', purchaseOption: '外购', intent: 'all_purchases',
      fieldId: 'choice', projectFieldId: 'project', filters: { groupSupplier: true, sumCny: true, deliveryWindow: 'overdue' },
    })
    expect(result).toMatchObject({ matched: 1, supplierGroups: [{ supplier: 'Star', count: 1, amountCnyCents: 10 }] })
  } finally { now.mockRestore(); vi.unstubAllEnvs() }
})

describe('read-only purchasing reports', () => {
  const source = {
    sheetId: 'sheet', viewId: 'view', projectNo: 'SYN', purchaseOption: '外购',
    fieldId: 'choice', projectFieldId: 'project', intent: 'all_purchases' as const,
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

  it('rejects scope changes or unsupported report kinds', () => {
    const parse = (filters: unknown, intent = 'all_purchases') => assistantPurchaseQuerySchema.safeParse({ ...source, intent, filters }).success
    expect(parse({ report: 'daily' })).toBe(true)
    expect(parse({ report: 'risk', supplier: 'Star' })).toBe(false)
    expect(parse({ report: 'suppliers' }, 'unfinished_purchases')).toBe(false)
    expect(parse({ report: 'send' })).toBe(false)
    expect(parse({ tier: 'urgent' })).toBe(false)
    expect(parse({ report: 'risk', tier: 'attention' })).toBe(true)
    expect(parse({ report: 'daily', tier: 'urgent' })).toBe(false)
  })

  it('uses explicit states, a rolling seven-day window and a business time zone', () => {
    const signal = (done: unknown, reply: unknown, date: unknown) =>
      purchaseSignals(done, reply, date, '2026-12-14', '2026-12-20', 'Asia/Shanghai')
    expect(signal(false, ' ', '2026-12-13T15:59:59Z')).toEqual({ state: 'overdue', tier: 'urgent', response: 'awaiting', due: '2026-12-13' })
    expect(signal(false, 'ok', '2026-12-13T16:00:00Z').state).toBe('dueSoon')
    expect(signal(false, 'ok', '2026-12-20').state).toBe('dueSoon')
    expect(signal(false, 'ok', '2026-12-21').state).toBe('later')
    expect(signal(false, {}, '2026-02-30')).toEqual({ state: 'undated', tier: 'attention', response: 'unclearReply', due: null })
    expect(signal(true, null, '2026-12-01').tier).toBeNull()
    expect(signal(false, 'OK', '2026-12-14').tier).toBe('urgent')
    expect(signal(false, null, '2026-12-27').tier).toBe('attention')
    expect(signal(false, 'OK', '2026-12-27').tier).toBe('routine')
    expect(signal(null, null, '2026-12-01').tier).toBe('attention')
    expect(signal(null, null, '2026-12-01').state).toBe('unknown')
  })

  it('counts all confirmed supplier rows, orders overdue evidence first and forbids drafts', async () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-12-16T01:00:00Z'))
    vi.stubEnv('STOCK_PREP_BOARD_ASSISTANT_ENABLED', 'true')
    vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Shanghai')
    const result = await queryAssistantPurchases(vi.fn(), { userId: 'reader', permissions: [], isAdminRole: false },
      { ...source, filters: { report: 'suppliers' } })
    expect(result.report?.tiers).toEqual({ urgent: 2, attention: 7, routine: 0 })
    const urgent = await queryAssistantPurchases(vi.fn(), { userId: 'reader', permissions: [], isAdminRole: false },
      { ...source, filters: { report: 'risk', tier: 'urgent' } })
    expect(urgent.rows.map(row => row.id)).toEqual(['start', 'end'])
    expect(urgent.matched).toBe(2)
    expect(result.report?.totals).toMatchObject({ total: 9, overdue: 1, dueSoon: 8, awaiting: 9 })
    expect(result.report?.suppliers).toEqual([{ ...result.report?.totals, supplier: 'Star' }])
    expect(result.rows[0]).toMatchObject({ id: 'start', signals: { state: 'overdue' } })
    expect(result.canCreateFollowUp).toBe(false)
    expect(result.canSaveView).toBe(false)
  })
})

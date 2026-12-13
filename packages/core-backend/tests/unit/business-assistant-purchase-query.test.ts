import { afterEach, describe, expect, it, vi } from 'vitest'
import { assistantPurchaseQuerySchema, queryAssistantPurchases } from '../../src/multitable/business-assistant-purchase-query'
import { assistantFollowUpSourceSchema } from '../../src/multitable/business-assistant-procurement-source'
import { getObjectFieldId } from '../../src/multitable/provisioning'
import { resolveProcurementFieldBindings } from '../../src/multitable/stock-preparation-procurement-bindings'

// The query schema and field binding tests do not need a mounted router or a database.
vi.mock('../../src/routes/univer-meta', () => ({}))
vi.mock('../../src/multitable/business-assistant-procurement-source', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/multitable/business-assistant-procurement-source')>(),
  resolveAssistantProcurementContext: async () => ({
    view: { name: 'Synthetic' }, fieldMap: new Map(), display: {}, viewPermission: {}, options: ['外购'],
    bindings: { makeOrBuy: 'choice', procurementReplyDate: 'day', procurementDone: 'done' },
  }),
  loadProcurementViewRows: async () => ({
    fitsDraftWindow: true,
    rows: Object.entries({
      literal: '2026-12-13', slash: '2026/12/13', local: '2026年12月13日',
      start: '2026-12-12T16:00:00.000Z', end: Date.parse('2026-12-13T15:59:59.999Z'),
      before: '2026-12-12T15:59:59.999Z', after: '2026-12-13T16:00:00.000Z',
      invalid: '2026-12-32', empty: null,
    }).map(([id, day]) => ({ id, data: { choice: '外购', done: false, day } })),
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

  it.each([
    { ownership: 'plm_system' }, { preserveOnRefresh: false }, { extension: false },
    { packId: '' }, { packId: 'unregistered id' }, { packVersion: 0 }, { packVersion: '1' },
  ])('rejects incorrect provenance %j', async patch => {
    const field = { ...column, property: { stockPreparation: { ...stamp, ...patch } } }
    expect(await resolveProcurementFieldBindings(query, 'sheet', [field], allowed, 'purchaseQuery')).toEqual({})
  })
})

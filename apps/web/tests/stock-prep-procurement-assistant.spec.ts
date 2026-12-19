import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MetaField, MetaFieldType, MetaViewData } from '../src/multitable/types'
import { multitableClient } from '../src/multitable/api/client'
import { PROCUREMENT_PAGE_SIZE, readProcurementFollowUp } from '../src/services/integration/stockPreparation/procurementAssistant'

vi.mock('../src/multitable/api/client', () => ({ multitableClient: {
  businessAssistantCapabilities: vi.fn(), loadAssistantView: vi.fn(), queryAssistantPurchases: vi.fn(),
} }))
const capability = vi.mocked(multitableClient.businessAssistantCapabilities)
const loadView = vi.mocked(multitableClient.loadAssistantView)
const target = { sheetId: 'sheet', viewId: 'view' }
const fields: Record<string, MetaFieldType> = {
  projectNo: 'string', active: 'boolean', makeOrBuy: 'select', procurementReply: 'string', procurementDone: 'boolean',
  componentName: 'string', componentCode: 'string', procurementReplyDate: 'date', componentSourceId: 'string',
}
const id = (key: string) => 'fld-' + key
const choice = { ...target, fieldId: id('makeOrBuy'), projectFieldId: id('projectNo'), value: 'buy-id' }
const current = () => true
function view(rows: Record<string, unknown>[] = []): MetaViewData {
  const metaFields: MetaField[] = Object.entries(fields).map(([key, type]) => ({
    id: id(key), name: '任意列名', type,
    ...(key === 'makeOrBuy' ? { options: [{ value: 'buy-id' }, { value: 'make-id' }, { value: '外购相似值' }] } : {}),
  }))
  return {
    id: target.sheetId, view: { id: target.viewId, sheetId: target.sheetId, name: '备料填写', type: 'grid' },
    fields: metaFields, rows: rows.map((data, index) => ({
      id: 'row-' + index, version: 1,
      data: Object.fromEntries(Object.entries({ projectNo: 'P1', active: true, makeOrBuy: 'buy-id', ...data }).map(([key, value]) => [id(key), value])),
    })),
    meta: {
      stockPreparationProcurementFields: Object.fromEntries(Object.keys(fields).map(key => [key, id(key)])),
      permissions: {
        viewPermissions: { view: { canAccess: true, canConfigure: false, canDelete: false } },
        fieldPermissions: Object.fromEntries(metaFields.map(f => [f.id, { visible: f.id !== id('active'), readOnly: true }])),
        rowActionOverrides: { 'row-2': { manualSupplement: true, canComment: false, canEdit: false, canDelete: false } },
      },
    },
    page: { total: 198765, offset: 0, limit: PROCUREMENT_PAGE_SIZE, hasMore: true },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  capability.mockResolvedValue({ enabled: true, mode: 'inherit', canManage: false })
})

describe('project purchase totals', () => {
  const query = vi.mocked(multitableClient.queryAssistantPurchases)
  const filters = { supplier: 'Synthetic', replyDateFrom: '2026-12-01', replyDateTo: '2026-12-13' }
  const row = { id: 'row-201', label: 'Outside first window', manual: false, replyDate: '2026-12-13', group: 'replied_unfinished' }
  const result = {
    ...target, projectNo: 'P1', viewName: 'Synthetic', reviewed: 201, matched: 1, distinctMaterials: 1,
    rows: [row], truncated: false, canCreateFollowUp: true, canSaveView: true,
  }
  const read = () => readProcurementFollowUp('unfinished_purchases', 'P1', target, choice, current, filters)

  beforeEach(() => {
    capability.mockResolvedValue({ enabled: true, mode: 'inherit', canManage: false, purchaseQuery: true })
  })

  it('checks supplier counts, signal dates and row attribution before showing reports', async () => {
    const totals = { total: 1, completed: 0, overdue: 1, awaiting: 1, dueSoon: 0, undated: 0, unclearReply: 0, unknown: 0 }
    const entry = { supplier: 'Star', ...totals }
    const report = { tiers: { urgent: 1, attention: 0, routine: 0 }, kind: 'suppliers', today: '2026-12-14', through: '2026-12-20', timeZone: 'Asia/Shanghai', totals, suppliers: [entry] }
    const signals = { tier: 'urgent', state: 'overdue', response: 'awaiting', due: '2026-12-13' }
    const item = { ...row, group: 'purchased', supplier: 'Star', signals }
    const sample = { ...result, rows: [item], report }
    const ask = () => readProcurementFollowUp('all_purchases', 'P1', target, choice, current, { report: 'suppliers' })
    query.mockResolvedValueOnce(sample)
    expect(await ask()).toMatchObject({ kind: 'answer', report, canCreateFollowUp: false, canSaveView: false })
    for (const patch of [
      { report: { ...report, tiers: { urgent: 0, attention: 0, routine: 0 } } },
      { rows: [{ ...item, signals: { ...signals, tier: 'routine' } }] },
      { report: undefined }, { report: { ...report, kind: 'risk' } },
      { report: { ...report, suppliers: [{ ...entry, overdue: 0 }] } },
      { report: { ...report, totals: { ...totals, completed: 1 } } },
      { rows: [{ ...item, supplier: 'Other' }] },
      { rows: [{ ...item, signals: { ...signals, due: report.today } }] },
    ]) {
      query.mockResolvedValueOnce({ ...sample, ...patch })
      expect(await ask()).toEqual({ kind: 'unavailable' })
    }
  })

  it('uses one scoped read and withholds unsupported actions even on an over-permissive response', async () => {
    query.mockResolvedValueOnce(result)
    expect(await read()).toMatchObject({
      kind: 'answer', projectTotal: true, reviewed: 201, matched: 1, rows: [row], canCreateFollowUp: false, canSaveView: false,
    })
    expect(query.mock.calls).toEqual([[{
      ...target, projectNo: 'P1', purchaseOption: choice.value, fieldId: choice.fieldId, projectFieldId: choice.projectFieldId,
      intent: 'unfinished_purchases', filters,
    }]])
    expect(loadView).not.toHaveBeenCalled()
  })

  it('refuses to drop criteria on an older backend', async () => {
    capability.mockResolvedValueOnce({ enabled: true, mode: 'inherit', canManage: false })
    expect(await read()).toEqual({ kind: 'filter_unavailable' })
    expect(query).not.toHaveBeenCalled()
    expect(loadView).not.toHaveBeenCalled()
  })

  it.each([
    ['ASSISTANT_VIEW_TOO_LARGE', 'too_large'],
    ['PURCHASE_FILTER_UNAVAILABLE', 'filter_unavailable'],
    ['NOT_FOUND', 'unavailable'],
  ])('returns %s without retrying a first page', async (code, kind) => {
    query.mockRejectedValueOnce({ code })
    expect(await read()).toEqual({ kind })
    expect(loadView).not.toHaveBeenCalled()
  })

  it('only requests a fresh dictionary after the binding changes', async () => {
    query.mockRejectedValueOnce({ code: 'PURCHASE_CHOICE_CHANGED' })
    loadView.mockResolvedValueOnce(view())
    expect(await read()).toMatchObject({ kind: 'choose' })
    expect(loadView.mock.calls).toEqual([[{ ...target, offset: 0, limit: 1 }]])
  })

  it('reports a source over the scan limit even on initial dictionary load', async () => {
    loadView.mockRejectedValueOnce({ code: 'ASSISTANT_VIEW_TOO_LARGE' })
    expect(await readProcurementFollowUp('all_purchases', 'P1', target, undefined, current)).toEqual({ kind: 'too_large' })
    expect(query).not.toHaveBeenCalled()
  })

  it.each([
    { projectNo: 'other' }, { sheetId: 'other' }, { viewId: 'other' }, { matched: 0 }, { matched: -1 },
    { distinctMaterials: 2 }, { reviewed: 0 }, { truncated: true }, { matched: 2, rows: [row, row] },
    { rows: [{ ...row, group: 'constructor' }] }, { rows: [{ ...row, manual: 'false' }] },
    { rows: [{ ...row, group: 'purchased' }] },
    { truncated: true, rows: Array.from({ length: 200 }, (_, i) => ({ ...row, id: String(i), group: 'unknown_class' })) },
  ])('rejects inconsistent aggregate data %#', async change => {
    query.mockResolvedValueOnce({ ...result, ...change })
    expect(await read()).toEqual({ kind: 'unavailable' })
    expect(loadView).not.toHaveBeenCalled()
  })

  it('discards a project answer received after a session change', async () => {
    let active = true
    query.mockImplementationOnce(async () => { active = false; return result })
    expect(await readProcurementFollowUp('unfinished_purchases', 'P1', target, choice, () => active, filters))
      .toEqual({ kind: 'unavailable' })
  })
})

describe('purchase follow-ups on the authorized stock-preparation view', () => {
  it('lists all confirmed purchases regardless of completion or reply, without granting shared views', async () => {
    const data = view([
      { componentSourceId: 'A', procurementDone: true, procurementReply: 'received', procurementReplyDate: 'old-date' },
      { componentSourceId: 'A', procurementDone: false },
      { componentSourceId: 'B', procurementDone: null, procurementReply: {}, componentName: '支架' },
      { makeOrBuy: 'make-id' }, { makeOrBuy: '外购相似值' }, { makeOrBuy: 'obsolete' }, { makeOrBuy: null },
      { projectNo: 'P2' }, { active: false },
    ])
    data.meta!.permissions!.viewPermissions!.view.canConfigure = true
    loadView.mockResolvedValueOnce(data)
    const answer = await readProcurementFollowUp('all_purchases', 'P1', target, choice, current)
    expect(answer).toMatchObject({
      kind: 'answer', canSaveView: false, reviewed: 7, matched: 3, distinctMaterials: 2, windowMayBePartial: true,
      rows: [
        { id: 'row-0', group: 'purchased', replyDate: null },
        { id: 'row-1', group: 'purchased', replyDate: null },
        { id: 'row-2', group: 'purchased', replyDate: null, manual: true, label: '支架' },
      ],
    })
    expect(loadView).toHaveBeenCalledOnce()
    expect(JSON.stringify(answer)).not.toMatch(/received|old-date|198765/)
  })

  it('requires a current dictionary choice but no reply or completion columns to list all purchases', async () => {
    const data = view([{ componentName: 'not bound' }])
    data.fields = data.fields.filter(field => [id('projectNo'), id('active'), id('makeOrBuy')].includes(field.id))
    loadView.mockResolvedValue(data)
    const read = (value?: typeof choice) => readProcurementFollowUp('all_purchases', 'P1', target, value, current)
    expect(await read()).toMatchObject({ kind: 'choose', options: ['buy-id', 'make-id', '外购相似值'] })
    expect(loadView).toHaveBeenNthCalledWith(1, { ...target, offset: 0, limit: 1 })
    expect(await read(choice)).toMatchObject({
      kind: 'answer', matched: 1, distinctMaterials: null, rows: [{ label: null, group: 'purchased' }],
    })
    expect(loadView).toHaveBeenNthCalledWith(2, {
      ...target, offset: 0, limit: PROCUREMENT_PAGE_SIZE,
      viewerFilter: JSON.stringify({ conditions: [{ fieldId: id('projectNo'), operator: 'is', value: 'P1' }] }),
    })
    const dictionary = data.fields.find(field => field.id === id('makeOrBuy'))!
    dictionary.options = [{ value: 'new-id' }]
    expect(await read(choice)).toMatchObject({ kind: 'choose', options: ['new-id'] })
    dictionary.options = []
    expect(await read(choice)).toEqual({ kind: 'dictionary' })
  })

  it.each(['projectNo', 'active', 'makeOrBuy'] as const)('still requires the %s binding for all purchases', async key => {
    const data = view([{}])
    delete data.meta!.stockPreparationProcurementFields![key]
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('all_purchases', 'P1', target, choice, current))
      .toEqual({ kind: 'missing', fields: [key] })
  })

  it.each(['projectNo', 'makeOrBuy'])('does not use a hidden %s to answer all purchases', async key => {
    const data = view([{}])
    data.meta!.permissions!.fieldPermissions![id(key)].visible = false
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('all_purchases', 'P1', target, choice, current))
      .toEqual({ kind: 'missing', fields: [key] })
  })

  it('does not infer additional visible purchases from a raw page total', async () => {
    const data = view([{}])
    data.page!.hasMore = false
    loadView.mockResolvedValueOnce(data)
    const answer = await readProcurementFollowUp('all_purchases', 'P1', target, choice, current)
    expect(answer).toMatchObject({ kind: 'answer', windowMayBePartial: false, reviewed: 1, matched: 1 })
    expect(JSON.stringify(answer)).not.toContain('198765')
    expect(loadView).toHaveBeenCalledOnce()
  })

  it.each([
    [PROCUREMENT_PAGE_SIZE - 1, false],
    [PROCUREMENT_PAGE_SIZE, true],
    [PROCUREMENT_PAGE_SIZE + 1, true],
  ] as const)('bounds local inspection before filtering a %i-row response without paging metadata', async (size, partial) => {
    const data = view(Array.from({ length: size }, (_, i) => ({ active: i >= PROCUREMENT_PAGE_SIZE })))
    delete data.page
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toMatchObject({
      kind: 'answer', windowMayBePartial: partial, reviewed: 0, matched: 0, rows: [],
    })
    expect(loadView).toHaveBeenCalledOnce()
  })

  it.each([
    ['all_purchases', 3],
    ['unanswered_purchases', 2],
    ['unfinished_purchases', 2],
    ['unanswered_unfinished_purchases', 1],
  ] as const)('counts %s at the same project window boundary before applying status filters', async (intent, matched) => {
    const data = view([
      { procurementDone: true, procurementReply: '' },
      { procurementDone: false, procurementReply: 'received' },
      ...Array.from({ length: PROCUREMENT_PAGE_SIZE - 3 }, () => ({ makeOrBuy: 'make-id' })),
      { procurementDone: false, procurementReply: '', componentName: 'last visible' },
      { procurementDone: false, procurementReply: '', componentName: 'outside window' },
    ])
    delete data.page
    loadView.mockResolvedValueOnce(data)
    const answer = await readProcurementFollowUp(intent, 'P1', target, choice, current)
    expect(answer).toMatchObject({ kind: 'answer', reviewed: PROCUREMENT_PAGE_SIZE, matched, windowMayBePartial: true })
    if (answer.kind !== 'answer') throw Error('expected rows')
    expect(answer.rows.map(row => row.label)).toContain('last visible')
    expect(answer.rows.map(row => row.label)).not.toContain('outside window')
    expect(loadView).toHaveBeenCalledOnce()
  })

  it('asks which visible option means purchased and publishes no rows before clarification', async () => {
    loadView.mockResolvedValue(view([{ componentName: 'row detail' }]))
    const answer = await readProcurementFollowUp('unanswered_purchases', 'P1', target, undefined, current)
    expect(answer).toEqual({ kind: 'choose', source: { ...target, fieldId: id('makeOrBuy'), projectFieldId: id('projectNo') }, options: ['buy-id', 'make-id', '外购相似值'] })
    expect(loadView).toHaveBeenCalledWith({ ...target, offset: 0, limit: 1 })
  })

  it('counts blank replies for in-project active purchase rows, disambiguates undecided rows, and counts materials only by a reliable ID', async () => {
    loadView.mockResolvedValue(view([
      { componentSourceId: 'M1', procurementReply: ' \t ' }, { componentSourceId: 'M1', active: null },
      { componentSourceId: 'M2', procurementReply: '' }, { procurementReply: '已联系' }, { active: false }, { projectNo: 'P2' },
      { makeOrBuy: 'obsolete' }, { makeOrBuy: null }, { makeOrBuy: 'make-id' }, { makeOrBuy: '外购相似值' }, { procurementReply: {} },
    ]))
    const answer = await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)
    expect(answer).toMatchObject({ kind: 'answer', canSaveView: false, reviewed: 9, matched: 3, distinctMaterials: 2 })
    if (answer.kind !== 'answer') throw Error('expected rows')
    expect(answer.rows.map(row => row.group)).toEqual(['unanswered', 'unanswered', 'unanswered', 'unknown_class', 'unknown_class', 'unknown_reply'])
    expect(answer.rows[2].manual).toBe(true)
    expect(loadView).toHaveBeenCalledOnce()
    const query = loadView.mock.calls[0][0]
    expect(query).toMatchObject({ ...target, limit: 200, offset: 0 })
    expect(JSON.parse(query.viewerFilter!)).toEqual({ conditions: [{ fieldId: id('projectNo'), operator: 'is', value: 'P1' }] })
    expect(JSON.stringify(answer)).not.toContain('198765')
  })

  it.each(['unanswered_purchases', 'unfinished_purchases'] as const)('distinguishes same-name parts in %s without treating the drawing as identity', async intent => {
    loadView.mockResolvedValueOnce(view([
      { componentName: ' 支架 ', componentCode: ' A-01 ' },
      { componentName: '支架', componentCode: 'B-02' },
      { componentName: '支架', componentCode: '  ' },
      { componentName: ' ', componentCode: 'C-03' },
      { componentName: 'D-04', componentCode: ' D-04 ' },
      { componentName: null, componentCode: 42 },
    ].map(row => ({ ...row, procurementDone: false }))))
    const answer = await readProcurementFollowUp(intent, 'P1', target, choice, current)
    expect(answer).toMatchObject({ kind: 'answer', matched: 6, distinctMaterials: null })
    if (answer.kind !== 'answer') throw Error('expected rows')
    expect(answer.rows.map(row => row.label)).toEqual(['支架 · A-01', '支架 · B-02', '支架', 'C-03', 'D-04', null])
  })

  it('rechecks each optional label field and ignores hidden or unbound values even if returned', async () => {
    const data = view([{ componentName: '支架', componentCode: 'A-01' }])
    const permissions = data.meta!.permissions!.fieldPermissions!
    loadView.mockResolvedValue(data)
    const read = () => readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)
    expect(await read()).toMatchObject({ rows: [{ label: '支架 · A-01' }] })
    permissions[id('componentCode')].visible = false
    expect(await read()).toMatchObject({ rows: [{ label: '支架' }] })
    permissions[id('componentCode')].visible = true
    permissions[id('componentName')].visible = false
    expect(await read()).toMatchObject({ rows: [{ label: 'A-01' }] })
    delete data.meta!.stockPreparationProcurementFields!.componentCode
    expect(await read()).toMatchObject({ matched: 1, rows: [{ label: null }] })
  })

  it('derives shared-grid authoring from the current view configuration permission', async () => {
    const data = view([])
    data.meta!.permissions!.viewPermissions!.view.canConfigure = true
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toMatchObject({
      kind: 'answer', canSaveView: true, matched: 0,
    })
  })

  it('uses only boolean completion, retains missing dates, handles missing material identity', async () => {
    loadView.mockResolvedValue(view([
      { procurementDone: false, procurementReply: '供应商确认', procurementReplyDate: '2026-12-02' },
      { procurementDone: false, procurementReply: ' ' }, { procurementDone: null }, { procurementDone: 'false' },
      { procurementDone: true },
    ]))
    const answer = await readProcurementFollowUp('unfinished_purchases', 'P1', target, choice, current)
    expect(answer).toMatchObject({ kind: 'answer', matched: 2, distinctMaterials: null })
    if (answer.kind !== 'answer') throw Error('expected rows')
    expect(answer.rows.map(r => [r.group, r.replyDate])).toEqual([
      ['replied_unfinished', '2026-12-02'], ['unanswered_unfinished', null], ['unknown_done', null], ['unknown_done', null],
    ])
  })

  it('counts only the intersection of blank replies and confirmed unfinished rows, even for a view manager', async () => {
    const data = view([
      { procurementReply: null, procurementDone: false, componentSourceId: 'A', procurementReplyDate: 'old-date' },
      { procurementReply: ' \n', procurementDone: false, componentSourceId: 'A' },
      { procurementReply: 'answer', procurementDone: false },
      { procurementReply: 'answer', procurementDone: null },
      { procurementReply: null, procurementDone: true },
      { procurementReply: null, procurementDone: 'false' },
      { procurementReply: {}, procurementDone: false },
      { makeOrBuy: 'obsolete', procurementDone: false },
      { makeOrBuy: 'make-id', procurementDone: false },
    ])
    data.meta!.permissions!.viewPermissions!.view.canConfigure = true
    loadView.mockResolvedValueOnce(data)
    const result = await readProcurementFollowUp('unanswered_unfinished_purchases', 'P1', target, choice, current)
    expect(result).toMatchObject({ kind: 'answer', canSaveView: false, reviewed: 9, matched: 2, distinctMaterials: 1 })
    if (result.kind !== 'answer') throw Error('expected rows')
    expect(result.rows.map(row => row.group)).toEqual([
      'unanswered_unfinished', 'unanswered_unfinished', 'unknown_done', 'unknown_reply', 'unknown_class',
    ])
    expect(JSON.stringify(result)).not.toContain('old-date')
  })

  it.each(['procurementReply', 'procurementDone', 'procurementReplyDate'])('rechecks %s before a combined read', async field => {
    const data = view([{ componentName: 'Private part', procurementDone: false }])
    data.meta!.permissions!.fieldPermissions![id(field)].visible = false
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('unanswered_unfinished_purchases', 'P1', target, choice, current))
      .toEqual({ kind: 'missing', fields: [field] })
  })

  it('validates the view, each required field and option membership again after clarification', async () => {
    const data = view([{ procurementReply: 'private' }])
    data.meta!.permissions!.fieldPermissions![id('procurementReply')].visible = false
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toEqual({ kind: 'missing', fields: ['procurementReply'] })
    const wrongView = view()
    wrongView.view!.sheetId = 'other'
    loadView.mockResolvedValueOnce(wrongView)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toEqual({ kind: 'unavailable' })
    const deniedView = view()
    deniedView.meta!.permissions!.viewPermissions!.view.canAccess = false
    loadView.mockResolvedValueOnce(deniedView)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toEqual({ kind: 'unavailable' })
    loadView.mockResolvedValueOnce(view())
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, { ...choice, value: 'old-id' }, current)).toMatchObject({ kind: 'choose' })
    expect(capability).toHaveBeenCalledTimes(4)
  })

  it('handles an empty dictionary and a missing canonical binding, ignoring similarly named fields', async () => {
    const data = view()
    data.fields.find(f => f.id === id('makeOrBuy'))!.options = []
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toEqual({ kind: 'dictionary' })
    delete data.meta!.stockPreparationProcurementFields!.makeOrBuy
    data.fields.find(f => f.id === id('makeOrBuy'))!.name = '自制/外购'
    loadView.mockResolvedValueOnce(data)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toEqual({ kind: 'missing', fields: ['makeOrBuy'] })
  })

  it('makes no view request after disablement or a session switch during authorization', async () => {
    capability.mockResolvedValueOnce({ enabled: false, mode: 'disabled', canManage: true })
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, current)).toEqual({ kind: 'unavailable' })
    const switched = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    expect(await readProcurementFollowUp('unanswered_purchases', 'P1', target, choice, switched)).toEqual({ kind: 'unavailable' })
    expect(loadView).not.toHaveBeenCalled()
  })
})

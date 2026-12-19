import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildQianPurchaseAnalysis, qianPurchaseAnalysisSchema } from '../../src/services/qian-purchase-analysis'

const fixture = vi.hoisted(() => ({ rights: vi.fn(), read: vi.fn() }))
vi.mock('../../src/routes/univer-meta', () => ({}))
vi.mock('../../src/multitable/permission-service', () => ({
  resolveSheetCapabilitiesForAccess: fixture.rights,
}))
vi.mock('../../src/multitable/business-assistant-purchase-query', async original => ({
  ...await original<typeof import('../../src/multitable/business-assistant-purchase-query')>(),
  queryAssistantPurchases: fixture.read,
}))

const session = { userId: 'reader', permissions: [], isAdminRole: false, authenticatedTenantId: 'org' }
const source = {
  sheetId: 'private-sheet', viewId: 'private-view', projectNo: 'private-project', purchaseOption: 'private-option',
  intent: 'all_purchases', fieldId: 'choice', projectFieldId: 'project', filters: { report: 'suppliers' },
} as const
const input = { source, mode: 'summary', cloudModelId: 'a'.repeat(64), cloudConsent: true } as const
const details = { ...input, mode: 'details' } as const
const totals = { total: 11, completed: 0, unknown: 0, overdue: 11, dueSoon: 0, undated: 0, awaiting: 11, unclearReply: 0 }
const signals = { tier: 'urgent', state: 'overdue', response: 'awaiting' }
const row = {
  group: 'purchased', id: 'private-row', label: 'private-part', manual: true, supplier: 'private-supplier',
  replyDate: '2026-10-01', signals: { ...signals, due: '2026-10-31', memo: 'private-notes' },
}
const result = {
  ...source, reviewed: 13, matched: 11, distinctMaterials: 4, viewName: 'private-view-name',
  report: { totals: { ...totals, extra: 'private-extra' }, suppliers: ['private-supplier'], today: '2026-11-13' },
  amountCnyCents: 98532332, supplierGroups: [{ supplier: 'private-supplier', count: 11 }],
  rows: Array.from({ length: 11 }, () => row),
}
const expectedSummary = {
  intent: source.intent, reviewed: 13, matched: 11, distinctMaterials: 4, report: { totals },
}
const query = vi.fn()
function parsePrompt(prompt: string) {
  expect(prompt).not.toMatch(/private-|2026-|98532332|reader|org|a{64}/)
  return JSON.parse(prompt.split('\n').at(-1)!)
}

describe('Qian purchase analysis disclosure', () => {
  beforeEach(() => {
    fixture.rights.mockReset().mockResolvedValue({ sheetLiveness: 'live', capabilities: { canRead: true, canExport: true } })
    fixture.read.mockReset().mockResolvedValue(result)
  })

  it('rechecks the original purchase source as this caller and discloses counts only', async () => {
    expect(parsePrompt(await buildQianPurchaseAnalysis(query, session, input))).toEqual(expectedSummary)
    expect(fixture.rights).toHaveBeenCalledWith(query, source.sheetId, session)
    expect(fixture.read).toHaveBeenCalledWith(query, session, source)
  })

  it('includes only the first ten rows of enumerated states, never identities, dates or group names', async () => {
    expect(parsePrompt(await buildQianPurchaseAnalysis(query, session, details))).toEqual({
      ...expectedSummary, rows: Array.from({ length: 10 }, () => ({ group: 'purchased', signals })),
    })
  })

  it('keeps custom filter values local and does not synthesize unavailable statuses or counts', async () => {
    const filtered = { ...source, intent: 'unfinished_purchases', filters: { supplier: 'private-filter' } } as const
    fixture.read.mockResolvedValueOnce({
      ...result, report: undefined, matched: 1, distinctMaterials: null,
      rows: [{ ...row, group: 'replied_unfinished', signals: undefined }],
    })
    expect(parsePrompt(await buildQianPurchaseAnalysis(query, session, { ...details, source: filtered }))).toEqual({
      intent: filtered.intent, reviewed: 13, matched: 1, distinctMaterials: null, rows: [{ group: 'replied_unfinished' }],
    })
  })

  it.each([
    { cloudConsent: false }, { cloudConsent: undefined }, { cloudModelId: '' }, { mode: 'raw' },
    { prompt: 'private-input' }, { rows: [row] }, { report: totals },
    { source: { ...source, query: 'private-input' } }, { source: { ...source, intent: 'unsupported' } },
  ])('rejects invalid or caller-supplied data before querying %#', async patch => {
    const body = { ...input, ...patch }
    expect(qianPurchaseAnalysisSchema.safeParse(body).success).toBe(false)
    expect(await buildQianPurchaseAnalysis(query, session, body as typeof input)).toBe('')
    expect(fixture.rights).not.toHaveBeenCalled()
  })

  it.each([
    { sheetLiveness: 'deleted', capabilities: { canRead: true, canExport: true } },
    { sheetLiveness: 'live', capabilities: { canRead: false, canExport: true } },
    { sheetLiveness: 'live', capabilities: { canRead: true, canExport: false } },
  ])('requires a live readable and exportable source %#', async rights => {
    fixture.rights.mockResolvedValueOnce(rights)
    expect(await buildQianPurchaseAnalysis(query, session, input)).toBe('')
    expect(fixture.read).not.toHaveBeenCalled()
  })

  it('refuses a missing organization and never leaks private authorization errors', async () => {
    expect(await buildQianPurchaseAnalysis(query, { ...session, authenticatedTenantId: undefined }, input)).toBe('')
    expect(fixture.rights).not.toHaveBeenCalled()
    fixture.read.mockRejectedValueOnce(new Error('private-data'))
    expect(await buildQianPurchaseAnalysis(query, session, input)).toBe('')
  })

  it.each([
    { viewId: 'other' }, { projectNo: 'other' }, { sheetId: 'other' }, { reviewed: -1 }, { matched: 'private-data' },
    { report: { totals: { ...totals, unknown: 'private-data' } } }, { rows: [] }, { rows: [{ group: 'private-data' }] },
    { rows: [{ ...row, signals: { ...signals, response: 'private-data' } }] },
  ])('fails closed on a mismatched source or unrecognized model-facing value %#', async patch => {
    fixture.read.mockResolvedValueOnce({ ...result, ...patch })
    expect(await buildQianPurchaseAnalysis(query, session, details)).toBe('')
  })
})

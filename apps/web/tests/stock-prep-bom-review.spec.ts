import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { MetaViewData } from '../src/multitable/types'
import { multitableClient } from '../src/multitable/api/client'
import { readBomReviewCandidates } from '../src/services/integration/stockPreparation/bomReviewAssistant'

vi.mock('../src/multitable/api/client', () => ({ multitableClient: { loadAssistantView: vi.fn() } }))
const load = vi.mocked(multitableClient.loadAssistantView)
const target = { sheetId: 'sheet', viewId: 'view' }
const fields = { projectNo: 'project', componentCode: 'code', active: 'active', parentComponentCode: 'parent', path: 'path' }
const run = () => readBomReviewCandidates(target, 'P', 'B01', () => true)
function view(...overrides: Record<string, unknown>[]): MetaViewData {
  return { id: 'sheet', view: { id: 'view', sheetId: 'sheet', type: 'grid', name: 'Fill' },
    fields: Object.values(fields).map(id => ({ id, name: id, type: id === 'active' ? 'boolean' : 'string' })),
    rows: overrides.map((data, i) => ({ id: 'r' + i, version: 1, data: { project: 'P', code: 'B01', active: true, path: 'hidden path', ...data } })),
    meta: { stockPreparationBomReviewFields: fields, permissions: {
      viewPermissions: { view: { canAccess: true, canConfigure: false, canDelete: false } },
      fieldPermissions: Object.fromEntries(Object.values(fields).map(id => [id, { visible: !['path','active'].includes(id), readOnly: true }])),
    } },
  }
}

beforeEach(() => load.mockReset())
describe('BOM review candidates', () => {
  it('preserves each occurrence and checks exact scope, active state and visible evidence', async () => {
    load.mockResolvedValueOnce(view()).mockResolvedValueOnce(view({parent:'A'}, {parent:'B'}, {project:'Q'}, {code:'B010'}, {active:false}))
    const result = await run()
    expect(result.kind).toBe('answer')
    if (result.kind !== 'answer') throw Error('expected candidates')
    expect(result.rows.map(row => [row.id, row.parent, row.path])).toEqual([['r0','A',undefined], ['r1','B',undefined]])
    expect(JSON.parse(load.mock.calls[1][0].viewerFilter!)).toEqual({ conditions: [
      { fieldId: 'project', operator: 'is', value: 'P' }, { fieldId: 'code', operator: 'is', value: 'B01' },
    ] })
  })

  it('returns no candidates when the drawing field is hidden', async () => {
    const denied = view()
    denied.meta!.permissions!.fieldPermissions!.code.visible = false
    load.mockResolvedValue(denied)
    expect(await run()).toEqual({kind:'missing'})
    expect(load).toHaveBeenCalledOnce()
  })

  it('rejects revoked view access between reads', async () => {
    const revoked = view({})
    revoked.meta!.permissions!.viewPermissions!.view.canAccess = false
    load.mockResolvedValueOnce(view()).mockResolvedValueOnce(revoked)
    expect(await run()).toEqual({kind:'unavailable'})
  })
})

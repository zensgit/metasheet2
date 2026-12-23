import { beforeEach, describe, expect, it, vi } from 'vitest'
import { multitableClient } from '../src/multitable/api/client'
import type { MetaViewData } from '../src/multitable/types'
import { apiFetch } from '../src/utils/api'
import { readStockPreparationHandoff, type StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'
import { readOperationsAnswer } from '../src/services/integration/stockPreparation/operationsAssistant'

vi.mock('../src/multitable/api/client', () => ({ multitableClient: { businessAssistantCapabilities: vi.fn(), loadAssistantView: vi.fn() } }))
vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/projectBoard', () => ({ readStockPreparationHandoff: vi.fn() }))

const capabilities = vi.mocked(multitableClient.businessAssistantCapabilities)
const loadView = vi.mocked(multitableClient.loadAssistantView)
const fetch = vi.mocked(apiFetch)
const handoff = vi.mocked(readStockPreparationHandoff)
const current = () => true
const board = { tenantId: 'tenant-a', projectNo: 'P1', assistantEnabled: true, pullTargetReady: true,
  fillTarget: { sheetId: 'sheet', viewId: 'fill' } } as StockPreparationProjectBoard
const scope = { tenantId: 'tenant-a' }
const cursor = { configured: true, projectNo: 'P1', currentStepKey: 'final_review', stepIndex: 5,
  stepCount: 6, terminal: true, completed: false, isCurrentHandler: false }
const summary = (answer: Awaited<ReturnType<typeof readOperationsAnswer>>) => JSON.stringify(answer)
const job = (changes: Record<string, unknown> = {}) => ({
  status: 'succeeded', finishedAt: '2026-12-12T01:00:00.000Z',
  result: { evidence: { actionId: 'plm.stock-preparation.pull-bom.v1', projectNoPresent: true,
    expansion: { status: 'failed', valid: false, largeBom: false, errorTypes: ['missing_component'] } },
  missingComponents: { distinctCount: 1, probeCount: 4, truncated: false,
    items: [{ componentSourceId: 'BOLT-MISSING', parentSourceId: 'ROOT', bomId: 'BOM',
      path: '["ROOT","BOLT-MISSING"]', depth: 1, occurrenceCount: 2, parentCount: 1 }] } },
  ...changes,
})
const response = (data: unknown, status = 200) => new Response(JSON.stringify({ ok: status < 400, data }), { status })

function warehouseView(rows: Array<{ project?: string; active?: unknown; done?: unknown }> = []): MetaViewData {
  return {
    id: 'sheet', view: { id: 'fill', sheetId: 'sheet', name: '当前视图', type: 'grid' },
    fields: [{ id: 'p', name: '任意项目列名', type: 'string' }, { id: 'a', name: '任意有效列名', type: 'boolean' }, { id: 'w', name: '任意仓库列名', type: 'boolean' }],
    rows: rows.map((row, index) => ({ id: `row-${index}`, version: 1, data: { p: row.project ?? 'P1',
      a: Object.prototype.hasOwnProperty.call(row, 'active') ? row.active : true, w: row.done } })),
    meta: { stockPreparationProcurementFields: { projectNo: 'p', active: 'a', warehouseDone: 'w' },
      permissions: { viewPermissions: { fill: { canAccess: true, canConfigure: false, canDelete: false } },
        fieldPermissions: { p: { visible: true, readOnly: true }, a: { visible: false, readOnly: true }, w: { visible: true, readOnly: true } } } },
    page: { offset: 0, limit: 200, total: 998877, hasMore: true },
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  capabilities.mockResolvedValue({ enabled: true, mode: 'inherit', canManage: false })
  handoff.mockResolvedValue(cursor)
  fetch.mockResolvedValue(response(job()))
  loadView.mockResolvedValue(warehouseView())
})

describe('read-only Qian operational questions', () => {
  it('distinguishes a terminal handoff stage from completion and from warehouse work', async () => {
    const result = await readOperationsAnswer('handoff_status', board, scope, current)
    expect(result.kind).toBe('answer')
    expect(summary(result)).toContain('终审')
    expect(summary(result)).toContain('尚未完成最后交接')
    expect(summary(result)).toContain('行级完成情况需要分别核对')
    expect(handoff).toHaveBeenCalledWith({ tenantId: 'tenant-a', projectNo: 'P1' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('accepts the real completed cursor and the first configured stage', async () => {
    handoff.mockResolvedValueOnce({ ...cursor, completed: true, stepIndex: cursor.stepCount,
      currentStepKey: null, terminal: false, isCurrentHandler: false })
    expect(summary(await readOperationsAnswer('handoff_status', board, scope, current))).toContain('项目已完成最后一步交接')
    handoff.mockResolvedValueOnce({ ...cursor, currentStepKey: 'prep_entry', stepIndex: 0, terminal: false })
    expect(summary(await readOperationsAnswer('handoff_status', board, scope, current))).toContain('备料填写')
  })

  it('explains an unconfigured handoff without inventing a department', async () => {
    handoff.mockResolvedValueOnce(null)
    expect(summary(await readOperationsAnswer('handoff_status', board, scope, current))).toContain('未配置')
  })

  it.each([
    { completed: true, stepIndex: 5, currentStepKey: null, terminal: false },
    { completed: true, stepIndex: 7, currentStepKey: null, terminal: false },
    { completed: true, stepIndex: 6, currentStepKey: 'final_review', terminal: false },
    { completed: true, stepIndex: 6, currentStepKey: null, terminal: true },
    { completed: true, stepIndex: 6, currentStepKey: null, terminal: false, isCurrentHandler: true },
    { completed: false, stepIndex: 6, currentStepKey: null, terminal: false },
    { completed: false, stepIndex: null, currentStepKey: null, terminal: false },
    { completed: false, stepIndex: 2, currentStepKey: 'planning', terminal: true },
    { completed: false, stepIndex: 5, currentStepKey: 'final_review', terminal: false },
  ])('refuses inconsistent handoff terminal state %j', async state => {
    handoff.mockResolvedValueOnce({ ...cursor, ...state })
    expect(await readOperationsAnswer('handoff_status', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('hides refused, mismatched and malformed handoff results', async () => {
    handoff.mockRejectedValueOnce(new Error('restricted department literal'))
    expect(await readOperationsAnswer('handoff_status', board, scope, current)).toEqual({ kind: 'unavailable' })
    handoff.mockResolvedValueOnce({ ...cursor, projectNo: 'OTHER' })
    expect(await readOperationsAnswer('handoff_status', board, scope, current)).toEqual({ kind: 'unavailable' })
    handoff.mockResolvedValueOnce({ ...cursor, stepIndex: 9 })
    expect(await readOperationsAnswer('handoff_status', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('requires the assistant policy and current tenant before any operational read', async () => {
    capabilities.mockResolvedValueOnce({ enabled: false, mode: 'disabled', canManage: false })
    expect(await readOperationsAnswer('missing_components', board, scope, current)).toEqual({ kind: 'unavailable' })
    expect(fetch).not.toHaveBeenCalled()
    expect(await readOperationsAnswer('handoff_status', board, { tenantId: 'other' }, current)).toEqual({ kind: 'unavailable' })
    expect(handoff).not.toHaveBeenCalled()
  })

  it('discards a completed response after session invalidation or policy revocation', async () => {
    let live = true
    handoff.mockImplementationOnce(async () => { live = false; return cursor })
    expect(await readOperationsAnswer('handoff_status', board, scope, () => live)).toEqual({ kind: 'unavailable' })
    capabilities.mockResolvedValueOnce({ enabled: true, mode: 'inherit', canManage: false })
      .mockResolvedValueOnce({ enabled: false, mode: 'disabled', canManage: false })
    expect(await readOperationsAnswer('missing_components', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('reads only a previous caller-owned preview and identifies its time and BOM-library meaning', async () => {
    const answer = await readOperationsAnswer('missing_components', board, scope, current)
    expect(answer.kind).toBe('answer')
    expect(summary(answer)).toContain('BOLT-MISSING')
    expect(summary(answer)).toContain('ROOT / BOLT-MISSING')
    expect(summary(answer)).toContain('2 occurrences')
    expect(summary(answer)).toContain('2026-12-12T01:00:00.000Z')
    expect(summary(answer)).toContain('不代表库存短缺')
    expect(summary(answer)).toContain('1 种缺失零件')
    const [url, options] = fetch.mock.calls[0]
    expect(String(url)).toContain('/dry-run-jobs?')
    expect(String(url)).toContain('projectNo=P1')
    expect(String(url)).toContain('includeMissingComponents=true')
    expect(options).toEqual({ cache: 'no-store' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('never presents a truncated list or incomplete expansion as the complete project count', async () => {
    const payload = job()
    payload.result.missingComponents.distinctCount = 230
    payload.result.missingComponents.truncated = true
    fetch.mockResolvedValueOnce(response(payload))
    const answer = await readOperationsAnswer('missing_components', board, scope, current)
    expect(summary(answer)).toContain('展示 1 项')
    expect(summary(answer)).toContain('1 verifiable missing component.')
    expect(summary(answer)).toContain('不能据此判断项目完整缺件数')
    expect(summary(answer)).not.toContain('230')
  })

  it('accepts a missing root component whose parent and BOM references are null', async () => {
    const payload = job()
    const root = { componentSourceId: 'ROOT-MISSING', parentSourceId: null, bomId: null,
      path: '["ROOT-MISSING"]', depth: 0, occurrenceCount: 1, parentCount: 1 }
    fetch.mockResolvedValueOnce(response({ ...payload, result: { ...payload.result,
      missingComponents: { distinctCount: 1, probeCount: 1, truncated: false, items: [root] } } }))
    const answer = await readOperationsAnswer('missing_components', board, scope, current)
    expect(answer.kind).toBe('answer')
    expect(summary(answer)).toContain('ROOT-MISSING')
    expect(summary(answer)).toContain('1 种缺失零件')
  })

  it('accepts a numeric BOM identifier while refusing an object identifier', async () => {
    const payload = job()
    const original = payload.result.missingComponents.items[0]
    const withBom = (bomId: unknown) => response({ ...payload, result: { ...payload.result,
      missingComponents: { ...payload.result.missingComponents, items: [{ ...original, bomId }] } } })
    fetch.mockResolvedValueOnce(withBom(3456))
    expect((await readOperationsAnswer('missing_components', board, scope, current)).kind).toBe('answer')
    fetch.mockResolvedValueOnce(withBom({ private: 'do-not-show' }))
    expect(await readOperationsAnswer('missing_components', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('can report no missing components only for an explicitly complete successful expansion', async () => {
    const payload = { status: 'succeeded', finishedAt: '2026-12-12T01:00:00Z', result: {
      evidence: { actionId: 'plm.stock-preparation.pull-bom.v1', projectNoPresent: true,
        expansion: { valid: true, status: 'expanded', largeBom: false, errorTypes: [] } },
    } }
    fetch.mockResolvedValueOnce(response(payload))
    expect(summary(await readOperationsAnswer('missing_components', board, scope, current))).toContain('完整试算没有发现缺失')
    payload.result.evidence.expansion.valid = false
    fetch.mockResolvedValueOnce(response(payload))
    expect(summary(await readOperationsAnswer('missing_components', board, scope, current))).toContain('当前没有可核对的完整缺件清单')
  })

  it.each(['running', 'failed'])('explains a %s job without offering a writable sync as a preview', async status => {
    fetch.mockResolvedValueOnce(response(job({ status })))
    const answer = await readOperationsAnswer('missing_components', board, scope, current)
    expect(answer).toMatchObject({ kind: 'answer' })
    expect(answer).not.toHaveProperty('action')
    expect(summary(answer)).toContain('该流程可能写入备料表')
    expect(summary(await readOperationsAnswer('missing_components', board, scope, () => false))).not.toContain('BOLT-MISSING')
  })

  it('explains a missing report without treating a denied job as empty or offering sync navigation', async () => {
    fetch.mockResolvedValueOnce(response(null, 404))
    const answer = await readOperationsAnswer('missing_components', board, scope, current)
    expect(answer).toMatchObject({ kind: 'answer' })
    expect(answer).not.toHaveProperty('action')
    fetch.mockResolvedValueOnce(response({ restricted: 'do-not-show' }, 403))
    expect(await readOperationsAnswer('missing_components', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('rejects malformed missing-component values and unrelated action evidence', async () => {
    const payload = job()
    payload.result.missingComponents.distinctCount = -1
    fetch.mockResolvedValueOnce(response(payload))
    expect(await readOperationsAnswer('missing_components', board, scope, current)).toEqual({ kind: 'unavailable' })
    payload.result.evidence.actionId = 'other-action'
    fetch.mockResolvedValueOnce(response(payload))
    expect(await readOperationsAnswer('missing_components', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('counts only visible active project rows and preserves unknown warehouse values', async () => {
    const data = warehouseView([{ done: true }, { done: false }, { done: null }, { done: 'true' },
      { done: false, active: false }, { done: false, project: 'OTHER' }])
    loadView.mockResolvedValue(data)
    const answer = await readOperationsAnswer('warehouse_status', board, scope, current)
    expect(summary(answer)).toContain('仓库完成 1 行、未完成 1 行、状态未知 2 行')
    expect(summary(answer)).toContain('最多 200 行')
    expect(summary(answer)).toContain('不能证明全项目仓库已完成')
    expect(summary(answer)).not.toContain('998877')
    expect(loadView.mock.calls[1][0]).toMatchObject({ sheetId: 'sheet', viewId: 'fill', limit: 200,
      viewerFilter: JSON.stringify({ conditions: [{ fieldId: 'p', operator: 'is', value: 'P1' }] }) })
  })

  it('does not expose warehouse counts through a denied or replaced field', async () => {
    const hidden = warehouseView([{ done: false }])
    hidden.meta!.permissions!.fieldPermissions!.w.visible = false
    loadView.mockResolvedValueOnce(hidden)
    expect(await readOperationsAnswer('warehouse_status', board, scope, current)).toEqual({ kind: 'unavailable' })
    expect(loadView).toHaveBeenCalledOnce()
    const replaced = warehouseView([{ done: false }])
    replaced.meta!.stockPreparationProcurementFields!.warehouseDone = 'replacement'
    loadView.mockResolvedValueOnce(warehouseView()).mockResolvedValueOnce(replaced)
    expect(await readOperationsAnswer('warehouse_status', board, scope, current)).toEqual({ kind: 'unavailable' })
  })

  it('keeps null, absent and malformed active flags out of the valid warehouse counts', async () => {
    loadView.mockResolvedValue(warehouseView([
      { done: false }, { done: false, active: null }, { done: true, active: undefined }, { done: false, active: 'true' },
    ]))
    const answer = await readOperationsAnswer('warehouse_status', board, scope, current)
    expect(summary(answer)).toContain('仓库完成 0 行、未完成 1 行、状态未知 0 行')
    expect(summary(answer)).toContain('另有 3 行的有效状态无法核实')
  })
})

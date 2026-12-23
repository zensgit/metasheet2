import { beforeEach, describe, expect, it, vi } from 'vitest'
import { multitableClient } from '../src/multitable/api/client'
import { readChangeExplanation } from '../src/services/integration/stockPreparation/changeAssistant'
import { getStockPreparationSnapshotDiff, listStockPreparationSnapshotBatches, type StockPreparationSnapshotBatchSummary } from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import { createStockPrepRefreshQueueApi } from '../src/services/integration/stockPreparation/refreshQueue'
import type { StockPreparationProjectBoard } from '../src/services/integration/stockPreparation/projectBoard'
import type { StockPrepChangePlanPage } from '../src/services/integration/stockPreparation/refreshChangePlan'

vi.mock('../src/multitable/api/client', () => ({ multitableClient: { businessAssistantCapabilities: vi.fn(), loadAssistantView: vi.fn() } }))
vi.mock('../src/services/integration/stockPreparation/bomSnapshotDiff', () => ({ listStockPreparationSnapshotBatches: vi.fn(), getStockPreparationSnapshotDiff: vi.fn() }))
vi.mock('../src/services/integration/stockPreparation/refreshQueue', () => ({ createStockPrepRefreshQueueApi: vi.fn() }))

const scope = { tenantId: 'synthetic' }
const target = { sheetId: 's', viewId: 'v' }
const board = {
  assistantEnabled: true, tenantId: 'own-tenant', projectNo: 'P1', projectId: 'p', fillTarget: target, directoryReady: true, archivedSnapshotPresent: true,
  pullBatch: { enabled: true, ready: true, firstPullBatchRule: 'predecessor_suffix', latest: null, batchCount: 0 },
  refresh: { readable: true, status: 'change_pending_review', governed: 'pilot', settled: false, exportAllowed: false, counts: {} },
} as StockPreparationProjectBoard
const snapshot = (id: string, version: number): StockPreparationSnapshotBatchSummary => ({
  snapshotBatchId: id, snapshotVersion: version, snapshotStatus: 'active', incomplete: false, lineCount: 1, createdAtPresent: true, syncRunId: `run-${id}`,
})
const archive = (b = board) => readChangeExplanation('archive_changes', b, scope, true, () => true)
const live = (canReadPlan: boolean) => readChangeExplanation('live_changes', board, scope, canReadPlan, () => true)
const list = vi.mocked(listStockPreparationSnapshotBatches)
const diff = vi.mocked(getStockPreparationSnapshotDiff)
const plan = vi.fn<[], Promise<StockPrepChangePlanPage>>()
const cap = vi.mocked(multitableClient.businessAssistantCapabilities)
const load = vi.mocked(multitableClient.loadAssistantView)
const zero = { added: 0, removed: 0, quantityChanged: 0, unitChanged: 0, versionChanged: 0, pathChanged: 0, missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0, materialChanged: 0 }
const page = { index: 0, count: 1, size: 100, next: null }
const planPage = () => ({
  refresh: { readable: true, status: 'change_pending_review', pilot: true },
  proposal: { holdIds: [], candidates: [], recordCount: 4, recordPage: page, records: [] },
  current: { confirmed: null, written: { id: 'written-id', status: 'written', recordCount: 6, writeRecordCount: 3, absorbedChangePlanIds: ['previous-id'], recordPage: page, records: [
    { recordId: 'visible', present: true, fields: { 'private-field': { before: 'private-old' } } },
    { recordId: 'other-project', present: true }, { recordId: 'denied', present: true }, { recordId: 'removed', present: false },
  ] } },
}) as unknown as StockPrepChangePlanPage

beforeEach(() => {
  vi.resetAllMocks()
  cap.mockResolvedValue({ enabled: true, canManage: false, mode: 'inherit' })
  vi.mocked(createStockPrepRefreshQueueApi).mockReturnValue({ readChangePlan: plan } as unknown as ReturnType<typeof createStockPrepRefreshQueueApi>)
})

describe('authorized project change explanations', () => {
  it('scopes both reads to the internal project and compares the nearest available version across a gap', async () => {
    list.mockResolvedValue({ projectId: 'p', batchCount: 3, batches: [snapshot('new', 8), snapshot('base', 3), snapshot('old', 1)] })
    diff.mockResolvedValue({ snapshotBatchId: 'new', baseSnapshotBatchId: 'base', blockingExceptionCount: 0, changeCounts: { ...zero, added: 1, unitChanged: 2, quantityChanged: 2 } })
    const result = await archive()
    expect(list).toHaveBeenCalledWith({ tenantId: 'own-tenant', projectId: 'p' }, { cache: 'no-store' })
    expect(diff).toHaveBeenCalledWith('new', { tenantId: 'own-tenant', projectId: 'p' }, { cache: 'no-store' })
    expect(result.lines.map(l => l.zh)).toEqual(['归档快照第 3 版 → 第 8 版。', '新增 · 1', '用量变化 · 2', '单位变化 · 2', '一条记录可能涉及多类变化，请分别核对各类计数。'])
    expect(result.evidence).toEqual([])
    expect(plan).not.toHaveBeenCalled()
  })

  it('reports comparable specification changes without guessing missing counts or showing raw values', async () => {
    list.mockResolvedValue({ projectId: 'p', batchCount: 2, batches: [snapshot('new', 2), snapshot('base', 1)] })
    const pair = { snapshotBatchId: 'new', baseSnapshotBatchId: 'base', blockingExceptionCount: 0 }
    const extra = { specChanged: 2, quantityChanged: 1, spec: 'SYN-PRIVATE-SPEC' }
    diff.mockResolvedValueOnce({ ...pair, changeCounts: { ...zero, ...extra } })
    const result = await archive()
    expect(result.lines.map(l => l.zh)).toContain('规格变化 · 2')
    expect(result.lines.map(l => l.en)).toContain('Quantity changed · 1')
    expect(JSON.stringify(result)).toContain('两侧都有规格')
    expect(JSON.stringify(result)).not.toContain(extra.spec)
    expect(result.evidence).toEqual([])
    diff.mockResolvedValueOnce({ ...pair, changeCounts: { ...zero, specChanged: 0 } })
    expect((await archive()).lines.map(l => l.en)).toContain('All reported change counts are zero.')
    diff.mockResolvedValueOnce({ ...pair, changeCounts: { ...zero, specChanged: -1 } })
    await expect(archive()).rejects.toThrow()
  })

  it('fails closed on ambiguous latest versions, project mismatch, incomplete batches and mismatched predecessors', async () => {
    const latest = snapshot('new', 2)
    for (const [projectId, batches] of [
      ['p', [latest, snapshot('second', 2)]], ['other', [latest]], ['p', [{ ...latest, incomplete: true }]],
    ] as const) {
      list.mockResolvedValueOnce({ projectId, batches: [...batches], batchCount: batches.length })
      await expect(archive()).rejects.toThrow()
    }
    expect(diff).not.toHaveBeenCalled()
    list.mockResolvedValueOnce({ projectId: 'p', batches: [latest], batchCount: 1 })
    diff.mockResolvedValueOnce({ snapshotBatchId: 'new', baseSnapshotBatchId: 'other-project-batch', changeCounts: zero, blockingExceptionCount: 0 })
    await expect(archive()).rejects.toThrow()
  })

  it('requires the internal project handle even when the public project number is present', async () => {
    await expect(archive({ ...board, projectId: null })).rejects.toThrow()
    expect(list).not.toHaveBeenCalled()
    expect(diff).not.toHaveBeenCalled()
  })

  it('rejects an incomplete or tied nearest predecessor and any unranked archive', async () => {
    const latest = snapshot('new', 8)
    const nearest = snapshot('base', 3)
    for (const batches of [
      [latest, nearest, snapshot('tied', 3), snapshot('older', 1)],
      [latest, { ...nearest, incomplete: true }, snapshot('older', 1)],
      [latest, nearest, snapshot('unranked', 0)],
      [latest, nearest, { ...snapshot('missing-version', 1), snapshotVersion: undefined } as unknown as StockPreparationSnapshotBatchSummary],
      [snapshot('unranked', 0)],
    ]) {
      list.mockResolvedValueOnce({ projectId: 'p', batches, batchCount: batches.length })
      await expect(archive()).rejects.toThrow()
    }
    expect(diff).not.toHaveBeenCalled()
  })

  it('refuses a diff that skips an existing predecessor, omits it or names another current batch', async () => {
    const batches = [snapshot('new', 8), snapshot('nearest', 5), snapshot('older', 2)]
    list.mockResolvedValue({ projectId: 'p', batchCount: batches.length, batches })
    for (const pair of [
      { snapshotBatchId: 'new', baseSnapshotBatchId: 'older' },
      { snapshotBatchId: 'new', baseSnapshotBatchId: null },
      { snapshotBatchId: 'other', baseSnapshotBatchId: 'nearest' },
    ]) {
      diff.mockResolvedValueOnce({ ...pair, changeCounts: zero, blockingExceptionCount: 0 })
      await expect(archive()).rejects.toThrow()
    }
  })

  it('distinguishes the first archive and no archive from zero changed rows', async () => {
    expect((await archive({ ...board, archivedSnapshotPresent: false })).lines[0].en).toContain('no archived snapshot')
    expect(list).not.toHaveBeenCalled()
    list.mockResolvedValue({ projectId: 'p', batches: [snapshot('first', 1)], batchCount: 1 })
    diff.mockResolvedValue({ snapshotBatchId: 'first', baseSnapshotBatchId: null, changeCounts: { ...zero, added: 1 }, blockingExceptionCount: 0 })
    const result = await archive()
    expect(result.lines[0].en).toContain('No previous version')
    expect(result.lines[0].zh).toContain('以空清单为基准')
    expect(result.lines[0].zh).toContain('“新增”表示首次收录')
  })

  it('reports counts from the live plan and verifies current records by project, explicit id and authorized view', async () => {
    plan.mockResolvedValue(planPage())
    load.mockResolvedValue({
      id: 's', view: { id: 'v', sheetId: 's', name: 'fill', type: 'grid' }, fields: [],
      rows: ['visible', 'removed', 'other-project', 'same-material-other-position'].map(id => ({
        id, version: 1, data: { project: id === 'other-project' ? 'P2' : 'P1', material: 'identical-code', name: 'synthetic-part' },
      })),
      meta: { stockPreparationProcurementFields: { projectNo: 'project', componentName: 'name' }, permissions: {
        viewPermissions: { v: { canAccess: true, canConfigure: false, canDelete: false } },
        fieldPermissions: { project: { visible: true, readOnly: true }, name: { visible: true, readOnly: true } },
        rowActionOverrides: { visible: { manualSupplement: true, canComment: false, canDelete: false, canEdit: false } },
      } },
    })
    const result = await live(true)
    expect(plan).toHaveBeenCalledWith('P1')
    expect(result.lines.map(l => l.zh)).toEqual(expect.arrayContaining(['提议变更涉及 4 行。', '待复核的计划涉及 6 行。', '其中计划写入 3 行。实际结果请核对执行历史和当前表值。']))
    expect(JSON.stringify(result.lines)).not.toMatch(/实际写入|已写入|rows written/)
    expect(JSON.stringify(result)).not.toContain('private-old')
    expect(JSON.stringify(result)).toContain('这一位置的需求')
    expect(result.evidence).toEqual([{ id: 'visible', label: 'synthetic-part', manual: true }])
  })

  it('refuses inconsistent review counts before looking up any current row', async () => {
    const inconsistent = planPage()
    inconsistent.current.written!.writeRecordCount = 7
    plan.mockResolvedValueOnce(inconsistent)
    await expect(live(true)).rejects.toThrow()
    expect(load).not.toHaveBeenCalled()
  })

  it('keeps board status available without pull-tier access and never fetches the private plan', async () => {
    const result = await live(false)
    expect(result.source.en).toContain('Project board')
    expect(result.lines[0].zh).toContain('变更待复核')
    expect(plan).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
  })

  it('requires a bound target and drops a legacy artifact read if sheet policy was revoked during it', async () => {
    await expect(archive({ ...board, fillTarget: null })).rejects.toThrow()
    expect(list).not.toHaveBeenCalled()
    cap.mockResolvedValueOnce({ enabled: true, mode: 'inherit', canManage: false })
      .mockResolvedValueOnce({ enabled: false, mode: 'disabled', canManage: false })
    list.mockResolvedValueOnce({ projectId: 'p', batches: [snapshot('first', 1)], batchCount: 1 })
    diff.mockResolvedValueOnce({ snapshotBatchId: 'first', baseSnapshotBatchId: null, changeCounts: zero, blockingExceptionCount: 0 })
    await expect(archive()).rejects.toThrow()
  })

  it('rechecks sheet policy, stale operation and plan status before returning sources', async () => {
    cap.mockResolvedValueOnce({ enabled: false, mode: 'disabled', canManage: true })
    await expect(archive()).rejects.toThrow()
    expect(list).not.toHaveBeenCalled()
    await expect(readChangeExplanation('live_changes', board, scope, true, vi.fn().mockReturnValueOnce(true).mockReturnValue(false))).rejects.toThrow()
    expect(plan).not.toHaveBeenCalled()
    const changed = planPage()
    changed.refresh.status = 'executing'
    plan.mockResolvedValueOnce(changed)
    await expect(live(true)).rejects.toThrow()
    expect(load).not.toHaveBeenCalled()
  })
})

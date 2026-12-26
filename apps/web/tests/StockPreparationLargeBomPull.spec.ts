import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { STOCK_PREPARATION_PULL_BOM_ACTION_ID } from '../src/services/integration/stockPreparation/projectSync'

// 大 BOM 后台通道 — the RUN. Mirrors StockPreparationProjectSync.spec.ts's shape: an injected API
// double, no fetch, no DOM. This is the fix for the audit's second dead-end — a `large_bom_bounded`
// SKIP used to be the end of the story; this module drives the background channel that already
// existed server-side (stock-preparation-large-bom-jobs.cjs) but nothing on the operator surface
// ever called.
//
// The guarantees this suite exists to keep RED-witnessable:
//
//   L-1 A `large_bom_bounded` run transitions through queued -> expanding -> (plan) -> applying and
//       renders progress at every tick, ending in `done` with rows landed.
//   L-2 A post-expansion plan holding rows for a person routes to `confirm_required` and NEVER calls
//       the apply-job-start route — exactly projectSync.ts's "never auto-accept a hold" rule, applied
//       to the large-BOM plan instead of the small one.
//   L-3 A failed terminal state at ANY stage renders through a CLAMPED error code, never a raw one.
//   L-4 POLLING STOPS ON TERMINAL STATES: the tick budgets are real bounds, not decoration, and no
//       stage calls `wait` or the API again once a terminal status lands.
//   L-5 「几条都留着」: a plan with kept rows starts its write only on a yes that names the groups and rows shown; every
//       other plan starts it exactly as before.

const wireFetch = vi.fn()
vi.mock('../src/utils/api', () => ({ apiFetch: (...args: unknown[]) => wireFetch(...args) }))

import {
  StockPreparationProjectSyncCallError,
  createStockPreparationLargeBomJobApi,
  largeBomApplyCountsOf,
  largeBomExpansionPercent,
  runStockPreparationLargeBomPull,
  type StockPreparationLargeBomApplyJob,
  type StockPreparationLargeBomExpansionJob,
  type StockPreparationLargeBomJobApi,
  type StockPreparationLargeBomPullState,
} from '../src/services/integration/stockPreparation/largeBomPull'

const PROJECT_NO = 'P2026-777'

function instantWait(): (ms: number) => Promise<void> {
  return vi.fn().mockResolvedValue(undefined)
}

function expansionJob(overrides: Partial<StockPreparationLargeBomExpansionJob> = {}): StockPreparationLargeBomExpansionJob {
  return {
    jobId: 'large-bom-expansion-1',
    status: 'queued',
    authoritative: false,
    ...overrides,
  }
}

function applyJob(overrides: Partial<StockPreparationLargeBomApplyJob> = {}): StockPreparationLargeBomApplyJob {
  return {
    jobId: 'large-bom-apply-1',
    status: 'queued',
    counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 },
    ...overrides,
  }
}

/** A double whose `runExpansion` needs exactly `ticks` calls to reach `completed`. */
function makeApi(overrides: Partial<StockPreparationLargeBomJobApi> = {}): StockPreparationLargeBomJobApi {
  return {
    startExpansion: vi.fn().mockResolvedValue(expansionJob()),
    runExpansion: vi.fn().mockResolvedValue(expansionJob({
      status: 'completed',
      authoritative: true,
      progress: { rowsExpanded: 4000, readCount: 4200, frontierRemaining: 0, completedChunks: 1 },
      budgets: { maxRows: 5000, maxPages: 50, maxReadCount: 6000, maxElapsedMs: 60000, maxDepth: 20, maxArtifactChunks: 1 },
    })),
    planExpansion: vi.fn().mockResolvedValue(expansionJob({
      status: 'completed',
      authoritative: true,
      evidence: { plan: { counts: { add: 400, update: 100, skip: 50, inactive: 0, manual_confirm: 0 } } },
    })),
    startApply: vi.fn().mockResolvedValue(applyJob()),
    runApplyChunk: vi.fn().mockResolvedValue(applyJob({
      status: 'succeeded',
      counts: { created: 400, updated: 100, inactive: 0, skipped: 50, held: 0, failed: 0 },
    })),
    ...overrides,
  } as StockPreparationLargeBomJobApi
}

describe('大 BOM 后台通道 — the pull run', () => {
  // ---- L-1 -------------------------------------------------------------------------------------
  it('L-1: queued -> expanding -> planning -> applying -> done, with progress rendered at every tick', async () => {
    const api = makeApi()
    const wait = instantWait()
    const seen: string[] = []
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, {
      wait,
      onUpdate: (next) => seen.push(next.phase),
    })

    expect(state.phase).toBe('done')
    expect(state.imported).toBe(true)
    expect(state.jobId).toBe('large-bom-expansion-1')
    expect(state.applyJobId).toBe('large-bom-apply-1')
    expect(state.expansionStatus).toBe('completed')
    expect(state.applyStatus).toBe('succeeded')
    expect(state.percent).toBe(80) // 4000 / 5000
    expect(state.applyCounts).toEqual({ created: 400, updated: 100, inactive: 0, skipped: 50, held: 0, failed: 0 })
    expect(state.manualConfirmCount).toBe(0)
    expect(state.errorCode).toBeNull()

    // Every non-terminal phase actually rendered, in order, before the terminal one.
    expect(seen[0]).toBe('queued')
    expect(seen).toContain('expanding')
    expect(seen).toContain('planning')
    expect(seen).toContain('applying')
    expect(seen[seen.length - 1]).toBe('done')

    expect(api.startExpansion).toHaveBeenCalledWith(PROJECT_NO)
    expect(api.planExpansion).toHaveBeenCalledWith('large-bom-expansion-1')
    expect(api.startApply).toHaveBeenCalledWith('large-bom-expansion-1')
    expect(api.runApplyChunk).toHaveBeenCalledWith('large-bom-expansion-1', 'large-bom-apply-1')
  })

  it('L-1: a chunked apply (queued -> paused -> succeeded) renders each chunk before landing', async () => {
    const api = makeApi({
      runApplyChunk: vi.fn()
        .mockResolvedValueOnce(applyJob({ status: 'paused', counts: { created: 200, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } }))
        .mockResolvedValueOnce(applyJob({ status: 'succeeded', counts: { created: 400, updated: 100, inactive: 0, skipped: 50, held: 0, failed: 0 } })),
    })
    const wait = instantWait()
    const applyCountsSeen: number[] = []
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, {
      wait,
      onUpdate: (next) => { if (next.applyCounts) applyCountsSeen.push(next.applyCounts.created) },
    })
    expect(state.phase).toBe('done')
    // startApply's initial 0, then each chunk in order — the terminal 'done' emit repeats the last
    // chunk's count rather than introducing a new one, so only the SEQUENCE up to it is pinned.
    expect(applyCountsSeen[0]).toBe(0)
    expect(applyCountsSeen).toContain(200)
    expect(applyCountsSeen[applyCountsSeen.length - 1]).toBe(400)
    expect(api.runApplyChunk).toHaveBeenCalledTimes(2)
    expect(wait).toHaveBeenCalledTimes(1) // one gap, between the paused chunk and the next
  })

  it('L-1: a partial apply still lands rows and still reaches done', async () => {
    const api = makeApi({
      runApplyChunk: vi.fn().mockResolvedValue(applyJob({
        status: 'partial',
        counts: { created: 300, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 20 },
      })),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('done')
    expect(state.imported).toBe(true)
    expect(state.applyCounts).toMatchObject({ created: 300, failed: 20 })
  })

  it('L-1: all 125 rows refused by the real checkpoint routes leave the pull and registry failed', async () => {
    const require = createRequire(import.meta.url)
    const support = '../../../plugins/plugin-integration-core/__tests__/support/'
    const { mountProjectSheetRoutes, call } = require(support + 'stock-preparation-project-sheet-harness.cjs')
    const { ADMIN, PROJECT, TENANT, JOBS_PATH } = require(support + 'stock-preparation-large-lane-golden-harness.cjs')
    const { project, part } = require(support + 'stock-preparation-continuation-fixtures.cjs')
    const { createSourceAdapter } = require(support + 'stock-preparation-demand-evidence-golden-harness.cjs')
    const host = mountProjectSheetRoutes({ tenantId: TENANT, projectNo: PROJECT })
    try {
      host.seedRegistryRow()
      const ids = Array.from({ length: 125 }, (_, index) => `synthetic-${index}`)
      host.source.adapter.read = createSourceAdapter(project({
        projectNo: PROJECT,
        orders: ids.map(id => ({ part: id, qty: 1 })),
        parts: ids.map(id => part(id, id, 'Synthetic part')),
      })).read
      host.records.createRecord = async () => {
        throw Object.assign(new Error('refused'), { code: 'VALIDATION_ERROR', details: { fieldErrors: {} } })
      }
      const post = async (suffix: string, params = {}, body = {}) => {
        const response = await call(host.routes, 'POST', JOBS_PATH + suffix, {
          user: ADMIN, params: { actionId: STOCK_PREPARATION_PULL_BOM_ACTION_ID, ...params }, body,
        })
        return response.body.data
      }
      const chunks: string[] = []
      const state = await runStockPreparationLargeBomPull({
        startExpansion: projectNo => post('', {}, { parameters: { projectNo } }),
        runExpansion: jobId => post('/:jobId/run', { jobId }),
        planExpansion: jobId => post('/:jobId/plan', { jobId }),
        startApply: jobId => post('/:jobId/apply-jobs', { jobId }),
        async runApplyChunk(jobId, applyJobId) {
          const job = await post('/:jobId/apply-jobs/:applyJobId/run', { jobId, applyJobId })
          chunks.push(job.status)
          return job
        },
      }, PROJECT, { wait: instantWait() })

      expect(chunks).toEqual(['paused', 'partial'])
      const [row] = host.registryRows()
      expect(row.last_pull_outcome).toBe('failed')
      expect(row.last_pull_code).toBe('TARGET_RECORD_VALIDATION_FAILED')
      expect(state.applyCounts).toMatchObject({ created: 0, updated: 0, inactive: 0, failed: 125 })
      expect(state.phase).toBe('failed')
      expect(state.imported).toBe(false)
      expect(state.applyStatus).toBe('partial')
      expect(state.errorCode).toBe('LARGE_BOM_APPLY_ALL_FAILED')
      expect(state.rowErrorCode).toBe(row.last_pull_code)
    } finally {
      host.restore()
    }
  })

  it.each(['updated', 'inactive'])('L-1: a partial write with only %s rows still lands', async (key) => {
    const counts = { created: 0, updated: 0, inactive: 0, failed: 1, [key]: 1 }
    const api = makeApi({ runApplyChunk: async () => applyJob({ status: 'partial', counts }) })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO)
    expect(state).toMatchObject({ phase: 'done', imported: true })
  })

  it('L-1: invalid row evidence is discarded and skipped or held rows do not count as writes', async () => {
    const api = makeApi({
      startApply: async () => applyJob({
        status: 'partial',
        counts: { created: 0, updated: 0, inactive: 0, skipped: 3, held: 2, failed: 1 },
        evidence: { errorCodes: ['not an error code'] },
      }),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO)
    expect(state).toMatchObject({ phase: 'failed', imported: false, rowErrorCode: null, errorCode: 'LARGE_BOM_APPLY_ALL_FAILED' })
  })

  it.each([
    undefined,
    { created: 1, updated: 0, inactive: 0 },
    { created: 1, updated: 0, inactive: 0, failed: '0' },
    { created: 1, updated: 0, inactive: 0, failed: -1 },
    { created: 0, updated: 0, inactive: 0, failed: 0.5 },
    { created: 0, updated: 0, failed: 1 },
    { created: NaN, updated: 0, inactive: 0, failed: 1 },
  ])('L-1: unreadable partial counts fail closed (%#)', async (counts) => {
    const api = makeApi({ runApplyChunk: vi.fn().mockResolvedValue({ status: 'partial', counts }) })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO)
    expect(state).toMatchObject({ phase: 'failed', imported: false, applyCounts: null, errorCode: 'LARGE_BOM_APPLY_COUNTS_UNREADABLE' })
  })

  // ---- L-2 -------------------------------------------------------------------------------------
  it('L-2: a plan holding rows for a person stops at confirm_required and NEVER starts apply', async () => {
    const api = makeApi({
      planExpansion: vi.fn().mockResolvedValue(expansionJob({
        status: 'completed',
        authoritative: true,
        evidence: { plan: { counts: { add: 10, update: 0, skip: 0, inactive: 0, manual_confirm: 7 } } },
      })),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('confirm_required')
    expect(state.manualConfirmCount).toBe(7)
    expect(state.imported).toBe(false)
    expect(api.startApply).not.toHaveBeenCalled()
    expect(api.runApplyChunk).not.toHaveBeenCalled()
  })

  // ---- L-3 -------------------------------------------------------------------------------------
  it('L-3: an expansion that ends failed clamps its error type into a code, not a raw message', async () => {
    const api = makeApi({
      runExpansion: vi.fn().mockResolvedValue(expansionJob({
        status: 'failed',
        authoritative: false,
        evidence: { errorTypes: ['read_time_limit_exceeded'] },
      })),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('failed')
    expect(state.errorCode).toBe('READ_TIME_LIMIT_EXCEEDED')
    expect(api.planExpansion).not.toHaveBeenCalled()
  })

  it('L-3: a transport failure on any call surfaces only its clamped code, never the response body', async () => {
    const api = makeApi({
      startApply: vi.fn().mockRejectedValue(
        new StockPreparationProjectSyncCallError(503, 'apply-jobs', { code: 'TABLE_ACTION_SOURCE_NOT_ACTIVE' }),
      ),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('failed')
    expect(state.errorCode).toBe('TABLE_ACTION_SOURCE_NOT_ACTIVE')
  })

  // PR #6501 round 6 (N1): the clamped `details.reason` rides beside the code, so the panel can read a
  // superseded plan per reason; absent -> null, never invented.
  it('L-3: a refusal\'s details.reason is carried as errorReason beside the code; absent -> null', async () => {
    const withReason = makeApi({
      planExpansion: vi.fn().mockRejectedValue(
        new StockPreparationProjectSyncCallError(409, 'plan', { code: 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED', detailReason: 'expansion_unbound', detailPartial: false }),
      ),
    })
    const stateWithReason = await runStockPreparationLargeBomPull(withReason, PROJECT_NO, { wait: instantWait() })
    expect(stateWithReason.phase).toBe('failed')
    expect(stateWithReason.errorCode).toBe('STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
    expect(stateWithReason.errorReason).toBe('expansion_unbound')
    const withoutReason = makeApi({
      startApply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(503, 'apply-jobs', { code: 'TABLE_ACTION_SOURCE_NOT_ACTIVE' })),
    })
    const stateWithoutReason = await runStockPreparationLargeBomPull(withoutReason, PROJECT_NO, { wait: instantWait() })
    expect(stateWithoutReason.errorReason).toBeNull()
    const okState = await runStockPreparationLargeBomPull(makeApi(), PROJECT_NO, { wait: instantWait() })
    expect(okState.errorReason).toBeNull()
  })

  it('L-3: a malformed response is its own failure, values-free', async () => {
    const api = makeApi({
      startExpansion: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(200, 'expansion-jobs', { malformed: true })),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('failed')
    expect(state.errorCode).toBeNull()
    expect(api.runExpansion).not.toHaveBeenCalled()
  })

  it('L-3: an apply that never lands (ends failed after chunking) is a failure, not a silent done', async () => {
    const api = makeApi({
      runApplyChunk: vi.fn().mockResolvedValue(applyJob({ status: 'failed', counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 500 } })),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('failed')
    expect(state.imported).toBe(false)
  })

  // ---- L-4 -------------------------------------------------------------------------------------
  it('L-4: polling stops on terminal states — a completed expansion stops calling run() and wait()', async () => {
    const runExpansion = vi.fn()
      .mockResolvedValueOnce(expansionJob({ status: 'running', authoritative: false }))
      .mockResolvedValueOnce(expansionJob({ status: 'completed', authoritative: true, progress: {}, budgets: {} }))
    const api = makeApi({ runExpansion })
    const wait = instantWait()
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait })

    expect(state.phase).toBe('done')
    expect(runExpansion).toHaveBeenCalledTimes(2) // NOT 3, 4, ... — the loop stopped the instant `completed` landed
    // exactly one gap: between the 'running' tick and the 'completed' one. Apply's single chunk
    // lands terminal on its first call, so it contributes no further gap.
    expect(wait).toHaveBeenCalledTimes(1)
  })

  it('L-4: a job that never reaches a terminal status is bounded, not an infinite loop', async () => {
    const api = makeApi({
      runExpansion: vi.fn().mockResolvedValue(expansionJob({ status: 'running', authoritative: false })),
    })
    const wait = instantWait()
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait, maxExpansionTicks: 5 })
    expect(state.phase).toBe('failed')
    expect(api.runExpansion).toHaveBeenCalledTimes(5) // bounded — never unbounded
    expect(api.planExpansion).not.toHaveBeenCalled()
  })

  it('L-4: cancellation stops the run before its next call, with no further updates after', async () => {
    const api = makeApi({
      runExpansion: vi.fn()
        .mockResolvedValueOnce(expansionJob({ status: 'running', authoritative: false }))
        .mockResolvedValueOnce(expansionJob({ status: 'completed', authoritative: true, progress: {}, budgets: {} })),
    })
    let ticks = 0
    const updates: StockPreparationLargeBomPullState[] = []
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, {
      wait: instantWait(),
      onUpdate: (next) => { updates.push(next); ticks += 1 },
      isCancelled: () => ticks >= 2, // bail out right after the first tick's two updates land
    })
    expect(state.phase).not.toBe('done')
    expect(state.phase).not.toBe('failed')
    expect(api.runExpansion).toHaveBeenCalledTimes(1)
    expect(api.planExpansion).not.toHaveBeenCalled()
  })
})

// ---- L-5 ---------------------------------------------------------------------------------------
describe('大 BOM 后台通道 — 「几条都留着」 is written only when the operator has seen how many', () => {
  const COUNTS = { add: 5, update: 0, skip: 0, inactive: 0, manual_confirm: 0 }
  const KEPT = { resolvedGroupCount: 2, resolvedRowCount: 5, heldGroupCount: 0, heldRowCount: 0 }
  const YES = { confirmed: true, keptDuplicates: { groupCount: 2, rowCount: 5 } } as const
  const planWith = (duplicateExpandedKeyResolution: unknown, counts: unknown = COUNTS) => makeApi({
    planExpansion: vi.fn().mockResolvedValue({ jobId: 'large-bom-expansion-1', status: 'completed', evidence: { plan: { counts, duplicateExpandedKeyResolution } } }),
  })

  it('asks with the groups, the rows and the plan before anything starts; the yes carries the acknowledgement', async () => {
    const api = planWith(KEPT)
    const confirmWrite = vi.fn().mockResolvedValue(true)
    const seen: string[] = []
    const confirmKeptDuplicates = vi.fn(async () => {
      expect(api.startApply).not.toHaveBeenCalled()
      expect(seen.at(-1), 'while the question is open the line says it waits for the person').toBe('awaiting_answer')
      return YES
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmWrite, confirmKeptDuplicates, onUpdate: (next) => seen.push(next.phase) })
    expect(confirmKeptDuplicates.mock.calls).toEqual([[{ add: 5, update: 0, skip: 0, inactive: 0, manualConfirm: 0 }, { groupCount: 2, rowCount: 5 }]])
    expect(confirmWrite, 'one question, not two').not.toHaveBeenCalled()
    expect(vi.mocked(api.startApply).mock.calls).toEqual([['large-bom-expansion-1', { acceptDuplicateResolution: true }]])
    expect(state.phase).toBe('done')
  })

  it.each([
    ['a no', false, 'write_declined', null],
    ['a bare yes', true, 'failed', 'WRITE_KEPT_DUPLICATES_NOT_SHOWN'],
    ['another group count', { confirmed: true, keptDuplicates: { groupCount: 1, rowCount: 5 } }, 'failed', 'WRITE_KEPT_DUPLICATES_NOT_SHOWN'],
    ['another row count', { confirmed: true, keptDuplicates: { groupCount: 2, rowCount: 4 } }, 'failed', 'WRITE_KEPT_DUPLICATES_NOT_SHOWN'],
  ])('%s starts no write', async (_label, answer, phase, errorCode) => {
    const api = planWith(KEPT)
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmKeptDuplicates: async () => answer as never })
    expect(state).toMatchObject({ phase, errorCode, imported: false, applyJobId: null })
    expect(api.startApply).not.toHaveBeenCalled()
  })

  it('without anyone to ask, nothing starts — a yes to the ordinary preview is not a yes to the kept rows', async () => {
    const api = planWith(KEPT)
    const confirmWrite = vi.fn().mockResolvedValue(true)
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmWrite })
    expect(state).toMatchObject({ phase: 'failed', errorCode: 'WRITE_KEPT_DUPLICATES_NOT_SHOWN' })
    expect(confirmWrite).not.toHaveBeenCalled()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  it.each([
    ['no row count', { resolvedGroupCount: 2 }, COUNTS],
    ['fewer than two rows per group', { ...KEPT, resolvedRowCount: 3 }, COUNTS],
    ['zero groups but rows', { ...KEPT, resolvedGroupCount: 0 }, COUNTS],
    ['no plan counts', KEPT, undefined],
  ])('numbers that cannot be trusted (%s) are shown to nobody and nothing starts', async (_label, resolution, counts) => {
    const api = planWith(resolution, counts)
    if (!counts) vi.mocked(api.planExpansion).mockResolvedValue({ evidence: { plan: { duplicateExpandedKeyResolution: resolution } } })
    const confirmKeptDuplicates = vi.fn().mockResolvedValue(YES)
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmKeptDuplicates })
    expect(state).toMatchObject({ phase: 'failed', errorCode: 'WRITE_KEPT_DUPLICATES_UNREADABLE' })
    expect(confirmKeptDuplicates).not.toHaveBeenCalled()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  it('a run cancelled while the question is open starts nothing, whatever the answer', async () => {
    const api = planWith(KEPT)
    let cancelled = false
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, {
      wait: instantWait(), isCancelled: () => cancelled, confirmKeptDuplicates: async () => { cancelled = true; return YES },
    })
    expect(state.phase).toBe('awaiting_answer')
    expect(api.startApply).not.toHaveBeenCalled()
  })

  it.each([
    ['no summary', undefined],
    ['nothing kept', { ...KEPT, resolvedGroupCount: 0, resolvedRowCount: 0 }],
  ])('with %s: no new question, and the one-argument start it always was', async (_label, resolution) => {
    const api = planWith(resolution)
    const confirmKeptDuplicates = vi.fn()
    const seen: string[] = []
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmKeptDuplicates, onUpdate: (next) => seen.push(next.phase) })
    expect(state.phase).toBe('done')
    expect(seen).not.toContain('awaiting_answer')
    expect(confirmKeptDuplicates).not.toHaveBeenCalled()
    expect(vi.mocked(api.startApply).mock.calls).toEqual([['large-bom-expansion-1']])
  })

  it('a held plan is still never written and asks nothing', async () => {
    const api = planWith(KEPT, { ...COUNTS, manual_confirm: 1 })
    const confirmKeptDuplicates = vi.fn()
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmKeptDuplicates })
    expect(state.phase).toBe('confirm_required')
    expect(confirmKeptDuplicates).not.toHaveBeenCalled()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  // The two bodies the plugin suite posts to the real route (stock-preparation-large-bom-kept-rows.test.cjs, KR-1 / KR-5).
  it('the wire: an ordinary start sends the empty body it always did, the acknowledged one says so', async () => {
    wireFetch.mockReset()
    wireFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true, data: applyJob() }), { status: 202 }))
    const api = createStockPreparationLargeBomJobApi({}, 'action-1')
    await api.startApply('job-1')
    await api.startApply('job-1', { acceptDuplicateResolution: true })
    expect(wireFetch.mock.calls.map(([url, init]) => [url, (init as RequestInit).body])).toEqual([
      ['/api/integration/table-actions/action-1/large-bom/expansion-jobs/job-1/apply-jobs', '{}'],
      ['/api/integration/table-actions/action-1/large-bom/expansion-jobs/job-1/apply-jobs', '{"confirm":{"acceptDuplicateResolution":true}}'],
    ])
  })
})

describe('大 BOM 后台通道 — parts renamed in PLM are written only on a yes', () => {
  const COUNTS = { add: 5, update: 1, skip: 0, inactive: 0, manual_confirm: 2 }
  const CHANGES = { rowCount: 2, changedFieldCounts: { componentName: 2 }, onlyHolds: true }
  const NOTE = { rowCount: 2, fields: [{ fieldId: 'componentName', rowCount: 2 }] }
  const SHOWN = { add: 5, update: 3, skip: 0, inactive: 0, manualConfirm: 0 }
  const planWith = (extra: Record<string, unknown> = {}) => makeApi({
    planExpansion: vi.fn().mockResolvedValue({ jobId: 'large-bom-expansion-1', status: 'completed', evidence: { plan: { counts: COUNTS, identityChanges: CHANGES, ...extra } } }),
  })

  it('asks once, with the rows and the whole write; the yes carries the acknowledgement', async () => {
    const api = planWith()
    const confirmWrite = vi.fn().mockResolvedValue(true)
    const confirmIdentityChanges = vi.fn(async () => {
      expect(api.startApply).not.toHaveBeenCalled()
      return { confirmed: true, identityChanges: NOTE } as never
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmWrite, confirmIdentityChanges })
    expect(confirmIdentityChanges.mock.calls).toEqual([[SHOWN, { identityChanges: NOTE }]])
    expect(confirmWrite).not.toHaveBeenCalled()
    expect(vi.mocked(api.startApply).mock.calls).toEqual([['large-bom-expansion-1', { acceptIdentityUpdates: true }]])
    expect(state.phase).toBe('done')
  })

  it('the yes names how many specifications the question said it empties', async () => {
    const api = planWith({ identityChanges: { ...CHANGES, clearedSpecCount: 1 } })
    const confirmIdentityChanges = vi.fn(async (_planned: unknown, notes: object) => ({ confirmed: true, ...notes }) as never)
    await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmIdentityChanges })
    expect(vi.mocked(api.startApply).mock.calls).toEqual([['large-bom-expansion-1', { acceptIdentityUpdates: true, clearedSpecCount: 1 }]])
  })

  it('with 「几条都留着」 in the same plan: one question, both acknowledgements', async () => {
    const api = planWith({ duplicateExpandedKeyResolution: { resolvedGroupCount: 1, resolvedRowCount: 2 } })
    const confirmKeptDuplicates = vi.fn()
    const confirmIdentityChanges = vi.fn(async (_planned: unknown, notes: object) => ({ confirmed: true, ...notes }) as never)
    await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmKeptDuplicates, confirmIdentityChanges })
    expect(confirmIdentityChanges.mock.calls).toEqual([[SHOWN, { keptDuplicates: { groupCount: 1, rowCount: 2 }, identityChanges: NOTE }]])
    expect(confirmKeptDuplicates).not.toHaveBeenCalled()
    expect(vi.mocked(api.startApply).mock.calls).toEqual([['large-bom-expansion-1', { acceptDuplicateResolution: true, acceptIdentityUpdates: true }]])
  })

  it.each([
    ['a no', async () => false, 'write_declined', null],
    ['a bare yes', async () => true, 'failed', 'WRITE_IDENTITY_CHANGES_NOT_SHOWN'],
    ['nobody to ask', undefined, 'failed', 'WRITE_IDENTITY_CHANGES_NOT_SHOWN'],
  ])('%s starts no write', async (_label, confirmIdentityChanges, phase, errorCode) => {
    const api = planWith()
    const confirmWrite = vi.fn().mockResolvedValue(true)
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmWrite, confirmIdentityChanges })
    expect(state).toMatchObject({ phase, errorCode, imported: false, applyJobId: null })
    expect(confirmWrite).not.toHaveBeenCalled()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  it('next to any other held row nobody is asked and nothing starts', async () => {
    const api = planWith({ identityChanges: { ...CHANGES, rowCount: 1, changedFieldCounts: { componentName: 1 }, onlyHolds: false } })
    const confirmIdentityChanges = vi.fn()
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), confirmIdentityChanges })
    expect(state).toMatchObject({ phase: 'confirm_required', manualConfirmCount: 2, identityRows: 1 })
    expect(confirmIdentityChanges).not.toHaveBeenCalled()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  // The body the plugin suite posts to the real route (stock-preparation-renamed-part-routes.test.cjs, RP-2).
  it('the wire: the yes says so', async () => {
    wireFetch.mockReset()
    wireFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true, data: applyJob() }), { status: 202 }))
    const jobs = createStockPreparationLargeBomJobApi({}, 'action-1')
    await jobs.startApply('job-1', { acceptIdentityUpdates: true })
    await jobs.startApply('job-1', { acceptIdentityUpdates: true, clearedSpecCount: 2 })
    expect(wireFetch.mock.calls.map((call) => (call[1] as RequestInit).body)).toEqual([
      '{"confirm":{"acceptIdentityUpdates":true}}', '{"confirm":{"acceptIdentityUpdates":true,"clearedSpecCount":2}}',
    ])
  })
})

describe('大 BOM 后台通道 — the pure helpers', () => {
  it('largeBomExpansionPercent reads rowsExpanded/maxRows first, falls back to readCount/maxReadCount', () => {
    expect(largeBomExpansionPercent({ rowsExpanded: 250 }, { maxRows: 1000 })).toBe(25)
    expect(largeBomExpansionPercent({ readCount: 300 }, { maxReadCount: 1000 })).toBe(30)
    expect(largeBomExpansionPercent({ rowsExpanded: 250 }, {})).toBeNull()
    expect(largeBomExpansionPercent(null, null)).toBeNull()
    // never exceeds 100 even if rowsExpanded somehow overshoots the budget
    expect(largeBomExpansionPercent({ rowsExpanded: 1500 }, { maxRows: 1000 })).toBe(100)
  })

  it('largeBomApplyCountsOf defaults every gap to 0', () => {
    expect(largeBomApplyCountsOf({ created: 3 })).toEqual({ created: 3, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 })
    expect(largeBomApplyCountsOf(undefined)).toEqual({ created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 })
  })
})

// ---- 批次标识 BI-3 (R-65; P-6): the large lane keeps the LAST chunk answer's pullBatch -----------------------------
describe('大 BOM 后台通道 — 批次标识 (BI-3)', () => {
  const chunk = (status: string, pullBatch?: unknown) => applyJob({
    status,
    counts: { created: 40, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 },
    ...(pullBatch === undefined ? {} : { pullBatch }),
  })

  it('LARGE-PB: the state takes the last chunk answer; a chunk without one keeps the previous; absent everywhere ⇒ null', async () => {
    const first = { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 40 }
    const second = { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: true, createdRowCount: 80 }
    const api = makeApi({
      runApplyChunk: vi.fn()
        .mockResolvedValueOnce(chunk('running', first))
        .mockResolvedValueOnce(chunk('running'))
        .mockResolvedValueOnce(chunk('succeeded', second)),
    })
    const seen: Array<unknown> = []
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait(), onUpdate: (next) => seen.push(next.pullBatch) })
    expect(state.phase).toBe('done')
    expect(state.pullBatch).toEqual({ kind: 'stamped', label: '第2批（2026-11-08）', batchNo: 2, joined: true, createdRowCount: 80 })
    expect(seen).toContainEqual({ kind: 'stamped', label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 40 })

    const off = await runStockPreparationLargeBomPull(makeApi(), PROJECT_NO, { wait: instantWait() })
    expect(off.pullBatch, 'switch off: the server sends no key').toBeNull()
  })

  // Review fix M-W13: kills the mutant that drops the '?? state.pullBatch' fallback in the apply loop.
  it('LARGE-PB-KEEP: the last chunk answers no pullBatch => the state keeps the earlier chunk answer', async () => {
    const first = { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 40 }
    const api = makeApi({
      runApplyChunk: vi.fn()
        .mockResolvedValueOnce(chunk('running', first))
        .mockResolvedValueOnce(chunk('succeeded')),
    })
    const state = await runStockPreparationLargeBomPull(api, PROJECT_NO, { wait: instantWait() })
    expect(state.phase).toBe('done')
    expect(state.pullBatch).toEqual({ kind: 'stamped', label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 40 })
  })
})

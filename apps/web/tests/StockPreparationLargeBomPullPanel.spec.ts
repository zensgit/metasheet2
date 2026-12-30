import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App as VueApp, type Component } from 'vue'

// 大 BOM 后台通道 — the PANEL half. Mounted only when a run's 试算 SKIPped with
// `PLAN_LARGE_BOM_BOUNDED` (see StockPreparationProjectSyncPanel.spec.ts's own large-BOM test for
// that wiring); THIS suite pins what happens once it exists:
//
//   D-01 it starts driving the background channel on mount and renders every phase it reaches.
//   D-02 a `done` terminal state shows the SAME "open the multitable" affordance the small-BOM path
//        shows on a successful import, and clicking it emits the SAME event.
//   D-03 a `failed` terminal state renders the PLAIN-LANGUAGE fallback, never a raw server code —
//        the code still shows in the technical disclosure, for someone who has to ask for help.
//   D-04 `confirm_required` renders its own honest message and shows NO deep link (nothing landed).
//   D-05 polling stops on unmount: no further API calls or renders once the component is gone.

const h = vi.hoisted(() => ({ locale: 'zh-CN' as string }))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

import StockPreparationLargeBomPullPanel from '../src/components/integration/stockPreparation/StockPreparationLargeBomPullPanel.vue'
import { STOCK_PREP_SYNC_REASON_PLAIN } from '../src/services/integration/stockPreparation/plainLanguage'
import {
  StockPreparationProjectSyncCallError,
  type StockPreparationLargeBomApplyJob,
  type StockPreparationLargeBomExpansionJob,
  type StockPreparationLargeBomJobApi,
} from '../src/services/integration/stockPreparation/largeBomPull'

const PROJECT_NO = 'P2026-999'

function instantWait(): (ms: number) => Promise<void> {
  return vi.fn().mockResolvedValue(undefined)
}

function expansionJob(overrides: Partial<StockPreparationLargeBomExpansionJob> = {}): StockPreparationLargeBomExpansionJob {
  return { jobId: 'large-bom-expansion-9', status: 'queued', authoritative: false, ...overrides }
}

function applyJob(overrides: Partial<StockPreparationLargeBomApplyJob> = {}): StockPreparationLargeBomApplyJob {
  return {
    jobId: 'large-bom-apply-9',
    status: 'queued',
    counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 },
    ...overrides,
  }
}

function doneApi(overrides: Partial<StockPreparationLargeBomJobApi> = {}): StockPreparationLargeBomJobApi {
  return {
    startExpansion: vi.fn().mockResolvedValue(expansionJob()),
    runExpansion: vi.fn().mockResolvedValue(expansionJob({
      status: 'completed',
      authoritative: true,
      progress: { rowsExpanded: 900, readCount: 950, frontierRemaining: 0, completedChunks: 1 },
      budgets: { maxRows: 1000, maxPages: 10, maxReadCount: 1200, maxElapsedMs: 30000, maxDepth: 10, maxArtifactChunks: 1 },
    })),
    planExpansion: vi.fn().mockResolvedValue(expansionJob({
      status: 'completed',
      authoritative: true,
      evidence: { plan: { counts: { add: 90, update: 10, skip: 0, inactive: 0, manual_confirm: 0 } } },
    })),
    startApply: vi.fn().mockResolvedValue(applyJob()),
    runApplyChunk: vi.fn().mockResolvedValue(applyJob({
      status: 'succeeded',
      counts: { created: 90, updated: 10, inactive: 25, skipped: 0, held: 0, failed: 0 },
    })),
    ...overrides,
  } as StockPreparationLargeBomJobApi
}

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('StockPreparationLargeBomPullPanel', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  function mountPanel(props: Record<string, unknown> = {}): HTMLDivElement {
    app = createApp(StockPreparationLargeBomPullPanel as Component, { projectNo: PROJECT_NO, wait: instantWait(), ...props })
    app.mount(container!)
    return container!
  }

  /** `data-phase` lives on the component's own root `<section>`, a child of the mount container. */
  function phaseOf(root: HTMLElement): string | null {
    return root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase') ?? null
  }

  // ---- D-01 --------------------------------------------------------------------------------
  it('D-01: starts on mount and reaches done with progress rendered along the way', async () => {
    const api = doneApi()
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('done')
    expect(api.startExpansion).toHaveBeenCalledWith(PROJECT_NO)

    const percent = root.querySelector('[data-testid="stock-prep-large-bom-percent"]') as HTMLElement
    expect(percent).not.toBeNull()
    expect(percent.textContent).toContain('90%') // 900 / 1000

    const counts = root.querySelector('[data-testid="stock-prep-large-bom-apply-counts"]') as HTMLElement
    expect(counts).not.toBeNull()
    expect(counts.textContent).toContain('更新 10 行、标成无效 25 行')
  })

  // ---- D-02 --------------------------------------------------------------------------------
  it('D-02: done shows the open-multitable affordance and emits the same event on click', async () => {
    const api = doneApi()
    const onOpenMultitable = vi.fn()
    const root = mountPanel({ api, onOpenMultitable })
    await flushUi()

    const link = root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]') as HTMLButtonElement
    expect(link).not.toBeNull()
    link.click()
    expect(onOpenMultitable).toHaveBeenCalledTimes(1)
  })

  it('D-02: the link NAMES the 备料主表 when the parent holds a handle, and the multitable home when it does not', async () => {
    // The panel routes nothing and invents no destination — it is told. What it must not do is
    // promise the 备料主表 on a deployment where the parent can only open the chooser.
    const bound = mountPanel({ api: doneApi(), fillTarget: { sheetId: 'sheet_x', viewId: 'view_x' } })
    await flushUi()
    const boundLink = bound.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]') as HTMLButtonElement
    expect(boundLink.getAttribute('data-fill-target')).toBe('bound')
    expect(boundLink.textContent).toContain('打开备料多维表')
    expect(bound.querySelector('[data-testid="stock-prep-large-bom-no-sheet-link-hint"]')).toBeNull()
    app?.unmount()
    app = null
    container!.innerHTML = ''

    const plain = mountPanel({ api: doneApi() })
    await flushUi()
    const plainLink = plain.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]') as HTMLButtonElement
    expect(plainLink.getAttribute('data-fill-target')).toBe('none')
    expect(plainLink.textContent).toContain('打开多维表首页')
    expect(plain.querySelector('[data-testid="stock-prep-large-bom-no-sheet-link-hint"]')?.textContent).toContain('不用在首页选模板')
    expect(plain.querySelector('[data-testid="stock-prep-large-bom-no-sheet-link-hint"]')?.textContent).toContain('请到「项目列表」打开这个项目')
    app?.unmount()
    app = null
    container!.innerHTML = ''

    // Review round 1 (F1): inside 项目备料 the sentence points down the page instead.
    const onBoard = mountPanel({ api: doneApi(), noLinkHintContext: 'board' })
    await flushUi()
    const boardHint = onBoard.querySelector('[data-testid="stock-prep-large-bom-no-sheet-link-hint"]') as HTMLElement
    expect(boardHint.textContent).toContain('见本页下方另一个「打开多维表首页」按钮旁的说明')
    expect(boardHint.textContent).not.toContain('「项目备料」页')
  })
  it('D-02: no open-multitable link renders before done', async () => {
    const api = doneApi({
      // Never resolves within this test's window — stays mid-flight.
      runExpansion: vi.fn(() => new Promise(() => {})),
    })
    const root = mountPanel({ api })
    await flushUi(3)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]')).toBeNull()
    expect(phaseOf(root)).toBe('expanding')
  })

  // ---- D-03 --------------------------------------------------------------------------------
  it('D-03: a failed run renders the plain-language fallback, never a raw code, which still appears in the disclosure', async () => {
    const api = doneApi({
      startApply: vi.fn().mockRejectedValue(
        new StockPreparationProjectSyncCallError(500, 'apply-jobs', { code: 'LARGE_BOM_APPLY_TARGET_REQUIRED' }),
      ),
    })
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement
    expect(status.textContent).not.toContain('LARGE_BOM_APPLY_TARGET_REQUIRED')
    expect(status.textContent).toContain('没有保存成功') // the shared generic fallback sentence
    expect(root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]')).toBeNull()

    // The raw code is not GONE — it is DEMOTED, same rule as every other panel on this workbench.
    const errorCode = root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]') as HTMLElement
    expect(errorCode).not.toBeNull()
    expect(errorCode.textContent).toBe('LARGE_BOM_APPLY_TARGET_REQUIRED')
  })

  it.each([
    {
      locale: 'zh-CN', error: new TypeError('connection lost'),
      message: '没有收到写入结果,可能已经写入一部分或全部行。',
      next: '请先看项目里的数据,再决定要不要重新拉取。',
    },
    {
      locale: 'en', error: new StockPreparationProjectSyncCallError(502, 'run'),
      message: 'We didn’t receive the write result. Some or all rows may already be saved.',
      next: 'Check the project data before deciding whether to pull again.',
    },
  ])('warns about possible writes when the first chunk has no server answer ($locale)', async ({ locale, error, message, next }) => {
    h.locale = locale
    const root = mountPanel({ api: doneApi({ runApplyChunk: vi.fn().mockRejectedValue(error) }) })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')
    expect(status?.querySelector('strong')?.textContent).toBe(message)
    expect(status?.querySelector('span')?.textContent).toBe(next)
    expect(root.textContent).not.toMatch(/数据没有变化|nothing was changed/)
  })

  it('keeps the confirmed counts when a later chunk loses its reply', async () => {
    const runApplyChunk = vi.fn()
      .mockResolvedValueOnce(applyJob({ status: 'paused', counts: { created: 3 } }))
      .mockRejectedValueOnce(new TypeError('connection lost'))
    const root = mountPanel({ api: doneApi({ runApplyChunk }) })
    await flushUi(12)

    expect(runApplyChunk).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-apply-counts"]')?.textContent).toContain('新增 3 行')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')
    expect(status?.querySelector('strong')?.textContent).toBe('没有收到写入结果,可能已经写入一部分或全部行。')
    expect(status?.querySelector('span')?.textContent).toBe('请先看项目里的数据,再决定要不要重新拉取。')
  })

  it.each(['startExpansion', 'startApply'] as const)('keeps the original fallback when %s fails before any chunk', async (step) => {
    const error = step === 'startExpansion' ? new StockPreparationProjectSyncCallError(403, step) : new TypeError('connection lost')
    const api = doneApi({ [step]: vi.fn().mockRejectedValue(error) })
    const root = mountPanel({ api })
    await flushUi()

    expect(api.runApplyChunk).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="stock-prep-large-bom-status"]')?.textContent).toBe('这一步没有保存成功,数据没有变化。')
  })

  it.each([
    ['zh-CN', '换了父件', '本批没有写入任何数据', '保留旧行', '调整普通拉取上限', '重新从 PLM 完整拉取', '备料填写视图'],
    ['en', 'new parent', 'Nothing was written', 'Keep the entries', 'adjust the regular pull limit', 'full pull from PLM', 'Stock Preparation Fill'],
  ])('explains how to keep existing entries when a parent changes (%s)', async (locale, ...steps) => {
    h.locale = locale
    const code = 'LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED'
    const api = doneApi({
      planExpansion: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, 'plan', { code })),
    })
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    expect(api.startApply).not.toHaveBeenCalled()
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')?.textContent ?? ''
    for (const step of steps) expect(status).toContain(step)
    expect(status).not.toContain(code)
  })

  it.each([
    ['zh-CN', '之前拉取留下的重复行', '已填写备料信息', '本批没有写入任何数据', '复制到要保留的行', '清空重复行中的备料信息', '重新拉取'],
    ['en', 'duplicate row from an earlier pull', 'still has entries', 'Nothing was written', 'Copy the entries to the row that stays', 'clear the entries on the duplicate row', 'pull again'],
  ])('explains how to keep entries from a duplicate row before retrying (%s)', async (locale, duplicate, entries, outcome, ...steps) => {
    h.locale = locale
    const code = 'LARGE_BOM_DUPLICATE_PREP_FIELDS_REQUIRED'
    const api = doneApi({
      planExpansion: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, 'plan', { code, detailPartial: false })),
    })
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    expect(api.startApply).not.toHaveBeenCalled()
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')
    for (const text of [duplicate, entries, outcome]) expect(status?.querySelector('strong')?.textContent).toContain(text)
    for (const step of steps) expect(status?.querySelector('span')?.textContent).toContain(step)
    expect(status?.textContent).not.toContain(code)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]')?.textContent).toBe(code)
  })

  it.each(['startApply', 'runApplyChunk'] as const)('explains a capacity refusal at %s and stops before writing', async (step) => {
    const code = 'TABLE_ACTION_CAPACITY_EXCEEDED'
    const api = doneApi({
      [step]: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(422, step, { code, detailPartial: false })),
    })
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')?.textContent
    expect(status).toContain('停用')
    expect(status).toContain('无法完整读取')
    expect(status).toContain('联系备料管理员')
    expect(status).not.toContain(code)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]')?.textContent).toBe(code)
    expect(api.runApplyChunk).toHaveBeenCalledTimes(step === 'startApply' ? 0 : 1)
  })

  it.each([
    ['zh-CN', '拉取失败，未能确认写入结果', '请先核对备料表', '125 行写入结果待核对'],
    ['en', 'Pull failed. The write result could not be confirmed', 'Check the stock-preparation sheet first', '125 rows need checking'],
  ])('asks to check the sheet when no write was confirmed (%s)', async (locale, headline, next, failed) => {
    h.locale = locale
    const onStopped = vi.fn()
    const onSynced = vi.fn()
    const api = doneApi({
      runApplyChunk: async () => applyJob({
        status: 'partial',
        counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 125 },
        evidence: { errorCodes: ['target_record_validation_failed'] },
      }),
    })
    const root = mountPanel({ api, onStopped, onSynced })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')?.textContent
    expect(status).toContain(headline)
    expect(status).toContain(next)
    expect(root.textContent).not.toMatch(/未写入任何物料|没有写成|No BOM rows were written|rows did not write/)
    expect(status).not.toContain('TARGET_RECORD_VALIDATION_FAILED')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-apply-counts"]')?.textContent).toContain(failed)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]')?.textContent).toBe('TARGET_RECORD_VALIDATION_FAILED')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]')).toBeNull()
    expect(onStopped).toHaveBeenCalledTimes(1)
    expect(onSynced).not.toHaveBeenCalled()
  })

  it('preserves the sheet link and asks which rows landed on a mixed result', async () => {
    const api = doneApi({
      runApplyChunk: async () => applyJob({
        status: 'partial',
        counts: { created: 2, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 3 },
      }),
    })
    const root = mountPanel({ api })
    await flushUi()
    expect(phaseOf(root)).toBe('done')
    expect(root.textContent).toContain('部分行已确认写入')
    expect(root.textContent).toContain('3 行写入结果待核对')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]')).not.toBeNull()
  })

  it('keeps completed chunk counts and explains the review when a later chunk finds batch splits', async () => {
    const code = 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED'
    const api = doneApi({
      runApplyChunk: vi.fn()
        .mockResolvedValueOnce({ jobId: 'job-apply-1', status: 'running', counts: { created: 3 } })
        .mockRejectedValueOnce(new StockPreparationProjectSyncCallError(409, 'run', { code, detailPartial: false })),
    })
    const onSynced = vi.fn()
    const root = mountPanel({ api, onSynced })
    await flushUi(12)

    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')
    expect(status?.textContent).toContain('按批次拆分下发')
    expect(status?.textContent).toContain('与备料负责人核对已下发批次和数量')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]')?.textContent).toBe(code)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-apply-counts"]')?.textContent).toContain('新增 3 行')
    expect(api.runApplyChunk).toHaveBeenCalledTimes(2)
    expect(onSynced).not.toHaveBeenCalled()
  })

  it('says that the page has to stay open while it writes, and nowhere after the write', async () => {
    const stay = '写完之前请不要关闭、刷新或离开这一页'
    let finish: (job: unknown) => void = () => {}
    const root = mountPanel({ api: doneApi({ runApplyChunk: vi.fn(() => new Promise((resolve) => { finish = resolve })) as never }) })
    await flushUi(12)
    expect(phaseOf(root)).toBe('applying')
    expect(root.textContent).toContain(stay)
    finish({ jobId: 'job-apply-1', status: 'succeeded', counts: { created: 90 } })
    await flushUi(12)
    expect(phaseOf(root)).toBe('done')
    expect(root.textContent).not.toContain(stay)
  })

  it.each([
    ['a write that broke off', { runApplyChunk: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(500, 'run', { code: 'INTERNAL_ERROR' })) }, 'failed', 1],
    ['a plan with held rows', { planExpansion: vi.fn().mockResolvedValue({ jobId: 'job-1', status: 'completed', authoritative: true, evidence: { plan: { counts: { add: 1, manual_confirm: 3 } } } }) }, 'confirm_required', 1],
    ['a plan without an answer', { planExpansion: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(500, 'plan', { code: 'INTERNAL_ERROR' })) }, 'failed', 1],
    ['a write that was declined', {}, 'write_declined', 1, { confirmWrite: async () => false }],
    ['a finished write', {}, 'done', 0],
  ] as Array<[string, Record<string, unknown>, string, number, Record<string, unknown>?]>)('tells the page to read the project again after %s', async (_label, overrides, phase, times, props) => {
    const onStopped = vi.fn()
    const root = mountPanel({ api: doneApi(overrides as never), onStopped, ...props })
    await flushUi(12)
    expect(phaseOf(root)).toBe(phase)
    expect(onStopped).toHaveBeenCalledTimes(times)
  })

  it('「几条都留着」: a refusal over them says why and what to do next, and never that nothing was written once rows landed', async () => {
    const code = 'TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED'
    const api = doneApi({
      runApplyChunk: vi.fn()
        .mockResolvedValueOnce({ jobId: 'job-apply-1', status: 'paused', counts: { created: 3 } })
        .mockRejectedValueOnce(new StockPreparationProjectSyncCallError(409, 'run', { code, detailReason: 'job_unacknowledged', detailPartial: false })),
    })
    const root = mountPanel({ api })
    await flushUi(12)
    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')?.textContent ?? ''
    expect(status).toContain('系统没有收到您对这些行的确认')
    expect(status).toContain('有几组、几行')
    expect(status).not.toContain('数据没有变化')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-apply-counts"]')?.textContent).toContain('新增 3 行')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]')?.textContent).toBe(code)
  })

  it.each([
    ['WRITE_KEPT_DUPLICATES_NOT_SHOWN', { resolvedGroupCount: 1, resolvedRowCount: 2 }],
    ['WRITE_KEPT_DUPLICATES_UNREADABLE', { resolvedGroupCount: 1 }],
  ])('「几条都留着」: the page\'s own stop reads as on the ordinary sync (%s)', async (reason, duplicateExpandedKeyResolution) => {
    const api = doneApi({
      planExpansion: vi.fn().mockResolvedValue({ jobId: 'job-1', status: 'completed', evidence: { plan: { counts: { add: 2, manual_confirm: 0 }, duplicateExpandedKeyResolution } } }),
    })
    const root = mountPanel({ api })
    await flushUi(12)
    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')?.textContent ?? ''
    expect(status).toContain(STOCK_PREP_SYNC_REASON_PLAIN[reason].zh)
    expect(status).toContain(STOCK_PREP_SYNC_REASON_PLAIN[reason].zhNext)
    expect(api.startApply).not.toHaveBeenCalled()
  })

  // PR #6501 (Codex review P1-b): in the large lane a superseded plan is fixed only by expanding again —
  // the generation is bound at expansion time, so the panel says so (never "re-approve").
  it('D-03b: a superseded plan (stale expansion) tells the operator to expand again before planning', async () => {
    const api = doneApi({
      planExpansion: vi.fn().mockRejectedValue(
        new StockPreparationProjectSyncCallError(409, 'plan', { code: 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED', detailReason: 'expansion_stale', detailPartial: false }),
      ),
    })
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('failed')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement
    expect(status.textContent).toContain('BOM 已有更新的试算或写入，请重新展开后再规划')
    expect(status.textContent).not.toContain('重新批准')
    expect(status.textContent).not.toContain('STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
    expect(api.startApply).not.toHaveBeenCalled()
  })

  // PR #6501 round 6 (N1): an expansion or job left over by an OLDER version (no write observation / no
  // binding) is not "a newer preview or write exists" — nothing newer happened. Its own sentence, same remedy.
  it('D-03c: a superseded plan whose reason is expansion_unbound / job_unbound says the job is left over by an older version, not that a newer write exists', async () => {
    for (const [reason, failing] of [
      ['expansion_unbound', 'planExpansion'],
      ['job_unbound', 'runApplyChunk'],
    ] as const) {
      const api = doneApi({
        [failing]: vi.fn().mockRejectedValue(
          new StockPreparationProjectSyncCallError(409, failing, { code: 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED', detailReason: reason, detailPartial: false }),
        ),
      })
      const root = mountPanel({ api })
      await flushUi()
      expect(phaseOf(root), reason).toBe('failed')
      const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement
      expect(status.textContent, reason).toContain('这个作业是旧版本留下的，需要重新展开后再规划')
      expect(status.textContent, reason).not.toContain('更新的试算')
      expect(status.textContent, reason).not.toContain('重新批准')
      expect(status.textContent, reason).not.toContain('STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
      const errorCode = root.querySelector('[data-testid="stock-prep-large-bom-tech-error-code"]') as HTMLElement
      expect(errorCode.textContent, reason).toBe('STOCK_PREP_PROJECT_PLAN_SUPERSEDED')
    }
    // control: the stale-expansion reason keeps D-03b's sentence, and no reason keeps the code-only one
    const stale = doneApi({ planExpansion: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, 'plan', { code: 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED', detailReason: 'expansion_stale', detailPartial: false })) })
    const staleRoot = mountPanel({ api: stale })
    await flushUi()
    expect((staleRoot.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement).textContent).toContain('BOM 已有更新的试算或写入')
    const bare = doneApi({ planExpansion: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, 'plan', { code: 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED' })) })
    const bareRoot = mountPanel({ api: bare })
    await flushUi()
    expect((bareRoot.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement).textContent).toContain('BOM 已有更新的试算或写入')
  })

  // ---- D-04 --------------------------------------------------------------------------------
  it.each([
    ['', undefined],
    [', and says how many of them are parts renamed in PLM', { rowCount: 2, changedFieldCounts: { componentName: 2 }, onlyHolds: false }],
    [', and says how many of them nobody can pair', { rowCount: 0, changedFieldCounts: {}, replacedRowCount: 1, replacedLineCount: 1, onlyHolds: false }],
  ])('D-04: a plan holding rows for a person renders confirm_required, honestly, with no deep link%s', async (_label, identityChanges) => {
    const api = doneApi({
      planExpansion: vi.fn().mockResolvedValue(expansionJob({
        status: 'completed',
        authoritative: true,
        evidence: { plan: { counts: { add: 1, update: 0, skip: 0, inactive: 0, manual_confirm: 3 }, ...(identityChanges ? { identityChanges } : {}) } },
      })),
    })
    const root = mountPanel({ api })
    await flushUi()

    expect(phaseOf(root)).toBe('confirm_required')
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement
    expect(status.textContent).toContain('需要人工确认')
    expect(status.textContent?.includes('另外还有 2 行在 PLM 里改了内容')).toBe(identityChanges !== undefined)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]')).toBeNull()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  // ---- D-05 --------------------------------------------------------------------------------
  it('D-05: unmounting stops the run — no further calls once the component is gone', async () => {
    let releaseRun: ((job: StockPreparationLargeBomExpansionJob) => void) | null = null
    const runExpansion = vi.fn(() => new Promise<StockPreparationLargeBomExpansionJob>((resolve) => { releaseRun = resolve }))
    const api = doneApi({ runExpansion })
    const root = mountPanel({ api })
    await flushUi(3)
    expect(phaseOf(root)).toBe('expanding')

    app!.unmount()
    app = null
    // Let the in-flight runExpansion() resolve AFTER unmount — the run must not proceed past it.
    releaseRun?.(expansionJob({ status: 'completed', authoritative: true, progress: {}, budgets: {} }))
    await flushUi(6)

    expect(api.planExpansion).not.toHaveBeenCalled()
    expect(api.startApply).not.toHaveBeenCalled()
  })

  it('is bilingual: the English side renders the same terminal state', async () => {
    h.locale = 'en'
    const api = doneApi()
    const root = mountPanel({ api })
    await flushUi()
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]') as HTMLElement
    expect(status.textContent).toContain('multitable')
  })
})

// ---- 批次标识 BI-3 (R-65; P-6, critic C-3): the large panel's done line --------------------------------------------
describe('StockPreparationLargeBomPullPanel — 批次标识 (BI-3)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  async function runWith(chunks: StockPreparationLargeBomApplyJob[]): Promise<HTMLElement> {
    const runApplyChunk = vi.fn()
    for (const answer of chunks) runApplyChunk.mockResolvedValueOnce(answer)
    app = createApp(StockPreparationLargeBomPullPanel as Component, { projectNo: PROJECT_NO, wait: instantWait(), api: doneApi({ runApplyChunk }) })
    app.mount(container!)
    await flushUi(16)
    return container!
  }

  const counts = { created: 90, updated: 10, inactive: 0, skipped: 0, held: 0, failed: 0 }

  it('LARGE-PB: a fresh two-chunk pull (chunk 2 answers joined) reads 记为, never 并入', async () => {
    const root = await runWith([
      applyJob({ status: 'running', counts, pullBatch: { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 50 } }),
      applyJob({ status: 'succeeded', counts, pullBatch: { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: true, createdRowCount: 90 } }),
    ])
    const line = root.querySelector('[data-testid="stock-prep-large-bom-pull-batch"]')
    expect(line?.textContent?.trim()).toBe('本次新增 90 行，记为 第2批（2026-11-08）')
    expect(root.textContent ?? '').not.toContain('并入')
  })

  it('LARGE-PB: no_creates says so; not_installed and absent say nothing', async () => {
    let root = await runWith([applyJob({ status: 'succeeded', counts, pullBatch: { stamped: false, reason: 'no_creates' } })])
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull-batch"]')?.textContent?.trim()).toBe('本次没有新增物料，不产生新的拉取批次')
    app?.unmount()
    container!.innerHTML = ''
    root = await runWith([applyJob({ status: 'succeeded', counts, pullBatch: { stamped: false, reason: 'not_installed' } })])
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull-batch"]')).toBeNull()
    app?.unmount()
    container!.innerHTML = ''
    root = await runWith([applyJob({ status: 'succeeded', counts })])
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('done')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull-batch"]')).toBeNull()
  })

  // Review fix M-W14: kills the mutant that drops the "state.phase === 'done'" guard on the batch line.
  it('LARGE-PB-MIDRUN: no batch line while chunks are still being written; the line appears once done', async () => {
    let release: (answer: StockPreparationLargeBomApplyJob) => void = () => {}
    const pending = new Promise<StockPreparationLargeBomApplyJob>((resolve) => { release = resolve })
    const runApplyChunk = vi.fn()
      .mockResolvedValueOnce(applyJob({ status: 'running', counts, pullBatch: { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 50 } }))
      .mockImplementationOnce(() => pending)
    app = createApp(StockPreparationLargeBomPullPanel as Component, { projectNo: PROJECT_NO, wait: instantWait(), api: doneApi({ runApplyChunk }) })
    app.mount(container!)
    await flushUi(16)
    const root = container!
    expect(runApplyChunk).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).not.toBe('done')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull-batch"]'), 'no batch line before done').toBeNull()

    release(applyJob({ status: 'succeeded', counts, pullBatch: { stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: true, createdRowCount: 90 } }))
    await flushUi(16)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('done')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull-batch"]')?.textContent?.trim()).toBe('本次新增 90 行，记为 第2批（2026-11-08）')
  })
})

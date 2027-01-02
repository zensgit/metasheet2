import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h as createElement, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

// 项目备料页 — THE PAGE, and the four claims it must not get wrong.
//
//   B-01 An operator and a platform admin start on the project list. Read-only users cannot open it.
//   B-02 THE HANDOFF BUTTON IS OPTIONAL. A deployment whose handoff route is missing (404), not
//        wired (501) or unconfigured (`configured:false`) renders NO 通知下一步 control and says so
//        in 轮到谁 — the page works whether or not that slice has merged.
//   B-03 THE DEEP LINK IS A HANDLE. It renders only when the server returned one, it routes to
//        /multitable/<sheetId>/<viewId>, and it composes NO `?filter=` — the transient per-project
//        filter was not built, and a query param the workbench ignores would be a link that lies.
//   B-04 NO ROW VALUES, NO RAW CODES. The board's own fields are the only business strings on the
//        page; a 404 renders #5445's three-way empty state rather than an error code; and 推送宜搭
//        is one sentence naming the platform administrator for everyone the server's live YiDa gate would refuse —
//        only a literal platform admin gets the two local preparation entries (R-11).

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:read', 'stock-prep:operate'] as string[],
  roles: [] as string[],
  routeQuery: {} as Record<string, string>,
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

/** The real ladder, not an exact-match stub: `stock-prep:admin` must satisfy operate here too. */
function realHasPermission(required: string): boolean {
  const normalized = String(required || '').trim()
  if (!normalized) return true
  if (h.roles.includes('admin') || h.permissions.includes('*:*') || h.permissions.includes('admin:all')) return true
  if (h.permissions.includes(normalized)) return true
  const [resource, action] = normalized.split(':')
  if (!resource || !action) return false
  if (h.permissions.includes(`${resource}:*`)) return true
  if (h.permissions.includes(`${resource}:admin`) && action !== 'admin') return true
  if (action === 'read' && h.permissions.includes(`${resource}:write`)) return true
  return false
}

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), roles: h.roles, permissions: h.permissions }),
    hasAdminAccess: () => h.roles.includes('admin'),
    hasPermission: (permission: string) => realHasPermission(permission),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

const routerPush = vi.hoisted(() => vi.fn())
const routerReplace = vi.hoisted(() => vi.fn())
vi.mock('vue-router', () => ({
  routerKey: Symbol('router'),
  useRoute: () => ({ query: h.routeQuery }),
  useRouter: () => ({ push: routerPush, replace: routerReplace }),
}))

import StockPreparationProjectBoardView from '../src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue'
import StockPreparationInstallView from '../src/components/integration/stockPreparation/StockPreparationInstallView.vue'
import { takeYidaSetupOpen } from '../src/services/integration/stockPreparation/yidaSetupArrival'
import { readOperationsAnswer } from '../src/services/integration/stockPreparation/operationsAssistant'
vi.mock('../src/services/integration/stockPreparation/operationsAssistant', () => ({ readOperationsAnswer: vi.fn() }))
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import {
  canOpenStockPrepProjectBoard,
  canOpenStockPrepYidaEntries,
  canRunStockPrepProjectSync,
  STOCK_PREP_OPERATOR_PULL_ACTION_ID,
  STOCK_PREP_OPERATOR_PULL_STEPS,
  STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import { StockPreparationProjectSyncCallError } from '../src/services/integration/stockPreparation/projectSync'
import { StockPreparationProjectTargetCallError } from '../src/services/integration/stockPreparation/projectTarget'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'
import {
  connection as yidaConnection, fields as yidaFields, initialized as yidaInitialized, list as yidaList, ok as yidaOk, setting as yidaSetting, settingsList, token as yidaToken,
} from './fixtures/yidaTargetSettings'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import { recordStockPrepProjectVisit } from '../src/services/integration/stockPreparation/operatorHomeMemory'
import {
  stockPreparationHandoffFromStepKey,
  stockPreparationHandoffMayPress,
  stockPreparationHandoffResendableStepKey,
} from '../src/services/integration/stockPreparation/confirmationQueue'
import {
  STOCK_PREP_ERROR_GENERIC,
  STOCK_PREP_ERROR_PLAIN,
  STOCK_PREP_HANDOFF_OUTCOME_PLAIN,
} from '../src/services/integration/stockPreparation/plainLanguage'

const backendAccess = createRequire(import.meta.url)('../../../plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs')

const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-default' }
const PROJECT_NO = '200000006'
const PROJECT_NAME = '示例乙型容器'
const SHEET_ID = 'sheet_abcdef0123456789'
const VIEW_ID = 'view_abcdef0123456789'

function boardPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: SCOPE.tenantId,
    projectId: 'stockprep_project_a1',
    projectNo: PROJECT_NO,
    projectName: PROJECT_NAME,
    projectStatus: 'active',
    lastSyncRunId: 'run_a1',
    snapshotBatchCount: 2,
    openExceptionCount: 0,
    heldLineCount: 0,
    readyLineCount: 47,
    archivedSnapshotPresent: true,
    // The rows the pull itself wrote, in the bound target. This is the family the status bar reads.
    pullTargetReady: true,
    pulledRowCount: 47,
    activePulledRowCount: 47,
    pulledRowCountBounded: false,
    lastChangedFromPlmAt: null,
    lastChangedFromPlmBounded: false,
    pendingDecisionCount: 0,
    lastExportAt: '2026-09-01T02:03:04.000Z',
    fillTarget: { sheetId: SHEET_ID, viewId: VIEW_ID },
    directoryReady: true,
    ledgerReady: true,
    ...overrides,
  }
}

function directoryPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: SCOPE.tenantId,
    directoryReady: true,
    ledgerReady: true,
    projectCount: 1,
    pendingProjectCount: 0,
    projects: [{
      projectId: 'stockprep_project_a1',
      projectNo: PROJECT_NO,
      projectName: PROJECT_NAME,
      projectStatus: 'active',
      lastSyncRunId: 'run_a1',
      snapshotBatchCount: 2,
      openExceptionCount: 0,
      heldLineCount: 0,
      readyLineCount: 47,
      pendingDecisionCount: 0,
    }],
    // U2's union opt-in is what 今天要处理 sends, and this is the key it now brings back: the SAME
    // `{ sheetId, viewId }` the board returns, from the same server-side tenant gate.
    fillTarget: { sheetId: SHEET_ID, viewId: VIEW_ID },
    ...overrides,
  }
}

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
}

/**
 * The four-step sync api the composed panel drives. Injected through the board's own test seam, so
 * B-09 can run a real pull and then assert on the report that run produced — the emit that used to
 * destroy it is a component event, not a DOM one, and can only be provoked by the real thing.
 */
function syncApiDouble(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dryRun: vi.fn().mockResolvedValue({
      canApply: true,
      dryRunToken: 'tok_abc',
      counts: { add: 3, update: 2, skip: 7, inactive: 0, manual_confirm: 0 },
      evidence: {},
      projectName: PROJECT_NAME,
    }),
    reconcile: vi.fn().mockResolvedValue({ counts: { created: 0, existing: 0, pending: 0 } }),
    apply: vi.fn().mockResolvedValue({
      status: 'succeeded',
      apply: { counts: { created: 3, updated: 2, inactive: 0, skipped: 7, held: 0, failed: 0 } },
    }),
    archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true, created: { batch: 1, lines: 5, run: 1 } }),
    ...overrides,
  }
}

/** A large-BOM job api double that drives the bounded channel to `done` in one pass. */
function largeBomApiDouble({ onApplied }: { onApplied?: () => void } = {}): Record<string, unknown> {
  return {
    startExpansion: vi.fn().mockResolvedValue({ jobId: 'job_1', status: 'queued', authoritative: false }),
    runExpansion: vi.fn().mockResolvedValue({
      jobId: 'job_1',
      status: 'completed',
      authoritative: true,
      progress: { rowsExpanded: 620, readCount: 640, frontierRemaining: 0, completedChunks: 1 },
      budgets: { maxRows: 5000, maxPages: 50, maxReadCount: 6000, maxElapsedMs: 60000, maxDepth: 10, maxArtifactChunks: 1 },
    }),
    planExpansion: vi.fn().mockResolvedValue({
      jobId: 'job_1',
      status: 'completed',
      authoritative: true,
      evidence: { plan: { counts: { add: 620, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } } },
    }),
    startApply: vi.fn().mockResolvedValue({
      jobId: 'apply_1',
      status: 'queued',
      counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 },
    }),
    // The moment the rows really land in the sheet.
    runApplyChunk: vi.fn().mockImplementation(async () => {
      onApplied?.()
      return {
        jobId: 'apply_1',
        status: 'succeeded',
        counts: { created: 620, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 },
      }
    }),
    getExpansion: vi.fn().mockResolvedValue({ jobId: 'job_1', status: 'completed', authoritative: true }),
    getApply: vi.fn().mockResolvedValue({ jobId: 'apply_1', status: 'succeeded' }),
  }
}

/** Type the number into the composed pull panel and press 同步. */
async function runPullPanel(root: HTMLElement, projectNo = PROJECT_NO): Promise<void> {
  const input = root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement
  input.value = projectNo
  input.dispatchEvent(new Event('input'))
  await nextTick()
  ;(root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement).click()
  await flush()
}

function notFound(code: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'no' } }), { status: 404 })
}

interface RouteOptions {
  board?: Response | (() => Response)
  handoff?: Response | (() => Response)
  /** Overrides folded into the directory payload — F-01/F-02 vary `fillTarget` and nothing else. */
  directory?: Record<string, unknown>
}

/** Route the mocked apiFetch by path so a spec can vary one endpoint without restating the others. */
function routeApi(options: RouteOptions = {}): void {
  h.apiFetch.mockImplementation(async (path: string) => {
    if (path.includes('/target?') || path.endsWith('/target')) return notFound('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
    if (path.includes('/operator/projects')) {
      // FAITHFUL TO THE SERVER CONTRACT, and B-11 depends on it: `fillTarget` rides the U2 opt-in,
      // so the un-opted-in read 项目备料页 makes (see the view's `loadDirectory`) carries NO handle at
      // all. A fixture that returned it on every call would hand the workspace face a handle the real
      // server never sends there, and would quietly turn B-11's null-handle case into a deep link.
      const unioned = path.includes('includePullTargets=1')
      return ok(directoryPayload(unioned ? options.directory : { ...options.directory, fillTarget: undefined }))
    }
    if (path.includes('/board')) {
      const answer = options.board ?? ok(boardPayload())
      return typeof answer === 'function' ? answer() : answer
    }
    if (path.includes('/handoff')) {
      const answer = options.handoff ?? new Response('', { status: 404 })
      return typeof answer === 'function' ? answer() : answer
    }
    if (path.endsWith(`/projects/${PROJECT_NO}/snapshot-batches?page=0`)) {
      return ok({ batches: [{ snapshotBatchId: 'syn-batch', snapshotVersion: 4 }], page: { index: 0, next: null } })
    }
    return ok({})
  })
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 6; turn += 1) {
    await new Promise((done) => { setTimeout(done, 0) })
    await nextTick()
  }
}

// ---- BNP: 通知下一步 on 项目备料页 says and allows what the confirmation queue does ---------------
//
// #6142 made the board's press reach the server for the first time, and with it three older board
// defects became reachable. The confirmation queue already handled all three
// (StockPreparationHandoff.spec.ts). Each case below names the defect it pins, and every fix has a
// control: the neighbouring case keeps the words or the state it already had.
//
//   BNP-1 A message that did not go out is said as that — never as 「这台系统没有配通知渠道」 (a
//         fresh advance) or as 「没有重复交」 (an owed resend that failed again).
//   BNP-2 `terminal` means the LAST step is the current one, not that the chain is done: its handler
//         can press (the press tells 仓库/采购), and only `completed` reads as finished.
//   BNP-3 A hop whose notice is still OWED to this caller (`resendableStepKey`) can be sent from here
//         even when the turn — or the whole chain — has moved on, as it can from the queue.
//   BNP-4 (copy only) The project picker labels a project only this computer remembers in the home
//         page's own words for that half of the list (#6088).
//
// The fixtures are the server's GET /handoff and POST /handoff/advance shapes
// (plugins/plugin-integration-core/lib/http-routes.cjs, stockPreparationHandoff /
// stockPreparationHandoffAdvance), including the keys the board does not read.

describe('项目备料页 — 通知下一步 matches the confirmation queue (BNP)', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    // R-33 (2026-10-08): the default actor is the 拉取人员 (read+operate+PULL) — the person who runs
    // the board's pull. The floor operator (no pull) is exercised by name where the pull is the point.
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    h.roles = []
    routeApi()
    resetStockPreparationOperatorHomeDirectoryThrottle()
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

  /** GET /handoff for a four-step chain, sitting at `process` with the caller holding it. */
  function cursor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      configured: true,
      projectNo: PROJECT_NO,
      expectedTargetId: 'syn-registration',
      steps: [
        { key: 'prep_entry', order: 0, handlerCount: 1 },
        { key: 'process', order: 1, handlerCount: 1 },
        { key: 'planning', order: 2, handlerCount: 1 },
        { key: 'final_review', order: 3, handlerCount: 1 },
      ],
      stepCount: 4,
      stepIndex: 1,
      currentStepKey: 'process',
      terminal: false,
      completed: false,
      isCurrentHandler: true,
      notifiedStepIndex: 0,
      notificationsConfigured: true,
      resendableStepKey: null,
      lostStepKeys: [],
      ...overrides,
    }
  }

  /** POST /handoff/advance for a fresh `process` → `planning` hop whose message went out. */
  function advanced(overrides: Record<string, unknown> = {}): Response {
    return ok({
      projectNo: PROJECT_NO,
      fromStepKey: 'process',
      currentStepKey: 'planning',
      stepIndex: 2,
      stepCount: 4,
      changed: true,
      terminal: false,
      notified: true,
      notifyOutcome: 'sent',
      resumed: false,
      ...overrides,
    })
  }

  /** GET /handoff answers in order (the last one serves every later read); POST /advance separately. */
  function route(config: { handoff: Array<() => Response | Promise<Response>>; advance?: () => Response | Promise<Response> }): void {
    routeApi()
    const base = h.apiFetch.getMockImplementation()!
    let reads = 0
    h.apiFetch.mockImplementation(async (path: string, ...rest: unknown[]) => {
      const target = String(path)
      if (target.includes('/handoff/advance')) {
        if (!config.advance) throw new Error('unexpected advance call')
        return config.advance()
      }
      if (target.includes('/handoff')) {
        const answer = config.handoff[Math.min(reads, config.handoff.length - 1)]
        reads += 1
        return answer()
      }
      return base(path, ...rest)
    })
  }

  async function mountBoard(): Promise<HTMLElement> {
    // Props by variable: an inline object here reads to vue/one-component-per-file as a component.
    const props = { scope: SCOPE, projectNo: PROJECT_NO }
    app = createApp(StockPreparationProjectBoardView, props)
    app.mount(container!)
    await flush()
    return container!
  }

  function remount(): void {
    if (app) app.unmount()
    app = null
    container!.innerHTML = ''
  }

  function notifyButton(root: HTMLElement): HTMLButtonElement | null {
    return root.querySelector('[data-testid="stock-prep-project-board-notify-next"]') as HTMLButtonElement | null
  }

  function text(root: HTMLElement, testid: string): string {
    return (root.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null)?.textContent ?? ''
  }

  /** Every body POSTed to the advance route, parsed. */
  function advanceBodies(): Record<string, unknown>[] {
    return h.apiFetch.mock.calls
      .filter(([path]) => String(path).includes('/handoff/advance'))
      .map(([, options]) => JSON.parse(String((options as { body?: string }).body)) as Record<string, unknown>)
  }

  async function press(root: HTMLElement): Promise<void> {
    const button = notifyButton(root)
    expect(button, 'the control must render').not.toBeNull()
    expect(button!.disabled, 'the control must be pressable, or the case proves nothing').toBe(false)
    button!.click()
    await flush()
  }

  // ---- BNP-1 the outcome sentence -------------------------------------------------------------

  // plainLanguage.ts STOCK_PREP_HANDOFF_OUTCOME_PLAIN.failed — the queue's own words (its H-08).
  const FAILED_LEAD = '已经交给下一步了,但群里的消息没有发出去 —— 请您自己跟下一位说一声。'
  const FAILED_NEXT = '交接本身是成功的,不用再点一次。'

  it.each(['advance', 'refresh'])('ignores a previous opening’s receipt during the new %s for the same project', async phase => {
    const posts: Array<(answer: Response) => void> = []
    let finishRefresh!: (answer: Response) => void
    const refreshing = new Promise<Response>(resolve => { finishRefresh = resolve })
    const refresh = vi.fn(() => refreshing)
    route({
      handoff: [
        () => ok(cursor()),
        () => ok(cursor({ currentStepKey: 'planning', stepIndex: 2, notifiedStepIndex: 1 })),
        refresh,
      ],
      advance: () => new Promise<Response>(resolve => { posts.push(resolve) }),
    })
    const root = await mountBoard()
    await press(root)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-back-home"]')!.click()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-operator-home-card-open"]')!.click()
    await flush()
    await press(root)
    expect(advanceBodies().map(body => body.fromStepKey)).toEqual(['process', 'planning'])
    if (phase === 'advance') {
      posts[0](advanced())
      await flush()
      expect(notifyButton(root)?.disabled).toBe(true)
      expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-export"]')?.disabled).toBe(true)
      expect(text(root, 'stock-prep-project-board-handoff-notice')).toBe('')
    }
    posts[1](advanced({ fromStepKey: 'planning', currentStepKey: 'final_review', stepIndex: 3, notified: false, notifyOutcome: 'failed' }))
    await flush()
    if (phase === 'refresh') {
      posts[0](advanced())
      await flush()
    }
    expect(text(root, 'stock-prep-project-board-handoff-notice')).toContain(FAILED_LEAD)
    expect(refresh).toHaveBeenCalledTimes(1)
    finishRefresh(ok(cursor({ currentStepKey: 'final_review', stepIndex: 3, notifiedStepIndex: 2, terminal: true })))
    await flush()
    expect(text(root, 'stock-prep-project-board-turn')).toContain('轮到您了(第 4/4 步)')
    expect(notifyButton(root)?.disabled).toBe(false)
  })

  it.each(['sent', 'failed'])('keeps the %s receipt when the handoff read fails and retries only the read', async outcome => {
    let disconnect!: () => void
    const pending = new Promise<Response>((_resolve, reject) => { disconnect = () => reject(new Error('offline')) })
    route({
      handoff: [
        () => ok(cursor()),
        () => pending,
        () => new Response('', { status: 500 }),
        // The caller also handles planning. Only a fresh read can grant that next press.
        () => ok(cursor({ currentStepKey: 'planning', stepIndex: 2, notifiedStepIndex: 1 })),
      ],
      advance: () => advanced({ notifyOutcome: outcome, notified: outcome === 'sent' }),
    })
    const root = await mountBoard()
    const notice = () => text(root, 'stock-prep-project-board-handoff-notice')
    const retry = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-handoff-retry"]')
    const receipt = outcome === 'sent' ? '已经交给下一步,并且通知到了。' : FAILED_LEAD
    expect(nextStepKey(root)).toBe('notify')
    await press(root)
    expect(notice()).toContain(receipt)
    expect(notifyButton(root)!.disabled).toBe(true)
    expect(nextStepKey(root)).not.toBe('notify')

    disconnect()
    await flush()
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(notice()).toContain(receipt)
      expect(notice()).toContain('最新交接状态暂时读不到')
      expect(text(root, 'stock-prep-project-board-turn')).toContain('计划')
      expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
      expect(notifyButton(root)!.disabled).toBe(true)
      expect(nextStepKey(root)).toBeNull()
      expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-export"]')!.disabled).toBe(false)
      notifyButton(root)!.click()
      retry()!.click()
      await flush()
    }
    expect(retry()).toBeNull()
    expect(notice()).toContain(receipt)
    expect(notice()).not.toContain('暂时读不到')
    expect(text(root, 'stock-prep-project-board-turn')).toContain('轮到您了(第 3/4 步)')
    expect(notifyButton(root)!.disabled).toBe(false)
    expect(nextStepKey(root)).toBe('notify')
    expect(advanceBodies().map(body => body.fromStepKey)).toEqual(['process'])
  })

  it.each(['retry', 'step mismatch'])('requires reopening when the %s reads a replacement project', async phase => {
    route({
      handoff: [
        () => ok(cursor()),
        ...(phase === 'retry' ? [() => new Response('', { status: 500 })] : []),
        () => ok(cursor({ expectedTargetId: 'syn-replacement' })),
      ],
      advance: () => phase === 'retry' ? advanced() : new Response(JSON.stringify({
        ok: false, error: { code: 'STOCK_PREPARATION_HANDOFF_STEP_MISMATCH' },
      }), { status: 409 }),
    })
    const root = await mountBoard()
    await press(root)
    if (phase === 'retry') {
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-handoff-retry"]')!.click()
      await flush()
      expect(text(root, 'stock-prep-project-board-handoff-notice')).toContain('已经交给下一步')
      expect(root.querySelector('[data-testid="stock-prep-project-board-handoff-retry"]')).toBeNull()
    }
    expect(text(root, 'stock-prep-project-board-turn')).toContain('重新打开项目')
    expect(notifyButton(root)?.disabled).toBe(true)
    expect(nextStepKey(root)).not.toBe('notify')
    notifyButton(root)!.click()
    await flush()
    expect(advanceBodies().map(body => body.expectedTargetId)).toEqual(['syn-registration'])
  })

  it('keeps the completed step when the status route is unavailable after a terminal resend', async () => {
    const done = { stepIndex: 4, currentStepKey: null, completed: true, isCurrentHandler: false }
    route({
      handoff: [
        () => ok(cursor({ ...done, resendableStepKey: 'final_review' })),
        () => new Response('', { status: 501 }),
        () => ok(cursor(done)),
      ],
      advance: () => advanced({ fromStepKey: 'final_review', currentStepKey: null, stepIndex: null,
        terminal: true, changed: false, resumed: true, notified: false, notifyOutcome: 'partial' }),
    })
    const root = await mountBoard()
    await press(root)
    expect(text(root, 'stock-prep-project-board-handoff-notice')).toContain('有一个群没发出去')
    expect(text(root, 'stock-prep-project-board-turn')).toContain('已经走完最后一步')
    expect(notifyButton(root)?.disabled).toBe(true)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-handoff-retry"]')!.click()
    await flush()
    expect(text(root, 'stock-prep-project-board-handoff-notice')).not.toContain('暂时读不到')
    expect(advanceBodies().map(body => body.fromStepKey)).toEqual(['final_review'])
  })

  it('keeps a disconnected advance on the write error path without assuming success or re-reading', async () => {
    const read = vi.fn(() => ok(cursor()))
    route({ handoff: [read], advance: () => { throw new Error('offline') } })
    const root = await mountBoard()
    await press(root)
    expect(read).toHaveBeenCalledTimes(1)
    expect(text(root, 'stock-prep-project-board-error')).toContain('STOCK_PREPARATION_CONFIRM_REQUEST_FAILED')
    expect(text(root, 'stock-prep-project-board-handoff-notice')).toBe('')
    expect(notifyButton(root)!.disabled).toBe(false)
  })

  it('BNP-1: a fresh advance whose message FAILED says it did not go out, not that no channel is configured', async () => {
    route({
      handoff: [
        () => ok(cursor()),
        // The hop moved and its claim was spent on the failed send.
        () => ok(cursor({ stepIndex: 2, currentStepKey: 'planning', isCurrentHandler: false, notifiedStepIndex: 1 })),
      ],
      advance: () => advanced({ notified: false, notifyOutcome: 'failed' }),
    })
    const root = await mountBoard()
    await press(root)

    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['process'])
    const notice = text(root, 'stock-prep-project-board-handoff-notice')
    expect(notice).toContain(FAILED_LEAD)
    expect(notice).toContain(FAILED_NEXT)
    expect(notice, 'a channel IS configured; the send failed').not.toContain('没有配通知渠道')
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]'), 'the turn moved; this is a notice, not an error').toBeNull()
  })

  it('BNP-1: an owed resend that FAILED again says it did not go out, not that the step was already handed on', async () => {
    // The caller handles both `process` and `planning`: the chain sits at `planning` (theirs), and the
    // `process` hop's notice is still owed to them. The press replays `process` and takes the claim.
    route({
      handoff: [
        () => ok(cursor({ stepIndex: 2, currentStepKey: 'planning', notifiedStepIndex: 0, resendableStepKey: 'process' })),
        () => ok(cursor({ stepIndex: 2, currentStepKey: 'planning', notifiedStepIndex: 1, resendableStepKey: null })),
      ],
      advance: () => advanced({
        currentStepKey: 'planning',
        changed: false,
        notified: false,
        notifyOutcome: 'failed',
        resumed: true,
      }),
    })
    const root = await mountBoard()
    await press(root)

    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['process'])
    const notice = text(root, 'stock-prep-project-board-handoff-notice')
    expect(notice).toContain(FAILED_LEAD)
    expect(notice).toContain(FAILED_NEXT)
    expect(notice, 'this click spent the owed claim; "nothing to do" would be false').not.toContain('没有重复交')
    expect(notice, 'and it must not claim the resend succeeded').not.toContain('补发了')
  })

  it('BNP-1: the LAST step whose 仓库/采购 fan-out half-failed says one group was missed, never the success sentence', async () => {
    // `partial` only happens on the terminal hop (two groups), i.e. on the press BNP-2 unlocks. The
    // claim is spent, so pressing again cannot resend: the only fix is telling that group in person.
    route({
      handoff: [
        () => ok(cursor({ stepIndex: 3, currentStepKey: 'final_review', terminal: true, notifiedStepIndex: 2 })),
        () => ok(cursor({ stepIndex: 4, currentStepKey: null, terminal: false, completed: true, isCurrentHandler: false, notifiedStepIndex: 3 })),
      ],
      advance: () => advanced({
        fromStepKey: 'final_review',
        currentStepKey: null,
        stepIndex: null,
        terminal: true,
        notified: false,
        notifyOutcome: 'partial',
      }),
    })
    const root = await mountBoard()
    await press(root)

    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['final_review'])
    const notice = text(root, 'stock-prep-project-board-handoff-notice')
    // plainLanguage.ts STOCK_PREP_HANDOFF_OUTCOME_PLAIN.partial — the queue's own words (its H-15).
    expect(notice).toContain(STOCK_PREP_HANDOFF_OUTCOME_PLAIN.partial.zh)
    expect(notice).toContain(STOCK_PREP_HANDOFF_OUTCOME_PLAIN.partial.zhNext as string)
    expect(notice).toContain('有一个群没发出去')
    expect(notice).toContain('再点也不会补发')
    expect(notice, 'one group was NOT told; the success sentence would stop anyone chasing it').not.toContain('已经交给下一步,并且通知到了。')
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]'), 'the turn moved; this is a notice, not an error').toBeNull()
  })

  it('BNP-1 control: the sentences that were already right are unchanged', async () => {
    const cases: Array<{ label: string; handoff: Record<string, unknown>; answer: Record<string, unknown>; says: string }> = [
      {
        label: 'fresh advance, sent',
        handoff: cursor(),
        answer: {},
        says: '已经交给下一步,并且通知到了。',
      },
      {
        label: 'fresh advance, no destination for this hop',
        handoff: cursor(),
        answer: { notified: false, notifyOutcome: 'no_destination' },
        says: '已经交给下一步。这台系统没有配通知渠道,所以没有发出提醒 —— 记得口头知会一声。',
      },
      {
        label: 'plain replay: nothing moved, nothing owed',
        handoff: cursor(),
        answer: { changed: false, notified: false, notifyOutcome: 'skipped', resumed: false },
        says: '这一步已经交出去了,没有重复交。',
      },
      {
        label: 'owed resend that went out',
        handoff: cursor({ stepIndex: 2, currentStepKey: 'planning', notifiedStepIndex: 0, resendableStepKey: 'process' }),
        answer: { currentStepKey: 'planning', changed: false, notified: true, notifyOutcome: 'sent', resumed: true },
        says: '已经交给下一步,并且通知到了。',
      },
    ]
    for (const entry of cases) {
      route({ handoff: [() => ok(entry.handoff)], advance: () => advanced(entry.answer) })
      const root = await mountBoard()
      await press(root)
      const notice = text(root, 'stock-prep-project-board-handoff-notice')
      expect(notice, entry.label).toContain(entry.says)
      expect(notice, entry.label).not.toContain(FAILED_LEAD)
      remount()
    }
  })

  // ---- BNP-2 the last step --------------------------------------------------------------------

  function nextStepKey(root: HTMLElement): string | null {
    return root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step') ?? null
  }

  /** The 「下一步」 bar's sentence and its button's words. */
  function bar(root: HTMLElement): { sentence: string; button: string } {
    return {
      sentence: (root.querySelector('.sp-board__next-step-text') as HTMLElement | null)?.textContent?.trim() ?? '',
      button: text(root, 'stock-prep-project-board-next-step-action').trim(),
    }
  }

  /** The chain after its last step was handed on: GET /handoff's `completed` answer. */
  const FINISHED = { stepIndex: 4, currentStepKey: null, terminal: false, completed: true, isCurrentHandler: false, notifiedStepIndex: 3 }

  it('BNP-2: the handler of the LAST step can press, is told it goes to 仓库/采购, and sends that step', async () => {
    route({
      handoff: [
        () => ok(cursor({ stepIndex: 3, currentStepKey: 'final_review', terminal: true, notifiedStepIndex: 2 })),
        () => ok(cursor(FINISHED)),
      ],
      advance: () => advanced({ fromStepKey: 'final_review', currentStepKey: null, stepIndex: null, terminal: true }),
    })
    const root = await mountBoard()

    // Before: the step is theirs and still open — not "finished".
    const turn = text(root, 'stock-prep-project-board-turn')
    expect(turn).toContain('轮到您了')
    expect(turn, 'the last step is in front of them, not behind them').not.toContain('已经走完最后一步')
    const button = notifyButton(root)!
    expect(button.textContent).toContain('仓库')
    expect(button.textContent).toContain('采购')
    expect(button.getAttribute('title') ?? '', 'no "already the last step" refusal').not.toContain('最后一步')
    // The 「下一步」 bar agrees with the button instead of saying nothing is waiting on them — and in
    // the same words: one press, one name for it.
    expect(nextStepKey(root)).toBe('notify')
    expect(bar(root).button).toBe('通知仓库和采购')
    expect(bar(root).button).toBe(button.textContent?.trim())
    expect(bar(root).sentence).toBe('这是最后一步。填完了就通知仓库和采购,他们才知道可以按项目导出物料清单了。')

    await press(root)
    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['final_review'])
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
    // After: the re-read says finished, and now the button is done.
    expect(text(root, 'stock-prep-project-board-turn')).toContain('已经走完最后一步')
    expect(notifyButton(root)!.disabled).toBe(true)
  })

  it('BNP-2 control: on a MIDDLE step the 「下一步」 bar keeps its words and matches the button', async () => {
    route({ handoff: [() => ok(cursor())] })
    const root = await mountBoard()
    expect(nextStepKey(root)).toBe('notify')
    expect(bar(root)).toEqual({ sentence: '填完了就通知下一步,后面的人才知道该他了。', button: '通知下一步' })
    expect(notifyButton(root)!.textContent?.trim()).toBe('通知下一步')
  })

  it('BNP-2 control: a FINISHED chain still reads as finished and posts nothing', async () => {
    // The server's own shape, and the queue's H-13 shape: `isCurrentHandler` left true, so the ONLY
    // thing withholding the press is `completed`.
    for (const finished of [FINISHED, { ...FINISHED, isCurrentHandler: true }]) {
      route({ handoff: [() => ok(cursor(finished))] })
      const root = await mountBoard()
      const label = `isCurrentHandler: ${String(finished.isCurrentHandler)}`
      expect(text(root, 'stock-prep-project-board-turn'), label).toContain('已经走完最后一步')
      const button = notifyButton(root)!
      expect(button.disabled, label).toBe(true)
      button.click()
      await flush()
      expect(advanceBodies(), label).toHaveLength(0)
      expect(nextStepKey(root), label).not.toBe('notify')
      remount()
    }
  })

  it('BNP-2 control: the last step held by SOMEONE ELSE stays unpressable, and names that step', async () => {
    route({
      handoff: [() => ok(cursor({ stepIndex: 3, currentStepKey: 'final_review', terminal: true, isCurrentHandler: false, notifiedStepIndex: 2 }))],
    })
    const root = await mountBoard()
    const button = notifyButton(root)!
    expect(button.disabled).toBe(true)
    button.click()
    await flush()
    expect(advanceBodies()).toHaveLength(0)
    const turn = text(root, 'stock-prep-project-board-turn')
    // By the desk's name, not the bare key (a key the vocabulary does not know stays raw — see the
    // B-19 409 case, which still reads its unknown key back).
    const turnValue = (root.querySelector('[data-testid="stock-prep-project-board-turn"] dd') as HTMLElement).textContent?.trim() ?? ''
    expect(turnValue.startsWith('终审'), turnValue).toBe(true)
    expect(turnValue).toContain('第 4/4 步')
    expect(turn).not.toContain('final_review')
    expect(turn).not.toContain('已经走完最后一步')
    expect(nextStepKey(root)).not.toBe('notify')
  })

  // ---- BNP-3 the owed resend ------------------------------------------------------------------

  /** The turn moved on to `planning` (not the caller's); the `process` hop's notice is owed to them. */
  const OWED = { stepIndex: 2, currentStepKey: 'planning', isCurrentHandler: false, notifiedStepIndex: 0, resendableStepKey: 'process' }
  const RESEND_INVITE = '上一跳的群通知还没发出去,再点一次「通知下一步」就会补发。'

  it('BNP-3: the handler who still owes a hop’s notice can send it after the turn moved on', async () => {
    route({
      handoff: [
        () => ok(cursor(OWED)),
        () => ok(cursor({ ...OWED, notifiedStepIndex: 1, resendableStepKey: null })),
      ],
      advance: () => advanced({ currentStepKey: 'planning', changed: false, notified: true, notifyOutcome: 'sent', resumed: true }),
    })
    const root = await mountBoard()

    // It is still not their turn, and the page does not pretend otherwise…
    expect(text(root, 'stock-prep-project-board-turn')).not.toContain('轮到您了')
    // …but the notice is theirs to send, and the button says which one it sends.
    const button = notifyButton(root)!
    expect(button.textContent).toContain('补发上一步的群消息')
    expect(button.getAttribute('title')).toBe(RESEND_INVITE)
    expect(nextStepKey(root)).toBe('notify')

    await press(root)
    // The OWED hop, not the current one — advancing `planning` would lose `process` for good.
    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['process'])
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
    // Once sent, nothing is owed and it is still somebody else's turn: back to unpressable.
    expect(notifyButton(root)!.disabled).toBe(true)
  })

  it('BNP-3: an owed notice for the LAST hop can still be sent after the chain finished', async () => {
    // The terminal fan-out to 仓库/采购 is the notice this feature exists for; the chain is done, but
    // its claim was never taken.
    const owedAtEnd = { stepIndex: 4, currentStepKey: null, terminal: false, completed: true, isCurrentHandler: false, notifiedStepIndex: 2, resendableStepKey: 'final_review' }
    route({
      handoff: [() => ok(cursor(owedAtEnd)), () => ok(cursor({ ...owedAtEnd, notifiedStepIndex: 3, resendableStepKey: null }))],
      advance: () => advanced({
        fromStepKey: 'final_review',
        currentStepKey: null,
        stepIndex: null,
        terminal: true,
        changed: false,
        notified: true,
        notifyOutcome: 'sent',
        resumed: true,
      }),
    })
    const root = await mountBoard()
    expect(text(root, 'stock-prep-project-board-turn')).toContain('已经走完最后一步')
    await press(root)
    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['final_review'])
    expect(notifyButton(root)!.disabled).toBe(true)
  })

  it('BNP-3 control: with NOTHING owed, somebody else’s turn stays unpressable and says why', async () => {
    // `null` from a current backend, and the key ABSENT from one older than it: both mean "nothing owed".
    const withoutKey = cursor({ ...OWED, resendableStepKey: null })
    delete withoutKey.resendableStepKey
    for (const answer of [cursor({ ...OWED, resendableStepKey: null }), withoutKey]) {
      route({ handoff: [() => ok(answer)] })
      const root = await mountBoard()
      const label = `resendableStepKey ${'resendableStepKey' in answer ? 'null' : 'absent'}`
      const button = notifyButton(root)!
      expect(button.disabled, label).toBe(true)
      expect(button.textContent, label).not.toContain('补发')
      expect(button.getAttribute('title'), label).toBe('现在不是轮到您,所以不用您来通知')
      button.click()
      await flush()
      expect(advanceBodies(), label).toHaveLength(0)
      expect(nextStepKey(root), label).not.toBe('notify')
      remount()
    }
  })

  it('BNP-3: if the server refuses the resend, its refusal is what the operator reads', async () => {
    // The roster changed between the read and the press: the planner answers 403 for a caller who is
    // no longer a handler of the replayed hop. The page shows that answer; it does not decide it.
    route({
      handoff: [() => ok(cursor(OWED))],
      advance: () => new Response(JSON.stringify({
        ok: false,
        error: { code: 'STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER', message: 'refused' },
      }), { status: 403 }),
    })
    const root = await mountBoard()
    await press(root)
    expect(advanceBodies().map((body) => body.fromStepKey)).toEqual(['process'])
    const error = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(error).not.toBeNull()
    expect(error.textContent).toContain('现在不是您这一步,所以不能通知下一步。')
    expect(error.querySelector('code')?.textContent).toBe('STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER')
    expect(root.querySelector('[data-testid="stock-prep-project-board-handoff-notice"]')).toBeNull()
  })

  it('BNP-3: the shared rule both buttons render by, as a table', () => {
    const at = (overrides: Record<string, unknown>) => ({
      configured: true,
      currentStepKey: 'planning',
      isCurrentHandler: false,
      completed: false,
      resendableStepKey: null as string | null,
      ...overrides,
    })
    // Holds an open step — the last one included (`terminal` is not an input at all).
    expect(stockPreparationHandoffMayPress(at({ isCurrentHandler: true }))).toBe(true)
    // Owes a notice: after the turn moved on, and after the chain finished.
    expect(stockPreparationHandoffMayPress(at({ resendableStepKey: 'process' }))).toBe(true)
    expect(stockPreparationHandoffMayPress(at({ currentStepKey: null, completed: true, resendableStepKey: 'final_review' }))).toBe(true)
    // Nothing to press: somebody else's turn, a finished chain, no chain at all, no state.
    expect(stockPreparationHandoffMayPress(at({}))).toBe(false)
    expect(stockPreparationHandoffMayPress(at({ currentStepKey: null, completed: true, isCurrentHandler: true }))).toBe(false)
    expect(stockPreparationHandoffMayPress(at({ configured: false, isCurrentHandler: true }))).toBe(false)
    expect(stockPreparationHandoffMayPress(at({ configured: false, resendableStepKey: 'process' }))).toBe(false)
    expect(stockPreparationHandoffMayPress(at({ resendableStepKey: '' }))).toBe(false)
    expect(stockPreparationHandoffMayPress(null)).toBe(false)
  })

  // ---- BNP-4 the picker's words for this computer's memory ------------------------------------

  it('BNP-4: a project only this computer remembers is labelled in the home page’s own words', async () => {
    // Derived from the fixture constant, so no new project number is written here; not in the directory.
    const memoryOnly = `${PROJECT_NO}-M`
    recordStockPrepProjectVisit(memoryOnly, 'ready', SCOPE)
    // Only the in-project switcher has a separate number picker.
    const props = { scope: SCOPE, projectNo: PROJECT_NO }
    app = createApp(StockPreparationProjectBoardView, props)
    app.mount(container!)
    await flush()
    const root = container!

    const options = Array.from(
      root.querySelectorAll('[data-testid="stock-prep-project-board-datalist"] option'),
    ) as HTMLOptionElement[]
    const remembered = options.find((option) => option.value === memoryOnly)
    expect(remembered, 'the memory-only project is offered').toBeDefined()
    expect(remembered!.textContent).toBe('这台电脑最近开过的项目')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-back-home"]')!.click()
    await flush()
    expect(
      text(root, 'stock-prep-operator-home-quick-open'),
      'the home page describes that half of the list in the same words',
    ).toContain(remembered!.textContent!)
    // Control: a directory row is still labelled by its own name.
    expect(options.find((option) => option.value === PROJECT_NO)?.textContent).toBe(PROJECT_NAME)
  })
})

describe('项目备料页 — the operator project board', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    // R-33 (2026-10-08): the default actor is the 拉取人员 (read+operate+PULL) — the person who runs
    // the board's pull. The floor operator (no pull) is exercised by name where the pull is the point.
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    h.roles = []
    h.routeQuery = {}
    routeApi()
    routerPush.mockReset()
    routerReplace.mockReset()
    // P0 补项 4c: the board's directory read is throttled per scope (operatorHomeDirectory.ts). Every
    // test in this file uses the SAME `SCOPE`, so a cold cache per test keeps each mount's directory
    // fetch behaving exactly as it did before the throttle existed — no test here is ABOUT the
    // throttle itself (that lives in StockPreparationOperatorHome.spec.ts).
    resetStockPreparationOperatorHomeDirectoryThrottle()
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

  function mount(component: Component, props: Record<string, unknown> = {}): HTMLDivElement {
    app = createApp(component, props)
    app.mount(container!)
    return container!
  }

  function remount(): void {
    if (app) app.unmount()
    app = null
    container!.innerHTML = ''
  }

  async function mountBoard(props: Record<string, unknown> = {}): Promise<HTMLElement> {
    const root = mount(StockPreparationProjectBoardView, { scope: SCOPE, projectNo: PROJECT_NO, ...props })
    await flush()
    return root
  }

  // ---- B-01 the tab, and whose landing it is -------------------------------------------------

  it('B-01: with a project open, the tab is present for the operator tier and absent for everyone below it', async () => {
    const cases: { permissions: string[]; roles: string[]; visible: boolean }[] = [
      { permissions: ['stock-prep:read', 'stock-prep:operate'], roles: [], visible: true },
      { permissions: ['stock-prep:admin'], roles: [], visible: true },
      { permissions: [], roles: ['admin'], visible: true },
      { permissions: ['stock-prep:read'], roles: [], visible: false },
      { permissions: ['stock-prep:operate'], roles: [], visible: false },
      { permissions: ['integration:write'], roles: [], visible: false },
      { permissions: [], roles: [], visible: false },
    ]
    for (const actor of cases) {
      h.permissions = [...actor.permissions]
      h.roles = [...actor.roles]
      h.routeQuery = { projectNo: PROJECT_NO }
      const root = mount(StockPreparationWorkspace)
      await nextTick()
      const tab = root.querySelector('[data-testid="stock-prep-tab-project-board"]')
      expect(Boolean(tab), `${JSON.stringify(actor)} tab visibility`).toBe(actor.visible)
      // The predicate and the DOM must agree — the tab is not allowed to have its own opinion.
      expect(canOpenStockPrepProjectBoard({ roles: h.roles, permissions: h.permissions })).toBe(actor.visible)
      remount()
    }
  })

  it('B-01: operators and platform admins both land on 项目列表', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.roles = []
    let root = mount(StockPreparationWorkspace)
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
    // ...and 项目备料 joins the rail only once a project is open.
    expect(root.querySelector('[data-testid="stock-prep-tab-project-board"]')).toBeNull()
    remount()

    h.permissions = ['integration:admin']
    h.roles = ['admin']
    root = mount(StockPreparationWorkspace)
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
  })

  it('B-01: the pull control follows the SERVER split, and the two vocabularies are byte-mirrored', () => {
    expect(STOCK_PREP_OPERATOR_PULL_ACTION_ID).toBe(backendAccess.STOCK_PREP_OPERATOR_PULL_ACTION_ID)
    expect(STOCK_PREP_OPERATOR_PULL_STEPS.map((step) => ({ ...step })))
      .toEqual(backendAccess.STOCK_PREP_OPERATOR_PULL_STEPS.map((step: Record<string, unknown>) => ({ ...step })))
    expect(STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS.map((step) => ({ ...step })))
      .toEqual(backendAccess.STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS.map((step: Record<string, unknown>) => ({ ...step })))

    // The web predicate and the server rule must admit the same principals for the pull action.
    // R-33 (2026-10-08): the tier is PULL — the puller is admitted, the floor operator is not.
    const admitted: Record<string, boolean> = {}
    for (const actor of [
      { permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'], roles: [] as string[] },
      { permissions: ['stock-prep:read', 'stock-prep:operate'], roles: [] as string[] },
      { permissions: ['stock-prep:read', 'stock-prep:pull'], roles: [] as string[] },
      { permissions: ['stock-prep:operate', 'stock-prep:pull'], roles: [] as string[] },
      { permissions: ['stock-prep:pull'], roles: [] as string[] },
      { permissions: ['stock-prep:admin'], roles: [] as string[] },
      { permissions: ['stock-prep:operate'], roles: [] as string[] },
      { permissions: ['stock-prep:read'], roles: [] as string[] },
      { permissions: ['integration:write'], roles: [] as string[] },
      { permissions: ['integration:admin'], roles: ['admin'] },
      { permissions: [] as string[], roles: [] as string[] },
    ]) {
      admitted[actor.permissions.join('+') || '(none)'] = canRunStockPrepProjectSync({ roles: actor.roles, permissions: actor.permissions })
      h.permissions = [...actor.permissions]
      h.roles = [...actor.roles]
      const flattened = [...actor.permissions, ...actor.roles.map((role) => `role:${role}`)]
      const serverAdmitsOperator = backendAccess.operatorMayRunStockPrepPull(flattened, STOCK_PREP_OPERATOR_PULL_ACTION_ID)
      // The button renders when EITHER tier admits: the legacy platform admin, or the operator tier.
      const legacyAdmin = flattened.includes('integration:admin') || flattened.includes('role:admin')
      expect(canRunStockPrepProjectSync({ roles: h.roles, permissions: h.permissions })).toBe(serverAdmitsOperator || legacyAdmin)
    }
    // LITERAL expectations as well as parity, so the parity cannot be satisfied by both sides being
    // wrong together: the puller and the two admins are in, the floor operator and every degenerate
    // grant are out.
    expect(admitted['stock-prep:read+stock-prep:operate+stock-prep:pull'], 'the 拉取人员 pulls').toBe(true)
    expect(admitted['stock-prep:admin'], 'stock-prep:admin pulls through the ladder').toBe(true)
    expect(admitted['integration:admin'], 'the platform admin pulls').toBe(true)
    expect(admitted['stock-prep:read+stock-prep:operate'], 'the floor operator no longer pulls (R-33)').toBe(false)
    expect(admitted['stock-prep:read+stock-prep:pull'], 'pull without operate confers nothing').toBe(false)
    expect(admitted['stock-prep:operate+stock-prep:pull'], 'pull without read confers nothing').toBe(false)
    expect(admitted['stock-prep:pull'], 'pull alone confers nothing').toBe(false)
  })

  it('offers board questions only after an opted-in board response', async () => {
    routeApi()
    expect((await mountBoard()).querySelector('[data-testid="open-stock-prep-assistant"]')).toBeNull()
    remount()
    routeApi({
      board: () => new Response(JSON.stringify({ ok: true, data: boardPayload() }), {
        headers: { 'X-Stock-Prep-Board-Assistant': '1' },
      }),
    })
    expect((await mountBoard()).querySelector('[data-testid="open-stock-prep-assistant"]')).not.toBeNull()
  })

  it('keeps a missing-report question on project A away from the writable sync panel edited to B', async () => {
    routeApi({ board: () => new Response(JSON.stringify({ ok: true, data: boardPayload() }), {
      headers: { 'X-Stock-Prep-Board-Assistant': '1' },
    }) })
    vi.mocked(readOperationsAnswer).mockResolvedValueOnce({ kind: 'answer', source: { zh: '已有试算', en: 'Saved preview' },
      lines: [{ zh: '当前没有完整缺件报告，正式拉取流程可能写表。', en: 'No complete report; the pull workflow may write rows.' }] })
    const syncApi = syncApiDouble()
    const root = await mountBoard({ syncApi })
    const input = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-sync-project-no"]')!
    input.value = 'SYN-OTHER-PROJECT'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    const run = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-run"]')!
    const focus = vi.spyOn(run, 'focus')
    root.querySelector<HTMLButtonElement>('[data-testid="open-stock-prep-assistant"]')!.click()
    await nextTick()
    const panel = root.querySelector<HTMLElement>('[data-testid="stock-prep-assistant"]')!
    Array.from(panel.querySelectorAll('button')).find(button => button.textContent?.includes('哪些 BOM 零件缺失'))!.click()
    await flush()
    expect(panel.textContent).toContain('正式拉取流程可能写表')
    expect(panel.textContent).not.toContain('查看项目拉取预览入口')
    expect(input.value).toBe('SYN-OTHER-PROJECT')
    expect(readOperationsAnswer).toHaveBeenCalledWith('missing_components', expect.objectContaining({ projectNo: PROJECT_NO }), SCOPE, expect.any(Function))
    expect(focus).not.toHaveBeenCalled()
    expect(syncApi.dryRun).not.toHaveBeenCalled()
    expect(syncApi.apply).not.toHaveBeenCalled()
    expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/reconcile') || String(url).includes('/apply'))).toBe(false)
  })

  // ---- B-02 the handoff button is optional ---------------------------------------------------

  it('B-02: no 通知下一步 control when the handoff route is absent, not wired, or unconfigured', async () => {
    const absent: Response[] = [
      new Response('', { status: 404 }),
      new Response(JSON.stringify({ ok: false, error: { code: 'X' } }), { status: 501 }),
      ok({ configured: false, projectNo: PROJECT_NO, currentStepKey: null, stepIndex: null, stepCount: 0, terminal: false, completed: false, isCurrentHandler: false }),
    ]
    for (const handoff of absent) {
      routeApi({ handoff })
      const root = await mountBoard()
      expect(root.querySelector('[data-testid="stock-prep-project-board-notify-next"]')).toBeNull()
      const turn = root.querySelector('[data-testid="stock-prep-project-board-turn"]') as HTMLElement
      expect(turn.textContent).toContain('没有设置流转顺序')
      // Absence is not an error: the rest of the page is fully rendered.
      expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()
      remount()
    }
  })

  it('B-02: a configured handoff renders the control and says whose turn it is', async () => {
    routeApi({
      handoff: ok({
        configured: true,
        projectNo: PROJECT_NO,
        expectedTargetId: 'syn-registration',
        currentStepKey: 'purchasing',
        stepIndex: 1,
        stepCount: 3,
        terminal: false,
        completed: false,
        isCurrentHandler: true,
      }),
    })
    const root = await mountBoard()
    const button = root.querySelector('[data-testid="stock-prep-project-board-notify-next"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.disabled).toBe(false)
    expect((root.querySelector('[data-testid="stock-prep-project-board-turn"]') as HTMLElement).textContent).toContain('轮到您了')
  })

  it('B-02: when it is somebody else\'s turn the control renders but cannot be pressed', async () => {
    routeApi({
      handoff: ok({
        configured: true,
        projectNo: PROJECT_NO,
        expectedTargetId: 'syn-registration',
        currentStepKey: 'warehouse',
        stepIndex: 2,
        stepCount: 3,
        terminal: false,
        completed: false,
        isCurrentHandler: false,
      }),
    })
    const root = await mountBoard()
    const button = root.querySelector('[data-testid="stock-prep-project-board-notify-next"]') as HTMLButtonElement
    expect(button).not.toBeNull()
    expect(button.disabled).toBe(true)
  })

  // ---- B-19 pressing 通知下一步 names the step it completes -------------------------------------
  //
  // The advance route REFUSES a body without `fromStepKey` (400 STOCK_PREPARATION_HANDOFF_REQUEST_INVALID).
  // This page used to post through its own client that never sent one, so every press since it
  // shipped was refused. These cases read `fromStepKey` off the wire, because a press that names the
  // wrong step looks identical on screen until the server says no — or, worse, says yes.

  const ADVANCE_PATH = '/api/integration/stock-preparation/handoff/advance'

  function handoffCursor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      configured: true,
      projectNo: PROJECT_NO,
      expectedTargetId: 'syn-registration',
      currentStepKey: 'purchasing',
      stepIndex: 1,
      stepCount: 4,
      terminal: false,
      completed: false,
      isCurrentHandler: true,
      ...overrides,
    }
  }

  function advanceOk(overrides: Record<string, unknown> = {}): Response {
    return ok({
      projectNo: PROJECT_NO,
      fromStepKey: 'purchasing',
      currentStepKey: 'warehouse',
      stepIndex: 2,
      stepCount: 4,
      changed: true,
      terminal: false,
      notified: true,
      notifyOutcome: 'sent',
      resumed: false,
      ...overrides,
    })
  }

  /** GET /handoff answers in order (the last entry serves every further read); POST /advance separately. */
  function routeHandoffPress(config: { handoff: Array<() => Response>; advance?: () => Response }): void {
    routeApi()
    const base = h.apiFetch.getMockImplementation()!
    let handoffReads = 0
    h.apiFetch.mockImplementation(async (path: string, ...rest: unknown[]) => {
      const target = String(path)
      if (target.includes('/handoff/advance')) {
        if (!config.advance) throw new Error('unexpected advance call')
        return config.advance()
      }
      if (target.includes('/handoff')) {
        const step = config.handoff[Math.min(handoffReads, config.handoff.length - 1)]
        handoffReads += 1
        return step()
      }
      return base(path, ...rest)
    })
  }

  function advanceCalls(): unknown[][] {
    return h.apiFetch.mock.calls.filter(([path]) => String(path).includes('/handoff/advance'))
  }

  function handoffReadCount(): number {
    return h.apiFetch.mock.calls.filter(([path]) => {
      const target = String(path)
      return target.includes('/handoff') && !target.includes('/handoff/advance')
    }).length
  }

  function advanceBody(): Record<string, unknown> {
    const calls = advanceCalls()
    expect(calls.length, 'exactly one advance was POSTed').toBe(1)
    const options = calls[0][1] as { method?: string; body?: string }
    expect(options.method).toBe('POST')
    return JSON.parse(String(options.body)) as Record<string, unknown>
  }

  async function pressNotifyNext(root: HTMLElement): Promise<void> {
    const button = root.querySelector('[data-testid="stock-prep-project-board-notify-next"]') as HTMLButtonElement
    expect(button, 'the control must render').not.toBeNull()
    expect(button.disabled, 'the control must be pressable, or the case proves nothing').toBe(false)
    button.click()
    await flush()
  }

  it('B-19: the press sends fromStepKey = currentStepKey, through the one client the queue uses', async () => {
    // No `resendableStepKey` key at all: the shape an older backend answers, and the shape every
    // other fixture in this file uses. Absent must read as "nothing owed".
    routeHandoffPress({
      handoff: [
        () => ok(handoffCursor()),
        () => ok(handoffCursor({ currentStepKey: 'warehouse', stepIndex: 2, isCurrentHandler: false })),
      ],
      advance: () => advanceOk(),
    })
    const root = await mountBoard()
    await pressNotifyNext(root)

    const call = advanceCalls()[0]
    expect(String(call[0])).toBe(ADVANCE_PATH)
    const body = advanceBody()
    expect(body.fromStepKey).toBe('purchasing')
    expect(body.projectNo).toBe(PROJECT_NO)
    expect(body.expectedTargetId).toBe('syn-registration')
    // The server's allowlist is CLOSED — an extra key is a 400 too.
    expect(Object.keys(body).sort()).toEqual(['expectedTargetId', 'fromStepKey', 'projectNo', 'tenantId', 'workspaceId'])
    // The page's own sentence for 'sent' is unchanged, and the cursor was re-read after the press.
    expect((root.querySelector('[data-testid="stock-prep-project-board-handoff-notice"]') as HTMLElement).textContent)
      .toContain('已经交给下一步,并且通知到了。')
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
    expect(handoffReadCount()).toBe(2)
  })

  it('B-19: when a resend is OWED, the press names the owed step, not the current one', async () => {
    // Advancing `warehouse` here would claim the next hop and push the monotonic max past the owed
    // `purchasing` notice, losing it for good — so the owed step must win.
    routeHandoffPress({
      handoff: [() => ok(handoffCursor({ currentStepKey: 'warehouse', stepIndex: 2, resendableStepKey: 'purchasing', expectedTargetId: 'syn-original' }))],
      advance: () => advanceOk({ changed: false, resumed: true }),
    })
    const root = await mountBoard()
    await pressNotifyNext(root)
    expect(advanceBody()).toMatchObject({ fromStepKey: 'purchasing', expectedTargetId: 'syn-original' })
  })

  it('asks for a reload if the handoff read omitted the registration, even with the sheet on screen', async () => {
    routeHandoffPress({
      handoff: [() => ok(handoffCursor({ resendableStepKey: 'purchasing', expectedTargetId: undefined }))],
    })
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget) } })
    await pressNotifyNext(root)
    expect(advanceCalls()).toHaveLength(0)
    expect(root.querySelector('[data-testid="stock-prep-project-board-error-next"]')?.textContent).toContain('刷新')
  })

  it('B-19: with no step to name, nothing is sent at all', async () => {
    routeHandoffPress({
      handoff: [() => ok(handoffCursor({ currentStepKey: null, resendableStepKey: null }))],
    })
    const root = await mountBoard()
    await pressNotifyNext(root)
    expect(advanceCalls()).toHaveLength(0)
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-handoff-notice"]')).toBeNull()
  })

  it('B-19: a 409 STEP_MISMATCH re-reads the cursor and says so in its own words', async () => {
    routeHandoffPress({
      handoff: [
        () => ok(handoffCursor()),
        // Somebody else handed `purchasing` on first; the chain now sits at a step that is not ours.
        () => ok(handoffCursor({ currentStepKey: 'warehouse', stepIndex: 2, isCurrentHandler: false })),
      ],
      advance: () => new Response(JSON.stringify({
        ok: false,
        error: { code: 'STOCK_PREPARATION_HANDOFF_STEP_MISMATCH', message: 'step mismatch' },
      }), { status: 409 }),
    })
    const root = await mountBoard()
    expect((root.querySelector('[data-testid="stock-prep-project-board-turn"]') as HTMLElement).textContent).toContain('轮到您了')
    await pressNotifyNext(root)

    expect(advanceBody().fromStepKey).toBe('purchasing')
    // The cursor was re-read after the refusal…
    expect(handoffReadCount()).toBe(2)
    const turn = (root.querySelector('[data-testid="stock-prep-project-board-turn"]') as HTMLElement).textContent ?? ''
    expect(turn).not.toContain('轮到您了')
    expect(turn).toContain('warehouse')
    const button = root.querySelector('[data-testid="stock-prep-project-board-notify-next"]') as HTMLButtonElement
    expect(button.disabled, 'the stale step must not stay pressable').toBe(true)
    // …and the refusal kept its own sentence, not the generic 「过一会儿再点一次」.
    const error = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(error).not.toBeNull()
    const text = error.textContent ?? ''
    expect(text).toContain(STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_HANDOFF_STEP_MISMATCH.zh)
    expect(text).not.toContain(STOCK_PREP_ERROR_GENERIC.zh)
    expect(text).not.toContain(STOCK_PREP_ERROR_GENERIC.zhNext as string)
    expect(error.querySelector('code')?.textContent).toBe('STOCK_PREPARATION_HANDOFF_STEP_MISMATCH')
    expect(root.querySelector('[data-testid="stock-prep-project-board-handoff-notice"]')).toBeNull()
  })

  it('B-19: the shared derivation — owed first, then current, and nothing from an unconfigured or empty cursor', () => {
    expect(stockPreparationHandoffFromStepKey({ configured: true, currentStepKey: 'warehouse', resendableStepKey: 'purchasing' })).toBe('purchasing')
    expect(stockPreparationHandoffFromStepKey({ configured: true, currentStepKey: 'warehouse', resendableStepKey: null })).toBe('warehouse')
    expect(stockPreparationHandoffFromStepKey({ configured: true, currentStepKey: 'warehouse' })).toBe('warehouse')
    expect(stockPreparationHandoffFromStepKey({ configured: true, currentStepKey: 'warehouse', resendableStepKey: '' })).toBe('warehouse')
    expect(stockPreparationHandoffFromStepKey({ configured: true, currentStepKey: '', resendableStepKey: null })).toBeNull()
    expect(stockPreparationHandoffFromStepKey({ configured: true, currentStepKey: null })).toBeNull()
    expect(stockPreparationHandoffFromStepKey(null)).toBeNull()
    // An unconfigured chain owes nothing, whatever the key says.
    expect(stockPreparationHandoffResendableStepKey({ configured: false, resendableStepKey: 'purchasing' })).toBeNull()
    expect(stockPreparationHandoffResendableStepKey({ configured: true, resendableStepKey: 7 as unknown as string })).toBeNull()
    expect(stockPreparationHandoffResendableStepKey({ configured: true, resendableStepKey: 'purchasing' })).toBe('purchasing')
  })

  // Two guards inside notifyNext's 409 branch, neither of which has its own case above: the outer
  // "only re-read on STEP_MISMATCH" test (line 590) always gives the re-read itself a 200, and the
  // outer refusal-keeps-cursor shape is never crossed with "the refusal was something else".

  it('B-19: a 409 STEP_MISMATCH whose own re-read ALSO fails still shows the STEP_MISMATCH refusal', async () => {
    // The re-read after a 409 is allowed to fail on its own (a flaky GET, a brief outage) — the inner
    // try/catch around it exists so THAT failure never displaces the refusal the operator pressed for.
    routeHandoffPress({
      handoff: [
        () => ok(handoffCursor()),
        () => new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'x' } }), { status: 500 }),
      ],
      advance: () => new Response(JSON.stringify({
        ok: false,
        error: { code: 'STOCK_PREPARATION_HANDOFF_STEP_MISMATCH', message: 'step mismatch' },
      }), { status: 409 }),
    })
    const root = await mountBoard()
    await pressNotifyNext(root)

    expect(advanceBody().fromStepKey).toBe('purchasing')
    // The re-read WAS attempted (the mount's GET, then the post-409 retry)…
    expect(handoffReadCount()).toBe(2)
    // …but the re-read's own failure never reaches the screen: the STEP_MISMATCH refusal does.
    const error = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(error).not.toBeNull()
    expect(error.querySelector('code')?.textContent).toBe('STOCK_PREPARATION_HANDOFF_STEP_MISMATCH')
    expect((error.textContent ?? '')).toContain(STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_HANDOFF_STEP_MISMATCH.zh)
  })

  it('B-19: a non-409 refusal (403 NOT_CURRENT_HANDLER) does not re-read the cursor', async () => {
    // Only a 409 STEP_MISMATCH means the on-screen cursor is stale. Any other refusal leaves the
    // chain exactly where the operator already saw it, so the re-read is skipped — a read the code
    // would otherwise spend for nothing.
    routeHandoffPress({
      handoff: [() => ok(handoffCursor())],
      advance: () => new Response(JSON.stringify({
        ok: false,
        error: { code: 'STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER', message: 'not your turn' },
      }), { status: 403 }),
    })
    const root = await mountBoard()
    const readsBeforePress = handoffReadCount()
    await pressNotifyNext(root)

    expect(advanceBody().fromStepKey).toBe('purchasing')
    expect(handoffReadCount()).toBe(readsBeforePress)
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).not.toBeNull()
  })

  // ---- B-03 the deep link ---------------------------------------------------------------------

  const todoView = 'syn-todo-view'
  const todoTarget = {
    targetId: 'syn-registration',
    status: 'active', sheetId: SHEET_ID, viewId: VIEW_ID, todoViewId: todoView,
    rowCount: null, activeRowCount: null, rowCountBounded: null, lastPulledAt: null,
    lastPullOutcome: null, archivedAt: null, may: { create: false, archive: false, restore: false },
  }
  const todoSelector = '[data-testid="stock-prep-project-target-open-todo"]'
  const todoStatus = '[data-testid="stock-prep-project-target-todo-status"]'
  const recheckSelector = '[data-testid="stock-prep-project-target-recheck"]'
  const recheckStatus = '[data-testid="stock-prep-project-target-recheck-status"]'
  const replacementTodo = {
    ...todoTarget, sheetId: 'syn-sheet-rebuilt', viewId: 'syn-fill-rebuilt', todoViewId: 'syn-todo-rebuilt',
  }

  const rulesCard = '[data-testid="stock-prep-project-material-rules"]'
  const rulesToggle = '[data-testid="stock-prep-project-material-rules-toggle"]'
  const rulesEditor = '[data-testid="material-rules-settings"]'
  const ruleChoice = '[data-testid="stock-prep-rule-quantity_increase"]'
  const rulesRequested = () => h.apiFetch.mock.calls.some(([url]) => /project-targets|material-change-rules/.test(url))

  /** The editor's own two reads (the reverse registration, then the rules) and its save, answered for this project. */
  function routeRules(save: () => Response | Promise<Response> = () => notFound('NOT_EXPECTED')) {
    const routed = h.apiFetch.getMockImplementation()!
    const registration = { projectNo: PROJECT_NO, sheetId: SHEET_ID, status: 'active' }
    h.apiFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url.includes('/project-targets')) return ok({ items: [registration], count: 1, limit: 200 })
      if (!url.includes('/material-change-rules')) return routed(url, options)
      if (options?.method === 'POST') return save()
      return ok({ ...registration, targetId: 'syn-registration', version: 2, may: { set: true }, rules: { active: defaultPlan('std'), saved: [] } })
    })
  }

  async function editRules(root: HTMLElement): Promise<HTMLSelectElement> {
    root.querySelector<HTMLButtonElement>(rulesToggle)!.click()
    await vi.waitFor(() => expect(root.querySelector(ruleChoice)).not.toBeNull(), { timeout: 5000 })
    const choice = root.querySelector<HTMLSelectElement>(ruleChoice)!
    expect(choice.value).not.toBe('choose')
    choice.value = 'choose'
    choice.dispatchEvent(new Event('change'))
    await nextTick()
    return choice
  }

  it.each(['active', 'absent', 'unavailable', 'archived', 'floor'])('offers the rules, unread until expanded, only on an active sheet to a puller (%s)', async reason => {
    if (reason === 'floor') h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const target = reason === 'unavailable' ? null : { ...todoTarget, status: reason === 'floor' ? 'active' : reason }
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(target) } })
    const offered = reason === 'active'
    expect(root.querySelector(rulesCard) !== null).toBe(offered)
    expect(root.querySelector(rulesToggle) !== null).toBe(offered)
    if (offered) expect(root.querySelector(rulesToggle)!.getAttribute('aria-expanded')).toBe('false')
    expect(root.querySelector(rulesEditor)).toBeNull()
    expect(rulesRequested()).toBe(false)
  })

  it('offers the rules after the first pull registers the project table, and reads them only when expanded', async () => {
    let created = false
    const absent = { ...todoTarget, status: 'absent', sheetId: null, viewId: null, todoViewId: null,
      may: { create: true, archive: false, restore: false } }
    const targetApi = {
      get: vi.fn(async () => created ? todoTarget : absent),
      create: vi.fn(async () => { created = true; return { ...todoTarget, created: true } }),
    }
    routeApi({ board: () => created ? ok(boardPayload()) : notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    routeRules()
    const root = await mountBoard({ projectTargetApi: targetApi, syncApi: syncApiDouble() })
    expect(root.querySelector(rulesCard)).toBeNull()
    expect(root.querySelector(rulesToggle)).toBeNull()
    await runPullPanel(root)
    const press = async (id: string) => {
      const button = root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      expect(button, id).not.toBeNull()
      button!.click()
      await flush()
    }
    await press('stock-prep-project-sync-target-prompt-confirm')
    expect(targetApi.create).toHaveBeenCalledOnce()
    expect(root.querySelector(rulesEditor)).toBeNull()
    expect(rulesRequested()).toBe(false)
    await press('stock-prep-project-material-rules-toggle')
    await vi.waitFor(() => expect(root.querySelector(rulesEditor)?.textContent).toContain('订单方案 v2'), { timeout: 5000 })
  })

  const refreshOf = (overrides: Record<string, unknown>) => ({
    readable: true, status: 'not_governed', statusLabel: '', governed: 'none', exportAllowed: true, settled: true, counts: null, ...overrides,
  })
  it.each([
    ['no', refreshOf({}), '未启用分批拉取'],
    ['yes', refreshOf({ status: 'pending_confirmation', governed: 'protected', counts: { pendingConfirm: 3 } }), '现在有 3 项物料变更等着确认'],
    ['unknown', refreshOf({ readable: false, status: 'unreadable', governed: 'unknown' }), '不能确定规则是否参与确认'],
    ['unknown', undefined, '不能确定规则是否参与确认'],
  ])('says from the server refresh state whether the rules take part in confirmation (%s)', async (governed, refresh, sentence) => {
    routeApi({ board: ok(boardPayload({ refresh })) })
    const stages = vi.fn()
    // The pilot flag says the opposite on purpose: a project can be governed without it.
    const getPilot = vi.fn().mockResolvedValue({ status: 'active', pilot: { enabled: governed === 'no' }, readiness: null, may: { enable: false } })
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget), getPilot }, onNavigateStage: stages })
    const card = root.querySelector<HTMLElement>(rulesCard)!
    expect(card.dataset.governed).toBe(governed)
    expect(card.textContent).toContain(sentence)
    expect(card.textContent).toContain('不会自动确认')
    const queue = card.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-material-rules-open-queue"]')
    expect(queue !== null).toBe(governed === 'yes')
    queue?.click()
    expect(stages.mock.calls).toEqual(governed === 'yes' ? [['refresh-queue']] : [])
  })

  // The board answers the same for a sheet it could not read; then the sheet's own count is null.
  it.each([
    [0, '这个项目的表里还没有数据', '暂时读不到'],
    [null, '暂时读不到', '还没有数据'],
  ])('the rules say that the sheet is empty only when it was counted (%s)', async (rowCount, says, not) => {
    routeApi({ board: () => notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue({ ...todoTarget, rowCount }) } })
    const card = root.querySelector<HTMLElement>(rulesCard)!
    expect(card.dataset.governed).toBe('unknown')
    expect(card.textContent).toContain(says)
    expect(card.textContent).not.toContain(not)
    // The page says the same, and only offers to pull what is known to be missing.
    const empty = root.querySelector('[data-testid="stock-prep-project-board-empty"]')!
    expect(empty.textContent).toContain(rowCount === 0 ? '还没有数据' : '读不到不等于没有')
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]') !== null).toBe(rowCount === 0)
  })

  it('a board that failed for another reason does not also say that there is no data', async () => {
    routeApi({ board: () => new Response(JSON.stringify({ ok: false, error: { code: 'SOME_FAILURE', message: 'synthetic' } }), { status: 500 }) })
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue({ ...todoTarget, rowCount: 0 }) } })
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')).toBeNull()
  })

  it.each(['OPERATOR_SCOPE_TENANT_REQUIRED', 'TENANT_CONTEXT_REQUIRED', 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'])('an account that may not see the project is not told to pull it (%s)', async (code) => {
    routeApi({ board: () => new Response(JSON.stringify({ ok: false, error: { code, message: 'refused' } }), { status: 403 }) })
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')?.textContent).toContain('工厂')
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')).toBeNull()
  })

  it('asks before unsaved rules are collapsed, or left for the home page, another project or a changed address', async () => {
    routeRules()
    const projectNo = ref(PROJECT_NO)
    const select = vi.fn((no: string) => { projectNo.value = no })
    const projectTargetApi = { get: vi.fn().mockResolvedValue(todoTarget) }
    app = createApp(() => createElement(StockPreparationProjectBoardView, {
      scope: SCOPE, projectNo: projectNo.value, projectTargetApi, onSelectProjectNo: select,
    }))
    app.mount(container!)
    await flush()
    const root = container!
    const choice = await editRules(root)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    try {
      root.querySelector<HTMLButtonElement>(rulesToggle)!.click()
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-back-home"]')!.click()
      const input = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-board-input"]')!
      input.value = 'SYN-OTHER'
      input.dispatchEvent(new Event('input'))
      await nextTick()
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-open"]')!.click()
      await flush()
      expect(confirm).toHaveBeenCalledTimes(3)
      expect(select).not.toHaveBeenCalled()
      projectNo.value = 'SYN-OTHER'
      await flush()
      expect(confirm).toHaveBeenCalledTimes(4)
      expect(projectNo.value).toBe(PROJECT_NO)
      expect(root.querySelector(ruleChoice)).toBe(choice)
      expect(choice.value).toBe('choose')

      confirm.mockReturnValue(true)
      projectNo.value = 'SYN-OTHER'
      await flush()
      expect(confirm).toHaveBeenCalledTimes(5)
      expect(root.querySelector('[data-testid="stock-prep-project-board-title"]')).not.toBeNull()
      expect(root.querySelector(rulesEditor)).toBeNull()
      expect(root.querySelector(rulesToggle)?.getAttribute('aria-expanded')).toBe('false')
    } finally { confirm.mockRestore() }
  })

  it('asks before archiving over unsaved rules, and sends nothing when declined', async () => {
    routeRules()
    const archivable = { ...todoTarget, may: { create: false, archive: true, restore: false } }
    const archive = vi.fn().mockRejectedValue(new Error('synthetic'))
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(archivable), archive } })
    const choice = await editRules(root)
    const press = async (id: string) => { root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click(); await flush() }
    await press('stock-prep-project-target-archive')
    const typed = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-target-lifecycle-input"]')!
    typed.value = PROJECT_NO
    typed.dispatchEvent(new Event('input'))
    await nextTick()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    try {
      await press('stock-prep-project-target-lifecycle-confirm')
      expect(confirm).toHaveBeenCalledOnce()
      expect(archive).not.toHaveBeenCalled()
      expect(root.querySelector(ruleChoice)).toBe(choice)
      confirm.mockReturnValue(true)
      await press('stock-prep-project-target-lifecycle-confirm')
      expect(archive).toHaveBeenCalledOnce()
    } finally { confirm.mockRestore() }
  })

  it('refuses to collapse or leave while the rules are being saved, without asking', async () => {
    let answer!: (response: Response) => void
    routeRules(() => new Promise<Response>(resolve => { answer = resolve }))
    const select = vi.fn()
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget) }, onSelectProjectNo: select })
    await editRules(root)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    try {
      const save = [...root.querySelectorAll<HTMLButtonElement>(`${rulesEditor} button`)].find(button => button.textContent?.trim() === '保存')!
      save.click()
      await vi.waitFor(() => expect(answer).toBeTypeOf('function'))
      await nextTick()
      root.querySelector<HTMLButtonElement>(rulesToggle)!.click()
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-back-home"]')!.click()
      await nextTick()
      expect(root.querySelector(rulesEditor)?.textContent).toContain('正在保存，完成后才能收起或离开')
      expect(select).not.toHaveBeenCalled()
      expect(confirm).not.toHaveBeenCalled()
      answer(notFound('SYN_REFUSED'))
      await flush()
    } finally { confirm.mockRestore() }
  })

  it('keeps unsaved rules when the registration cannot be read again, and closes them once it names no such sheet', async () => {
    routeRules()
    const get = vi.fn().mockResolvedValueOnce(todoTarget)
    const root = await mountBoard({ projectTargetApi: { get } })
    const choice = await editRules(root)
    get.mockRejectedValueOnce(new TypeError('network error'))
    // The same project opened again: the board and the registration are both read afresh.
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-open"]')!.click()
    await flush()
    expect(get).toHaveBeenCalledTimes(2)
    expect(root.querySelector('[data-testid="stock-prep-project-target-status"]')).toBeNull()
    expect(root.querySelector(ruleChoice)).toBe(choice)
    expect(choice.value).toBe('choose')
    const recheck = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-material-rules-recheck"]')
    get.mockResolvedValueOnce({ ...todoTarget })
    recheck()!.click()
    await flush()
    expect(recheck()).toBeNull()
    expect(root.querySelector(ruleChoice)).toBe(choice)
    get.mockResolvedValueOnce({ ...todoTarget, status: 'archived' })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-open"]')!.click()
    await flush()
    expect(root.querySelector(rulesCard)).toBeNull()
  })

  it.each(['another sheet', 'another workspace'])('drops the editor without asking on %s', async change => {
    routeRules()
    const scope = ref(SCOPE)
    const projectTargetApi = { get: vi.fn().mockResolvedValueOnce(todoTarget).mockResolvedValue(replacementTodo) }
    app = createApp(() => createElement(StockPreparationProjectBoardView, { scope: scope.value, projectNo: PROJECT_NO, projectTargetApi }))
    app.mount(container!)
    await flush()
    await editRules(container!)
    const confirm = vi.spyOn(window, 'confirm')
    try {
      if (change === 'another workspace') scope.value = { ...SCOPE, workspaceId: 'syn-other-workspace' }
      else container!.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-open"]')!.click()
      await flush()
      expect(container!.querySelector(rulesEditor)).toBeNull()
      // Another workspace has confirmed no sheet of its own yet.
      expect(container!.querySelector(rulesCard) !== null).toBe(change === 'another sheet')
      expect(confirm).not.toHaveBeenCalled()
    } finally { confirm.mockRestore() }
  })

  describe('表设置 on a home card', () => {
    const settingsTitle = '[data-testid="stock-prep-project-settings-title"]'
    const scrolledTo: Element[] = []
    beforeEach(() => {
      // jsdom has no scrollIntoView. Record what the page would scroll to.
      scrolledTo.length = 0
      HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolledTo.push(this) }
    })
    afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView') })
    async function openSettings(whileLoading?: () => void, props: Record<string, unknown> = {}): Promise<HTMLElement> {
      const root = mount(StockPreparationProjectBoardView, { scope: SCOPE, ...props })
      await flush()
      const button = root.querySelector<HTMLButtonElement>(`[data-project-no="${PROJECT_NO}"] [data-testid="stock-prep-operator-home-card-open"]`)!
      button.focus()
      button.click()
      await nextTick()
      whileLoading?.()
      await flush()
      return root
    }

    it('opens the project at that section and puts the reader on its heading', async () => {
      const root = await openSettings()
      const title = root.querySelector<HTMLElement>(settingsTitle)!
      expect(title.textContent).toBe('表设置')
      expect(scrolledTo).toEqual([title])
      expect(document.activeElement).toBe(title)
      expect(title.tabIndex).toBe(-1)
    })

    it('leaves a project opened any other way at the top', async () => {
      // A deployment without project sheets: 「打开表格」 opens the project page.
      const readVerifiedSheet = vi.fn().mockResolvedValue({ none: 'disabled' })
      const root = mount(StockPreparationProjectBoardView, { scope: SCOPE, projectTargetApi: {
        get: vi.fn().mockResolvedValue(null), list: vi.fn().mockRejectedValue(new Error('disabled')), readVerifiedSheet,
      } })
      await flush()
      root.querySelector<HTMLButtonElement>(`[data-project-no="${PROJECT_NO}"] [data-testid="stock-prep-home-open-sheet"]`)!.click()
      await flush()
      expect(readVerifiedSheet).toHaveBeenCalledOnce()
      expect(root.querySelector(settingsTitle)).not.toBeNull()
      expect(scrolledTo).toEqual([])
      expect(document.activeElement).toBe(document.body)
    })

    it('stays at the error when the project cannot be read', async () => {
      routeApi({ board: () => notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
      // The sheet itself is registered, so its settings are on the page below the error.
      const root = await openSettings(undefined, { projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget) } })
      expect(root.querySelector(settingsTitle)).not.toBeNull()
      expect(scrolledTo).toEqual([])
      expect(document.activeElement).toBe(document.body)
    })

    it('does nothing to another project opened before the first one was read', async () => {
      const readBoard = h.apiFetch.getMockImplementation()!
      let finishFirst!: () => void
      const first = new Promise<void>(resolve => { finishFirst = resolve })
      h.apiFetch.mockImplementation(async (path: string, ...rest: unknown[]) => {
        if (path.includes('/projects/SYN-OTHER/board')) return ok(boardPayload({ projectNo: 'SYN-OTHER' }))
        if (path.includes('/board')) await first
        return readBoard(path, ...rest)
      })
      const opened = ref('')
      app = createApp(() => createElement(StockPreparationProjectBoardView, {
        scope: SCOPE, projectNo: opened.value, onSelectProjectNo: (no: string) => { opened.value = no },
      }))
      app.mount(container!)
      await flush()
      container!.querySelector<HTMLButtonElement>(`[data-project-no="${PROJECT_NO}"] [data-testid="stock-prep-operator-home-card-open"]`)!.click()
      await flush()
      opened.value = 'SYN-OTHER'
      await flush()
      expect(container!.querySelector('[data-testid="stock-prep-project-board-title"]')?.textContent).toContain('SYN-OTHER')
      finishFirst()
      await flush()
      expect(container!.querySelector(settingsTitle)).not.toBeNull()
      expect(scrolledTo).toEqual([])
    })

    it('does not pull away someone who moved on while it loaded', async () => {
      const root = await openSettings(() => {
        container!.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-switch"]')!.focus()
      })
      expect(root.querySelector(settingsTitle)).not.toBeNull()
      expect(scrolledTo).toEqual([])
      expect((document.activeElement as HTMLElement).dataset.testid).toBe('stock-prep-project-board-switch')
    })
  })

  it('puts daily work before 表设置 and 表设置 before 高级', async () => {
    asYidaAdmin()
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue({ ...todoTarget, may: { create: false, archive: true, restore: false } }) } })
    const order = ['stock-prep-project-board-actions', 'stock-prep-project-target-status', 'stock-prep-project-board-pull',
      'stock-prep-project-board-status', 'stock-prep-project-settings-title', 'stock-prep-project-material-rules',
      'stock-prep-project-board-yida', 'stock-prep-project-advanced']
    const found = [...root.querySelectorAll<HTMLElement>('[data-testid]')].map(element => element.dataset.testid!).filter(id => order.includes(id))
    expect(found).toEqual(order)
  })

  it.each(['current', 'cancelled', 'archived', 'workspace changed', 'pull revoked'])(
    'opens only the requested registered batch list after the board and target are ready (%s)', async mode => {
      let resolveTarget!: (target: typeof todoTarget) => void
      const target = new Promise<typeof todoTarget>(resolve => { resolveTarget = resolve })
      const projectTargetApi = { get: vi.fn().mockReturnValue(target) }
      const requested = ref(true)
      const scope = ref(SCOPE)
      const consumed = vi.fn(() => { requested.value = false })
      app = createApp(() => createElement(StockPreparationProjectBoardView, {
        scope: scope.value, projectNo: PROJECT_NO, projectTargetApi,
        openBatchHistory: requested.value, onBatchHistoryOpened: consumed,
      }))
      app.mount(container!)
      await flush()
      const reads = () => h.apiFetch.mock.calls.filter(([url]) => url.includes('/snapshot-batches'))
      expect(reads()).toHaveLength(0)
      expect(consumed).not.toHaveBeenCalled()
      if (mode === 'cancelled') requested.value = false
      if (mode === 'workspace changed') scope.value = { ...SCOPE, workspaceId: 'new-workspace' }
      if (mode === 'pull revoked') h.permissions = ['stock-prep:read', 'stock-prep:operate']
      await nextTick()
      resolveTarget(mode === 'archived' ? { ...todoTarget, status: 'archived' } : todoTarget)
      await flush()
      if (mode !== 'current') {
        expect(reads()).toHaveLength(0)
        expect(consumed).not.toHaveBeenCalled()
        return
      }
      expect(consumed).toHaveBeenCalledOnce()
      expect(reads().map(([url]) => url)).toEqual([`/api/integration/stock-preparation/projects/${PROJECT_NO}/snapshot-batches?page=0`])
      const picker = container!.querySelector<HTMLSelectElement>('[data-testid="stock-prep-project-batches-select"]')
      expect(picker?.value).toBe('')
      expect(picker?.options).toHaveLength(2)
      expect(container!.querySelector('[data-testid="stock-prep-project-batches-detail-open"]')).toBeNull()
    },
  )

  it.each([todoTarget, replacementTodo])('checks only the current registration again before a separate pending-view click', async target => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    if (target === replacementTodo) routeApi({ board: ok(boardPayload({ fillTarget: null })) })
    const verified = { sheetId: target.sheetId, viewId: target.todoViewId }
    const get = vi.fn().mockResolvedValueOnce(todoTarget).mockResolvedValueOnce(target)
    const readVerifiedTodo = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(verified)
    const open = vi.fn()
    const root = await mountBoard({ projectTargetApi: { get, readVerifiedTodo }, onOpenMultitable: open })
    expect(root.querySelector(recheckSelector)).toBeNull()
    root.querySelector<HTMLButtonElement>(todoSelector)!.click()
    await flush()
    root.querySelector<HTMLButtonElement>(recheckSelector)!.click()
    await flush()
    expect(get.mock.calls).toEqual([[PROJECT_NO], [PROJECT_NO, expect.any(Function)]])
    expect(readVerifiedTodo).toHaveBeenCalledTimes(1)
    expect(root.querySelector(recheckStatus)?.getAttribute('data-recheck-state')).toBe('active')
    expect(root.querySelector('[data-testid="stock-prep-project-board-open-multitable"]')?.textContent).toContain('到多维表填写这个项目')
    expect(open).not.toHaveBeenCalled()
    root.querySelector<HTMLButtonElement>(todoSelector)!.click()
    await flush()
    expect(readVerifiedTodo.mock.calls[1]).toEqual([PROJECT_NO, target.sheetId, expect.any(Function)])
    expect(open.mock.calls).toEqual([[verified]])
  })

  it.each([
    { status: 'archived', value: { ...todoTarget, status: 'archived' } },
    { status: 'absent', value: { ...todoTarget, status: 'absent', sheetId: null, viewId: null, todoViewId: null } },
    { status: 'unavailable', value: null },
  ])('shows the $status registration without an old pending link or legacy fallback', async ({ status, value }) => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const get = vi.fn().mockResolvedValueOnce(todoTarget)
    if (value) get.mockResolvedValueOnce(value)
    else get.mockRejectedValueOnce({ status: 403 })
    const readVerifiedTodo = vi.fn().mockResolvedValueOnce(null)
    const open = vi.fn()
    const root = await mountBoard({ projectTargetApi: { get, readVerifiedTodo }, onOpenMultitable: open })
    root.querySelector<HTMLButtonElement>(todoSelector)!.click()
    await flush()
    root.querySelector<HTMLButtonElement>(recheckSelector)!.click()
    await flush()
    expect(root.querySelector(recheckStatus)?.getAttribute('data-recheck-state')).toBe(status)
    expect(root.querySelector(todoSelector)).toBeNull()
    if (status !== 'archived') expect(root.querySelector('[data-testid="stock-prep-project-board-fill"]')).toBeNull()
    if (status === 'unavailable') expect(root.querySelector('[data-testid="stock-prep-project-target-status"]')).toBeNull()
    expect(readVerifiedTodo).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('ignores a replacement registry result after the workspace moves under the same project number', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    let finish!: (target: typeof replacementTodo) => void
    const pending = new Promise<typeof replacementTodo>(resolve => { finish = resolve })
    const get = vi.fn().mockResolvedValueOnce(todoTarget).mockReturnValueOnce(pending)
    const readVerifiedTodo = vi.fn().mockResolvedValueOnce(null)
    const projectTargetApi = { get, readVerifiedTodo, list: vi.fn(), create: vi.fn() }
    const scope = ref(SCOPE)
    const open = vi.fn()
    app = createApp(() => createElement(StockPreparationProjectBoardView, {
      scope: scope.value, projectNo: PROJECT_NO, projectTargetApi, onOpenMultitable: open,
    }))
    app.mount(container!)
    await flush()
    container!.querySelector<HTMLButtonElement>(todoSelector)!.click()
    await flush()
    container!.querySelector<HTMLButtonElement>(recheckSelector)!.click()
    await flush()
    expect(container!.querySelector(recheckStatus)?.getAttribute('data-recheck-state')).toBe('checking')
    scope.value = { ...SCOPE, workspaceId: 'syn-other-workspace' }
    await flush()
    expect(get.mock.calls[1][1]()).toBe(false)
    finish(replacementTodo)
    await flush()
    expect(container!.querySelector(recheckStatus)).toBeNull()
    expect(container!.querySelector(todoSelector)).toBeNull()
    expect(container!.querySelector('[data-testid="stock-prep-project-board-fill"]')).toBeNull()
    expect(open).not.toHaveBeenCalled()
  })

  it('requires confirmation before discarding edited project fields and reads fresh fields even with the same handles', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    let finishRecheck!: (target: typeof todoTarget) => void
    const pending = new Promise<typeof todoTarget>(resolve => { finishRecheck = resolve })
    const get = vi.fn().mockResolvedValueOnce(todoTarget).mockReturnValueOnce(pending)
    const readVerifiedTodo = vi.fn().mockResolvedValueOnce(null)
    const state = { status: 'active', fields: { responsibleLabel: null, note: 'saved', plannedFinishOn: null }, may: { update: true } }
    const getProjectFields = vi.fn().mockResolvedValueOnce(state).mockResolvedValueOnce({
      ...state, fields: { ...state.fields, note: 'current registration' },
    })
    const updateProjectFields = vi.fn()
    const root = await mountBoard({ projectTargetApi: { get, readVerifiedTodo, getProjectFields, updateProjectFields } })
    const note = () => root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-fields-note"]')
    note()!.value = 'edited draft'
    note()!.dispatchEvent(new Event('input'))
    root.querySelector<HTMLButtonElement>(todoSelector)!.click()
    await flush()
    const save = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-fields-save"]')
    const previousSave = save()!
    expect(previousSave.disabled).toBe(false)
    root.querySelector<HTMLButtonElement>(recheckSelector)!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-project-target-recheck-confirmation"]')).not.toBeNull()
    expect(note()?.disabled).toBe(true)
    expect(save()).toBeNull()
    previousSave.click()
    expect(updateProjectFields).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-target-recheck-cancel"]')!.click()
    await flush()
    expect(note()?.value).toBe('edited draft')
    expect(note()?.disabled).toBe(false)
    expect(save()?.disabled).toBe(false)
    expect(getProjectFields).toHaveBeenCalledTimes(1)
    root.querySelector<HTMLButtonElement>(recheckSelector)!.click()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-target-recheck-confirm"]')!.click()
    await flush()
    expect(root.querySelector(recheckStatus)?.getAttribute('data-recheck-state')).toBe('checking')
    expect(save()).toBeNull()
    expect(updateProjectFields).not.toHaveBeenCalled()
    finishRecheck(todoTarget)
    await flush()
    expect(get).toHaveBeenCalledTimes(2)
    expect(getProjectFields).toHaveBeenCalledTimes(2)
    expect(note()?.value).toBe('current registration')
    expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-fields-save"]')?.disabled).toBe(true)
    expect(updateProjectFields).not.toHaveBeenCalled()
  })

  it('keeps an edited project note when leaving is declined and returns home silently after reverting it', async () => {
    const getProjectFields = vi.fn().mockResolvedValue({
      status: 'active', fields: { responsibleLabel: null, note: 'saved', plannedFinishOn: null }, may: { update: true },
    })
    const select = vi.fn()
    const root = await mountBoard({
      projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget), getProjectFields }, onSelectProjectNo: select,
    })
    const note = '[data-testid="stock-prep-project-fields-note"]'
    const back = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-back-home"]')!
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    try {
      const input = root.querySelector<HTMLInputElement>(note)!
      input.value = 'edited draft'
      input.dispatchEvent(new Event('input'))
      back.click()
      await flush()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(select).not.toHaveBeenCalled()
      expect(root.querySelector<HTMLInputElement>(note)?.value).toBe('edited draft')
      input.value = 'saved'
      input.dispatchEvent(new Event('input'))
      back.click()
      await flush()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(select).toHaveBeenCalledWith('')
      expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    } finally { confirm.mockRestore() }
  })

  it('opens the rules on this page without dropping unsaved project fields', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    const state = { status: 'active', fields: { responsibleLabel: null, note: 'saved', plannedFinishOn: null }, may: { update: true } }
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget), readVerifiedTodo: vi.fn().mockResolvedValue(null),
      getProjectFields: vi.fn().mockResolvedValue(state), updateProjectFields: vi.fn() } })
    const note = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-fields-note"]')!
    note.value = 'edited draft'
    note.dispatchEvent(new Event('input'))
    await flush()
    root.querySelector<HTMLButtonElement>(rulesToggle)!.click()
    await flush()
    expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-fields-note"]')).toBe(note)
    expect(note.value).toBe('edited draft')
  })

  it('opens the verified registered pending view on demand for the operator without pull permission', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const readVerifiedTodo = vi.fn().mockResolvedValue({ sheetId: SHEET_ID, viewId: todoView })
    const open = vi.fn()
    const root = await mountBoard({
      projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget), readVerifiedTodo }, onOpenMultitable: open,
    })
    const button = root.querySelector<HTMLButtonElement>(todoSelector)!
    expect(button.textContent?.trim()).toBe('打开待填写')
    expect(root.querySelector('[data-testid="stock-prep-project-target-open"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).toBeNull()
    expect(readVerifiedTodo).not.toHaveBeenCalled()
    button.click()
    await flush()
    expect(readVerifiedTodo.mock.calls).toEqual([[PROJECT_NO, SHEET_ID, expect.any(Function)]])
    expect(open.mock.calls).toEqual([[{ sheetId: SHEET_ID, viewId: todoView }]])
  })

  it.each([null, { sheetId: SHEET_ID, viewId: VIEW_ID }, { sheetId: 'other-sheet', viewId: todoView }])(
    'keeps the current project open when the registered pending view cannot be verified',
    async receipt => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      const readVerifiedTodo = vi.fn().mockResolvedValue(receipt)
      const open = vi.fn()
      const root = await mountBoard({
        projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget), readVerifiedTodo }, onOpenMultitable: open,
      })
      root.querySelector<HTMLButtonElement>(todoSelector)!.click()
      await flush()
      expect(open).not.toHaveBeenCalled()
      expect(root.querySelector(todoStatus)?.textContent).toContain('暂时无法打开待填写视图')
      expect(root.querySelector('[data-testid="stock-prep-project-target-open"]')).not.toBeNull()
    },
  )

  it.each([{ todoViewId: null }, { todoViewId: VIEW_ID }, { status: 'archived' }])(
    'does not offer pending navigation without an active distinct view',
    async state => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      const readVerifiedTodo = vi.fn()
      const root = await mountBoard({
        projectTargetApi: { get: vi.fn().mockResolvedValue({ ...todoTarget, ...state }), readVerifiedTodo },
      })
      expect(root.querySelector(todoSelector)).toBeNull()
      expect(readVerifiedTodo).not.toHaveBeenCalled()
    },
  )

  it('discards pending navigation when the same project number moves to another workspace', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    let resolve!: (value: { sheetId: string; viewId: string }) => void
    const pending = new Promise<{ sheetId: string; viewId: string }>(done => { resolve = done })
    const readVerifiedTodo = vi.fn().mockReturnValue(pending)
    const projectTargetApi = { get: vi.fn().mockResolvedValue(todoTarget), readVerifiedTodo, list: vi.fn(), create: vi.fn() }
    const scope = ref(SCOPE)
    const open = vi.fn()
    app = createApp(() => createElement(StockPreparationProjectBoardView, {
      scope: scope.value, projectNo: PROJECT_NO, projectTargetApi, onOpenMultitable: open,
    }))
    app.mount(container!)
    await flush()
    container!.querySelector<HTMLButtonElement>(todoSelector)!.click()
    await flush()
    expect(container!.querySelector<HTMLButtonElement>(todoSelector)?.disabled).toBe(true)
    scope.value = { ...SCOPE, workspaceId: 'syn-other-workspace' }
    await flush()
    expect(readVerifiedTodo.mock.calls[0][2]()).toBe(false)
    resolve({ sheetId: SHEET_ID, viewId: todoView })
    await flush()
    expect(open).not.toHaveBeenCalled()
    expect(container!.querySelector(todoSelector)).toBeNull()
    expect(container!.querySelector(todoStatus)).toBeNull()
  })

  it('B-03: the fill link renders only when the server returned a handle, and routes to it', async () => {
    const root = await mountBoard()
    const open = root.querySelector('[data-testid="stock-prep-project-board-open-multitable"]') as HTMLButtonElement
    expect(open).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-no-fill-target"]')).toBeNull()
    remount()

    routeApi({ board: ok(boardPayload({ fillTarget: null })) })
    const noTarget = await mountBoard()
    expect(noTarget.querySelector('[data-testid="stock-prep-project-board-open-multitable"]')).toBeNull()
    expect(noTarget.querySelector('[data-testid="stock-prep-project-board-no-fill-target"]')).not.toBeNull()
  })

  it('B-03: the shell routes the handle to /multitable/<sheetId>/<viewId> and composes NO filter', async () => {
    routeApi({ directory: { tenantId: 'default' } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    // The shell opens with nothing typed (no `?projectNo=`), so open the project the way an operator
    // would — that is also what proves the shell wires the board's events, not just its props.
    await openProjectInShell(root)
    const open = root.querySelector('[data-testid="stock-prep-project-board-open-multitable"]') as HTMLButtonElement
    expect(open, 'the operator lands on the board with a fill target').not.toBeNull()
    open.click()
    await flush()
    expect(routerPush).toHaveBeenCalledTimes(1)
    const target = routerPush.mock.calls[0][0] as { path: string }
    expect(target.path).toBe(`/multitable/${SHEET_ID}/${VIEW_ID}`)
    // THE HONEST HALF: no transient filter was built, so none is promised.
    expect(target.path).not.toContain('filter')
    expect(JSON.stringify(routerPush.mock.calls[0])).not.toContain('filter')
  })

  // ---- B-04 values, empty states and the placeholder -------------------------------------------

  // ---- B-16: THE BOUNDED BACKGROUND CHANNEL ALSO ENDS IN A REFRESH ---------------------------
  //
  // THE BUG. A large BOM leaves `runStockPreparationProjectSync` early and hands off to the
  // background channel, so the parent panel's `synced` never fired for it. The board therefore never
  // re-read after the channel imported its rows: no row count, no export button, and an empty state
  // still telling the operator to have an administrator sync a project they had just synced.

  it('B-16: after a bounded large-BOM pull the board re-reads and the export button appears', async () => {
    let boardReads = 0
    // THE TIMING IS THE WHOLE TEST. The parent panel emits its own `synced` when the four-step run
    // returns — which for a large BOM is the HANDOFF, before the channel has written a single row. So
    // the board is modelled the way the server really behaves: 404 until the channel's apply chunk
    // has actually run, a board afterwards. A refresh that only happens at handoff therefore sees the
    // 404 and leaves the operator on an empty page forever, which is exactly the reported bug; only a
    // refresh driven by the channel's COMPLETION can find the rows.
    let rowsWritten = false
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/board')) {
        boardReads += 1
        return rowsWritten
          ? ok(boardPayload())
          : notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND')
      }
      if (path.includes('/handoff')) return new Response('', { status: 404 })
      return ok({})
    })

    const root = await mountBoard({
      // The small route reports the BOM is too large and hands off; the channel then completes.
      syncApi: syncApiDouble({
        dryRun: vi.fn().mockResolvedValue({
          status: 'large_bom_bounded',
          canApply: false,
          dryRunToken: null,
          counts: { add: 0, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
          evidence: {},
        }),
      }),
      largeBomApi: largeBomApiDouble({ onApplied: () => { rowsWritten = true } }),
      largeBomPollWait: async () => {},
    })
    expect(boardReads).toBe(1)
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
    const readsBeforeRun = boardReads

    await runPullPanel(root)

    // The channel is mounted and finished…
    const channel = root.querySelector('[data-testid="stock-prep-large-bom-pull"]')
    expect(channel, 'the bounded background channel is the path this run took').not.toBeNull()

    // …and the board re-read AFTER the rows landed, not merely at handoff.
    expect(rowsWritten, 'the channel really wrote its rows').toBe(true)
    expect(boardReads, 'the background channel must end in a board refresh, like the small route does')
      .toBeGreaterThan(readsBeforeRun + 1)
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()
    expect(
      root.querySelector('[data-testid="stock-prep-project-board-export"]'),
      'and the operator can now export what they just pulled',
    ).not.toBeNull()
  })

  it('while the background pull runs the board says so and offers no second pull; when it breaks off it reads the project again', async () => {
    let boardReads = 0
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/board')) { boardReads += 1; return ok(boardPayload({ pendingDecisionCount: 0 })) }
      if (path.includes('/handoff')) return new Response('', { status: 404 })
      return ok({})
    })
    let breakOff: (error: Error) => void = () => {}
    const root = await mountBoard({
      syncApi: syncApiDouble({
        dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {}, evidence: {} }),
      }),
      largeBomApi: { ...largeBomApiDouble(), runApplyChunk: vi.fn(() => new Promise((_resolve, reject) => { breakOff = reject })) },
      largeBomPollWait: async () => {},
    })
    await runPullPanel(root)
    const text = (id: string) => root.querySelector(`[data-testid="stock-prep-project-board-${id}"]`)?.textContent?.trim()
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('applying')
    expect(text('posture')).toBe('正在跑')
    expect(text('next-step')).toContain('写完之前请不要关闭、刷新或离开这一页')
    expect(text('next-step-action')).toBeUndefined()
    const before = boardReads
    breakOff(new Error('synthetic network failure'))
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('failed')
    expect(boardReads).toBeGreaterThan(before)
    expect(text('posture')).not.toBe('正在跑')
  })

  it('the button of the next step pulls the project on screen, not the number typed into the box, and is away while another project is written', async () => {
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('/target?') || path.endsWith('/target')) return notFound('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/board')) return ok(boardPayload({ pendingDecisionCount: 0, pulledRowCount: 0, activePulledRowCount: 0 }))
      if (path.includes('/handoff')) return new Response('', { status: 404 })
      return ok({})
    })
    const dryRun = vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {}, evidence: {} })
    let finish: (value: unknown) => void = () => {}
    const root = await mountBoard({
      syncApi: syncApiDouble({ dryRun }),
      largeBomApi: { ...largeBomApiDouble(), runApplyChunk: vi.fn(() => new Promise((resolve) => { finish = resolve })) },
      largeBomPollWait: async () => {},
    })
    const action = () => root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]') as HTMLButtonElement | null
    expect(action()?.textContent).toContain('拉取')
    await runPullPanel(root, 'PRJ-OTHER')
    expect(action(), 'pressing it would cut the write of PRJ-OTHER off').toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-writing"]')?.textContent).toContain('项目「PRJ-OTHER」还在这一页后台拉取')
    finish({ jobId: 'apply_1', status: 'succeeded', counts: { created: 620, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } })
    await flush()
    const box = root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement
    expect(box.value).toBe('PRJ-OTHER')
    box.value = ''
    box.dispatchEvent(new Event('input'))
    await flush()
    action()!.click()
    await flush()
    expect(dryRun.mock.calls.map(([projectNo]) => projectNo), 'also with an emptied box').toEqual(['PRJ-OTHER', PROJECT_NO])
  })

  it('a background pull started for another project does not put this board in the running state', async () => {
    const root = await mountBoard({
      syncApi: syncApiDouble({
        dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {}, evidence: {} }),
      }),
      largeBomApi: { ...largeBomApiDouble(), runApplyChunk: vi.fn(() => new Promise(() => {})) },
      largeBomPollWait: async () => {},
    })
    await runPullPanel(root, 'PRJ-OTHER')
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('applying')
    expect(root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent?.trim()).toBe('可以导出')
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')).toBe('clear')
  })

  it('says nothing about data before the board has answered', async () => {
    const routed = h.apiFetch.getMockImplementation()!
    let answer = (): void => {}
    h.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.includes('/operator/projects')) await new Promise<void>((done) => { answer = done })
      return path.includes('/board') ? notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') : routed(path, init)
    })
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')).toBeNull()
    answer()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')?.textContent).toContain('还没有数据')
  })

  it.each([0, null])('while the first pull is being written in the background, nothing on the page says that there is no data, or to pull or reload (sheet count %s)', async (rowCount) => {
    routeApi({ board: () => notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({
      projectTargetApi: { get: vi.fn().mockResolvedValue({ ...todoTarget, rowCount }) },
      syncApi: syncApiDouble({
        dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {}, evidence: {} }),
      }),
      largeBomApi: { ...largeBomApiDouble(), runApplyChunk: vi.fn(() => new Promise(() => {})) },
      largeBomPollWait: async () => {},
    })
    const says = () => root.querySelector(rulesCard)?.textContent
    expect(says()).toContain(rowCount === 0 ? '这个项目的表里还没有数据' : '暂时读不到')
    await runPullPanel(root)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-target-prompt-confirm"]')?.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('applying')
    expect(says()).not.toContain('还没有数据')
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')).toBe('running')
  })

  it('a held pull of another project opens the queue on that project, not on the one that is open', async () => {
    const onNavigateStage = vi.fn()
    const root = await mountBoard({
      onNavigateStage,
      syncApi: syncApiDouble({
        dryRun: vi.fn().mockResolvedValue({ status: 'manual_confirm_required', canApply: true, dryRunToken: 'tok_abc', counts: { add: 4, update: 0, skip: 0, inactive: 0, manual_confirm: 5 }, evidence: {} }),
        reconcile: vi.fn().mockResolvedValue({ counts: { created: 2, existing: 0, pending: 2 } }),
      }),
    })
    await runPullPanel(root, 'PRJ-OTHER')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-posture"]')?.textContent, 'what the run itself found is said').toContain('等您拿主意 2 件')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-open-queue"]')!.click()
    expect(onNavigateStage).toHaveBeenCalledWith('confirmation-queue', 'PRJ-OTHER')
  })

  // ---- B-14: THE EMPTY STATE POINTS AT THE FIX, WHICH IS DIRECTLY BELOW IT --------------------
  //
  // The board reused the DIRECTORY's three-way empty state, which was written for the confirmation
  // queue — a page with no pull button, where 「请管理员先把项目同步进来」 is genuinely the next
  // step. Here it is a dead end pointing away from the answer: 从PLM拉取数据 renders six inches
  // below, and this operator may press it.

  it('uses a known ledger count on an empty board and opens the project queue', async () => {
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND'),
      directory: { projects: [{ projectNo: PROJECT_NO, pendingDecisionCount: 2, openRefreshHoldCount: 0 }] } })
    const onNavigateStage = vi.fn()
    const root = await mountBoard({ onNavigateStage })
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.textContent).toContain('有 2 件')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-next-step-action"]')!.click()
    expect(onNavigateStage).toHaveBeenCalledWith('confirmation-queue', PROJECT_NO)
  })

  it('B-14: a 404 tells the operator to pull it in, and names the control below', async () => {
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    const empty = root.querySelector('[data-testid="stock-prep-project-board-empty"]') as HTMLElement
    expect(empty).not.toBeNull()
    expect(empty.textContent).toContain('还没有数据')
    expect(empty.textContent).toContain('从PLM拉取数据')
    expect(empty.textContent, 'the fix is on this page — do not send them away for it')
      .not.toContain('请管理员')
    // …and the control it names really is rendered, so the sentence is not a promise about a button
    // that is not there.
    const run = root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement
    expect(run).not.toBeNull()
    // H14 — AND IT CARRIES THAT NAME. Rendering *a* button was never the claim: the sentence names a
    // control, and until this assertion existed the button underneath said 「同步这个项目」 while the
    // sentence above it said 「从PLM拉取数据」. An operator who reads a page that names a button it
    // does not have looks down, finds no such thing, and stops — a dead end that is worse for
    // pointing at something visible. The repeat-safety promise rides along, because it is a fact
    // about the button rather than about the word.
    expect(run.textContent).toContain('从PLM拉取数据')
    expect(run.textContent, 'and it still promises what pressing twice does').toContain('不会重复写')
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
  })

  // ---- B-17 (H13): THE TENANCY AND SCHEMA REFUSALS HAVE WORDS OF THEIR OWN ---------------------
  //
  // Both reach this page and neither had a sentence, so both fell through to the board's read
  // generic 「没能读到这个项目的情况,请稍后再试一次」. For a tenantless platform admin that invites a
  // person to retry forever a refusal that will never change; for a deployment one migration behind
  // it hides the only thing anyone could act on. Both now say what the account or the system is, and
  // whether waiting is the fix.

  it('B-17: a tenantless principal is told it is the account, not an outage', async () => {
    routeApi({
      board: () => new Response(
        JSON.stringify({ ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_REQUIRED', message: 'x' } }),
        { status: 403 },
      ),
    })
    const root = await mountBoard()
    const banner = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain('没有确定是哪家工厂')
    expect(banner.textContent, 'retrying is precisely what will not help').toContain('再试也一样')
    expect(banner.textContent, 'the read generic must not answer this').not.toContain('请稍后再试一次')
    expect(banner.textContent, 'and this page writes nothing').not.toContain('没有保存成功')
  })

  // ---------------------------------------------------------------------------
  // P0-5 —— TWO LINES ON THE SURFACE THE FLOOR ACTUALLY USES.
  //
  // `HANDOFF_NOT_CURRENT_HANDLER`'s second line —「看上面「轮到谁」,轮到您时这个按钮会自己亮」—
  // has exactly one render point in the whole app, and it is this banner. A wave that widened the
  // vocabulary but taught only the admin-facing queue to render the second line would have written
  // that sentence for nobody.
  // ---------------------------------------------------------------------------

  it('P0-5: a refusal renders 发生了什么 / 该做什么 plus a copy button', async () => {
    routeApi({
      board: () => new Response(
        JSON.stringify({ ok: false, error: { code: 'STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER', message: 'x' } }),
        { status: 409 },
      ),
    })
    const root = await mountBoard()
    const banner = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(banner).not.toBeNull()
    // First line: what happened. Unchanged from before this wave.
    expect(banner.textContent).toContain('现在不是您这一步')
    // Second line: what to do about it, and who does it.
    const next = banner.querySelector('[data-testid="stock-prep-project-board-error-next"]') as HTMLElement
    expect(next, 'the second line has nowhere else to render').not.toBeNull()
    expect(next.textContent).toContain('轮到')
    // ...and the one thing a person can hand to us.
    expect(banner.querySelector('[data-testid="stock-prep-project-board-error-copy"]')).not.toBeNull()
  })

  it('B-17: a database one migration behind names the fix instead of the generic', async () => {
    routeApi({
      board: () => new Response(
        JSON.stringify({
          ok: false,
          error: { code: 'STOCK_PREPARATION_AUDIT_VOCABULARY_UNAVAILABLE', message: 'x', details: { migration: '086' } },
        }),
        { status: 503 },
      ),
    })
    const root = await mountBoard()
    const banner = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain('数据库还差一次升级')
    expect(banner.textContent, 'this one IS clearable — but by an administrator, not by waiting')
      .toContain('管理员')
    expect(banner.textContent).not.toContain('没有保存成功')
  })

  // ---- B-18: THE EXPORT'S TENANT WALL HAS WORDS OF ITS OWN ON THIS PAGE TOO -------------------
  //
  // 导出物料清单 now refuses (409) before reading a row when the deployment's bound 备料主表 is not
  // provably this factory's. This page is the operator's landing tab, so the refusal must name the
  // reason and send the person to an administrator here as well — not a retry, not "nothing saved".

  it('B-18: a 409 PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH on 导出 says the table is not this factory\'s', async () => {
    routeApi()
    const routed = h.apiFetch.getMockImplementation()!
    h.apiFetch.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (String(path).includes('/prep-lines/export')) {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH', message: 'not owned', details: { objectId: 'plm_stock_preparation_main' } } }),
          { status: 409 },
        )
      }
      return routed(path, ...rest)
    })
    const root = await mountBoard()
    ;(root.querySelector('[data-testid="stock-prep-project-board-export"]') as HTMLButtonElement).click()
    await flush()
    const banner = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(banner, 'the refusal is visible on the board').not.toBeNull()
    expect(banner.textContent).toContain('不属于您的工厂')
    expect(banner.textContent).toContain('PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH')
    const next = banner.querySelector('[data-testid="stock-prep-project-board-error-next"]') as HTMLElement
    expect(next, 'and says what to do next').not.toBeNull()
    expect(next.textContent).toContain('管理员')
    expect(banner.textContent, 'retrying cannot change a tenant-wall refusal').not.toContain('稍后再点一次')
    expect(banner.textContent, 'and nothing was being saved').not.toContain('没有保存成功')
  })

  it.each(['export', 'reconciliation'])('does not download a stale %s when the browser scope changes', async layout => {
    const previousToken = localStorage.getItem('auth_token')
    const previousTenant = localStorage.getItem('tenantId')
    const previousWorkspace = localStorage.getItem('workspaceId')
    localStorage.setItem('auth_token', 'stock-prep-export-session-a')
    localStorage.setItem('tenantId', 'stock-prep-export-tenant-a')
    localStorage.setItem('workspaceId', 'stock-prep-export-workspace-a')
    let resolveExport!: (response: Response) => void
    const pendingExport = new Promise<Response>((resolve) => { resolveExport = resolve })
    const routed = h.apiFetch.getMockImplementation()!
    h.apiFetch.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (String(path).includes('/prep-lines/export')) return pendingExport
      return routed(path, ...rest)
    })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      const root = await mountBoard()
      ;(root.querySelector(`[data-testid="stock-prep-project-board-${layout}"]`) as HTMLButtonElement).click()
      await nextTick()
      const request = h.apiFetch.mock.calls.find(([url]) => String(url).includes('/prep-lines/export'))
      expect(request).toBeDefined()
      expect(String(request?.[0]).includes('layout=reconciliation')).toBe(layout === 'reconciliation')
      localStorage.setItem('tenantId', 'stock-prep-export-tenant-b')
      localStorage.setItem('workspaceId', 'stock-prep-export-workspace-b')
      resolveExport(new Response('workbook', { status: 200 }))
      await flush()
      expect(click, 'a workbook from the previous account must never reach the download trigger').not.toHaveBeenCalled()
      expect(root.querySelector('[data-testid="stock-prep-project-board-error"]'), 'a session handoff is stale work, not a new export failure').toBeNull()
    } finally {
      click.mockRestore()
      if (previousToken === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previousToken)
      if (previousTenant === null) localStorage.removeItem('tenantId')
      else localStorage.setItem('tenantId', previousTenant)
      if (previousWorkspace === null) localStorage.removeItem('workspaceId')
      else localStorage.setItem('workspaceId', previousWorkspace)
    }
  })

  it('B-14: …and only says "find an administrator" when the caller truly cannot pull', async () => {
    // A stock-prep:admin holder opens the tab (canOpenStockPrepProjectBoard) but does NOT satisfy
    // canRunStockPrepProjectSync's conjunction, so for them the pull control is genuinely absent and
    // pointing at somebody else is the honest answer rather than a dead end.
    h.permissions = ['stock-prep:read']
    h.roles = []
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    const empty = root.querySelector('[data-testid="stock-prep-project-board-empty"]') as HTMLElement
    expect(empty).not.toBeNull()
    expect(empty.textContent).toContain('还没有数据')
    expect(empty.textContent).toContain('平台管理员')
  })

  it('B-14 / R-33: the floor operator (read+operate, no pull) is sent to the 拉取人员, never at a button they do not have', async () => {
    // The actor the 2026-10-08 ruling is about: the floor operator opens the board
    // (canOpenStockPrepProjectBoard) but no longer satisfies canRunStockPrepProjectSync.
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.roles = []
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    const empty = root.querySelector('[data-testid="stock-prep-project-board-empty"]') as HTMLElement
    expect(empty).not.toBeNull()
    expect(empty.textContent).toContain('还没有数据')
    expect(empty.textContent).toContain('请联系拉取人员')
    // Not pointed at the control: the empty state does not name 从PLM拉取数据 as something to press…
    expect(empty.textContent).not.toContain('下面的「从PLM拉取数据」')
    // …and not told to get a permission they already hold.
    expect(empty.textContent).not.toContain('备料操作权限')
    // The pull control itself is absent and the panel says why, in the same words.
    expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).toBeNull()
    const denied = root.querySelector('[data-testid="stock-prep-project-sync-denied"]') as HTMLElement
    expect(denied).not.toBeNull()
    expect(denied.textContent).toContain('请联系拉取人员')
  })

  it('B-14 / R-33: the 拉取人员 keeps the self-serve empty state and the pull control', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    h.roles = []
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    const empty = root.querySelector('[data-testid="stock-prep-project-board-empty"]') as HTMLElement
    expect(empty).not.toBeNull()
    expect(empty.textContent).toContain('下面的「从PLM拉取数据」')
    expect(empty.textContent).not.toContain('请联系拉取人员')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-denied"]')).toBeNull()
  })

  // ---- B-15: A STALE RESPONSE NEVER OVERWRITES THE PROJECT THE OPERATOR JUST OPENED -----------

  it('B-15: an in-flight refresh cannot land on a newly opened project', async () => {
    // The refresh's board read is held open; while it is in flight the operator opens ANOTHER
    // project, which resolves first. When the stale answer finally arrives it must be dropped.
    const OTHER_NO = '200000099'
    let releaseStale: (() => void) | null = null
    const stale = new Promise<void>((resolve) => { releaseStale = resolve })
    let boardReads = 0
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/board')) {
        boardReads += 1
        if (boardReads === 1) return ok(boardPayload())
        if (boardReads === 2) return stale.then(() => ok(boardPayload())) as unknown as Response
        return ok(boardPayload({ projectNo: OTHER_NO, projectName: null }))
      }
      if (path.includes('/handoff')) return new Response('', { status: 404 })
      return ok({})
    })

    const projectNoProp = ref(PROJECT_NO)
    const Harness = defineComponent({
      setup() {
        return () => createElement(StockPreparationProjectBoardView as Component, {
          scope: SCOPE,
          projectNo: projectNoProp.value,
          syncApi: syncApiDouble(),
        })
      },
    })
    const root = mount(Harness)
    await flush()
    await runPullPanel(root)
    expect(boardReads).toBe(2)

    // HALF ONE: while that refresh is out, 「打开这个项目」 is disabled, so the operator cannot start
    // the race by hand at all.
    const openButton = root.querySelector('[data-testid="stock-prep-project-board-open"]') as HTMLButtonElement
    expect(openButton.disabled, 'the open control is disabled while a refresh is in flight').toBe(true)

    // HALF TWO — the necessary half. The SHELL can still change which project this tab is about
    // (a ?projectNo= navigation drives the prop watch), and that path has no button to disable. The
    // request generation is what makes it safe.
    projectNoProp.value = OTHER_NO
    await flush()
    expect(
      (root.querySelector('[data-testid="stock-prep-project-board-title"]') as HTMLElement).textContent,
    ).toContain(OTHER_NO)

    // The stale refresh answers now, about the PREVIOUS project.
    releaseStale!()
    await flush()
    expect(
      (root.querySelector('[data-testid="stock-prep-project-board-title"]') as HTMLElement).textContent,
      'a response for a project the operator has navigated away from must never be rendered',
    ).toContain(OTHER_NO)
  })

  it('B-15: a background refresh that fails raises no error banner', async () => {
    let boardReads = 0
    routeApi({
      board: () => {
        boardReads += 1
        return boardReads === 1
          ? ok(boardPayload())
          : new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'x' } }), { status: 500 })
      },
    })
    const root = await mountBoard({ syncApi: syncApiDouble() })
    await runPullPanel(root)
    expect(boardReads).toBeGreaterThan(1)
    expect(
      root.querySelector('[data-testid="stock-prep-project-board-error"]'),
      'the operator did not ask for that read; an error about it is noise that outlives the failure',
    ).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()
  })

  it('B-04: the heading identifies the project above its next step, with counts in the status section', async () => {
    const root = await mountBoard()
    const status = root.querySelector('[data-testid="stock-prep-project-board-status"]') as HTMLElement
    const title = root.querySelector('[data-testid="stock-prep-project-board-title"]') as HTMLElement
    const next = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(title.textContent).toContain(PROJECT_NAME)
    expect(title.textContent).toContain(PROJECT_NO)
    expect(title.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(title.textContent).not.toContain('stockprep_project_a1')
    expect(title.textContent).not.toContain('run_a1')
    expect((root.querySelector('[data-testid="stock-prep-project-board-rows"]') as HTMLElement).textContent).toContain('47')
    expect((root.querySelector('[data-testid="stock-prep-project-board-pull-state"]') as HTMLElement).textContent).toContain('47')
    // No internal handle is ever rendered — the projectId and the runId are state, not copy.
    expect(status.textContent).not.toContain('stockprep_project_a1')
    expect(status.textContent).not.toContain('run_a1')
  })

  // 最近变更(来自 PLM) — three states, and the middle one exists only because the row scan behind it
  // can be TRUNCATED (see stock-preparation-project-board.cjs `lastChangedFromPlmBounded`). The
  // message for that state must say "we could not count", not "never changed" — those are different
  // facts. NOTE: this is deliberately NOT labelled 上次同步/last sync — `lastPlmRefreshAt` is only
  // written on an add/update/inactive decision, never on a no-op sync (makeSkipDecision), so it can
  // sit unchanged across many successful pulls that found nothing new.
  it('B-04: 最近变更(来自 PLM) shows the last change, a truncation notice, or a dash — never the same text for all three', async () => {
    routeApi({ board: () => ok(boardPayload({ lastChangedFromPlmAt: null, lastChangedFromPlmBounded: false })) })
    const noneYet = await mountBoard()
    const dash = (noneYet.querySelector('[data-testid="stock-prep-project-board-last-changed-from-plm"]') as HTMLElement).textContent
    expect(dash).toContain('—')
    remount()

    routeApi({ board: () => ok(boardPayload({ lastChangedFromPlmAt: null, lastChangedFromPlmBounded: true })) })
    const truncated = await mountBoard()
    const truncatedText = (truncated.querySelector('[data-testid="stock-prep-project-board-last-changed-from-plm"]') as HTMLElement).textContent ?? ''
    expect(truncatedText).toContain('未统计')
    expect(truncatedText).not.toContain('—')
    remount()

    routeApi({ board: () => ok(boardPayload({ lastChangedFromPlmAt: '2026-09-04T08:00:00.000Z', lastChangedFromPlmBounded: false })) })
    const synced = await mountBoard()
    const syncedText = (synced.querySelector('[data-testid="stock-prep-project-board-last-changed-from-plm"]') as HTMLElement).textContent ?? ''
    expect(syncedText).not.toContain('—')
    expect(syncedText).not.toContain('未统计')
    expect(syncedText.trim().length).toBeGreaterThan(0)
  })

  /** The browser's platform-admin view (holdsPlatformAdmin). The server's live gate is stricter: it also
   *  checks namespace admission, active tenant membership and the anchored owner (automation-live-authority.ts). */
  function asYidaAdmin(): void {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull', 'integration:admin']
    h.roles = []
  }
  const yidaAdminOnly = '[data-testid="stock-prep-project-yida-admin-only"]'
  const yidaToggle = '[data-testid="stock-prep-project-yida-toggle"]'

  describe('宜搭 in 表设置', () => {
    const yidaName = '[data-testid="sp-target-name"]'
    const yidaState = '[data-testid="stock-prep-project-yida-state"]'
    const draft = '合成草稿'
    const readYidaConfiguration = vi.fn()
    const yidaFetch = vi.fn()
    let confirm: ReturnType<typeof vi.spyOn>
    let status: Record<string, unknown>
    let previousToken: string | null

    beforeEach(() => {
      previousToken = localStorage.getItem('auth_token')
      localStorage.setItem('auth_token', yidaToken)
      asYidaAdmin()
      status = yidaInitialized
      readYidaConfiguration.mockReset().mockImplementation(async (_no: string, bound: string | null) => (
        { status: 'ready', sheetId: bound ?? SHEET_ID, viewId: VIEW_ID, fields: yidaFields, views: [] }))
      yidaFetch.mockReset().mockImplementation(async (url: string) => {
        if (url.includes('/initialization')) return yidaOk(status)
        if (url.includes('/targets')) return yidaOk(yidaList([1]))
        if (url.includes('/target-settings/list')) return yidaOk(settingsList([yidaSetting(1, { sheetId: SHEET_ID })]))
        if (url.includes('/connections')) return yidaOk({ connections: [yidaConnection] })
        return notFound('NOT_EXPECTED')
      })
      vi.stubGlobal('fetch', yidaFetch)
      confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    })
    afterEach(() => {
      // Unmount while the stubs are still in place.
      app?.unmount(); app = null
      vi.unstubAllGlobals()
      confirm.mockRestore()
      if (previousToken === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previousToken)
    })

    async function press(root: HTMLElement, id: string): Promise<void> {
      const button = root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
      expect(button, id).not.toBeNull()
      button!.click()
      await flush()
    }
    async function editYida(root: HTMLElement): Promise<HTMLInputElement> {
      await press(root, 'stock-prep-project-yida-toggle')
      await press(root, 'sp-target-edit-1')
      const name = root.querySelector<HTMLInputElement>(yidaName)!
      name.value = draft
      name.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
      return name
    }
    /** Mounted under a parent whose address the page can change, as in the shell. */
    async function mountAddressed(targetApi: Record<string, unknown>, listeners: Record<string, unknown> = {}) {
      const projectNo = ref(PROJECT_NO)
      const scope = ref(SCOPE)
      const select = vi.fn((no: string) => { projectNo.value = no })
      const projectTargetApi = { readYidaConfiguration, ...targetApi }
      app = createApp(() => createElement(StockPreparationProjectBoardView, {
        scope: scope.value, projectNo: projectNo.value, projectTargetApi, onSelectProjectNo: select, ...listeners,
      }))
      app.mount(container!)
      await flush()
      return { root: container!, projectNo, scope, select }
    }

    it('reads nothing until it is opened, then the sheet the registry confirmed', async () => {
      const { root } = await mountAddressed({ get: vi.fn().mockResolvedValue(todoTarget) })
      expect(readYidaConfiguration).not.toHaveBeenCalled()
      expect(yidaFetch).not.toHaveBeenCalled()
      await press(root, 'stock-prep-project-yida-toggle')
      expect(readYidaConfiguration).toHaveBeenCalledWith(PROJECT_NO, SHEET_ID, expect.any(Function))
      expect(root.querySelector('[data-testid="sp-target-mapping-1"]')).not.toBeNull()
      const live = readYidaConfiguration.mock.calls[0][2] as () => boolean
      expect(live()).toBe(true)
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      expect(live()).toBe(false)
    })

    it('keeps the editor and its input while the board and the registration are read again and fail', async () => {
      const get = vi.fn().mockResolvedValueOnce(todoTarget).mockRejectedValue(new TypeError('network error'))
      let board: Response | (() => Response) = () => ok(boardPayload())
      routeApi({ board: () => typeof board === 'function' ? board() : board })
      const { root } = await mountAddressed({ get })
      const name = await editYida(root)
      board = () => notFound('SYN_REFUSED')
      await press(root, 'stock-prep-project-board-open')
      expect(get).toHaveBeenCalledTimes(2)
      expect(root.querySelector('[data-testid="stock-prep-project-target-status"]')).toBeNull()
      expect(root.querySelector(yidaName)).toBe(name)
      expect(name.value).toBe(draft)
      expect(confirm).not.toHaveBeenCalled()
      // Without the board the page cannot open the sheet, so it does not offer a button that does nothing.
      expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-yida"]')!.disabled).toBe(true)
    })

    it('keeps the editor for an admin whose account cannot use the pull queue', async () => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate', 'integration:admin']
      routeApi({ board: () => notFound('SYN_REFUSED') })
      const { root } = await mountAddressed({ get: vi.fn().mockResolvedValue(todoTarget) })
      expect(await editYida(root)).not.toBeNull()
    })

    it('asks once on every way out, and a refusal keeps the input', async () => {
      const archivable = { ...todoTarget, may: { create: false, archive: true, restore: false } }
      const archive = vi.fn().mockRejectedValue(new Error('synthetic'))
      const { root, projectNo, select } = await mountAddressed({ get: vi.fn().mockResolvedValue(archivable), archive })
      const name = await editYida(root)
      await press(root, 'stock-prep-project-target-archive')
      const typed = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-target-lifecycle-input"]')!
      typed.value = PROJECT_NO
      typed.dispatchEvent(new Event('input'))
      const other = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-board-input"]')!
      other.value = 'SYN-OTHER'
      other.dispatchEvent(new Event('input'))
      await flush()
      const ways: Array<() => unknown> = [
        () => press(root, 'stock-prep-project-yida-toggle'),
        () => press(root, 'stock-prep-project-board-back-home'),
        () => press(root, 'stock-prep-project-board-open'),
        () => press(root, 'stock-prep-project-target-lifecycle-confirm'),
        () => { projectNo.value = 'SYN-OTHER' },
      ]
      for (const [index, leave] of ways.entries()) {
        await leave()
        await flush()
        expect(confirm, `way ${index}`).toHaveBeenCalledTimes(index + 1)
        expect(root.querySelector(yidaName)).toBe(name)
        expect(name.value).toBe(draft)
      }
      expect(confirm.mock.calls.every(([sentence]) => String(sentence).includes('宜搭配置还没有保存'))).toBe(true)
      expect(archive).not.toHaveBeenCalled()
      expect(projectNo.value).toBe(PROJECT_NO)
      expect(select.mock.calls).toEqual([[PROJECT_NO]])
      confirm.mockReturnValue(true)
      await press(root, 'stock-prep-project-board-back-home')
      expect(confirm).toHaveBeenCalledTimes(ways.length + 1)
      expect(projectNo.value).toBe('')
      expect(root.querySelector(yidaName)).toBeNull()
    })

    const rulesQuestion = '放弃未保存的规则修改？'
    const yidaQuestion = '宜搭配置还没有保存，离开会丢失。确定离开吗？'
    const wayOut = {
      home: (root: HTMLElement) => press(root, 'stock-prep-project-board-back-home'),
      address: async (_root: HTMLElement, projectNo: { value: string }) => { projectNo.value = 'SYN-OTHER'; await flush() },
      archive: async (root: HTMLElement) => {
        if (!root.querySelector('[data-testid="stock-prep-project-target-lifecycle-input"]')) await press(root, 'stock-prep-project-target-archive')
        const typed = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-target-lifecycle-input"]')!
        typed.value = PROJECT_NO
        typed.dispatchEvent(new Event('input'))
        await nextTick()
        await press(root, 'stock-prep-project-target-lifecycle-confirm')
      },
    }
    const archivable = { ...todoTarget, may: { create: false, archive: true, restore: false } }

    it.each([
      ['home', 'rules'], ['home', 'YiDa'], ['address', 'rules'], ['address', 'YiDa'], ['archive', 'rules'], ['archive', 'YiDa'],
    ] as const)('keeps the edits of both editors on the way %s when only the %s question is refused', async (way, refused) => {
      routeRules()
      const archive = vi.fn().mockRejectedValue(new Error('synthetic'))
      const { root, projectNo } = await mountAddressed({ get: vi.fn().mockResolvedValue(archivable), archive })
      const choice = await editRules(root)
      const name = await editYida(root)
      const refusedQuestion = refused === 'rules' ? rulesQuestion : yidaQuestion
      confirm.mockImplementation((question?: string) => question !== refusedQuestion)
      await wayOut[way](root, projectNo)
      // Once the rules stay the page stays, so there is nothing left to ask.
      expect(confirm.mock.calls).toEqual(refused === 'rules' ? [[rulesQuestion]] : [[rulesQuestion], [yidaQuestion]])
      expect(projectNo.value).toBe(PROJECT_NO)
      expect(archive).not.toHaveBeenCalled()
      expect(root.querySelector(ruleChoice)).toBe(choice)
      expect(choice.value).toBe('choose')
      expect(root.querySelector(yidaName)).toBe(name)
      expect(name.value).toBe(draft)

      // Nothing was given up by the first answer: both are still unsaved, are asked for once more and then close.
      confirm.mockReset().mockReturnValue(true)
      await wayOut[way](root, projectNo)
      expect(confirm.mock.calls).toEqual([[rulesQuestion], [yidaQuestion]])
      expect(root.querySelector(rulesEditor)).toBeNull()
      expect(root.querySelector(yidaName)).toBeNull()
      if (way === 'archive') expect(archive).toHaveBeenCalledOnce()
      else expect(projectNo.value).toBe(way === 'home' ? '' : 'SYN-OTHER')
    })

    it('asks one question for a pull that waits for an answer and the edits of both editors', async () => {
      routeRules()
      const { root, projectNo } = await mountAddressed({ get: vi.fn().mockResolvedValue(todoTarget) }, { syncApi: syncApiDouble() })
      const choice = await editRules(root)
      const name = await editYida(root)
      await runPullPanel(root)
      expect(root.querySelector('[data-testid="stock-prep-project-sync-target-prompt"]')).not.toBeNull()
      const question = '拉取正在等您确认，现在离开就停在这里，还没写入的数据要重新拉取才有；没保存的修改也会丢失。确定离开吗？'
      await wayOut.home(root)
      await wayOut.address(root, projectNo)
      expect(confirm.mock.calls).toEqual([[question], [question]])
      expect(projectNo.value).toBe(PROJECT_NO)
      expect(root.querySelector(ruleChoice)).toBe(choice)
      expect(root.querySelector(yidaName)).toBe(name)
      expect(root.querySelector('[data-testid="stock-prep-project-sync-target-prompt"]')).not.toBeNull()
      confirm.mockReset().mockReturnValue(true)
      await wayOut.home(root)
      expect(confirm.mock.calls).toEqual([[question]])
      expect(projectNo.value).toBe('')
    })

    it.each(['rules', 'YiDa'])('asks nothing while the %s part is saving, and keeps the other part’s edits', async saving => {
      let answer!: (response: Response) => void
      const write = () => new Promise<Response>(resolve => { answer = resolve })
      routeRules(write)
      const routed = yidaFetch.getMockImplementation()!
      yidaFetch.mockImplementation(async (url: string) => url.includes('/target-settings/state') ? write() : routed(url))
      confirm.mockReturnValue(true)
      const { root, projectNo } = await mountAddressed({ get: vi.fn().mockResolvedValue(todoTarget) })
      const choice = await editRules(root)
      let name: HTMLInputElement | undefined
      if (saving === 'rules') {
        name = await editYida(root)
        ;[...root.querySelectorAll<HTMLButtonElement>(`${rulesEditor} button`)].find(button => button.textContent?.trim() === '保存')!.click()
      } else {
        await press(root, 'stock-prep-project-yida-toggle')
        await press(root, 'sp-target-toggle-1')
      }
      await vi.waitFor(() => expect(answer).toBeTypeOf('function'))
      await flush()
      await wayOut.home(root)
      await wayOut.address(root, projectNo)
      expect(confirm).not.toHaveBeenCalled()
      expect(projectNo.value).toBe(PROJECT_NO)
      expect(root.querySelector(ruleChoice)).toBe(choice)
      expect(choice.value).toBe('choose')
      if (name) {
        expect(root.querySelector(yidaName)).toBe(name)
        expect(name.value).toBe(draft)
      }
      expect(root.textContent).toContain('正在保存，完成后才能收起或离开')

      answer(saving === 'rules' ? notFound('SYN_REFUSED') : yidaOk(yidaSetting(1, { sheetId: SHEET_ID, version: 2, enabled: false })))
      await flush()
      await wayOut.home(root)
      expect(confirm.mock.calls).toContainEqual([saving === 'rules' ? yidaQuestion : rulesQuestion])
      expect(projectNo.value).toBe('')
    })

    it.each(['token', 'permission', 'workspace', 'another sheet', 'archived'])('closes at once, without asking, on a change of %s', async change => {
      const get = vi.fn().mockResolvedValueOnce(todoTarget)
        .mockResolvedValue(change === 'archived' ? { ...todoTarget, status: 'archived' } : replacementTodo)
      const { root, scope } = await mountAddressed({ get })
      await editYida(root)
      const requests = yidaFetch.mock.calls.length
      if (change === 'token') {
        localStorage.setItem('auth_token', 'sa04-actor-b')
        notifyAuthPrincipalChange()
      } else if (change === 'permission') {
        h.permissions = ['stock-prep:read', 'stock-prep:operate']
        localStorage.setItem('user_permissions', JSON.stringify(h.permissions))
        window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
      } else if (change === 'workspace') scope.value = { ...SCOPE, workspaceId: 'syn-other-workspace' }
      else root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-open"]')!.click()
      await flush()
      localStorage.removeItem('user_permissions')
      expect(root.querySelector(yidaName)).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-project-yida-body"]')).toBeNull()
      expect(confirm).not.toHaveBeenCalled()
      expect(yidaFetch).toHaveBeenCalledTimes(requests)
    })

    it('leads an unfinished setup to 「数据来源与体检」, and leaves no request behind when the way out is refused', async () => {
      status = { ...yidaInitialized, status: 'ready', draft: null }
      const arrivals: boolean[] = []
      let refused = false
      const stages = vi.fn(() => { if (!refused) arrivals.push(takeYidaSetupOpen()) })
      const { root } = await mountAddressed({ get: vi.fn().mockResolvedValue(todoTarget) }, { onNavigateStage: stages })
      await press(root, 'stock-prep-project-yida-toggle')
      expect(root.querySelector<HTMLElement>(yidaState)!.dataset.state).toBe('setup-required')
      const requests = yidaFetch.mock.calls.length
      await press(root, 'stock-prep-project-yida-setup')
      expect(stages.mock.calls).toEqual([['install']])
      expect(arrivals).toEqual([true])
      refused = true
      await press(root, 'stock-prep-project-yida-setup')
      expect(stages).toHaveBeenCalledTimes(2)
      expect(takeYidaSetupOpen()).toBe(false)
      expect(confirm).not.toHaveBeenCalled()
      expect(yidaFetch).toHaveBeenCalledTimes(requests)
    })

    it('arrives there with the setup open, in view and focused', async () => {
      status = { ...yidaInitialized, status: 'ready', draft: null }
      const scrolled: Array<string | undefined> = []
      const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
      Element.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.dataset.testid) }
      try {
        // One v-if chain, as in the shell: the link unmounts this page and mounts the other in the same update.
        const stage = ref('project-board')
        const projectTargetApi = { readYidaConfiguration, get: vi.fn().mockResolvedValue(todoTarget) }
        app = createApp(() => stage.value === 'install'
          ? createElement(StockPreparationInstallView, { scope: SCOPE, mode: 'review' })
          : createElement(StockPreparationProjectBoardView, {
            scope: SCOPE, projectNo: PROJECT_NO, projectTargetApi, onNavigateStage: (key: string) => { stage.value = key } }))
        app.mount(container!)
        await flush()
        await press(container!, 'stock-prep-project-yida-toggle')
        await press(container!, 'stock-prep-project-yida-setup')
        expect(container!.querySelector('[data-testid="stock-prep-yida-preview-panel"]')).not.toBeNull()
        expect(container!.querySelector('[data-testid="stock-prep-yida-setup-status"]')!.textContent).toBe('未接入')
        expect((document.activeElement as HTMLElement).dataset.testid).toBe('stock-prep-yida-setup-toggle')
        expect(scrolled).toContain('stock-prep-yida-setup-entry')
      } finally {
        if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
        else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
      }
    })

    it.each(['setup link', 'focus'])('a session changed without a notice closes the part on the next %s', async trigger => {
      status = { ...yidaInitialized, status: 'ready', draft: null }
      // The focus case has no confirmed sheet, so only the new session itself can close the part.
      const get = trigger === 'focus' ? vi.fn().mockRejectedValue(new TypeError('network error')) : vi.fn().mockResolvedValue(todoTarget)
      const { root } = await mountAddressed({ get })
      await press(root, 'stock-prep-project-yida-toggle')
      expect(root.querySelector(yidaState)).not.toBeNull()
      localStorage.setItem('auth_token', 'sa04-actor-b')
      if (trigger === 'focus') { window.dispatchEvent(new Event('focus')); await flush() } else await press(root, 'stock-prep-project-yida-setup')
      expect(root.querySelector(yidaState)).toBeNull()
      expect(takeYidaSetupOpen()).toBe(false)
    })

    it('does not stay on reading when the page loses an archived registration behind an open part', async () => {
      // The list of decisions disagrees with the board, so the board re-reads itself and the registration.
      routeApiWithConfirmPanel({ boardPending: 2, byStatus: { confirmed: 1, pending: 1 } })
      let lost = false
      const get = vi.fn(async () => {
        if (lost) throw new TypeError('network error')
        return { ...todoTarget, status: 'archived' }
      })
      const { root } = await mountAddressed({ get })
      await press(root, 'stock-prep-project-yida-toggle')
      const body = root.querySelector('[data-testid="stock-prep-project-yida-body"]')
      expect(root.querySelector<HTMLElement>(yidaState)!.dataset.state).toBe('archived')
      expect(readYidaConfiguration).not.toHaveBeenCalled()
      lost = true
      toggleConfirmPanel(root)
      await flush()
      expect(root.querySelector('[data-testid="stock-prep-project-yida-body"]')).toBe(body)
      expect(root.querySelector<HTMLElement>(yidaState)!.dataset.state).toBe('changed')
      expect(root.querySelector('[data-testid="stock-prep-project-yida-recheck"]')).not.toBeNull()
      expect(readYidaConfiguration).toHaveBeenCalledOnce()
      expect(yidaFetch).not.toHaveBeenCalled()
    })

    it('checks the registration again from here when the sheet was not confirmed', async () => {
      const get = vi.fn().mockRejectedValueOnce(new TypeError('network error')).mockResolvedValue(todoTarget)
      const { root } = await mountAddressed({ get })
      await press(root, 'stock-prep-project-yida-toggle')
      expect(readYidaConfiguration).toHaveBeenCalledWith(PROJECT_NO, null, expect.any(Function))
      expect(root.querySelector<HTMLElement>(yidaState)!.dataset.state).toBe('changed')
      expect(yidaFetch).not.toHaveBeenCalled()
      await press(root, 'stock-prep-project-yida-recheck')
      expect(get).toHaveBeenCalledTimes(2)
      await press(root, 'stock-prep-project-yida-toggle')
      expect(root.querySelector<HTMLElement>(yidaState)!.dataset.state).toBe('ready')
    })
  })

  it('B-04: an operate-tier user is told whom to ask and gets no YiDa entry', async () => {
    const root = await mountBoard()
    expect(root.querySelector(yidaAdminOnly)?.textContent?.trim()).toBe('宜搭推送目标由平台管理员配置，请联系平台管理员。')
    expect(root.querySelector('[data-testid="stock-prep-project-yida"]')!.querySelectorAll('button')).toHaveLength(0)
    expect(root.textContent).not.toContain('宜搭准备')
    expect(root.textContent).not.toContain('单行确认')
  })

  it('B-04: YiDa entries render exactly for the literal platform admin, never for an expanding grant', async () => {
    const cases: Array<[string, string[], string[], boolean]> = [
      ['floor operator', ['stock-prep:read', 'stock-prep:operate'], [], false],
      ['puller', ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'], [], false],
      ['workbench admin', ['stock-prep:admin'], [], false],
      ['*:* without the admin role', ['stock-prep:read', 'stock-prep:operate', '*:*'], [], false],
      ['integration:* wildcard', ['stock-prep:read', 'stock-prep:operate', 'integration:*'], [], false],
      ['users:write holder', ['stock-prep:read', 'stock-prep:operate', 'users:write'], [], false],
      ['integration:admin code', ['stock-prep:read', 'stock-prep:operate', 'integration:admin'], [], true],
      ['role:admin code', ['stock-prep:read', 'stock-prep:operate', 'role:admin'], [], true],
      ['admin role', [], ['admin'], true],
    ]
    for (const [name, permissions, roles, expected] of cases) {
      h.permissions = permissions
      h.roles = roles
      const root = await mountBoard()
      const yida = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-yida"]')
      expect(canOpenStockPrepYidaEntries({ permissions, roles }), `${name} predicate`).toBe(expected)
      expect(yida !== null && !yida.disabled, `${name} entry`).toBe(expected)
      expect(root.querySelector(yidaToggle) !== null, `${name} configuration`).toBe(expected)
      expect(root.querySelector(yidaAdminOnly) !== null, `${name} sentence`).toBe(!expected)
      remount()
    }
  })

  it.each([true, false])('opens only a verified sheet with the Yida settings intent, granted %s', async granted => {
    asYidaAdmin()
    const open = vi.fn()
    const readVerifiedYidaSheet = vi.fn().mockResolvedValue(granted ? { sheetId: 'syn-sheet', viewId: 'syn-grid' } : null)
    const root = await mountBoard({ projectTargetApi: { get: vi.fn().mockResolvedValue(null), readVerifiedYidaSheet }, onOpenMultitable: open })
    const yida = root.querySelector('[data-testid="stock-prep-project-board-yida"]') as HTMLButtonElement
    expect(yida.textContent?.trim()).toBe('到多维表推送')
    expect(root.textContent).not.toContain('宜搭表单配置（不发送）')
    yida.click()
    await flush()
    expect(readVerifiedYidaSheet).toHaveBeenCalledWith(PROJECT_NO, null, expect.any(Function))
    if (granted) expect(open).toHaveBeenCalledWith({ sheetId: 'syn-sheet', viewId: 'syn-grid', yidaSettings: true })
    else {
      expect(open).not.toHaveBeenCalled()
      expect(root.querySelector('[data-testid="stock-prep-project-yida-error"]')).not.toBeNull()
    }
  })

  it('holds no part of the first-time setup, so an administrator without another tool there has no 「高级」', async () => {
    asYidaAdmin()
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-project-yida"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-advanced"]')).toBeNull()
    expect(root.textContent).not.toMatch(/接入工具|首次接入/)
  })

  describe('SA04: the YiDa entries follow the auth session', () => {
    const keys = ['auth_token', 'user_permissions', 'user_roles'] as const
    let previous: Array<string | null>

    beforeEach(() => {
      previous = keys.map((key) => localStorage.getItem(key))
      localStorage.setItem('auth_token', 'sa04-actor-a')
      localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:read', 'stock-prep:operate']))
      localStorage.setItem('user_roles', '[]')
      asYidaAdmin()
    })

    afterEach(() => {
      keys.forEach((key, index) => {
        const value = previous[index]
        if (value === null) localStorage.removeItem(key)
        else localStorage.setItem(key, value)
      })
    })

    it('re-reads YiDa entry visibility when the session snapshot drops to operate tier', async () => {
      localStorage.setItem('user_permissions', JSON.stringify(h.permissions))
      const root = await mountBoard()
      expect(root.querySelector(yidaToggle)).not.toBeNull()
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      localStorage.setItem('user_permissions', JSON.stringify(h.permissions))
      window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
      await flush()
      expect(root.querySelector('[data-testid="stock-prep-project-board-yida"]')).toBeNull()
      expect(root.querySelector(yidaToggle)).toBeNull()
      expect(root.querySelector(yidaAdminOnly)).not.toBeNull()
    })

    it('removes its storage and focus listeners on board unmount', async () => {
      const added = vi.spyOn(window, 'addEventListener')
      const removed = vi.spyOn(window, 'removeEventListener')
      try {
        await mountBoard()
        const listeners = added.mock.calls.filter(([type, listener]) =>
          (type === 'storage' || type === 'focus')
          && typeof listener === 'function'
          && listener.name === 'checkBoardSession')
        expect(listeners.map(([type]) => type).sort()).toEqual(['focus', 'storage'])
        remount()
        for (const [type, listener] of listeners) {
          expect(removed.mock.calls.some(([removedType, removedListener]) =>
            removedType === type && removedListener === listener)).toBe(true)
        }
      } finally {
        added.mockRestore()
        removed.mockRestore()
      }
    })
  })

  it('B-04: opening a project mirrors the NUMBER into the query, never the internal handle', async () => {
    routeApi({ directory: { tenantId: 'default' } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    await openProjectInShell(root)
    expect(routerReplace).toHaveBeenCalled()
    const query = (routerReplace.mock.calls[0][0] as { query: Record<string, string> }).query
    expect(query.projectNo).toBe(PROJECT_NO)
    expect(JSON.stringify(query)).not.toContain('stockprep_project_a1')
  })

  it('B-04: the project switcher carries the caller\'s own directory, by number AND name', async () => {
    const root = await mountBoard()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-switch"]')!.click()
    await nextTick()
    const options = root.querySelectorAll('[data-testid="stock-prep-project-board-datalist"] option')
    expect(options.length).toBe(1)
    expect((options[0] as HTMLOptionElement).value).toBe(PROJECT_NO)
    expect(options[0].textContent).toBe(PROJECT_NAME)
  })

  // ---- B-07: THE PULL IS REACHABLE WHEN THERE IS NOTHING TO SHOW ------------------------------
  //
  // THE BUG. 从PLM拉取 lived inside `v-if="board"`, and the board 404s for a project number this
  // tenant has no data for. So the ONE control that CREATES that data was reachable only after the
  // data existed: an operator could never pull a NEW project from the page built for pulling
  // projects. The tenant boundary is untouched — the server still answers a foreign tenant's number
  // with a 404 byte-identical to an unknown one; what changed is only what this tab renders around
  // that refusal.

  it('B-07: a project with no data still shows the search box and the 从PLM拉取 panel', async () => {
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })

    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-input"]')).not.toBeNull()
    const pull = root.querySelector('[data-testid="stock-prep-project-board-pull"]')
    expect(pull, 'the pull panel must be reachable exactly when the board is empty').not.toBeNull()
    expect(pull.querySelector('[data-testid="stock-prep-project-sync"]')).not.toBeNull()
    // ...and it is ENABLED for this tier, seeded with the number the operator just typed.
    const run = root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement
    expect(run).not.toBeNull()
    expect(run.disabled).toBe(false)
    expect((root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement).value)
      .toBe('NO-SUCH-PROJECT')
    // The empty state still says which of the three situations this is.
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')).not.toBeNull()
  })

  it('B-07: exactly ONE pull panel is mounted, board or no board', async () => {
    const withBoard = await mountBoard()
    expect(withBoard.querySelectorAll('[data-testid="stock-prep-project-sync"]').length).toBe(1)
    remount()
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const without = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    expect(without.querySelectorAll('[data-testid="stock-prep-project-sync"]').length).toBe(1)
  })

  // ---- B-08: READ-SHAPED FAILURE COPY, AND NO DOUBLE ANSWER ------------------------------------

  it('B-08: a 404 does not ALSO render the write-failure banner', async () => {
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    expect(root.querySelector('[data-testid="stock-prep-project-board-empty"]')).not.toBeNull()
    expect(
      root.querySelector('[data-testid="stock-prep-project-board-error"]'),
      'the empty state already explains the 404 - the banner must not answer it a second time',
    ).toBeNull()
    expect(root.textContent).not.toContain('没有保存成功')
  })

  it('B-08: a board READ failure never says "nothing was saved"', async () => {
    routeApi({
      board: () => new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'x' } }), { status: 500 }),
    })
    const root = await mountBoard()
    const banner = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).toContain('没能读到')
    expect(banner.textContent).not.toContain('没有保存成功')
  })

  // ---- R67 ④: 项目备料页 picks a background trial back up -----------------------------------------
  //
  // The board's pull panel is seeded with the board's project. Coming back to the page while this
  // caller's trial of that project is still reading PLM shows it — and starts nothing on its own.

  it('R67-B1: a trial of the board\'s project still running in the background is shown on mount; nothing is re-run', async () => {
    const syncApi = syncApiDouble({
      dryRunJobStatus: vi.fn().mockResolvedValue({ status: 'running', elapsedMs: 125_000 }),
    })
    const root = await mountBoard({ syncApi })
    await flush()
    const line = root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]') as HTMLElement | null
    expect(line).not.toBeNull()
    expect(line!.getAttribute('data-dry-run-progress')).toBe('resumed')
    expect(line!.textContent).toContain('2:05')
    expect(syncApi.dryRunJobStatus).toHaveBeenCalledTimes(1)
    expect(syncApi.dryRun).not.toHaveBeenCalled()
    expect(syncApi.apply).not.toHaveBeenCalled()
  })

  it('R67-B2: no trial running for the board\'s project — no progress line, and the board reads as before', async () => {
    const syncApi = syncApiDouble({ dryRunJobStatus: vi.fn().mockResolvedValue(null) })
    const root = await mountBoard({ syncApi })
    await flush()
    expect(syncApi.dryRunJobStatus).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]')).toBeNull()
  })

  // ---- B-09: A REFRESH DOES NOT UNMOUNT WHAT THE OPERATOR IS READING ---------------------------
  //
  // THE BUG. '@synced="reloadBoard"' fires inside the panel's own emit, and the loader's first
  // statement was 'board.value = null' - so Vue tore down the 'v-if="board"' subtree, the composed
  // sync panel with it, BEFORE the finished four-step report had ever rendered. The operator watched
  // their run's result vanish at the moment it succeeded.

  it('B-09: nothing the operator is reading is unmounted WHILE the refresh is in flight', async () => {
    // The board's second read is held open, so the in-flight window is observable rather than a
    // frame nobody can catch. That window is the whole bug: the old loader nulled 'board' as its
    // first statement, so everything under 'v-if="board"' disappeared for the duration of a network
    // round trip and came back rebuilt - and the four-step report, which lived there too, came back
    // empty because its component had been destroyed.
    let boardReads = 0
    let releaseSecondRead: (() => void) | null = null
    const secondRead = new Promise<void>((resolve) => { releaseSecondRead = resolve })
    routeApi({
      board: (() => {
        boardReads += 1
        if (boardReads === 1) return ok(boardPayload())
        return secondRead.then(() => ok(boardPayload())) as unknown as Response
      }) as unknown as () => Response,
    })

    const root = await mountBoard({ syncApi: syncApiDouble() })
    expect(boardReads).toBe(1)
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()

    // A REAL run, which is the only thing that emits '@synced'.
    await runPullPanel(root)
    expect(boardReads).toBeGreaterThan(1)

    // MID-FLIGHT: the second board read has not resolved yet.
    expect(
      root.querySelector('[data-testid="stock-prep-project-board-status"]'),
      'the board must stay on screen while its own refresh is in flight',
    ).not.toBeNull()
    expect(
      root.querySelector('[data-testid="stock-prep-project-sync-verdict"]'),
      'and so must the finished four-step report the refresh was triggered by',
    ).not.toBeNull()

    releaseSecondRead!()
    await flush()

    // …and after it lands, both are still there.
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')).not.toBeNull()
    expect(root.querySelectorAll('[data-testid="stock-prep-project-sync-step"]').length).toBeGreaterThan(0)
  })

  it('B-09: a refresh that FAILS leaves the numbers that were correct a second ago', async () => {
    let boardReads = 0
    routeApi({
      board: () => {
        boardReads += 1
        return boardReads === 1
          ? ok(boardPayload())
          : new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'x' } }), { status: 500 })
      },
    })
    const root = await mountBoard({ syncApi: syncApiDouble() })
    await runPullPanel(root)
    expect(boardReads).toBeGreaterThan(1)
    expect(
      root.querySelector('[data-testid="stock-prep-project-board-status"]'),
      'a background re-read that fails must not take the board away',
    ).not.toBeNull()
    expect(
      root.querySelector('[data-testid="stock-prep-project-sync-verdict"]'),
      'nor the report of the run that just finished',
    ).not.toBeNull()
  })

  // ---- B-10: THE PULL, NOT THE ARCHIVE, ANSWERS THE "has it been pulled?" QUESTION -------------

  it('B-10: rows in the bound table read as PULLED even with no archived snapshot', async () => {
    routeApi({
      board: ok(boardPayload({
        // Exactly the shape an operator's own run produces: apply wrote the rows, mvp-persist (which
        // is platform-admin) never ran, so the whole archive family is absent.
        projectId: null,
        projectName: null,
        lastSyncRunId: null,
        snapshotBatchCount: 0,
        heldLineCount: 0,
        readyLineCount: 0,
        archivedSnapshotPresent: false,
        pullTargetReady: true,
        pulledRowCount: 47,
        activePulledRowCount: 47,
      })),
    })
    const root = await mountBoard()
    const pullState = root.querySelector('[data-testid="stock-prep-project-board-pull-state"]') as HTMLElement
    expect(pullState.textContent).toContain('已拉进来')
    expect(pullState.textContent).not.toContain('还没从 PLM 拉过这个项目')
    expect((root.querySelector('[data-testid="stock-prep-project-board-rows"]') as HTMLElement).textContent).toContain('47')
    // And the archive is named as the administrator's, not shown as zeros reading like "never pulled".
    const archive = root.querySelector('[data-testid="stock-prep-project-board-archive"]') as HTMLElement
    expect(archive.textContent).toContain('管理员')
  })

  it('B-10: no rows anywhere still says so plainly', async () => {
    routeApi({
      board: ok(boardPayload({
        lastSyncRunId: null,
        archivedSnapshotPresent: false,
        pullTargetReady: true,
        pulledRowCount: 0,
        activePulledRowCount: 0,
      })),
    })
    const root = await mountBoard()
    expect((root.querySelector('[data-testid="stock-prep-project-board-pull-state"]') as HTMLElement).textContent)
      .toContain('还没从 PLM 拉过这个项目')
  })

  // ---- B-11: THE MULTITABLE CONTROL IS NEVER A SILENT NO-OP ------------------------------------

  it('B-11: with no fill handle the multitable control still goes somewhere', async () => {
    routeApi({ board: ok(boardPayload({ fillTarget: null })) })
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-project-board-open-multitable"]')).toBeNull()
    const fallback = root.querySelector('[data-testid="stock-prep-project-board-open-multitable-fallback"]') as HTMLButtonElement
    expect(fallback, 'a board with no handle must still offer the plain workbench').not.toBeNull()
    expect(fallback.disabled).toBe(false)
    // Review round 1 (F2): one destination, one label — the same words the pull panel's button uses.
    expect(fallback.textContent).toContain('打开多维表首页')
  })

  it('round 1 (F1): on 项目备料 the pull panel\'s no-link sentence points down to the board\'s own explanation', async () => {
    routeApi({ board: () => ok(boardPayload({ fillTarget: null })) })
    const root = await mountBoard({ syncApi: syncApiDouble() })
    await runPullPanel(root)
    const panelButton = root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]') as HTMLButtonElement
    expect(panelButton).not.toBeNull()
    expect(panelButton.getAttribute('data-fill-target')).toBe('none')
    expect(panelButton.textContent).toContain('打开多维表首页')
    const hint = root.querySelector('[data-testid="stock-prep-project-sync-no-sheet-link-hint"]') as HTMLElement
    expect(hint).not.toBeNull()
    // It names the page's OTHER button by its label, and that button really is on the page with the explanation.
    expect(hint.textContent).toContain('见本页下方另一个「打开多维表首页」按钮旁的说明')
    expect(hint.textContent).not.toContain('请在「项目备料」页')
    expect(hint.textContent).not.toContain('再拉取一次')
    const fallback = root.querySelector('[data-testid="stock-prep-project-board-open-multitable-fallback"]') as HTMLButtonElement
    expect(fallback.textContent).toContain('打开多维表首页')
    const explanation = root.querySelector('[data-testid="stock-prep-project-board-no-fill-target"]') as HTMLElement
    expect(explanation.textContent).toContain('数据来源与体检')
    // DOM order: the explanation it points at is further DOWN the page than the sentence pointing at it.
    expect(hint.compareDocumentPosition(explanation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // And the two sentences do not disagree about who builds the sheet.
    expect(hint.textContent).toContain('由系统或管理员按固定模板建立')
  })

  it('round 1 (F1): with a handle on 项目备料 neither the panel sentence nor the board fallback renders', async () => {
    const root = await mountBoard({ syncApi: syncApiDouble() })
    await runPullPanel(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-no-sheet-link-hint"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-open-multitable-fallback"]')).toBeNull()
  })

  /** The shell has no '?projectNo=' in these specs, so a board only appears once one is opened. */
  async function openProjectInShell(root: HTMLElement): Promise<void> {
    const project = root.querySelector<HTMLButtonElement>(`[data-project-no="${PROJECT_NO}"] [data-testid="stock-prep-operator-home-card-open"]`)!
    expect(project.textContent).toContain('表设置')
    project.click()
    await flush()
  }

  it('B-11: the shell routes a null handle to the plain multitable workbench', async () => {
    routeApi({ board: ok(boardPayload({ fillTarget: null })), directory: { tenantId: 'default' } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    await openProjectInShell(root)
    const fallback = root.querySelector('[data-testid="stock-prep-project-board-open-multitable-fallback"]') as HTMLButtonElement
    expect(fallback).not.toBeNull()
    fallback.click()
    await flush()
    expect(routerPush).toHaveBeenCalledWith({ path: '/multitable' })
  })

  it('B-11: a real handle still deep-links to the bound sheet and view', async () => {
    routeApi({ directory: { tenantId: 'default' } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    await openProjectInShell(root)
    const cta = root.querySelector('[data-testid="stock-prep-project-board-open-multitable"]') as HTMLButtonElement
    expect(cta).not.toBeNull()
    cta.click()
    await flush()
    expect(routerPush).toHaveBeenCalledWith({ path: `/multitable/${SHEET_ID}/${VIEW_ID}` })
  })

  // ---- F: 「打开关联的备料多维表」 FROM THE LANDING PAGE ----------------------------------------
  //
  // THE GAP THIS CLOSES. B-11 above proves the handle works on 项目备料页 — a page that 404s until a
  // project number has been typed. An operator arriving at /stock-prep sees 今天要处理 first, and
  // until now nothing on it could reach the sheet they fill: the only 到多维表 buttons in reach
  // opened the multitable CHOOSER. The directory read this page already makes now carries the same
  // tenant-gated handle, so the entry lands where its label says.

  it('F-01: 今天要处理 offers 打开备料多维表 and the shell deep-links it to the bound sheet', async () => {
    routeApi({ directory: { tenantId: 'default' } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    // No project is open, so this really is the home face — the board read has not even happened.
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    const entry = root.querySelector('[data-testid="stock-prep-operator-home-open-multitable"]') as HTMLButtonElement
    expect(entry, 'the handle came back, so the entry must be on screen').not.toBeNull()
    expect(entry.textContent).toContain('打开备料多维表')
    entry.click()
    await flush()
    expect(routerPush).toHaveBeenCalledWith({ path: `/multitable/${SHEET_ID}/${VIEW_ID}` })
  })

  it('F-02: no handle in the directory -> no entry at all, and nothing routes', async () => {
    // `null` is the server saying 「这台系统上没有能证明属于您的备料主表」 — an entry that opened the
    // chooser under a label promising the 备料主表 is the promise this pass exists to stop making.
    routeApi({ directory: { tenantId: 'default', fillTarget: null } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-operator-home-open-multitable"]')).toBeNull()
    expect(routerPush).not.toHaveBeenCalledWith({ path: `/multitable/${SHEET_ID}/${VIEW_ID}` })
  })

  it('F-03: an ABSENT key (older backend / no opt-in) is the same silence as null', async () => {
    routeApi({ directory: { tenantId: 'default', fillTarget: undefined } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-operator-home-open-multitable"]')).toBeNull()
  })

  it('discards a directory from another tenant including its project names and sheet handle', async () => {
    routeApi({ directory: { tenantId: 'foreign-tenant' } })
    const root = mount(StockPreparationProjectBoardView, { scope: SCOPE })
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-operator-home-open-multitable"]')).toBeNull()
    expect(root.textContent).not.toContain(PROJECT_NAME)
    expect(root.querySelector('[data-empty-state="directory_unavailable"]')).not.toBeNull()
  })

  it.each([
    ['OPERATOR_SCOPE_TENANT_REQUIRED', '这次登录没有确定是哪家工厂', '项目清单暂时读不到'],
    ['OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', '系统没能确认这个账号属于这家工厂', '项目清单暂时读不到'],
    ['SOME_FAILURE', '这不影响您用项目号直接打开', '工厂'],
  ])('the home page says why there is no list: the account itself is refused, or only this read failed (%s)', async (code, says, not) => {
    h.apiFetch.mockImplementation(async (path: string) => path.includes('/operator/projects')
      ? new Response(JSON.stringify({ ok: false, error: { code, message: 'refused' } }), { status: 403 })
      : path.includes('/target') ? notFound('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED') : ok({}))
    const root = await mountBoard({ projectNo: '' })
    const empty = root.querySelector('[data-empty-state="directory_unavailable"]')
    expect(empty?.textContent).toContain(says)
    expect(empty?.textContent).not.toContain(not)
  })

  it('does not follow a stale handoff read with a board request in a different login', async () => {
    const old = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-first')
      let release!: (response: Response) => void
      const turnRead = new Promise<Response>(resolve => { release = resolve })
      const requests: string[] = []
      h.apiFetch.mockImplementation(async (path: string) => {
        requests.push(path)
        return path.includes('/handoff') ? turnRead : ok({})
      })
      const root = mount(StockPreparationProjectBoardView, { scope: SCOPE, projectNo: PROJECT_NO })
      await flush()
      expect(requests.some(path => path.includes('/handoff'))).toBe(true)
      localStorage.setItem('auth_token', 'synthetic-second')
      release(ok(handoffCursor()))
      await flush()
      expect(requests.some(path => path.includes('/board'))).toBe(false)
      expect(root.textContent).not.toContain(PROJECT_NAME)
    } finally {
      if (old === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', old)
    }
  })

  it('ignores a previous session’s slow directory even when both sessions use the same tenant', async () => {
    const old = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'synthetic-old')
      let resolveOld!: (response: Response) => void
      const previous = new Promise<Response>(resolve => { resolveOld = resolve })
      let reads = 0
      h.apiFetch.mockImplementation(async (path: string) => {
        if (!path.includes('/operator/projects')) return ok({})
        if (++reads === 1) return previous
        return ok(directoryPayload({ projects: [], fillTarget: null }))
      })
      const root = mount(StockPreparationProjectBoardView, { scope: SCOPE })
      await flush()
      expect(reads).toBe(1)
      localStorage.setItem('auth_token', 'synthetic-new')
      window.dispatchEvent(new Event('storage'))
      await flush()
      expect(reads).toBe(2)
      resolveOld(ok(directoryPayload()))
      await flush()
      expect(root.querySelector('[data-testid="stock-prep-operator-home-open-multitable"]')).toBeNull()
      expect(root.textContent).not.toContain(PROJECT_NAME)
    } finally {
      if (old === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', old)
    }
  })
  // ---- P0-2: 二级视图寄生 —— `?projectNo=` 无值渲染首页,有值走既有工作区分支 --------------------
  //
  // 设计稿 §2.3's whole point: EVERY test above this block mounts with a `projectNo`, so it always
  // took the "existing workspace" branch and never once exercised the home page — which is exactly
  // what makes the P0 mechanism safe. This block is what actually mounts with none.

  it('P0-2: no projectNo renders the home page, not the workspace status section', async () => {
    const root = await mountBoard({ projectNo: '' })
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')).toBeNull()
    expect(root.querySelectorAll('[data-testid="stock-prep-operator-home-search"]')).toHaveLength(1)
    expect(root.querySelector('#stock-prep-quick-open')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-input"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-home-quick-open"]')?.textContent).toContain('拉取项目')
    remount()
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const floor = await mountBoard({ projectNo: '' })
    expect(floor.querySelector('[data-testid="stock-prep-home-quick-open"]')?.textContent).toContain('按项目号打开')
  })

  it('P0-2: every OTHER spec in this file seeds a projectNo and therefore never sees the home page', async () => {
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()
  })

  it('P0-2: a seeded projectNo never paints the home page, not even for one frame', async () => {
    // THE REGRESSION. `showHome` used to be derived from a ref assigned inside `loadBoard`, which
    // `onMounted` only reached after awaiting a full directory round-trip — so a deep link, and
    // every switch back to this tab (the shell mounts it with `v-if`), painted a whole screen of
    // task home including 「这里还没有您的项目」 before the workspace replaced it. Asserted BEFORE
    // any flush, which is the only place the flash was ever visible.
    const root = mount(StockPreparationProjectBoardView, { scope: SCOPE, projectNo: PROJECT_NO })
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    await nextTick()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
  })

  it('P0-2: the home page carries this operator\'s own directory as a card', async () => {
    const root = await mountBoard({ projectNo: '' })
    const card = root.querySelector('[data-testid="stock-prep-operator-home-card"]') as HTMLElement
    expect(card).not.toBeNull()
    expect(card.getAttribute('data-project-no')).toBe(PROJECT_NO)
  })

  it('P0-2: an operator can open from the single search but cannot start a pull', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const syncApi = syncApiDouble()
    const onOpenMultitable = vi.fn()
    const target = { sheetId: 'sheet-synthetic', viewId: 'view-synthetic' }
    const readVerifiedSheet = vi.fn().mockResolvedValue(target)
    const root = await mountBoard({
      projectNo: '', syncApi, onOpenMultitable, projectTargetApi: { readVerifiedSheet, list: vi.fn().mockResolvedValue(null) },
    })
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    const input = root.querySelector('[data-testid="stock-prep-operator-home-search"]') as HTMLInputElement
    const trigger = root.querySelector('[data-testid="stock-prep-home-quick-open"]') as HTMLButtonElement
    trigger.focus()
    trigger.click()
    await flush()
    expect(document.activeElement).toBe(input)
    expect(root.querySelector('[data-testid="stock-prep-home-pull-project"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-home-pull-error"]')?.textContent).toContain('完整项目号')
    input.value = PROJECT_NO
    input.dispatchEvent(new Event('input'))
    await nextTick()
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    trigger.click()
    await flush()
    expect(readVerifiedSheet).toHaveBeenCalledWith(PROJECT_NO, null, expect.any(Function))
    expect(onOpenMultitable).toHaveBeenCalledWith(target)
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
    expect(syncApi.dryRun).not.toHaveBeenCalled()
    expect(syncApi.apply).not.toHaveBeenCalled()
  })

  it('pulls the row once, waits for write approval and opens the project only after a successful import', async () => {
    const syncApi = syncApiDouble()
    const onSelectProjectNo = vi.fn()
    const root = await mountBoard({ projectNo: '', syncApi, onSelectProjectNo })
    const pull = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-home-pull-project"]')!
    pull.click()
    pull.click()
    await flush()
    expect(syncApi.dryRun).toHaveBeenCalledTimes(1)
    expect(syncApi.dryRun).toHaveBeenCalledWith(PROJECT_NO, expect.any(Object))
    expect(syncApi.apply).not.toHaveBeenCalled()
    expect(syncApi.archive).not.toHaveBeenCalled()
    expect(onSelectProjectNo).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-project-no"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-target-prompt-preview"]')?.textContent).toContain('3')
    expect(root.querySelector('[data-testid="stock-prep-home-pull-status"]')?.textContent).toContain('等待确认')
    expect(pull.textContent).toContain('等待确认')
    expect(pull.disabled).toBe(true)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-target-prompt-confirm"]')!.click()
    await flush()
    expect(syncApi.apply).toHaveBeenCalledTimes(1)
    expect(syncApi.apply).toHaveBeenCalledWith(PROJECT_NO, 'tok_abc')
    expect(syncApi.archive).toHaveBeenCalledTimes(1)
    expect(onSelectProjectNo.mock.calls).toEqual([[PROJECT_NO]])
    expect(root.querySelector('[data-testid="stock-prep-project-board-title"]')?.textContent).toContain(PROJECT_NO)
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
  })

  it.each([
    { name: 'a cancelled write after creating the sheet', created: true, blocked: false },
    { name: 'a blocked preview after creating the sheet', created: true, blocked: true },
    { name: 'a cancelled write on an existing sheet', created: false, blocked: false },
  ])('re-reads the home list once, because it lists how the last pull ended: $name', async ({ created, blocked }) => {
    const newProject = 'SYN-NEW-1'
    let exists = !created
    const state = () => (exists ? todoTarget : { ...todoTarget, status: 'absent', sheetId: null, viewId: null, todoViewId: null,
      may: { create: true, archive: false, restore: false } })
    const projectTargetApi = {
      get: vi.fn(async () => state()),
      create: vi.fn(async () => { exists = true; return { ...todoTarget, created: true } }),
      list: vi.fn().mockResolvedValue(null),
    }
    const syncApi = syncApiDouble(blocked
      ? { dryRun: vi.fn().mockResolvedValue({ status: 'blocked', canApply: false, dryRunToken: null }) } : {})
    const root = await mountBoard({ projectNo: '', syncApi, projectTargetApi })
    const listReads = () => projectTargetApi.list.mock.calls.length
    const directoryReads = () => h.apiFetch.mock.calls.filter(([url]) => String(url).includes('includePullTargets=1')).length
    const before = { list: listReads(), directory: directoryReads() }
    const search = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!
    search.value = newProject
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-home-quick-open"]')!.click()
    await flush()
    if (!created) {
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-target-prompt-confirm"]')!.click()
      await flush()
    }
    if (!blocked) {
      // Waiting on the operator: nothing has been re-read yet.
      expect(listReads()).toBe(before.list)
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-target-prompt-cancel"]')!.click()
      await flush()
    }
    expect(projectTargetApi.create).toHaveBeenCalledTimes(created ? 1 : 0)
    expect(syncApi.apply).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    expect(root.textContent).toContain(created ? '项目表已建立' : '已取消本次写入')
    expect(listReads() - before.list).toBe(1)
    expect(directoryReads() - before.directory).toBe(1)
  })

  /** Pull a project that has no sheet yet from the home page, answering its write question when there is one. */
  async function firstHomePull(options: { probe?: () => Promise<never>; create?: () => Promise<unknown>; dryRun?: () => Promise<unknown>
    apply?: () => Promise<unknown>; found?: boolean; answer?: 'confirm' | 'cancel' }) {
    const newProject = 'SYN-NEW-1'
    let exists = false
    const state = () => (exists ? todoTarget : { ...todoTarget, status: 'absent', sheetId: null, viewId: null, todoViewId: null,
      may: { create: true, archive: false, restore: false } })
    const projectTargetApi = {
      get: vi.fn(async () => (options.probe ? options.probe() : state())),
      create: vi.fn(async () => {
        exists = options.found !== false
        // From here on the server's directory has the project.
        if (exists) routeApi({ directory: { projects: [{ projectNo: newProject, sources: ['pull_target'], pendingDecisionCount: 0 }] } })
        return options.create ? options.create() : { ...todoTarget, created: true }
      }),
      list: vi.fn().mockResolvedValue(null),
    }
    const syncApi = syncApiDouble({ ...(options.dryRun ? { dryRun: vi.fn(options.dryRun) } : {}), ...(options.apply ? { apply: vi.fn(options.apply) } : {}) })
    const root = await mountBoard({ projectNo: '', syncApi, projectTargetApi })
    const listReads = projectTargetApi.list.mock.calls.length
    const search = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!
    search.value = newProject
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-home-quick-open"]')!.click()
    await flush()
    if (options.answer) {
      root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-project-sync-target-prompt-${options.answer}"]`)!.click()
      await flush()
    }
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    expect(projectTargetApi.create).toHaveBeenCalledTimes(options.probe ? 0 : 1)
    return { syncApi, rereads: projectTargetApi.list.mock.calls.length - listReads,
      card: root.querySelector(`[data-testid="stock-prep-operator-home-card"][data-project-no="${newProject}"]`),
      error: root.querySelector('[data-testid="stock-prep-home-pull-error"]')?.textContent?.trim() ?? '' }
  }

  it.each([
    { status: 504 },
    { status: 409, code: 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID' },
    { status: 409, code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' },
  ])('a first pull whose write answer was lost ($status $code): asks to check the project and lists it', async ({ status, code }) => {
    const { syncApi, card, error } = await firstHomePull({ answer: 'confirm',
      apply: async () => { throw new StockPreparationProjectSyncCallError(status, '/apply', { code }) } })
    expect(syncApi.apply).toHaveBeenCalledTimes(1)
    expect(error).toContain('写入结果需要核对')
    expect(error).not.toContain('没有变化')
    expect(card).not.toBeNull()
  })

  it('a first pull that found a sheet made meanwhile lists the project even when the write is cancelled', async () => {
    const { syncApi, card } = await firstHomePull({ answer: 'cancel',
      create: async () => { throw new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_EXISTS' }) } })
    expect(syncApi.apply).not.toHaveBeenCalled()
    expect(card).not.toBeNull()
  })

  it.each([
    { name: 'a check that took too long', status: 503, code: 'STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW', rereads: 0,
      says: '核对这个项目的物料超时了，规定时间内还没有查到物料。未创建备料表。请稍后再拉取一次；若多次如此，请联系管理员查看 PLM 是否繁忙。' },
    { name: 'a next step that asks for the code', status: 500, code: 'STOCK_PREPARATION_ROUTE_FAILED', rereads: 0,
      says: '这一步没能完成,服务器那边出了问题。先刷新看一下结果再决定要不要重试;如果一直这样,请把这条报错代码给平台管理员。 (STOCK_PREPARATION_ROUTE_FAILED)' },
    { name: 'no code came back, so none is asked for', status: 403, code: null, rereads: 0,
      says: '这一步没有保存成功,数据没有变化。' },
    { name: 'a lost create answer', status: 504, code: null, rereads: 1,
      says: '没能确认建表是否完成,这个项目的备料表可能已经建好;这次没有拉取数据。请过几分钟再拉取一次;不会建出第二张表。' },
  ])('the home page says the next step of a refused create too: $name', async ({ status, code, rereads, says }) => {
    const pulled = await firstHomePull({ found: false, create: async () => { throw new StockPreparationProjectTargetCallError(status, 'POST', { code }) } })
    expect(pulled.syncApi.dryRun).not.toHaveBeenCalled()
    expect(pulled.error).toBe(says)
    expect(pulled.rereads).toBe(rereads)
  })

  it.each([
    { error: new TypeError('synthetic connection reset'), says: '没能读到这个项目的备料表状态,这次没有拉取,什么都没有改动。' },
    { error: new StockPreparationProjectTargetCallError(500, 'GET', { code: 'SOME_FAILURE' }),
      says: '没能读到这个项目的备料表状态,这次没有拉取,什么都没有改动。请再试一次;一直这样就把报错代码给管理员。 (SOME_FAILURE)' },
    { error: new StockPreparationProjectTargetCallError(403, 'GET', { code: 'OPERATOR_SCOPE_TENANT_REQUIRED' }),
      says: '这次登录没有确定是哪家工厂,所以看不到具体项目的数据。这不是故障,再试也一样。页面顶部可以选组织的,请先选好;没有得选,就用您工厂发的账号重新登录。如果这就是工厂发给您的账号,请管理员给它指定所属组织。' },
  ])('a sheet state that could not be read: the home page asks for the error code only when it shows one ($error.message)', async ({ error, says }) => {
    expect((await firstHomePull({ probe: async () => { throw error } })).error).toBe(says)
  })

  it.each([
    { locale: 'zh-CN', status: 409, code: 'STOCK_PREP_PROJECT_WRITE_LOCKED',
      says: '项目表已建立。另一次同步正在写入这张备料表。等它写完再试算一次;这次没有写入数据。' },
    { locale: 'en', status: 409, code: 'STOCK_PREP_PROJECT_WRITE_LOCKED',
      says: 'The project sheet was created. Another run is writing this stock-prep sheet right now. Try again once it finishes; no data was written this time.' },
    // Its next step is about the technical details, which only the project page has.
    { locale: 'zh-CN', status: 422, code: 'SOME_REFUSAL', says: '项目表已建立。没能连上取数,原因暂时无法判断' },
    { locale: 'en', status: 422, code: 'SOME_REFUSAL', says: 'The project sheet was created. Could not reach the source, and the cause could not be identified' },
  ])('a first pull refused at the preview: the home page says the next step it can offer ($locale $code)', async ({ locale, status, code, says }) => {
    h.locale = locale
    const { syncApi, card, error } = await firstHomePull({
      dryRun: async () => { throw new StockPreparationProjectSyncCallError(status, '/dry-run', { code }) } })
    expect(error).toBe(says)
    expect(syncApi.apply).not.toHaveBeenCalled()
    expect(card).not.toBeNull()
  })

  it('a first pull whose preview brought nothing to write with: the home page says so, not that the preview went well', async () => {
    const { syncApi, error } = await firstHomePull({ dryRun: async () => ({ status: 'ready', canApply: true, dryRunToken: null, counts: { add: 2 } }) })
    expect(error).toBe('项目表已建立。没有可以执行的计划,所以没有写入。请重新试算一次。这次没有写入数据。')
    expect(syncApi.apply).not.toHaveBeenCalled()
  })

  it('retains the typed number and the list on a refused preview, without loading a board or writing', async () => {
    const dryRun = vi.fn().mockResolvedValue({ status: 'not_found', canApply: false, dryRunToken: null })
    const syncApi = syncApiDouble({ dryRun })
    const onSelectProjectNo = vi.fn()
    const root = await mountBoard({ projectNo: '', syncApi, onSelectProjectNo })
    const search = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!
    const submit = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-home-quick-open"]')!
    for (const value of ['无效 项目号', 'SYN-MISSING']) {
      search.value = value
      search.dispatchEvent(new Event('input', { bubbles: true }))
      await nextTick()
      submit.click()
      await flush()
      expect(search.isConnected).toBe(true)
      expect(search.value).toBe(value)
      expect(submit.disabled).toBe(false)
      const error = root.querySelector('[data-testid="stock-prep-home-pull-error"]')
      expect(error?.getAttribute('role')).toBe('alert')
      expect(error?.textContent).toContain(value === 'SYN-MISSING' ? 'PLM 里没有找到这个项目号' : '有效的项目号')
    }
    expect(dryRun.mock.calls.map(([number]) => number)).toEqual(['SYN-MISSING'])
    expect(syncApi.apply).not.toHaveBeenCalled()
    expect(syncApi.archive).not.toHaveBeenCalled()
    expect(onSelectProjectNo).not.toHaveBeenCalled()
    expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/board'))).toBe(false)
  })

  it('switching projects can be cancelled by keyboard without reopening the board', async () => {
    const root = await mountBoard()
    const switcher = root.querySelector('[data-testid="stock-prep-project-board-switch"]') as HTMLButtonElement
    const input = root.querySelector('[data-testid="stock-prep-project-board-input"]') as HTMLInputElement
    const guide = root.querySelector('[data-testid="stock-prep-project-board-lede"]')?.closest('details')
    expect(guide?.open).toBe(false)
    expect(switcher.getAttribute('aria-expanded')).toBe('false')
    switcher.focus()
    switcher.click()
    await flush()
    expect(document.activeElement).toBe(input)
    expect(switcher.getAttribute('aria-expanded')).toBe('true')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(switcher.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(switcher)
    expect(root.querySelector('[data-testid="stock-prep-project-board-title"]')?.textContent).toContain(PROJECT_NO)
  })

  it('shows ready progress and one working fill action for an operator without pull rights', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    routeApi({ board: ok(boardPayload({ lastExportAt: null })) })
    const open = vi.fn()
    const root = await mountBoard({ onOpenMultitable: open })
    expect(root.querySelector<HTMLElement>('[data-testid="stock-prep-project-board-pull"]')?.style.display).toBe('none')
    expect(root.querySelector('[data-testid="stock-prep-project-board-rows"]')?.textContent).toContain('47')
    expect(root.querySelector('[data-testid="stock-prep-project-board-open-multitable"]')).toBeNull()
    const action = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-next-step-action"]')!
    expect(action.textContent).toContain('到多维表填写')
    action.click()
    expect(open).toHaveBeenCalledWith({ sheetId: SHEET_ID, viewId: VIEW_ID })
  })

  it.each(['first pull', 'pending decision', 'pull operator'] as const)('keeps the intake panel for %s', async scenario => {
    if (scenario !== 'pull operator') h.permissions = ['stock-prep:read', 'stock-prep:operate']
    routeApi({ board: ok(boardPayload({
      pulledRowCount: scenario === 'first pull' ? 0 : 47,
      pendingDecisionCount: scenario === 'pending decision' ? 1 : 0,
      lastExportAt: null,
    })) })
    const root = await mountBoard()
    expect(root.querySelector<HTMLElement>('[data-testid="stock-prep-project-board-pull"]')!.style.display).not.toBe('none')
  })

  // ---- 线框 C ①: the way BACK. Without it `?projectNo=` is a one-way door. ----------------------

  it('P0-2: 「返回今天要处理」 takes the operator back to the home page', async () => {
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    const back = root.querySelector('[data-testid="stock-prep-project-board-back-home"]') as HTMLButtonElement
    expect(back, 'the workspace must offer a way home').not.toBeNull()
    back.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
  })

  it('P0-2: through the shell, going back DROPS ?projectNo= instead of writing an empty one', async () => {
    routeApi({ directory: { tenantId: 'default' } })
    const root = mount(StockPreparationWorkspace)
    await flush()
    await openProjectInShell(root)
    routerReplace.mockClear()
    ;(root.querySelector('[data-testid="stock-prep-project-board-back-home"]') as HTMLButtonElement).click()
    await flush()
    expect(routerReplace).toHaveBeenCalled()
    const query = (routerReplace.mock.calls[0][0] as { query: Record<string, string> }).query
    expect('projectNo' in query).toBe(false)
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
  })

  // ---- P0-3: 「下一步」条 ------------------------------------------------------------------------

  it('P0-3: shows the 全清 state for a fully-synced, fully-exported fixture — no primary button', async () => {
    const root = await mountBoard()
    const bar = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(bar).not.toBeNull()
    expect(bar.getAttribute('data-next-step')).toBe('clear')
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]')).toBeNull()
  })

  // P1-2 CHANGED WHERE THIS BUTTON GOES, not what it says. §5 流程 1's P1 column is 「主按钮就地展开
  // 面板 2」: the same queue, for the same project, is now composed on THIS page, so the press opens
  // it in place instead of asking the shell for another tab. The count and the sentence are the P0
  // assertions, unchanged.
  it('P0-3/P1-2: names the real count when decisions are pending, and the press opens 面板 2 IN PLACE — no tab switch', async () => {
    routeApi({ board: ok(boardPayload({ pendingDecisionCount: 3, pulledRowCount: 0, activePulledRowCount: 0 })) })
    const navigateStageSpy = vi.fn()
    const root = await mountBoard({ onNavigateStage: navigateStageSpy })
    const bar = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(bar.getAttribute('data-next-step')).toBe('pending')
    const action = root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]') as HTMLButtonElement
    expect(action).not.toBeNull()
    expect(action.textContent).toContain('3')
    expect(
      root.querySelector('[data-testid="stock-prep-confirmation-queue"]'),
      'nothing composed before the press — 面板 2 is collapsed by default',
    ).toBeNull()
    action.click()
    await flush()
    expect(
      root.querySelector('[data-testid="stock-prep-confirmation-queue"]'),
      'one press, and the rows are on this same screen',
    ).not.toBeNull()
    expect(navigateStageSpy, '…and the shell was never asked to move (3 击 0 跳转)').not.toHaveBeenCalled()
  })

  it('P0-3: G5 — a project that has never been pulled still shows a "下一步" bar (never a locked gate)', async () => {
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    const bar = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(bar).not.toBeNull()
    expect(bar.getAttribute('data-next-step')).toBe('pull')
  })

  it('P0-3: the 拉取 button RUNS the sync — it is not a decoration that scrolls to another button', async () => {
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const syncApi = syncApiDouble()
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT', syncApi })
    ;(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]') as HTMLButtonElement).click()
    await flush()
    expect(syncApi.dryRun).toHaveBeenCalled()
  })

  it('P0-3: a caller who may not run the sync gets the SENTENCE and no button (R-11)', async () => {
    h.permissions = ['stock-prep:read']
    routeApi({ board: notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND') })
    const root = await mountBoard({ projectNo: 'NO-SUCH-PROJECT' })
    const bar = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(bar.getAttribute('data-next-step')).toBe('pull')
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]')).toBeNull()
  })

  // ---- P0-6: the workspace title's own posture badge ---------------------------------------------

  it('P0-6: the workspace title carries a posture badge', async () => {
    const root = await mountBoard()
    expect(root.querySelector('[data-testid="stock-prep-project-board-posture"]')).not.toBeNull()
  })

  // ---- P0-9: 缺件卡 (I-4) — top consequence + bottom closure, both already/newly present ---------

  it('P0-9 / I-4: 缺件卡 carries the top consequence sentence AND the bottom closure line, with the count tooltip', async () => {
    const syncApi = syncApiDouble({
      dryRun: vi.fn().mockResolvedValue({
        canApply: true,
        dryRunToken: 'tok_missing',
        counts: { add: 0, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
        evidence: {},
        projectName: PROJECT_NAME,
        missingComponents: {
          distinctCount: 2,
          probeCount: 3,
          truncated: false,
          items: [
            { componentSourceId: 'C-1', parentSourceId: 'P-1', bomId: 'BOM-1', depth: 1, occurrenceCount: 2, parentCount: 1, path: 'Root' },
            { componentSourceId: 'C-2', parentSourceId: 'P-2', bomId: 'BOM-1', depth: 2, occurrenceCount: 1, parentCount: 1, path: 'Root/P-2' },
          ],
        },
      }),
    })
    const root = await mountBoard({ syncApi })
    await runPullPanel(root)

    const box = root.querySelector('[data-testid="stock-prep-project-sync-missing-components"]') as HTMLElement
    expect(box).not.toBeNull()
    // I-4's top sentence: the CONSEQUENCE, before the list (design's own exact wording, unchanged by
    // this pass — this pins it stays there rather than re-derives it).
    expect(box.textContent).toContain('整个项目在补齐前一行都写不进去')
    // I-4's NEW bottom closure line (线框 D ③): no "mark done" button exists, and the card says so.
    expect(box.textContent).toContain('回到上面点「从PLM拉取数据」')
    expect(box.textContent).toContain('不用在这里标记完成')
    // I-20: the summary's own tooltip — what the COUNT means.
    const summary = box.querySelector('summary') as HTMLElement
    expect(summary.title).toContain('去重后的数量')
  })

  // ---- P0-9: I-20 tooltips reachable from this page (the other two are on the composed queue) ----

  it('I-20: 表里有多少行 carries a values-free tooltip explaining what the row count does NOT mean', async () => {
    const root = await mountBoard()
    const dt = root.querySelector('[data-testid="stock-prep-project-board-rows"] dt') as HTMLElement
    expect(dt.title).toContain('不是 BOM 总行数')
  })

  it('I-20: the home page\'s 可以导出 filter carries a tooltip (the board composes the home page when no project is open)', async () => {
    const root = await mountBoard({ projectNo: '' })
    await flush()
    const chip = root.querySelector('[data-testid="stock-prep-operator-home-filter-ready"]') as HTMLElement
    expect(chip).not.toBeNull()
    expect(chip.title).toContain('已经写进多维表')
  })

  // ---- U2 契约: WHO pays for the union scan --------------------------------------------------
  //
  // This one component file is both faces of §2.3 — 今天要处理 when `?projectNo=` is empty and 项目备料页
  // when it is not — and the U2 opt-in
  // (`?includePullTargets=1`) is NOT free: the backend module states in its own
  // header that the scan reads the whole binding sheet, pages by LIMIT/OFFSET, and that 「项目备料页
  // does not opt in — it runs its own NARROWED scan and must not also pay an unnarrowed one … so this
  // whole feature costs that route exactly zero queries」. These three cases are that ruling, expressed
  // as request URLs, because it is invisible in the DOM and a single `if` is all that separates
  // "charged once, on the home page" from "charged on every project an operator opens".

  function directoryRequestUrls(): string[] {
    return h.apiFetch.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.includes('/operator/projects'))
  }

  it('U2: a WORKSPACE mount (a project is open) asks for the plain directory — no union scan is charged to it', async () => {
    await mountBoard({ projectNo: PROJECT_NO })
    const urls = directoryRequestUrls()
    expect(urls.length, 'the board still fills its datalist from one directory read').toBe(1)
    expect(urls[0]).not.toContain('includePullTargets')
    expect(urls[0]).not.toContain('includePendingCounts')
  })

  it('U2: a HOME mount (no project open) is the one read that opts in', async () => {
    await mountBoard({ projectNo: '' })
    const urls = directoryRequestUrls()
    expect(urls.length).toBe(1)
    expect(urls[0]).toContain('includePullTargets=1')
    expect(urls[0]).not.toContain('includePendingCounts')
  })

  it('U2: 返回今天要处理 re-reads WITH the opt-in — the home page never renders off the workspace\'s plain directory', async () => {
    const root = await mountBoard({ projectNo: PROJECT_NO })
    expect(directoryRequestUrls().length).toBe(1)

    ;(root.querySelector('[data-testid="stock-prep-project-board-back-home"]') as HTMLButtonElement).click()
    await flush()

    // The component does not remount when it comes home (the shell drops `?projectNo=` under a live
    // instance), so without an explicit re-read the home page would render off the un-opted-in payload
    // for the rest of the session: every U2 field absent, the three sentences therefore permanently
    // silent, and pull-target-only projects permanently missing from the cards.
    const urls = directoryRequestUrls()
    expect(urls.length, 'coming home issues exactly one more directory read').toBe(2)
    expect(urls[1]).toContain('includePullTargets=1')
    expect(urls[1]).not.toContain('includePendingCounts')
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
  })

  // ---------------------------------------------------------------------------
  // P1-2 (§6.2 P1-2, 线框 C/D) — Panel 2: 就地展开 embedded 队列 + 进度条.
  //
  // WHAT THESE WITNESS. The panel composes #5445's confirmation queue IN PLACE via its own `embedded`
  // prop (StockPreparationConfirmationQueueView.vue) — nothing here re-implements the queue, and
  // stockPreparationConfirmationQueue.spec.ts's own P1-2 block already covers that prop's contract in
  // isolation (what it hides, and why each hide is a lie or a drift it prevents). What can ONLY be
  // witnessed from this side is: WHEN the panel appears at all, that it starts collapsed and still
  // says what it is, that expanding it never asks the shell to switch tabs, that the progress bar
  // reads the SAME response the composed queue fetched, that confirming the last row IN PLACE brings
  // the whole screen with it (§4.2 rule 4, on a path that never leaves the page), and that 「回到上面
  // 再同步一次」 goes up AND runs the sync rather than pointing at a button and hoping.
  // ---------------------------------------------------------------------------

  function decisionsListPayload(byStatus: Record<string, number>): Record<string, unknown> {
    const total = Object.values(byStatus).reduce((sum, n) => sum + n, 0)
    return { rowCount: total, byStatus, byResolutionAction: {}, parkedCount: 0, rows: [] }
  }

  /** Bare LIST route only. NOT `path.includes('/confirm')` — `'/confirmation-decisions'` itself
   *  contains that substring ("confirmation" starts with "confirm"), which would match the list call
   *  too; anchoring on the `/` before the differing suffix is what keeps it out. */
  function isDecisionsListUrl(path: string): boolean {
    return /\/confirmation-decisions(\?|$)/.test(path)
  }

  interface ConfirmPanelState {
    /** What the BOARD read answers — the number the title, the status card and 「下一步」 all read. */
    boardPending: number
    /** What the composed QUEUE's own LIST answers — the number the progress bar reads. */
    byStatus: Record<string, number>
    /** Directory switches, for the empty states 面板 2 can legitimately reach. */
    ledgerReady?: boolean
    directoryPending?: number
  }

  /** Mutable BY DESIGN: the whole point of the closed-loop test below is that these two numbers
   *  disagree for a moment — the operator has just confirmed the last row — and the page must notice. */
  function routeApiWithConfirmPanel(state: ConfirmPanelState): void {
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('/target?') || path.endsWith('/target')) return notFound('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
      if (path.includes('/operator/projects')) {
        const directory = directoryPayload() as Record<string, unknown>
        if (state.ledgerReady === false) directory.ledgerReady = false
        if (typeof state.directoryPending === 'number') {
          const projects = directory.projects as Record<string, unknown>[]
          projects[0].pendingDecisionCount = state.directoryPending
          directory.pendingProjectCount = state.directoryPending > 0 ? 1 : 0
        }
        return ok(directory)
      }
      if (isDecisionsListUrl(path)) return ok(decisionsListPayload(state.byStatus))
      if (path.includes('/handoff')) return new Response('', { status: 404 })
      if (path.includes('/board')) return ok(boardPayload({ pendingDecisionCount: state.boardPending }))
      return ok({})
    })
  }

  function toggleConfirmPanel(root: HTMLElement): void {
    ;(root.querySelector('[data-testid="stock-prep-project-board-confirm-toggle"]') as HTMLButtonElement).click()
  }

  it('P1-2 (§2.4 P-2c): 面板 2 appears when something is waiting, and is absent when nothing is', async () => {
    routeApi({ board: ok(boardPayload({ pendingDecisionCount: 0 })) })
    const clear = await mountBoard()
    expect(
      clear.querySelector('[data-testid="stock-prep-project-board-confirm-panel"]'),
      'the entry condition is pendingDecisionCount > 0 — a project with nothing waiting gets no empty box',
    ).toBeNull()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    routeApi({ board: ok(boardPayload({ pendingDecisionCount: 2 })) })
    const waiting = await mountBoard()
    expect(waiting.querySelector('[data-testid="stock-prep-project-board-confirm-panel"]')).not.toBeNull()
  })

  it('P1-2: Panel 2 starts COLLAPSED but not silent — 线框 C standing sentence included, and no request is gained', async () => {
    routeApi({ board: ok(boardPayload({ pendingDecisionCount: 2 })) })
    const root = await mountBoard()
    const panel = root.querySelector('[data-testid="stock-prep-project-board-confirm-panel"]') as HTMLElement
    expect(panel).not.toBeNull()
    expect(panel.textContent).toContain('(2)')
    // I-3: the collapsed panel explains itself AND names the step the design says is missed most often.
    const note = root.querySelector('[data-testid="stock-prep-project-board-confirm-note"]') as HTMLElement
    expect(note, '线框 C draws this sentence in BOTH states').not.toBeNull()
    expect(note.textContent).toContain('回到上面点「从PLM拉取数据」')
    expect(
      root.querySelector('[data-testid="stock-prep-confirmation-queue"]'),
      'nothing composed until the operator asks',
    ).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-confirm-toggle"]')?.textContent).toContain('展开')
    // No request went to the confirmation-decisions LIST route — only board/handoff/directory, exactly
    // like every OTHER fixture in this file that never touches this toggle.
    const listCalls = h.apiFetch.mock.calls.map((call) => String(call[0])).filter((url) => isDecisionsListUrl(url))
    expect(listCalls).toEqual([])
  })

  it('P1-2: expanding composes the queue IN PLACE (embedded — its own input/title stay hidden), never a tab switch', async () => {
    routeApiWithConfirmPanel({ boardPending: 2, byStatus: { confirmed: 1, pending: 1 } })
    const navigateStageSpy = vi.fn()
    const root = await mountBoard({ onNavigateStage: navigateStageSpy })

    toggleConfirmPanel(root)
    await flush()

    const embedded = root.querySelector('[data-testid="stock-prep-confirmation-queue"]')
    expect(embedded, 'expanding mounts the composed queue in place, on THIS SAME screen').not.toBeNull()
    expect(embedded!.querySelector('[data-testid="stock-prep-confirmation-project-input"]'), 'embedded hides its own project-no input').toBeNull()
    expect(embedded!.querySelector('[data-testid="stock-prep-confirmation-scope"]'), 'embedded hides its own scope/title paragraph').toBeNull()
    expect(navigateStageSpy, 'expanding never asks the shell to switch tabs').not.toHaveBeenCalled()
    // The board's own tab (data-active on the shell) is out of scope for a standalone board mount —
    // the absence of any `navigate-stage` call above is the direct proof no tab switch was requested.
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]'), 'and the workspace status card is still on screen underneath').not.toBeNull()
  })

  it('P1-2 (线框 D ①): 进度条 reads the SAME response the composed queue fetched, and lives INSIDE the expanded panel', async () => {
    routeApiWithConfirmPanel({ boardPending: 1, byStatus: { confirmed: 1, pending: 1 } })
    const root = await mountBoard()

    toggleConfirmPanel(root)
    await flush()

    const progress = root.querySelector('[data-testid="stock-prep-project-board-confirm-progress"]') as HTMLElement
    expect(progress, 'Panel 2 itself asks once on mount — the operator did not have to press 刷新列表').not.toBeNull()
    expect(progress.textContent).toContain('已处理 1 / 共 2')
    const fill = progress.querySelector('.sp-board__confirm-progress-fill') as HTMLElement
    expect(fill.style.width).toBe('50%')
    // §4.4 keeps 🟢 for 可以导出 / 已就绪 — a half-done bar must not wear it.
    expect(fill.className).not.toContain('sp-board__confirm-progress-fill--done')

    // Collapse again: the bar goes with the rows it describes. Left outside the expanded region it
    // kept showing the last ratio it saw — including, after a project switch, the PREVIOUS project's.
    toggleConfirmPanel(root)
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-project-board-confirm-progress"]')).toBeNull()
  })

  it('P1-2 (§4.2 rule 4): confirming the last row IN PLACE re-reads the board — one screen, one number, and rule 4 finally fires', async () => {
    const state: ConfirmPanelState = { boardPending: 2, byStatus: { confirmed: 0, pending: 2 } }
    routeApiWithConfirmPanel(state)
    const root = await mountBoard()

    toggleConfirmPanel(root)
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-project-board-confirm-panel"]')?.textContent).toContain('(2)')

    // The operator confirms both rows inside the panel. What the SERVER holds afterwards:
    state.byStatus = { confirmed: 2, pending: 0 }
    state.boardPending = 0
    // …and the panel re-reads its own list — the same `loadQueue` a successful confirm runs.
    ;(root.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()

    // ALL FOUR PLACES AGREE. Before this, the three that read `board.pendingDecisionCount` kept saying
    // 2 while the progress bar directly under them said 「已处理 2 / 共 2」.
    const panel = root.querySelector('[data-testid="stock-prep-project-board-confirm-panel"]') as HTMLElement
    expect(panel, 'still on screen: it was expanded, so it does not vanish under the operator').not.toBeNull()
    expect(panel.textContent, 'the panel own (N) is gone').not.toContain('(2)')
    expect(
      root.querySelector('[data-testid="stock-prep-project-board-pending"]'),
      'and so is the status card sentence about things waiting',
    ).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-confirm-progress"]')?.textContent).toContain('已处理 2 / 共 2')
    // §4.2 rule 4 — what follows the last decision. The design calls this the step lost most often, and
    // on the in-place path it could never fire at all before this. The sync it offers asks
    // before writing kept rows (confirmationOutcomeCopy.ts).
    const bar = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(bar.getAttribute('data-next-step')).toBe('resync')
    expect(bar.textContent).toContain('全部选「几条都留着」的,再同步一次,看过要写几行并确认后就会写入')
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]')?.textContent).toContain('再同步一次')
  })

  /** The sheet state answers until `hold`; from then on every read stays open. */
  function holdableSheet() {
    const sheet = { status: 'active', sheetId: SHEET_ID, viewId: VIEW_ID, lastPullOutcome: 'applied', lastPullCode: null, may: { create: false, archive: false, restore: false } }
    const control = { hold: false }
    const get = vi.fn(() => control.hold ? new Promise(() => {}) : Promise.resolve(sheet))
    return { control, get, api: { get, create: vi.fn(), list: vi.fn().mockResolvedValue({ count: 0, limit: 200, items: [] }) } }
  }

  it('a refresh shows the new counts and the new sheet state together, never one beside the old other', async () => {
    const state: ConfirmPanelState = { boardPending: 2, byStatus: { confirmed: 0, pending: 2 } }
    routeApiWithConfirmPanel(state)
    const sheet = { status: 'active', sheetId: SHEET_ID, viewId: VIEW_ID, lastPullOutcome: 'applied', lastPullCode: null as string | null, may: { create: false, archive: false, restore: false } }
    let answer: (() => void) | null = null
    let hold = false
    const get = vi.fn(() => new Promise((resolve) => {
      if (hold) answer = () => resolve({ ...sheet })
      else resolve({ ...sheet })
    }))
    const root = await mountBoard({ projectTargetApi: { get, create: vi.fn(), list: vi.fn().mockResolvedValue({ count: 0, limit: 200, items: [] }) } })
    const word = () => root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent?.trim()
    const before = word()
    expect(before).toContain('2')
    toggleConfirmPanel(root)
    await flush()

    // A colleague decided both rows, and that write broke off. The counts answer before the sheet state.
    hold = true
    state.byStatus = { confirmed: 2, pending: 0 }
    state.boardPending = 0
    ;(root.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
    expect(answer, 'the sheet state is asked for again').not.toBeNull()
    expect(word(), 'neither 可以导出 nor an unknown state meanwhile').toBe(before)
    Object.assign(sheet, { lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' })
    answer!()
    await flush()
    expect(word()).toBe('上次没有写完')
  })

  it('keeps the note edited during a pull after the first board read failed', async () => {
    const read = vi.fn().mockReturnValueOnce(notFound('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND'))
      .mockImplementation(() => ok(boardPayload()))
    routeApi({ board: read })
    const getProjectFields = vi.fn().mockResolvedValue({
      registrationVersion: 'a'.repeat(64), status: 'active', may: { update: true },
      fields: { responsibleLabel: null, note: 'original', plannedFinishOn: null },
    })
    const root = await mountBoard({
      projectTargetApi: { get: vi.fn().mockResolvedValue(todoTarget), getProjectFields },
      syncApi: syncApiDouble(),
    })
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).toBeNull()
    await runPullPanel(root)
    const note = () => root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-fields-note"]')!
    note().value = 'draft'
    note().dispatchEvent(new Event('input'))
    await nextTick()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-target-prompt-confirm"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]')).not.toBeNull()
    expect(note().value).toBe('draft')
    expect(getProjectFields).toHaveBeenCalledOnce()
    expect(root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-fields-save"]')?.disabled).toBe(false)
  })

  it.each(['same', 'replacement'])('keeps a project draft through failed background reads, then verifies the %s registration', async registration => {
    const panel = { boardPending: 2, byStatus: { confirmed: 0, pending: 2 } }
    routeApiWithConfirmPanel(panel)
    const get = vi.fn().mockResolvedValueOnce(todoTarget).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(todoTarget)
    const original = {
      registrationVersion: 'a'.repeat(64), status: 'active', may: { update: true },
      fields: { responsibleLabel: null, note: 'first', plannedFinishOn: null },
    }
    const latest = { ...original, fields: { ...original.fields, note: 'second', plannedFinishOn: '2026-12-20' } }
    const getProjectFields = vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce(latest)
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
        ...latest, registrationVersion: registration === 'same' ? original.registrationVersion : 'b'.repeat(64),
        fields: { ...latest.fields, note: 'third' },
      })
    const updateProjectFields = vi.fn().mockRejectedValueOnce(new StockPreparationProjectTargetCallError(
      409, 'project-fields', { code: 'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT' },
    )).mockResolvedValue({ ...latest, fields: { ...latest.fields, note: 'draft' } })
    const root = await mountBoard({ projectTargetApi: { get, getProjectFields, updateProjectFields } })
    const input = (name: string) => root.querySelector<HTMLInputElement>(`[data-testid="stock-prep-project-fields-${name}"]`)!
    const button = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-project-fields-${name}"]`)!
    toggleConfirmPanel(root)
    await flush()
    input('note').value = 'draft'
    input('note').dispatchEvent(new Event('input'))
    input('planned-finish').value = '2026-12-31'
    input('planned-finish').dispatchEvent(new Event('input'))
    await nextTick()
    button('save').click()
    await flush()
    button('use-latest-plannedFinishOn').click()
    await nextTick()
    expect(input('planned-finish').value).toBe('2026-12-20')

    Object.assign(panel, { boardPending: 1, byStatus: { confirmed: 1, pending: 1 } })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-confirmation-queue-refresh"]')!.click()
    await flush()
    expect(get).toHaveBeenCalledTimes(2)
    expect(input('note').value).toBe('draft')
    expect(input('planned-finish').value).toBe('2026-12-20')
    expect(button('use-latest-plannedFinishOn')).toBeNull()
    button('keep-draft-note').click()
    await nextTick()
    expect(button('save').disabled).toBe(true)
    button('verify').click()
    await flush()
    expect(getProjectFields).toHaveBeenCalledTimes(3)
    expect(input('note').value).toBe('draft')
    expect(button('save').disabled).toBe(true)
    button('verify').click()
    await flush()
    expect(input('note').value).toBe('draft')
    expect(button('save').disabled).toBe(registration === 'replacement')
    button('save').click()
    await flush()
    if (registration === 'replacement') {
      expect(updateProjectFields).toHaveBeenCalledTimes(1)
      expect(root.querySelector('[data-testid="stock-prep-project-fields-result"]')?.textContent).toContain('重新建立')
    } else {
      expect(updateProjectFields).toHaveBeenLastCalledWith(PROJECT_NO, { note: 'draft' }, latest)
    }
  })

  it('a handoff read that began before the handoff does not put the old step back', async () => {
    const state: ConfirmPanelState = { boardPending: 2, byStatus: { confirmed: 0, pending: 2 } }
    routeApiWithConfirmPanel(state)
    const base = h.apiFetch.getMockImplementation()!
    const steps = ['prep_entry', 'process', 'planning'].map((key, order) => ({ key, order, handlerCount: 1 }))
    const before = () => ok({
      configured: true, projectNo: PROJECT_NO, steps, stepCount: 3, stepIndex: 1, currentStepKey: 'process',
      expectedTargetId: 'syn-registration',
      terminal: false, completed: false, isCurrentHandler: true, notifiedStepIndex: 0,
      notificationsConfigured: true, resendableStepKey: null, lostStepKeys: [],
    })
    let finishAdvance!: () => void
    // The embedded queue reads its turn first, then its changed count starts the board refresh.
    let stage: 'before' | 'pressed' | 'after' = 'before'
    let panelRead = true
    const earlierReads: Array<() => void> = []
    h.apiFetch.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (path.includes('/handoff/advance')) {
        return new Promise<Response>(resolve => { finishAdvance = () => resolve(ok({
          projectNo: PROJECT_NO, fromStepKey: 'process', currentStepKey: 'planning', stepIndex: 2, stepCount: 3,
          changed: true, terminal: true, notified: true, notifyOutcome: 'sent', resumed: false,
        })) })
      }
      if (path.includes('/handoff')) {
        if (stage === 'before') return before()
        if (stage === 'pressed' && panelRead) { panelRead = false; return before() }
        if (stage === 'pressed') return new Promise<Response>(resolve => { earlierReads.push(() => resolve(before())) })
        return new Promise<Response>(() => {})
      }
      return base(path, ...rest)
    })
    const root = await mountBoard()
    toggleConfirmPanel(root)
    await flush()
    const notify = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-notify-next"]')!
    const turn = () => root.querySelector('[data-testid="stock-prep-project-board-turn"]')?.textContent
    expect(notify().disabled).toBe(false)
    stage = 'pressed'
    notify().click()
    await flush()
    // A colleague confirmed one row, so the panel's re-read makes the page read its board again.
    Object.assign(state, { boardPending: 1, byStatus: { confirmed: 1, pending: 1 } })
    const boards = () => h.apiFetch.mock.calls.filter(([path]) => String(path).includes('/board')).length
    const boardsBefore = boards()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
    expect(boards()).toBe(boardsBefore)
    expect(earlierReads.length, 'the refresh reads the handoff while the press is still out').toBeGreaterThan(0)

    stage = 'after'
    finishAdvance()
    await flush()
    expect(turn()).toContain('计划')
    earlierReads.forEach(answer => answer())
    await flush()
    expect(boards()).toBeGreaterThan(boardsBefore)
    expect(turn(), 'the earlier answer is dropped').toContain('计划')
    expect(notify().disabled).toBe(true)
  })

  it('leaving during a refresh does not lock the buttons of the next project', async () => {
    const state: ConfirmPanelState = { boardPending: 2, byStatus: { confirmed: 0, pending: 2 } }
    routeApiWithConfirmPanel(state)
    const { control, api } = holdableSheet()
    const root = await mountBoard({ projectTargetApi: api })
    toggleConfirmPanel(root)
    await flush()
    const switchProject = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-open"]')!
    control.hold = true
    Object.assign(state, { boardPending: 0, byStatus: { confirmed: 2, pending: 0 } })
    ;(root.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
    expect(switchProject().disabled, 'the refresh waits for the sheet state').toBe(true)
    ;(root.querySelector('[data-testid="stock-prep-project-board-back-home"]') as HTMLButtonElement).click()
    await flush()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-operator-home-card-open"]')!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-project-board-title"]')).not.toBeNull()
    expect(switchProject().disabled).toBe(false)
  })

  it('after a pull the earlier sheet state proves nothing, so the page waits for the new one', async () => {
    const { control, api } = holdableSheet()
    const root = await mountBoard({
      projectTargetApi: api,
      syncApi: syncApiDouble({
        dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {}, evidence: {} }),
      }),
      largeBomApi: largeBomApiDouble({ onApplied: () => { control.hold = true } }),
      largeBomPollWait: async () => {},
    })
    const word = () => root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent?.trim()
    expect(word()).toBe('可以导出')
    await runPullPanel(root)
    // The project has its own sheet, so the panel asks before it pulls again.
    ;(root.querySelector('[data-testid="stock-prep-project-sync-target-prompt-confirm"]') as HTMLButtonElement).click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe('done')
    expect(word()).toBe('看不到进度')
  })

  it('P1-2 (线框 D ④): 回到上面再同步一次 scrolls up AND runs the sync — it never navigates away', async () => {
    const state: ConfirmPanelState = { boardPending: 2, byStatus: { confirmed: 2, pending: 0 } }
    routeApiWithConfirmPanel(state)
    const navigateStageSpy = vi.fn()
    const syncApi = syncApiDouble()
    const root = await mountBoard({ onNavigateStage: navigateStageSpy, syncApi })

    state.boardPending = 0
    toggleConfirmPanel(root)
    await flush()

    const syncSection = root.querySelector('[data-testid="stock-prep-project-sync"]') as HTMLElement
    const scrollSpy = vi.fn()
    // jsdom implements no scrollIntoView at all — stub it on the element the handler actually targets.
    syncSection.scrollIntoView = scrollSpy
    const runButton = root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement
    const focusSpy = vi.spyOn(runButton, 'focus')

    const resync = root.querySelector('[data-testid="stock-prep-confirmation-empty-resync"]') as HTMLButtonElement
    expect(resync, 'nothing_pending (2 confirmed, 0 pending) renders the closed-loop button').not.toBeNull()
    expect(resync.textContent, 'the wireframe label, which promises the journey as well as the sync').toContain('回到上面再同步一次')
    resync.click()
    await flush()

    expect(scrollSpy, 'scrolled to the SAME sync panel 「下一步」 already reaches for').toHaveBeenCalled()
    expect(focusSpy, 'and focused its run button').toHaveBeenCalled()
    // THE LABEL IS NOT A DECORATION. A button that said 再同步一次 and only scrolled would put two
    // near-identically worded buttons on one screen with the upper one doing the work.
    expect(syncApi.dryRun, 'and the sync it names actually ran').toHaveBeenCalled()
    expect(navigateStageSpy, 'never asked the shell to switch tabs — the panel already IS 上面').not.toHaveBeenCalled()
  })

  it('shows the decisions just queued by a held pull even while the board still reports zero', async () => {
    routeApiWithConfirmPanel({ boardPending: 0, byStatus: { confirmed: 0, pending: 2 } })
    const syncApi = syncApiDouble({
      dryRun: vi.fn().mockResolvedValue({ status: 'manual_confirm_required', canApply: true, counts: { manual_confirm: 2 } }),
      reconcile: vi.fn().mockResolvedValue({ counts: { pending: 2 } }),
    })
    const root = await mountBoard({ syncApi })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-run"]')!.click()
    await vi.waitFor(() => expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.textContent).toContain('有 2 件'))
  })

  it.each([[1, 'resync'], [0, 'clear']])('P1-2 (§4.2 rule 4): after a held run with %s row(s) waiting there, a count that drops to zero reads as %s', async (waiting, step) => {
    const state: ConfirmPanelState = { boardPending: 2, byStatus: { confirmed: 0, pending: 2 } }
    routeApiWithConfirmPanel(state)
    const syncApi = syncApiDouble({
      dryRun: vi.fn().mockResolvedValue({ status: 'manual_confirm_required', canApply: true, dryRunToken: 'tok', counts: { manual_confirm: 1 } }),
      // The run's own reconcile closed the old rows; what is held now is of a kind that page does not take, or one row waits.
      reconcile: vi.fn().mockResolvedValue({ counts: { pending: waiting, confirmed: 0 }, evidence: { outOfScopeManualConfirm: waiting ? {} : { lineage_mismatch: 1 } } }),
    })
    const root = await mountBoard({ syncApi })
    state.boardPending = 0 // what the board reads after the run
    ;(root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement).click()
    await vi.waitFor(() => expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('held'))
    await flush()
    const bar = root.querySelector('[data-testid="stock-prep-project-board-next-step"]') as HTMLElement
    expect(bar.getAttribute('data-next-step')).toBe(step)
  })

  it('P1-2 (R-11): 面板 2 carries no control whose click goes nowhere, and no second way to change project', async () => {
    // The account that would see the most: platform-admin capabilities on top of the operator tier.
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'integration:admin']
    routeApiWithConfirmPanel({ boardPending: 2, byStatus: { confirmed: 0, pending: 2 }, directoryPending: 4 })
    const root = await mountBoard()
    toggleConfirmPanel(root)
    await flush()

    const panel = root.querySelector('[data-testid="stock-prep-project-board-confirm-panel"]') as HTMLElement
    // The two `admin-action` emitters: this host is not the shell, so nothing would answer them here.
    expect(panel.querySelector('[data-testid="stock-prep-confirmation-ensure"]')).toBeNull()
    expect(panel.querySelector('[data-testid="stock-prep-confirmation-reconcile"]')).toBeNull()
    expect(panel.querySelector('[data-testid="stock-prep-confirmation-reconcile-note"]')).toBeNull()
    // The cross-project worklist: one click would point 面板 2 at another project while the title, the
    // status card, 导出 and 通知下一步 above it all stayed on this one.
    expect(panel.querySelector('[data-testid="stock-prep-operator-project-worklist"]')).toBeNull()
    expect(panel.querySelector('[data-testid="stock-prep-operator-project-pick"]')).toBeNull()
    // G4: the status filter would let a filtered `byStatus` redraw the progress bar above it.
    expect(panel.querySelector('[data-testid="stock-prep-confirmation-status-filter"]')).toBeNull()
    // G1: exactly ONE 导出 on the screen, the host's own.
    expect(root.querySelectorAll('[data-testid="stock-prep-confirmation-export"]').length).toBe(0)
    expect(root.querySelectorAll('[data-testid="stock-prep-project-board-export"]').length).toBe(1)
  })

  it('P1-2: the host forwards navigate-stage from the 去「部署」 button in 面板 2', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin']
    routeApiWithConfirmPanel({ boardPending: 2, byStatus: {}, ledgerReady: false })
    const navigateStageSpy = vi.fn()
    const root = await mountBoard({ onNavigateStage: navigateStageSpy })
    toggleConfirmPanel(root)
    await flush()

    const empty = root.querySelector('[data-testid="stock-prep-confirmation-empty"]') as HTMLElement
    expect(empty?.getAttribute('data-empty-state')).toBe('ledger_missing')
    const goInstall = root.querySelector('[data-testid="stock-prep-confirmation-empty-go-install"]') as HTMLButtonElement
    expect(goInstall, 'the P0-7 dead-end fix is still on screen in the composed view').not.toBeNull()
    goInstall.click()
    await flush()
    // NOT a dead button: unlike the two admin-action emitters (absent above), this one rides the
    // `navigate-stage` this host already emits to the shell, and it is re-emitted verbatim.
    // P1-1 renamed the destination — 「部署」 is a rail item of its own now and the install page
    // no longer renders the wizard — so the stage name that reaches the shell moved with it. The
    // forwarding this case exists to pin (host re-emits the child's event unchanged) is unaffected.
    expect(navigateStageSpy).toHaveBeenCalledWith('getting-started')
  })
})

// ---- 批次标识 BI-3 (R-65; design §11, §5.5): the board's pull-batch line and meaning copy ----------------------
//
//   BOARD-PB-OFF    C6 — with the switch off the server sends no `pullBatch` key: no element, no 批次 words (and the
//                   design's older `{ enabled: false }` shape reads the same).
//   BOARD-PB-STATES one mount per §4.1 row: `data-pull-batch-state` and the zh line.
//   BOARD-PB-RULE   the meaning copy follows the CAPTURED rule, exactly once; none for not_installed / unknown.
// Synthetic only: labels 第2批（2026-11-08）, no real project, sheet or field id.

describe('项目备料页 — 批次标识 lines (BI-3)', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    h.roles = []
    routeApi()
    resetStockPreparationOperatorHomeDirectoryThrottle()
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

  async function mountWith(pullBatch: unknown): Promise<HTMLElement> {
    routeApi({ board: () => ok(boardPayload(pullBatch === undefined ? {} : { pullBatch })) })
    app = createApp(StockPreparationProjectBoardView, { scope: SCOPE, projectNo: PROJECT_NO })
    app.mount(container!)
    await flush()
    return container!
  }

  function unmount(): void {
    if (app) app.unmount()
    app = null
    container!.innerHTML = ''
  }

  function stanza(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { enabled: true, ready: true, latest: { label: '第2批（2026-11-08）', batchNo: 2 }, batchCount: 2, paused: null, firstPullBatchRule: 'material', ...overrides }
  }

  const PB_SELECTOR = '[data-testid^="stock-prep-project-board-pull-batch"]'

  it('BOARD-PB-OFF: no pullBatch key (switch off) or { enabled: false } renders nothing and no 批次 words', async () => {
    let root = await mountWith(undefined)
    expect(root.querySelector('[data-testid="stock-prep-project-board-status"]'), 'the board rendered').not.toBeNull()
    const offText = root.textContent ?? ''
    expect(root.querySelectorAll(PB_SELECTOR).length).toBe(0)
    expect(offText).not.toContain('首次批次')
    expect(offText).not.toContain('批次标识')
    expect(offText).not.toContain('拉取批次')
    unmount()
    root = await mountWith({ enabled: false })
    expect(root.querySelectorAll(PB_SELECTOR).length).toBe(0)
    expect(root.textContent ?? '', 'the older disabled shape: the same page').toBe(offText)
    unmount()
    root = await mountWith('true')
    expect(root.querySelectorAll(PB_SELECTOR).length, 'a non-object reads as absent').toBe(0)
  })

  it('BOARD-PB-STATES: each §4.1 state renders its own line, a status line with no control', async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [stanza(), 'ready', '最近拉取批次：第2批（2026-11-08） · 共 2 批'],
      [stanza({ latest: null, batchCount: 0 }), 'ready', '批次标识已启用，还没有拉取批次；下一次有新增物料的拉取会记为一个新批次。'],
      [{ enabled: true, ready: false, latest: null, batchCount: null, paused: 'not_installed' }, 'not_installed', '批次标识：未启用'],
      [stanza({ ready: false, latest: null, batchCount: 0, paused: 'installing' }), 'installing', '批次标识安装中，暂停拉取'],
      [stanza({ ready: false, paused: 'history_gap', gapRows: 3 }), 'gap', '批次标识暂停：有 3 行未登记批次，请联系管理员补登记'],
      [stanza({ ready: false, paused: 'history_pending' }), 'pending', '批次标识尚未就绪：历史批次还没有登记完成'],
      [{ enabled: true, ready: false, latest: null, batchCount: null, paused: 'columns_partial' }, 'partial', '批次标识异常：批次列不完整'],
      [{ enabled: true, ready: false, latest: null, batchCount: null, paused: 'ledger_unreadable' }, 'unknown', '批次标识状态暂时读不到'],
      [{ enabled: true, ready: false, latest: null, batchCount: null, paused: 'columns_unproven' }, 'unknown', '批次标识状态暂时读不到'],
    ]
    for (const [pullBatch, state, zh] of cases) {
      const root = await mountWith(pullBatch)
      const line = root.querySelectorAll('[data-testid="stock-prep-project-board-pull-batch"]')
      expect(line.length, state).toBe(1)
      expect(line[0].getAttribute('data-pull-batch-state')).toBe(state)
      expect(line[0].getAttribute('role')).toBe('status')
      expect(line[0].textContent ?? '').toContain(zh)
      expect(line[0].querySelector('button, a'), 'no install control anywhere (P-7)').toBeNull()
      unmount()
    }
  })

  it('BOARD-PB-RULE: the meaning copy follows the captured rule exactly once; none where the columns are not there', async () => {
    let root = await mountWith(stanza({ firstPullBatchRule: 'material' }))
    let meaning = root.querySelectorAll('[data-testid="stock-prep-project-board-pull-batch-meaning"]')
    expect(meaning.length).toBe(1)
    expect(meaning[0].textContent).toContain('首次批次：这个物料在本项目第几批拉取时第一次出现；不表示这一行已经备过料。')
    expect(meaning[0].textContent).toContain('本次拉取：这一行是在第几批拉取时建立的。')
    expect(meaning[0].textContent).not.toContain('今天的「有效」状态')
    expect((root.textContent ?? '').split('本次拉取：').length - 1, 'once on the page').toBe(1)
    unmount()

    root = await mountWith(stanza({ firstPullBatchRule: 'predecessor_suffix' }))
    meaning = root.querySelectorAll('[data-testid="stock-prep-project-board-pull-batch-meaning"]')
    expect(meaning.length).toBe(1)
    expect(meaning[0].textContent).toContain('首次批次：这一位置的需求在本项目第几批拉取时第一次出现；不表示这一行已经备过料。')
    expect(meaning[0].textContent).toContain('今天的「有效」状态')
    expect(meaning[0].textContent, 'a rule-F sheet never reads rule-A copy').not.toContain('这个物料在本项目')
    unmount()

    // Absent rule (an older server, or no S-1): only the rule-independent sentence — never the 按物料 one.
    root = await mountWith(stanza({ firstPullBatchRule: undefined }))
    meaning = root.querySelectorAll('[data-testid="stock-prep-project-board-pull-batch-meaning"]')
    expect(meaning.length).toBe(1)
    expect(meaning[0].getAttribute('data-pull-batch-rule')).toBe('none')
    expect(meaning[0].textContent?.trim()).toBe('本次拉取：这一行是在第几批拉取时建立的。')
    unmount()

    for (const pullBatch of [
      { enabled: true, ready: false, latest: null, batchCount: null, paused: 'not_installed' },
      { enabled: true, ready: false, latest: null, batchCount: null, paused: 'ledger_unreadable' },
      { enabled: true, ready: false, latest: null, batchCount: null, paused: 'columns_partial' },
    ]) {
      root = await mountWith(pullBatch)
      expect(root.querySelector('[data-testid="stock-prep-project-board-pull-batch"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-project-board-pull-batch-meaning"]'), String(pullBatch.paused)).toBeNull()
      unmount()
    }
  })

  it('BOARD-PB-EN: the en side renders the same state in English, the label verbatim', async () => {
    h.locale = 'en'
    const root = await mountWith(stanza({ latest: { label: 'Batch 2 (2026-11-08)', batchNo: 2 } }))
    const line = root.querySelector('[data-testid="stock-prep-project-board-pull-batch"]')
    expect(line?.textContent).toContain('Latest pull batch: Batch 2 (2026-11-08) · 2 in all')
    expect(root.querySelector('[data-testid="stock-prep-project-board-pull-batch-meaning"]')?.textContent).toContain('本次拉取 (this pull): the pull batch that created this row.')
  })
})

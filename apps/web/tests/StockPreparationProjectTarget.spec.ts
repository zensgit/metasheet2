import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, createVNode, nextTick, ref, type App as VueApp, type Component } from 'vue'

// 一个项目一张备料表 — S2 (ADR adr-stock-prep-project-sheets-20261008 §4 / §5 / §7; register R-36).
//
//   PT-CLIENT  the three S1 routes: paths, verbs, an EMPTY create body with no query, strict clamps,
//              and the switch-off 404 recognised as "disabled" (never as a failure).
//   PT-FLOW    runStockPreparationProjectPull, decision by decision — and THE ORDER RULE (Q4): the
//              sheet is CREATED before the preview (dry run) on the absent path; declining anywhere
//              writes nothing and never undoes a create (no 「撤销新建」).
//   PT-HOOK    runStockPreparationProjectSync's optional confirmWrite: declined → no apply,
//              WRITE_NOT_CONFIRMED, verdict not_written; absent hook → the run is unchanged.
//   PT-CODES   every project-sheet refusal code has its own two-line sentence; the dry-run classifier
//              sorts them BY CODE; the copy never says 「覆盖」 or 「撤销新建」.
//   PT-PANEL   the pull panel's DOM: PLM check → create → preview prompt → write; the re-pull
//              prompt carries the bounded row count; archived / refused / declined each say who acts
//              next; with the switch off the panel runs exactly as before (no prompt, no create).
//   PT-BOARD   项目备料页's sheet-state line (absent / active / archived), 「直接打开」 with the
//              project's OWN handle, 「请联系拉取人员」 for a caller without the pull right.
//   PT-HOME    今天要处理: the 「每个项目一张备料表」 line and per-card row counts from the registry;
//              Q8 「平台登记」 wording with the switch off.
//   PT-QUERY   the list's 来源 filter: the `mvp` source reads 「平台登记」, never 「归档过」 (Q8).
//   PT-ALIGN   the three new manifest controls render for EXACTLY the actors the SERVER grants (the
//              plugin module, imported live), on the surfaces they live on; the client rows for them
//              are byte-equal to the plugin's (the web matrix suite defers to this block).
//   PT-WORKSPACE 项目接入 follows `project-target-changed`: after a project-sheet run 「打开备料多维表」
//              opens the project's own sheet; with the switch off the shell handle stands.
//   Fix round 1 also pins: an unreadable state STOPS the run (no silent old flow) with 重试; the
//   repair affordance 「修复项目表（重装客户包）」 → replay POST → run again; TARGET_SCHEMA_INCOMPLETE
//   reads in project-sheet words only on a project sheet.
//
// Synthetic, obviously-fake project numbers only.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] as string[],
  roles: [] as string[],
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), email: '', roles: h.roles, permissions: h.permissions }),
    hasAdminAccess: () => h.roles.includes('admin'),
    hasPermission: (permission: string) => h.permissions.includes(permission),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

vi.mock('vue-router', () => ({
  routerKey: Symbol('router'),
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

import StockPreparationProjectSyncPanel from '../src/components/integration/stockPreparation/StockPreparationProjectSyncPanel.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { readVerifiedDispatchPendingTarget } from '../src/services/integration/stockPreparation/dispatchPendingTarget'
import StockPreparationProjectBoardView from '../src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue'
import StockPreparationOperatorHome from '../src/components/integration/stockPreparation/StockPreparationOperatorHome.vue'
import StockPreparationProjectWorkspaceView from '../src/components/integration/stockPreparation/StockPreparationProjectWorkspaceView.vue'
import {
  STOCK_PREP_PROJECT_TARGET_ERROR_CODES,
  STOCK_PREP_PROJECT_TARGET_PULL_OUTCOMES,
  StockPreparationProjectTargetCallError,
  clampStockPrepProjectTargetState,
  createStockPreparationProjectTargetApi,
  isStockPrepProjectSheetsDisabled,
  repairStockPreparationProjectSheet,
  runStockPreparationProjectPull,
  stockPrepProjectSheetRepairAffordance,
  type StockPrepProjectTargetConfirmRequest,
  type StockPrepProjectTargetList,
  type StockPrepProjectTargetState,
  type StockPreparationProjectTargetApi,
} from '../src/services/integration/stockPreparation/projectTarget'
import {
  classifyPlanReadFailureReason,
  runStockPreparationProjectSync,
  StockPreparationProjectSyncCallError,
  STOCK_PREP_PROJECT_SHEET_PLAN_REFUSAL_REASONS,
  STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS,
  type StockPreparationProjectSyncApi,
  type StockPreparationProjectSyncReport,
} from '../src/services/integration/stockPreparation/projectSync'
import {
  STOCK_PREP_ERROR_GENERIC,
  STOCK_PREP_ERROR_PLAIN,
  STOCK_PREP_PROJECT_TARGET_PLAIN,
  STOCK_PREP_SOURCE_MVP_LABEL,
  STOCK_PREP_SYNC_REASON_PLAIN,
  STOCK_PREP_SYNC_VERDICT_PLAIN,
  stockPrepProjectTargetRowCountText,
} from '../src/services/integration/stockPreparation/plainLanguage'
import {
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  grantedStockPrepCapabilities,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'

// The SERVER's own manifest and decision, imported live (the F-01 posture): PT-ALIGN measures the
// rendered controls against THIS, never against the client mirror it is checking. Same form as
// stockPrepPermissionMatrix.spec.ts F-01.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const backendAccess = require('../../../plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs')

const SCOPE = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
const PROJECT = 'PRJ-SYN-S2-01'
const SHEET = 'sheet_syn_project_s2'
const FILL_VIEW = 'view_syn_fill_s2'
const TODO_VIEW = 'view_syn_todo_s2'

const PULLER = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
const FLOOR = ['stock-prep:read', 'stock-prep:operate']

function ok(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status })
}

function refused(status: number, code: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'synthetic refusal' } }), { status })
}

function targetState(overrides: Partial<StockPrepProjectTargetState> = {}): StockPrepProjectTargetState {
  return {
    status: 'active',
    sheetId: SHEET,
    viewId: FILL_VIEW,
    todoViewId: TODO_VIEW,
    rowCount: 12,
    activeRowCount: 10,
    rowCountBounded: false,
    lastPulledAt: null,
    lastPullOutcome: null,
    archivedAt: null,
    may: { create: false, archive: true, restore: false },
    ...overrides,
  }
}

const ABSENT = (mayCreate = true): StockPrepProjectTargetState => targetState({
  status: 'absent', sheetId: null, viewId: null, todoViewId: null, rowCount: null, activeRowCount: null, rowCountBounded: null,
  may: { create: mayCreate, archive: false, restore: false },
})

function disabledError(): StockPreparationProjectTargetCallError {
  return new StockPreparationProjectTargetCallError(404, 'GET …/target', { code: 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED' })
}

/** A target client double that logs into `log`. `get` answers the queued states in order. */
function targetDouble(log: string[], states: Array<StockPrepProjectTargetState | Error>, options: { create?: () => Promise<unknown> } = {}): StockPreparationProjectTargetApi {
  let reads = 0
  return {
    get: vi.fn(async () => {
      log.push('target.get')
      const answer = states[Math.min(reads, states.length - 1)]
      reads += 1
      if (answer instanceof Error) throw answer
      return answer
    }),
    create: vi.fn(async () => {
      log.push('target.create')
      if (options.create) return options.create() as never
      return { status: 'active', created: true, sheetId: SHEET, viewId: FILL_VIEW, todoViewId: TODO_VIEW }
    }),
    list: vi.fn(async () => {
      log.push('target.list')
      return { count: 0, limit: 200, items: [] }
    }),
  } as StockPreparationProjectTargetApi
}

function syncDouble(log: string[], overrides: Partial<StockPreparationProjectSyncApi> = {}): StockPreparationProjectSyncApi {
  return {
    dryRun: vi.fn(async () => {
      log.push('dryRun')
      return { status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 5, update: 1, skip: 3, inactive: 0, manual_confirm: 0 } }
    }),
    reconcile: vi.fn(async () => { log.push('reconcile'); return { counts: { pending: 0 } } }),
    apply: vi.fn(async () => {
      log.push('apply')
      return { status: 'succeeded', apply: { counts: { created: 5, updated: 1, inactive: 0, skipped: 3, held: 0, failed: 0 } } }
    }),
    archive: vi.fn(async () => { log.push('archive'); return { status: 'created', persisted: true, created: { batch: 1, lines: 6, run: 1 } } }),
    ...overrides,
  } as StockPreparationProjectSyncApi
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) {
    await new Promise((done) => { setTimeout(done, 0) })
    await nextTick()
  }
}

let app: VueApp | null = null
let container: HTMLDivElement | null = null

function mount(component: Component, props: Record<string, unknown>): HTMLDivElement {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(component, props)
  app.mount(container)
  return container
}

function unmountAll(): void {
  if (app) app.unmount()
  if (container) container.remove()
  app = null
  container = null
}

function testid(root: HTMLElement, id: string): HTMLElement | null {
  return root.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
}

async function typeAndRun(root: HTMLElement, projectNo = PROJECT): Promise<void> {
  const input = testid(root, 'stock-prep-project-sync-project-no') as HTMLInputElement
  input.value = projectNo
  input.dispatchEvent(new Event('input'))
  await nextTick()
  ;(testid(root, 'stock-prep-project-sync-run') as HTMLButtonElement).click()
  await flush()
}

async function press(root: HTMLElement, id: string): Promise<void> {
  const button = testid(root, id) as HTMLButtonElement | null
  expect(button, `${id} must render`).not.toBeNull()
  button!.click()
  await flush()
}

beforeEach(() => {
  h.locale = 'zh-CN'
  h.permissions = [...PULLER]
  h.roles = []
  h.apiFetch.mockReset()
  resetStockPreparationOperatorHomeDirectoryThrottle()
})

afterEach(() => {
  unmountAll()
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// PT-CLIENT
// ---------------------------------------------------------------------------

describe('opening the registered project preparation table from the project list', () => {
  const target = { ...targetState({ rowCount: 0, activeRowCount: 0, todoViewId: null }), projectNo: PROJECT }
  const fill = { id: FILL_VIEW, sheetId: SHEET, type: 'grid', config: { stockPreparation: { fillView: { logicalId: 'prep-fill' } } } }
  const context = { sheet: { id: SHEET }, capabilities: { canRead: true }, views: [fill], viewPermissions: { [FILL_VIEW]: { canAccess: true } } }
  const read = (binding: string | null, current = () => true) =>
    createStockPreparationProjectTargetApi(SCOPE).readVerifiedSheet!(PROJECT, binding, current)

  it('requires both an active registration and export permission for a project Yida entry', async () => {
    const enter = createStockPreparationProjectTargetApi(SCOPE).readVerifiedYidaSheet!
    h.apiFetch.mockResolvedValueOnce(ok({ ...target, status: 'archived' }))
    expect(await enter(PROJECT, SHEET, () => true)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    for (const canExport of [false, true]) {
      h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(ok({ ...context, capabilities: { canRead: true, canExport } }))
      expect(await enter(PROJECT, SHEET, () => true)).toEqual(canExport ? { sheetId: SHEET, viewId: FILL_VIEW } : null)
    }
  })

  it.each([['active', SHEET], ['archived', SHEET], ['active', null]] as const)(
    'opens the exact accessible %s grid with binding %s, zero rows and no to-do view', async (status, binding) => {
      h.apiFetch.mockResolvedValueOnce(ok({ ...target, status })).mockResolvedValueOnce(ok(context))
      expect(await read(binding)).toEqual({ sheetId: SHEET, viewId: FILL_VIEW })
      expect(h.apiFetch.mock.calls.map(([path, init]) => [path, init.method ?? 'GET', init.cache, init.body])).toEqual([
        [`/api/integration/stock-preparation/projects/${PROJECT}/target?tenantId=tenant-syn&workspaceId=workspace-syn`, 'GET', 'no-store', undefined],
        [`/api/multitable/context?sheetId=${SHEET}&viewId=${FILL_VIEW}`, 'GET', 'no-store', undefined],
      ])
    },
  )

  it.each([
    { projectNo: 'OTHER' }, { sheetId: 'other' }, { sheetId: null },
    { viewId: null }, { viewId: '..' }, { viewId: SHEET }, { todoViewId: FILL_VIEW },
  ])('stops before the context request for a mismatched registry entry %j', async patch => {
    h.apiFetch.mockResolvedValueOnce(ok({ ...target, ...patch }))
    expect(await read(SHEET)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the project has no sheet', ok({ ...target, status: 'absent' }), { none: 'absent' }],
    ['this site uses no project sheets', refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'), { none: 'disabled' }],
    ['the address is unknown', refused(404, 'NOT_FOUND'), null],
    ['the server is busy', refused(503, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'), null],
  ] as const)('says from the one read why there is no sheet to open: %s', async (_label, answer, result) => {
    h.apiFetch.mockResolvedValueOnce(answer)
    expect(await read(SHEET)).toEqual(result)
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    let current = true
    h.apiFetch.mockImplementationOnce(async () => { current = false; return answer })
    expect(await read(SHEET, () => current), 'the operator has moved on').toBeNull()
  })

  it.each([
    { sheet: { id: 'other' } }, { capabilities: { canRead: false } }, { viewPermissions: {} },
    { viewPermissions: { [FILL_VIEW]: { canAccess: 'true' } } }, { views: [] }, { views: [fill, fill] },
    { views: [{ ...fill, sheetId: 'other' }] }, { views: [{ ...fill, type: 'form' }] },
    { views: [{ ...fill, config: {} }] },
    { views: [{ ...fill, config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } } }] },
  ])('does not navigate using an unreadable or substituted grid %j', async patch => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(ok({ ...context, ...patch }))
    expect(await read(null)).toBeNull()
  })

  it.each([1, 2])('abandons the result when the user switches projects during private read %i', async step => {
    let current = true
    let started!: () => void
    let finished!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { finished = resolve })
    if (step === 2) h.apiFetch.mockResolvedValueOnce(ok(target))
    h.apiFetch.mockImplementationOnce(async () => {
      started()
      await pending
      return ok(step === 1 ? target : context)
    })
    const opened = read(null, () => current)
    await reading
    current = false
    finished()
    expect(await opened).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(step)
  })

  it('drops an in-flight fill view after the operator switches accounts', async () => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockImplementationOnce(async () => {
      notifyAuthPrincipalChange()
      return ok(context)
    })
    expect(await read(SHEET)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('refuses invalid locators before reading and handles missing, denied or unavailable targets', async () => {
    const api = createStockPreparationProjectTargetApi(SCOPE)
    expect(await api.readVerifiedSheet!('..', null, () => true)).toBeNull()
    expect(await read('')).toBeNull()
    expect(await read(null, () => false)).toBeNull()
    expect(h.apiFetch).not.toHaveBeenCalled()
    h.apiFetch.mockResolvedValueOnce(refused(404, 'NOT_FOUND')).mockResolvedValueOnce(ok(target))
      .mockResolvedValueOnce(refused(403, 'FORBIDDEN')).mockRejectedValueOnce(new Error('offline'))
    expect(await read(null)).toBeNull()
    expect(await read(SHEET)).toBeNull()
    expect(await read(null)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(4)
  })
})

describe('PT-YIDA — read what the project page needs to configure Yida targets', () => {
  const OTHER_VIEW = 'view_syn_other_yida'
  const DENIED_VIEW = 'view_syn_denied_yida'
  const target = { ...targetState(), projectNo: PROJECT }
  const fill = {
    id: FILL_VIEW, sheetId: SHEET, name: 'Synthetic fill', type: 'grid', hiddenFieldIds: ['fld_hidden_in_view'],
    config: { stockPreparation: { fillView: { logicalId: 'prep-fill' } } },
  }
  const other = { id: OTHER_VIEW, sheetId: SHEET, name: 'Synthetic other', type: 'grid' }
  const denied = { id: DENIED_VIEW, sheetId: SHEET, name: 'Synthetic denied', type: 'grid' }
  const field = (id: string, property?: Record<string, unknown>) => ({ id, name: `Synthetic ${id}`, type: 'string', ...(property ? { property } : {}) })
  const shown = field('fld_shown')
  const fields = [shown, field('fld_property_hidden', { hidden: true }), field('fld_hidden_in_view')]
  const context = {
    sheet: { id: SHEET }, capabilities: { canRead: true, canExport: true }, views: [fill, other, denied, { ...denied, id: 'view_syn_no_entry' }],
    viewPermissions: { [FILL_VIEW]: { canAccess: true }, [OTHER_VIEW]: { canAccess: true }, [DENIED_VIEW]: { canAccess: false } },
    fieldPermissions: { fld_shown: { visible: true, readOnly: true }, fld_hidden_in_view: { visible: false } },
  }
  const targetPath = `/api/integration/stock-preparation/projects/${PROJECT}/target?tenantId=tenant-syn&workspaceId=workspace-syn`
  const contextPath = `/api/multitable/context?sheetId=${SHEET}&viewId=${FILL_VIEW}`
  const fieldsPath = `/api/multitable/fields?sheetId=${SHEET}`
  const paths = () => h.apiFetch.mock.calls.map(([path]) => path)
  const read = (binding: string | null = SHEET, current = () => true, scope = { ...SCOPE }) =>
    createStockPreparationProjectTargetApi(scope).readYidaConfiguration!(PROJECT, binding, current)
  const answers = (...responses: Response[]) => { for (const response of responses) h.apiFetch.mockResolvedValueOnce(response) }

  afterEach(() => { localStorage.removeItem('auth_token') })

  // What the fill view hides may still be needed by a form. The settings list says which columns the account may use.
  it.each([SHEET, null])('returns every column and only accessible views from three private reads (binding %s)', async binding => {
    answers(ok(target), ok(context), ok({ fields }))
    expect(await read(binding)).toEqual({ status: 'ready', sheetId: SHEET, viewId: FILL_VIEW, fields, views: [fill, other] })
    // GET /multitable/views may insert a default view, so the exact list of requests is the contract.
    expect(h.apiFetch.mock.calls.map(([path, init]) => [path, init.method ?? 'GET', init.cache, init.body])).toEqual(
      [targetPath, contextPath, fieldsPath].map(path => [path, 'GET', 'no-store', undefined]))
  })

  it.each([
    ['absent', ok({ ...target, status: 'absent', sheetId: null, viewId: null }), 'absent'],
    ['archived', ok({ ...target, status: 'archived' }), 'archived'],
    ['project sheets off', refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'), 'sheets-disabled'],
    ['another 404', refused(404, 'NOT_FOUND'), 'unavailable'],
    ['the switch code on another status', refused(503, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'), 'unavailable'],
    ['signed out', refused(401, 'UNAUTHORIZED'), 'unreadable'],
    ['refused', refused(403, 'FORBIDDEN'), 'unreadable'],
    ['another sheet', ok({ ...target, sheetId: 'sheet_syn_other' }), 'changed'],
    ['another project', ok({ ...target, projectNo: 'PRJ-SYN-OTHER' }), 'unavailable'],
    ['no sheet handle', ok({ ...target, sheetId: null }), 'unavailable'],
    ['no fill view', ok({ ...target, viewId: null }), 'unavailable'],
    ['the sheet id as its view', ok({ ...target, viewId: SHEET }), 'unavailable'],
    ['the to-do view as its fill view', ok({ ...target, viewId: TODO_VIEW }), 'unavailable'],
  ] as const)('stops at the registry: %s', async (_label, answer, status) => {
    answers(answer)
    expect(await read()).toEqual({ status })
    expect(paths()).toEqual([targetPath])
  })

  const pilot = { reason: 'stock_prep_pilot' }
  it.each([
    ['cannot read', { capabilities: { canRead: false, canExport: true } }, 'unreadable'],
    ['cannot open the fill view', { viewPermissions: { ...context.viewPermissions, [FILL_VIEW]: { canAccess: false } } }, 'unreadable'],
    ['no entry for the fill view', { viewPermissions: {} }, 'unreadable'],
    ['cannot read a pilot sheet', { capabilities: { canRead: false, canExport: false, gridExportClosure: pilot } }, 'unreadable'],
    ['no export permission', { capabilities: { canRead: true, canExport: false } }, 'no-export'],
    ['export not stated', { capabilities: { canRead: true } }, 'no-export'],
    ['a marker that is not one', { capabilities: { canRead: true, canExport: false, gridExportClosure: true } }, 'no-export'],
    ['closed for the pilot', { capabilities: { canRead: true, canExport: false, gridExportClosure: pilot } }, 'export-closed'],
    ['another sheet', { sheet: { id: 'sheet_syn_other' } }, 'unavailable'],
    ['a refusal about another sheet', { sheet: { id: 'sheet_syn_other' }, capabilities: { canRead: false } }, 'unavailable'],
    ['no capabilities', { capabilities: undefined }, 'unavailable'],
    ['no view permissions', { viewPermissions: undefined }, 'unavailable'],
    ['no views', { views: undefined }, 'unavailable'],
    ['fill view missing', { views: [other] }, 'unavailable'],
    ['fill view missing everywhere', { views: [other], viewPermissions: { [OTHER_VIEW]: { canAccess: true } } }, 'unavailable'],
    ['fill view twice', { views: [fill, fill] }, 'unavailable'],
    ['fill view without its marker', { views: [{ ...fill, config: {} }] }, 'unavailable'],
    ['an accessible view of another sheet', { views: [fill, { ...other, sheetId: 'sheet_syn_other' }] }, 'unavailable'],
    ['an accessible view without a name', { views: [fill, { ...other, name: undefined }] }, 'unavailable'],
    ['an accessible view without a type', { views: [fill, { ...other, type: undefined }] }, 'unavailable'],
    ['a view with a broken hidden list', { views: [fill, { ...other, hiddenFieldIds: 'fld_shown' }] }, 'unavailable'],
  ] as const)('stops at the host context: %s', async (_label, patch, status) => {
    answers(ok(target), ok({ ...context, ...patch }))
    expect(await read()).toEqual({ status })
    expect(paths()).toEqual([targetPath, contextPath])
  })

  it.each([
    [401, 'unreadable'], [403, 'unreadable'], [404, 'unavailable'], [503, 'unavailable'],
  ] as const)('names a refusal %i of the context or the fields as %s', async (code, status) => {
    answers(ok(target), refused(code, 'SYNTHETIC_REFUSAL'))
    expect(await read()).toEqual({ status })
    expect(paths()).toEqual([targetPath, contextPath])
    answers(ok(target), ok(context), refused(code, 'SYNTHETIC_REFUSAL'))
    expect(await read()).toEqual({ status })
  })

  it.each([{}, { fields: null }, { fields: [null] }, { fields: [{ name: 'Synthetic', type: 'string' }] },
    { fields: [{ id: 'fld_shown', type: 'string' }] }, { fields: [{ id: 'fld_shown', name: 'Synthetic' }] },
  ])('does not offer a partial field list for %j', async data => {
    answers(ok(target), ok(context), ok(data))
    expect(await read()).toEqual({ status: 'unavailable' })
  })

  it.each([1, 2, 3])('reports a network failure at read %i as unavailable', async step => {
    answers(...[ok(target), ok(context)].slice(0, step - 1))
    h.apiFetch.mockRejectedValueOnce(new TypeError('synthetic offline'))
    expect(await read()).toEqual({ status: 'unavailable' })
    expect(h.apiFetch).toHaveBeenCalledTimes(step)
  })

  describe.each([1, 2, 3])('when read %i outlives its owner', step => {
    it.each(['selection', 'account', 'browser scope', 'tenant', 'workspace'])('drops the answer after a change of %s', async reason => {
      const scope = { ...SCOPE }
      let current = true
      const late = ok([target, context, { fields }][step - 1])
      const body = vi.spyOn(late, 'json')
      answers(...[ok(target), ok(context)].slice(0, step - 1))
      h.apiFetch.mockImplementationOnce(async () => {
        if (reason === 'selection') current = false
        if (reason === 'account') localStorage.setItem('auth_token', 'synthetic-other-session')
        if (reason === 'browser scope') localStorage.setItem('tenantId', 'tenant-other')
        if (reason === 'tenant') scope.tenantId = 'tenant-other'
        if (reason === 'workspace') scope.workspaceId = 'workspace-other'
        return late
      })
      try {
        expect(await read(SHEET, () => current, scope)).toEqual({ status: 'changed' })
      } finally { localStorage.removeItem('tenantId') }
      expect(body, 'a late answer is not even opened').not.toHaveBeenCalled()
      expect(h.apiFetch).toHaveBeenCalledTimes(step)
    })

    it('does not blame permissions for a refusal that arrives late', async () => {
      let current = true
      answers(...[ok(target), ok(context)].slice(0, step - 1))
      h.apiFetch.mockImplementationOnce(async () => { current = false; return refused(403, 'FORBIDDEN') })
      expect(await read(SHEET, () => current)).toEqual({ status: 'changed' })
      expect(h.apiFetch).toHaveBeenCalledTimes(step)
    })

    it('returns nothing private if the session is replaced without a visible difference', async () => {
      answers(...[ok(target), ok(context)].slice(0, step - 1))
      h.apiFetch.mockImplementationOnce(async () => { notifyAuthPrincipalChange(); return ok([target, context, { fields }][step - 1]) })
      expect(await read()).toEqual({ status: 'unavailable' })
      expect(h.apiFetch).toHaveBeenCalledTimes(step)
    })
  })

  it('sends nothing for a stale owner or an unusable locator', async () => {
    expect(await read(SHEET, () => false)).toEqual({ status: 'changed' })
    expect(await read('')).toEqual({ status: 'unavailable' })
    expect(await read('..')).toEqual({ status: 'unavailable' })
    expect(await createStockPreparationProjectTargetApi(SCOPE).readYidaConfiguration!('..', SHEET, () => true)).toEqual({ status: 'unavailable' })
    expect(h.apiFetch).not.toHaveBeenCalled()
  })
})

describe('PT-TODO — verify the registered project’s pending view for an operator', () => {
  const target = { ...targetState({ may: { create: false, archive: false, restore: false } }), projectNo: PROJECT }
  const todo = { id: TODO_VIEW, sheetId: SHEET, type: 'grid', config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } } }
  const context = {
    sheet: { id: SHEET }, capabilities: { canRead: true }, views: [{ id: FILL_VIEW }, todo],
    viewPermissions: { [TODO_VIEW]: { canAccess: true } },
  }
  const read = (current = () => true) => createStockPreparationProjectTargetApi(SCOPE).readVerifiedTodo!(PROJECT, SHEET, current)

  const binding = { projectNo: PROJECT, sheetId: SHEET, registrationId: 'syn-registration' }
  const registration = { projectNo: PROJECT, sheetId: SHEET, status: 'active', targetId: binding.registrationId }

  it('checks dispatch target, private host view and final registration in order', async () => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(ok(context))
    const rules = { read: vi.fn().mockResolvedValue(registration) }
    expect(await readVerifiedDispatchPendingTarget(SCOPE, binding, rules, () => true)).toEqual({ sheetId: SHEET, viewId: TODO_VIEW })
    expect(h.apiFetch.mock.calls.map(([path, init]) => [path, init.method ?? 'GET', init.cache, init.body])).toEqual([
      [`/api/integration/stock-preparation/projects/${PROJECT}/target?tenantId=tenant-syn&workspaceId=workspace-syn`, 'GET', 'no-store', undefined],
      [`/api/multitable/context?sheetId=${SHEET}&viewId=${TODO_VIEW}`, 'GET', 'no-store', undefined],
    ])
    expect(rules.read).toHaveBeenCalledWith(PROJECT)
    expect(rules.read.mock.invocationCallOrder[0]).toBeGreaterThan(h.apiFetch.mock.invocationCallOrder[1])
  })

  it.each([401, 403])('propagates host refusal %i for a dispatch without reading rules', async status => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(refused(status, 'FORBIDDEN'))
    const rules = { read: vi.fn().mockResolvedValue(registration) }
    await expect(readVerifiedDispatchPendingTarget(SCOPE, binding, rules, () => true)).rejects.toMatchObject({ status })
    expect(rules.read).not.toHaveBeenCalled()
  })

  it.each(['missing', 'hidden', 'principal', 'scope', 'selection'])('stops a dispatch before registration on %s context', async reason => {
    const scope = { ...SCOPE }
    let current = true
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockImplementationOnce(async () => {
      if (reason === 'principal') notifyAuthPrincipalChange()
      if (reason === 'scope') scope.workspaceId = 'another-workspace'
      if (reason === 'selection') current = false
      if (reason === 'missing') return refused(404, 'NOT_FOUND')
      return ok(reason === 'hidden' ? { ...context, viewPermissions: {} } : context)
    })
    const rules = { read: vi.fn().mockResolvedValue(registration) }
    expect(await readVerifiedDispatchPendingTarget(scope, binding, rules, () => current)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
    expect(rules.read).not.toHaveBeenCalled()
  })

  it('discards a dispatch if the bound registration changes during its final read', async () => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(ok(context))
    const bound = { ...binding }
    const rules = { read: vi.fn().mockImplementation(async () => {
      bound.registrationId = 'new-registration'
      return registration
    }) }
    expect(await readVerifiedDispatchPendingTarget(SCOPE, bound, rules, () => true)).toBeNull()
  })

  it('uses only private target and context GETs and returns just the two verified handles', async () => {
    h.permissions = [...FLOOR]
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(ok(context))
    expect(await read()).toEqual({ sheetId: SHEET, viewId: TODO_VIEW })
    expect(h.apiFetch.mock.calls.map(([path, init]) => [path, init.method ?? 'GET', init.cache, init.body])).toEqual([
      [`/api/integration/stock-preparation/projects/${PROJECT}/target?tenantId=tenant-syn&workspaceId=workspace-syn`, 'GET', 'no-store', undefined],
      [`/api/multitable/context?sheetId=${SHEET}&viewId=${TODO_VIEW}`, 'GET', 'no-store', undefined],
    ])
  })

  it.each([
    { projectNo: undefined }, { projectNo: 'OTHER' }, { status: 'archived' }, { sheetId: 'other' },
    { viewId: null }, { todoViewId: null }, { todoViewId: FILL_VIEW }, { todoViewId: SHEET },
    { todoViewId: '..' }, { todoViewId: 'with/slash' }, { todoViewId: ' ' }, { may: null },
  ])('stops before context on an unbound target %j', async patch => {
    h.apiFetch.mockResolvedValueOnce(ok({ ...target, ...patch }))
    expect(await read()).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    { sheet: { id: 'elsewhere' } }, { capabilities: { canRead: false } }, { viewPermissions: {} },
    { viewPermissions: { [TODO_VIEW]: { canAccess: 'true' } } }, { views: [] }, { views: [todo, { id: TODO_VIEW }] },
    { views: [{ ...todo, sheetId: 'elsewhere' }] }, { views: [{ ...todo, type: 'kanban' }] },
    { views: [{ ...todo, config: null }] },
    { views: [{ ...todo, config: { stockPreparation: { todoView: { logicalId: 'prep-fill' } } } }] },
  ])('refuses a hidden, ambiguous or substituted view %j', async patch => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(ok({ ...context, ...patch }))
    expect(await read()).toBeNull()
  })

  it('refuses invalid input and stale ownership before sending any request', async () => {
    const api = createStockPreparationProjectTargetApi(SCOPE)
    expect(await api.readVerifiedTodo!('..', SHEET, () => true)).toBeNull()
    expect(await api.readVerifiedTodo!(PROJECT, '', () => true)).toBeNull()
    expect(await read(() => false)).toBeNull()
    expect(h.apiFetch).not.toHaveBeenCalled()
  })

  it.each([1, 2])('abandons a stale body while parsing private read %i', async step => {
    let live = true
    let calls = 0
    h.apiFetch.mockImplementation(async () => {
      const data = ++calls === 1 ? target : context
      const response = ok(data)
      response.json = async () => {
        if (calls === step) live = false
        return { ok: true, data }
      }
      return response
    })
    expect(await read(() => live)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(step)
  })

  it('drops an in-flight context on principal change even if the caller still reports current', async () => {
    h.apiFetch.mockResolvedValueOnce(ok(target)).mockImplementationOnce(async () => {
      notifyAuthPrincipalChange()
      return ok(context)
    })
    expect(await read()).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('stops when a project client outlives its original tenant', async () => {
    const scope = { ...SCOPE }
    const api = createStockPreparationProjectTargetApi(scope)
    h.apiFetch.mockImplementationOnce(async () => {
      scope.tenantId = 'another-tenant'
      return ok(target)
    })
    expect(await api.readVerifiedTodo!(PROJECT, SHEET, () => true)).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
  })

  it('does not fall back to the default view or another permission tier on refusal or transport failure', async () => {
    h.apiFetch.mockResolvedValueOnce(refused(403, 'FORBIDDEN'))
      .mockResolvedValueOnce(ok(target)).mockResolvedValueOnce(refused(403, 'FORBIDDEN'))
      .mockResolvedValueOnce(ok(target)).mockRejectedValueOnce(new Error('offline'))
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(await read()).toBeNull()
    expect(h.apiFetch).toHaveBeenCalledTimes(5)
  })
})

describe('PT-CLIENT — the three project-sheet routes', () => {
  it('get / create / list: scoped PLM check and independent empty-body repair', async () => {
    h.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.includes('/project-targets')) return ok({ count: 1, limit: 200, items: [{ projectNo: PROJECT, status: 'active', sheetId: SHEET, rowCount: 3, activeRowCount: 3, countsBounded: false }] })
      if (init?.method === 'POST') return ok({ projectNo: PROJECT, status: 'active', created: true, sheetId: SHEET, objectId: 'x', viewId: FILL_VIEW, todoViewId: TODO_VIEW }, 201)
      return ok({ projectNo: PROJECT, ...targetState() })
    })
    const api = createStockPreparationProjectTargetApi(SCOPE)
    const state = await api.get(PROJECT)
    expect(state.status).toBe('active')
    expect(state.rowCount).toBe(12)
    const created = await api.create(PROJECT)
    expect(created.created).toBe(true)
    const list = await api.list()
    expect(list.items.map((item) => item.projectNo)).toEqual([PROJECT])
    const calls = h.apiFetch.mock.calls.map(([path, init]) => [String(path), (init as RequestInit | undefined)?.method ?? 'GET', (init as RequestInit | undefined)?.body ?? null])
    expect(calls[0]).toEqual([`/api/integration/stock-preparation/projects/${PROJECT}/target?tenantId=tenant-syn&workspaceId=workspace-syn`, 'GET', null])
    expect(calls[1]).toEqual([`/api/integration/stock-preparation/projects/${PROJECT}/target`, 'POST', '{}'])
    expect(calls[2]).toEqual(['/api/integration/stock-preparation/project-targets?tenantId=tenant-syn&workspaceId=workspace-syn', 'GET', null])
    await api.create(PROJECT, 'pull')
    expect(h.apiFetch).toHaveBeenLastCalledWith(
      calls[0][0], expect.objectContaining({ method: 'POST', body: JSON.stringify({ purpose: 'pull' }) }),
    )
  })

  it('the switch-off 404 is recognised as DISABLED; a 2xx that is not a state is malformed, never a state', async () => {
    h.apiFetch.mockImplementation(async () => refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'))
    const api = createStockPreparationProjectTargetApi(SCOPE)
    const error = await api.get(PROJECT).catch((caught) => caught)
    expect(isStockPrepProjectSheetsDisabled(error)).toBe(true)
    h.apiFetch.mockImplementation(async () => ok({}))
    const malformed = await api.get(PROJECT).catch((caught) => caught)
    expect(malformed).toBeInstanceOf(StockPreparationProjectTargetCallError)
    expect((malformed as StockPreparationProjectTargetCallError).malformed).toBe(true)
    expect(isStockPrepProjectSheetsDisabled(malformed)).toBe(false)
    expect(clampStockPrepProjectTargetState({ status: 'deleted', may: { create: true, archive: true, restore: true } })).toBeNull()
    expect(clampStockPrepProjectTargetState({ status: 'active', may: { create: 'yes', archive: true, restore: true } })).toBeNull()
  })

  it('checks the project echo before accepting a private project target', async () => {
    h.apiFetch.mockResolvedValueOnce(ok({ ...targetState(), projectNo: 'other-project' }))
      .mockResolvedValueOnce(ok(targetState()))
      .mockResolvedValueOnce(ok({ ...targetState(), projectNo: PROJECT }))
    const api = createStockPreparationProjectTargetApi(SCOPE)

    await expect(api.get(PROJECT, () => true)).rejects.toMatchObject({ malformed: true })
    await expect(api.get(PROJECT, () => true)).rejects.toMatchObject({ malformed: true })
    await expect(api.get(PROJECT, () => true)).resolves.toMatchObject({ sheetId: SHEET, todoViewId: TODO_VIEW })
    expect(h.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('G1 field defect (R67): the last-pull outcome clamp admits `failed` (an apply whose target refused rows) and still drops an unknown word', () => {
    expect([...STOCK_PREP_PROJECT_TARGET_PULL_OUTCOMES]).toEqual(['applied', 'previewed', 'refused', 'failed'])
    const state = (lastPullOutcome: unknown) => clampStockPrepProjectTargetState({
      status: 'active', sheetId: 'sheet_g1', lastPulledAt: '2026-10-14T00:00:00.000Z', lastPullOutcome,
      may: { create: false, archive: true, restore: false },
    })
    expect(state('failed')?.lastPullOutcome).toBe('failed')
    expect(state('applied')?.lastPullOutcome).toBe('applied')
    expect(state('succeeded')?.lastPullOutcome).toBeNull()
    expect(state('FAILED')?.lastPullOutcome).toBeNull()
    const code = (lastPullCode: unknown) => clampStockPrepProjectTargetState({
      status: 'active', sheetId: 'sheet_g1', lastPullOutcome: 'failed', lastPullCode, may: { create: false, archive: true, restore: false },
    })?.lastPullCode
    expect(code('STOCK_PREP_LARGE_WRITE_UNFINISHED')).toBe('STOCK_PREP_LARGE_WRITE_UNFINISHED')
    expect(code('some free text')).toBeNull()
    expect(code(undefined)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// PT-FLOW
// ---------------------------------------------------------------------------

describe('PT-FLOW — runStockPreparationProjectPull', () => {
  function deps(log: string[], states: Array<StockPrepProjectTargetState | Error>, answers: Record<string, boolean> = {}, canPull = true, createImpl?: () => Promise<unknown>) {
    const asked: StockPrepProjectTargetConfirmRequest[] = []
    const sync = syncDouble(log)
    return {
      asked,
      sync,
      deps: {
        targetApi: targetDouble(log, states, { create: createImpl }),
        canPull,
        confirm: async (request: StockPrepProjectTargetConfirmRequest) => {
          asked.push(request)
          log.push(`confirm:${request.kind}`)
          return answers[request.kind] !== false
        },
        runSync: (hooks: Parameters<typeof runStockPreparationProjectSync>[3]) => runStockPreparationProjectSync(sync, PROJECT, undefined, hooks),
      },
    }
  }

  it('ABSENT: check PLM during creation, then preview before any write', async () => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT(), targetState({ rowCount: 6, activeRowCount: 6 })])
    const outcome = await runStockPreparationProjectPull(d, PROJECT)
    expect(outcome.kind).toBe('synced')
    expect(log).toEqual(['target.get', 'target.create', 'dryRun', 'confirm:write', 'apply', 'archive', 'target.get'])
    expect(d.targetApi.create).toHaveBeenCalledWith(PROJECT, 'pull')
    expect(log.indexOf('target.create')).toBeLessThan(log.indexOf('dryRun'))
    if (outcome.kind === 'synced') {
      expect(outcome.mode).toBe('created')
      expect(outcome.createdSheet).toBe(true)
      expect(outcome.report.verdict).toBe('imported')
      expect(outcome.after?.rowCount).toBe(6)
    }
  })

  it.each([
    [404, 'STOCK_PREPARATION_PLM_PROJECT_NOT_FOUND'],
    [422, 'STOCK_PREPARATION_PLM_PROJECT_EMPTY'],
    [422, 'STOCK_PREPARATION_PLM_PROJECT_INCOMPLETE'],
    [503, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_FAILED'],
    [503, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW'],
    [403, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_DENIED'],
    [400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID'],
  ] as const)('source check stops before planning, no fallback to blank creation (%s)', async (status, code) => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT()], {}, true, async () => {
      throw new StockPreparationProjectTargetCallError(status, 'POST', { code })
    })
    const result = await runStockPreparationProjectPull({
      ...d, onCheckingSource: () => log.push('checking'), onSourceChecked: () => log.push('checked'),
    }, PROJECT)
    expect(result).toEqual({ kind: 'create_refused', status, code })
    expect(log).toEqual(['target.get', 'checking', 'target.create', 'checked'])
    expect(d.targetApi.create).toHaveBeenCalledWith(PROJECT, 'pull')
  })

  it('does not initiate a source read after losing the active session', async () => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT()])
    await runStockPreparationProjectPull({ ...d, isCurrent: () => false }, PROJECT)
    expect(log).toEqual(['target.get'])
  })

  it('ABSENT, the preview declined: the sheet stays (no undo), nothing written, verdict not_written', async () => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT(), targetState({ rowCount: 0, activeRowCount: 0 })], { write: false })
    const outcome = await runStockPreparationProjectPull(d, PROJECT)
    expect(log).toEqual(['target.get', 'target.create', 'dryRun', 'confirm:write', 'target.get'])
    expect(outcome.kind).toBe('synced')
    if (outcome.kind === 'synced') {
      expect(outcome.report.verdict).toBe('not_written')
      expect(outcome.report.steps.find((step) => step.id === 'apply')?.reason).toBe('WRITE_NOT_CONFIRMED')
      expect(outcome.after?.status).toBe('active')
    }
  })

  it('ABSENT without the pull right, or without may.create: 「请联系拉取人员」, no question asked', async () => {
    for (const [canPull, mayCreate] of [[false, true], [true, false]] as const) {
      const log: string[] = []
      const { deps: d } = deps(log, [ABSENT(mayCreate)], {}, canPull)
      expect(await runStockPreparationProjectPull(d, PROJECT)).toEqual({ kind: 'contact_puller' })
      expect(log).toEqual(['target.get'])
    }
  })

  it('a refused create stops before any plan; EXISTS (a race partner) carries on; DISABLED falls back to the old run', async () => {
    const limit = deps([], [ABSENT()], {}, true, async () => { throw new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT' }) })
    const refusedOutcome = await runStockPreparationProjectPull(limit.deps, PROJECT)
    expect(refusedOutcome).toEqual({ kind: 'create_refused', status: 409, code: 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT' })
    expect(limit.sync.dryRun).not.toHaveBeenCalled()

    const raceLog: string[] = []
    const race = deps(raceLog, [ABSENT(), targetState()], {}, true, async () => { throw new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_EXISTS' }) })
    const raced = await runStockPreparationProjectPull(race.deps, PROJECT)
    expect(raced).toMatchObject({ kind: 'synced', createdSheet: false })
    expect(raceLog.slice(0, 4)).toEqual(['target.get', 'target.create', 'target.get', 'dryRun'])

    const offLog: string[] = []
    const off = deps(offLog, [ABSENT()], {}, true, async () => { throw disabledError() })
    const fellBack = await runStockPreparationProjectPull(off.deps, PROJECT)
    expect(fellBack.kind === 'synced' && fellBack.mode).toBe('legacy')
    expect(offLog).not.toContain('confirm:write')
  })

  const LOST_CREATES: Array<[string, Error]> = [
    ['no answer at all', new TypeError('synthetic connection reset')],
    ['a gateway timeout', new StockPreparationProjectTargetCallError(504, 'POST')],
    ['an answer that cannot be read', new StockPreparationProjectTargetCallError(201, 'POST', { malformed: true })],
    ['a 409 whose code did not arrive', new StockPreparationProjectTargetCallError(409, 'POST')],
  ]
  const EXISTS = new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_EXISTS' })
  it.each(LOST_CREATES)('a create whose answer was lost (%s): looks once and carries on with the sheet it finds, asking before the write', async (_name, error) => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT(), targetState()], { write: false }, true, async () => { throw error })
    const outcome = await runStockPreparationProjectPull({ ...d, onSourceChecked: () => log.push('checked') }, PROJECT)
    expect(log).toEqual(['target.get', 'target.create', 'target.get', 'checked', 'dryRun', 'confirm:write', 'target.get'])
    expect(outcome).toMatchObject({ kind: 'synced', mode: 'created', createdSheet: false })
  })

  it.each([
    ...LOST_CREATES.map(([name, error]) => [name, error, ABSENT()] as const),
    ['a gateway timeout, then no answer to the look either', LOST_CREATES[1][1], new TypeError('synthetic connection reset')] as const,
    ['EXISTS while the create that won is still at work', EXISTS, ABSENT()] as const,
  ])('a create whose answer was lost (%s) and no sheet found: the outcome is unknown, nothing is created or planned again', async (_name, error, second) => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT(), second], {}, true, async () => { throw error })
    expect(await runStockPreparationProjectPull(d, PROJECT)).toEqual({ kind: 'create_unconfirmed' })
    expect(log).toEqual(['target.get', 'target.create', 'target.get'])
  })

  it('EXISTS, and the sheet is already archived: stops as for any archived sheet', async () => {
    const log: string[] = []
    const archived = targetState({ status: 'archived', may: { create: false, archive: false, restore: true } })
    const { deps: d } = deps(log, [ABSENT(), archived], {}, true, async () => { throw EXISTS })
    expect(await runStockPreparationProjectPull(d, PROJECT)).toEqual({ kind: 'archived', mayRestore: true, state: archived, foundAfterCreate: true })
    expect(log).toEqual(['target.get', 'target.create', 'target.get'])
  })

  it('a refusal without a code (a 4xx) is still a refusal: no second look', async () => {
    const log: string[] = []
    const { deps: d } = deps(log, [ABSENT()], {}, true, async () => { throw new StockPreparationProjectTargetCallError(403, 'POST') })
    expect(await runStockPreparationProjectPull(d, PROJECT)).toEqual({ kind: 'create_refused', status: 403, code: null })
    expect(log).toEqual(['target.get', 'target.create'])
  })

  it('ACTIVE: one 「重新拉取」 question carrying the bounded counts, then the unchanged run (no preview question)', async () => {
    const log: string[] = []
    const { deps: d, asked } = deps(log, [targetState(), targetState({ rowCount: 15, activeRowCount: 14 })])
    const outcome = await runStockPreparationProjectPull(d, PROJECT)
    expect(asked).toEqual([{ kind: 'repull', rowCount: 12, activeRowCount: 10, rowCountBounded: false }])
    expect(log).toEqual(['target.get', 'confirm:repull', 'dryRun', 'apply', 'archive', 'target.get'])
    expect(outcome.kind === 'synced' && outcome.mode).toBe('existing')
    const declined = deps([], [targetState()], { repull: false })
    expect(await runStockPreparationProjectPull(declined.deps, PROJECT)).toEqual({ kind: 'cancelled', stage: 'repull' })
    expect(declined.sync.dryRun).not.toHaveBeenCalled()
  })

  it('ARCHIVED: stop, read-only, no question, no plan', async () => {
    const log: string[] = []
    const archived = targetState({ status: 'archived', may: { create: false, archive: false, restore: true } })
    const { deps: d } = deps(log, [archived])
    const outcome = await runStockPreparationProjectPull(d, PROJECT)
    expect(outcome.kind).toBe('archived')
    expect(outcome.kind === 'archived' && outcome.mayRestore).toBe(true)
    expect(log).toEqual(['target.get'])
  })

  it('switch OFF: the old run, exactly — no question, no create, no re-read; no target client → the old run', async () => {
    const log: string[] = []
    const { deps: d } = deps(log, [disabledError()])
    const outcome = await runStockPreparationProjectPull(d, PROJECT)
    expect(outcome.kind === 'synced' && outcome.mode).toBe('legacy')
    expect(log).toEqual(['target.get', 'dryRun', 'apply', 'archive'])
    const noClient: string[] = []
    const { deps: bare } = deps(noClient, [ABSENT()])
    const viaNoClient = await runStockPreparationProjectPull({ ...bare, targetApi: null }, PROJECT)
    expect(viaNoClient.kind === 'synced' && viaNoClient.mode).toBe('legacy')
    expect(noClient).toEqual(['dryRun', 'apply', 'archive'])
  })

  it('UNREADABLE state (fix round 1): the run STOPS — no plan, no create, the status and code reported', async () => {
    for (const answer of [
      new StockPreparationProjectTargetCallError(500, 'GET', { code: 'INTERNAL' }),
      new StockPreparationProjectTargetCallError(200, 'GET', { malformed: true }),
      new StockPreparationProjectTargetCallError(404, 'GET', { code: 'NOT_ROUTED' }),
    ]) {
      const log: string[] = []
      const { deps: d } = deps(log, [answer])
      expect(await runStockPreparationProjectPull(d, PROJECT)).toEqual({ kind: 'probe_failed', status: answer.status, code: answer.code })
      expect(log).toEqual(['target.get'])
    }
  })

  it('a project-sheet run tells the four-step run it is on a project sheet; the switch-off run does not', async () => {
    const seen: unknown[] = []
    const make = (states: Array<StockPrepProjectTargetState | Error>) => ({
      targetApi: targetDouble([], states),
      canPull: true,
      confirm: async () => true,
      runSync: async (hooks: Parameters<typeof runStockPreparationProjectSync>[3]) => {
        seen.push(hooks && hooks.projectSheet === true)
        return runStockPreparationProjectSync(syncDouble([]), PROJECT, undefined, hooks)
      },
    })
    await runStockPreparationProjectPull(make([targetState(), targetState()]), PROJECT)
    await runStockPreparationProjectPull(make([ABSENT(), targetState()]), PROJECT)
    await runStockPreparationProjectPull(make([disabledError()]), PROJECT)
    expect(seen).toEqual([true, true, false])
  })
})

// ---------------------------------------------------------------------------
// PT-HOOK
// ---------------------------------------------------------------------------

describe('PT-HOOK — the optional write confirmation inside the four-step run', () => {
  it('declined → no apply, WRITE_NOT_CONFIRMED, archive not attempted; accepted → apply; no hook → unchanged', async () => {
    const declinedLog: string[] = []
    const declined = await runStockPreparationProjectSync(syncDouble(declinedLog), PROJECT, undefined, { confirmWrite: () => false })
    expect(declinedLog).toEqual(['dryRun'])
    expect(declined.steps.map((step) => [step.id, step.status, step.reason])).toEqual([
      ['dry-run', 'ok', 'PLAN_READY'],
      ['confirm-queue', 'skip', 'NOTHING_TO_CONFIRM'],
      ['apply', 'skip', 'WRITE_NOT_CONFIRMED'],
      ['archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED'],
    ])
    expect(declined.verdict).toBe('not_written')
    expect(declined.imported).toBe(false)

    const plannedSeen: unknown[] = []
    const acceptedLog: string[] = []
    const accepted = await runStockPreparationProjectSync(syncDouble(acceptedLog), PROJECT, undefined, { confirmWrite: (planned) => { plannedSeen.push(planned); return true } })
    expect(acceptedLog).toEqual(['dryRun', 'apply', 'archive'])
    expect(plannedSeen).toEqual([{ add: 5, update: 1, skip: 3, inactive: 0, manualConfirm: 0 }])
    expect(accepted.verdict).toBe('imported')

    const plainLog: string[] = []
    const plain = await runStockPreparationProjectSync(syncDouble(plainLog), PROJECT)
    expect(plainLog).toEqual(['dryRun', 'apply', 'archive'])
    expect(plain.verdict).toBe('imported')
  })
})

// ---------------------------------------------------------------------------
// PT-CODES
// ---------------------------------------------------------------------------

describe('PT-CODES — every project-sheet refusal says who acts next', () => {
  it('each refusal code has its own two-line sentence (never the generic one)', () => {
    expect(STOCK_PREP_PROJECT_TARGET_ERROR_CODES.length).toBeGreaterThanOrEqual(11)
    expect(STOCK_PREP_PROJECT_TARGET_ERROR_CODES).toContain('STOCK_PREPARATION_PLM_PROJECT_INCOMPLETE')
    expect(STOCK_PREP_PROJECT_TARGET_ERROR_CODES).toContain('STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW')
    for (const code of STOCK_PREP_PROJECT_TARGET_ERROR_CODES) {
      const entry = STOCK_PREP_ERROR_PLAIN[code]
      expect(entry, code).toBeTruthy()
      expect(entry).not.toBe(STOCK_PREP_ERROR_GENERIC)
      for (const key of ['zh', 'en', 'zhNext', 'enNext'] as const) {
        expect(String(entry[key] ?? '').trim().length, `${code}.${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('the dry-run classifier sorts the project-sheet codes BY CODE, ahead of the status rules', () => {
    expect(classifyPlanReadFailureReason(409, 'STOCK_PREPARATION_PROJECT_ABSENT')).toBe('PLAN_PROJECT_SHEET_ABSENT')
    expect(classifyPlanReadFailureReason(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')).toBe('PLAN_PROJECT_SHEET_ARCHIVED')
    expect(classifyPlanReadFailureReason(409, 'TABLE_ACTION_TARGET_TENANT_MISMATCH')).toBe('PLAN_TARGET_NOT_OURS')
    expect(classifyPlanReadFailureReason(409, 'TABLE_ACTION_TARGET_OWNER_UNKNOWN')).toBe('PLAN_TARGET_NOT_OURS')
    // TARGET_SCHEMA_INCOMPLETE is answered by BOTH sheet kinds: the project-sheet sentence only on a
    // project-sheet run, the pre-S2 reading (status rules: 422 → UNKNOWN) everywhere else.
    expect(classifyPlanReadFailureReason(422, 'TARGET_SCHEMA_INCOMPLETE', { projectSheet: true })).toBe('PLAN_TARGET_SCHEMA_INCOMPLETE')
    expect(classifyPlanReadFailureReason(422, 'TARGET_SCHEMA_INCOMPLETE')).toBe('PLAN_READ_FAILED_UNKNOWN')
    expect(classifyPlanReadFailureReason(422, 'TARGET_SCHEMA_INCOMPLETE', { projectSheet: false })).toBe('PLAN_READ_FAILED_UNKNOWN')
    expect(STOCK_PREP_SYNC_REASON_PLAIN.PLAN_TARGET_SCHEMA_INCOMPLETE.zhNext).not.toContain('数据来源与体检')
    expect(STOCK_PREP_SYNC_REASON_PLAIN.PLAN_TARGET_SCHEMA_INCOMPLETE.enNext).not.toContain('Sources & Health Check')
    // Unchanged neighbours.
    expect(classifyPlanReadFailureReason(409, 'TARGET_SHEET_FOREIGN_PROJECT')).toBe('PLAN_READ_FAILED_FOREIGN_PROJECT')
    expect(classifyPlanReadFailureReason(403, null)).toBe('PLAN_READ_NOT_PERMITTED')
    for (const reason of new Set([...Object.values(STOCK_PREP_PROJECT_SHEET_PLAN_REFUSAL_REASONS), ...Object.values(STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS)])) {
      const entry = STOCK_PREP_SYNC_REASON_PLAIN[reason]
      expect(entry, reason).toBeTruthy()
      expect(String(entry.zhNext ?? '').length, reason).toBeGreaterThan(0)
    }
    expect(STOCK_PREP_SYNC_REASON_PLAIN.WRITE_NOT_CONFIRMED.zhNext).toContain('不会再建第二张表')
    expect(STOCK_PREP_SYNC_VERDICT_PLAIN.not_written).toBeTruthy()
  })

  it('the copy never calls the re-pull 「覆盖」 and never offers 「撤销新建」', () => {
    const all = JSON.stringify(STOCK_PREP_PROJECT_TARGET_PLAIN)
    expect(all).not.toContain('覆盖')
    expect(all).not.toContain('撤销新建')
    expect(all.toLowerCase()).not.toContain('overwrite')
  })

  it('row-count sentence: total, total with active, bounded, and nothing when the server could not count', () => {
    expect(stockPrepProjectTargetRowCountText({ rowCount: 12, activeRowCount: 10, rowCountBounded: false })?.zh).toBe('表里现在共 12 行(有效 10 行)')
    expect(stockPrepProjectTargetRowCountText({ rowCount: 12, activeRowCount: 12, rowCountBounded: false })?.zh).toBe('表里现在共 12 行')
    expect(stockPrepProjectTargetRowCountText({ rowCount: 5000, activeRowCount: 4000, rowCountBounded: true })?.zh).toBe('表里现在超过 5000 行')
    expect(stockPrepProjectTargetRowCountText({ rowCount: null, activeRowCount: null, rowCountBounded: null })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// PT-PANEL
// ---------------------------------------------------------------------------

describe('PT-PANEL — the pull panel', () => {
  function mountPanel(log: string[], states: Array<StockPrepProjectTargetState | Error>, options: { create?: () => Promise<unknown>; sync?: Partial<StockPreparationProjectSyncApi> } = {}) {
    const onTarget = vi.fn()
    const root = mount(StockPreparationProjectSyncPanel as Component, {
      scope: SCOPE,
      api: syncDouble(log, options.sync),
      targetApi: targetDouble(log, states, { create: options.create }),
      onProjectTargetChanged: onTarget,
    })
    return { root, onTarget }
  }

  it('absent → check source and create → preview → 「确认写入」 → imported, and the result line says how many rows the sheet holds now', async () => {
    const log: string[] = []
    const { root, onTarget } = mountPanel(log, [ABSENT(), targetState({ rowCount: 6, activeRowCount: 5 })])
    await typeAndRun(root)
    expect(testid(root, 'stock-prep-project-sync-target-prompt')?.dataset.prompt).toBe('write')
    expect(testid(root, 'stock-prep-project-sync-target-prompt-preview')?.textContent).toContain('将写入 6 行')
    expect(log).toEqual(['target.get', 'target.create', 'dryRun'])
    await press(root, 'stock-prep-project-sync-target-prompt-confirm')
    expect(log).toEqual(['target.get', 'target.create', 'dryRun', 'apply', 'archive', 'target.get'])
    expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('imported')
    expect(testid(root, 'stock-prep-project-sync-target-rows')?.textContent).toContain('表里现在共 6 行(有效 5 行)')
    expect(testid(root, 'stock-prep-project-sync-target-prompt')).toBeNull()
    expect(onTarget).toHaveBeenCalledTimes(1)
  })

  it('missing project reports the source result without a create prompt or a dry run', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [ABSENT()], { create: async () => {
      throw new StockPreparationProjectTargetCallError(404, 'POST', { code: 'STOCK_PREPARATION_PLM_PROJECT_NOT_FOUND' })
    } })
    await typeAndRun(root)
    expect(log).toEqual(['target.get', 'target.create'])
    expect(testid(root, 'stock-prep-project-sync-target-prompt')).toBeNull()
    expect(testid(root, 'stock-prep-project-sync-target-notice')?.textContent).toContain('PLM 中未找到该项目')
  })

  it('the preview declined: verdict not_written, no apply, the sheet stays (no undo control anywhere)', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [ABSENT(), targetState({ rowCount: 0, activeRowCount: 0 })])
    await typeAndRun(root)
    await press(root, 'stock-prep-project-sync-target-prompt-cancel')
    expect(log).not.toContain('apply')
    expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('not_written')
    expect(root.textContent).not.toContain('撤销新建')
    expect(testid(root, 'stock-prep-project-sync-target-rows')?.textContent).toContain('表里现在共 0 行')
  })

  it('active → the re-pull question names the bounded row count and the safe semantics, never 「覆盖」', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [targetState(), targetState({ rowCount: 13, activeRowCount: 11 })])
    await typeAndRun(root)
    expect(testid(root, 'stock-prep-project-sync-target-prompt')?.dataset.prompt).toBe('repull')
    const rows = testid(root, 'stock-prep-project-sync-target-prompt-rows')?.textContent ?? ''
    expect(rows).toContain('表里现在共 12 行(有效 10 行)')
    expect(rows).toContain('您填的列保留')
    expect(testid(root, 'stock-prep-project-sync-target-prompt')?.textContent).not.toContain('覆盖')
    await press(root, 'stock-prep-project-sync-target-prompt-confirm')
    expect(log).toEqual(['target.get', 'dryRun', 'apply', 'archive', 'target.get'])
    expect(testid(root, 'stock-prep-project-sync-target-rows')?.textContent).toContain('表里现在共 13 行(有效 11 行)')
  })

  it('archived → stops with who restores it; a refused create names its code and next step', async () => {
    const archivedLog: string[] = []
    const { root } = mountPanel(archivedLog, [targetState({ status: 'archived', may: { create: false, archive: false, restore: false } })])
    await typeAndRun(root)
    expect(archivedLog).toEqual(['target.get'])
    const notice = testid(root, 'stock-prep-project-sync-target-notice')
    expect(notice?.dataset.notice).toBe('archived')
    expect(notice?.textContent).toContain('请联系拉取人员恢复')
    unmountAll()

    const limitLog: string[] = []
    const limited = mountPanel(limitLog, [ABSENT()], { create: async () => { throw new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT' }) } })
    await typeAndRun(limited.root)
    const refusal = testid(limited.root, 'stock-prep-project-sync-target-notice')
    expect(refusal?.dataset.notice).toBe('create_refused')
    expect(refusal?.textContent).toContain(STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_PROJECT_TARGET_LIMIT.zh)
    expect(refusal?.textContent).toContain('STOCK_PREPARATION_PROJECT_TARGET_LIMIT')
    expect(limitLog).not.toContain('dryRun')
    // Archived sheets count toward the limit, so archiving one is no way out.
    const limitPlain = STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_PROJECT_TARGET_LIMIT
    expect(limitPlain.zhNext).toContain('归档不会腾出位置')
    expect(limitPlain.enNext).toContain('Archiving a sheet does not free a place')
  })

  it.each([
    { locale: 'zh-CN', never: '拉过', rows: '表里现在共 12 行' },
    { locale: 'en', never: 'pulled yet', rows: 'The sheet now has 12 rows' },
  ])('the preview declined on a sheet a colleague already filled: nowhere that it was never pulled, beside its row count ($locale)', async ({ locale, never, rows }) => {
    h.locale = locale
    const { root } = mountPanel([], [ABSENT(), targetState()], {
      create: async () => { throw new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_EXISTS' }) } })
    await typeAndRun(root)
    await press(root, 'stock-prep-project-sync-target-prompt-cancel')
    expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('not_written')
    expect(testid(root, 'stock-prep-project-sync-target-rows')?.textContent).toContain(rows)
    expect(root.textContent).not.toContain(never)
  })

  it('EXISTS on a sheet that is archived by now: says so, and the board is handed the archived sheet', async () => {
    const archived = targetState({ status: 'archived', may: { create: false, archive: false, restore: false } })
    const { root, onTarget } = mountPanel([], [ABSENT(), archived], {
      create: async () => { throw new StockPreparationProjectTargetCallError(409, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_EXISTS' }) } })
    await typeAndRun(root)
    expect(testid(root, 'stock-prep-project-sync-target-notice')?.dataset.notice).toBe('archived')
    expect(onTarget.mock.calls).toEqual([[archived]])
  })

  it('a create whose answer was lost says the sheet may exist, never that nothing changed', async () => {
    const { root } = mountPanel([], [ABSENT()], { create: async () => { throw new StockPreparationProjectTargetCallError(504, 'POST') } })
    await typeAndRun(root)
    const notice = testid(root, 'stock-prep-project-sync-target-notice')
    expect(notice?.dataset.notice).toBe('create_unconfirmed')
    expect(notice?.textContent).toContain('备料表可能已经建好')
    expect(notice?.textContent).toContain('请过几分钟再拉取一次')
    expect(notice?.textContent).not.toContain('没有变化')
  })

  it('switch OFF: no question, no create — the run is the pre-S2 run', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [disabledError()])
    await typeAndRun(root)
    expect(testid(root, 'stock-prep-project-sync-target-prompt')).toBeNull()
    expect(testid(root, 'stock-prep-project-sync-target-notice')).toBeNull()
    expect(testid(root, 'stock-prep-project-sync-target-rows')).toBeNull()
    expect(log).toEqual(['target.get', 'dryRun', 'apply', 'archive'])
    expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('imported')
  })

  // PARTS RENAMED IN PLM — the same question, in the same place; the person is never sent to 「数据冲突确认」 for them.
  describe('parts renamed in PLM', () => {
    const prompt = 'stock-prep-project-sync-target-prompt'
    const note = prompt + '-identity-changes'
    const renamedPlan = (identityChanges: unknown = { rowCount: 1, changedFieldCounts: { componentName: 1 }, onlyHolds: true }, manual = 1) => ({
      status: 'manual_confirm_required', canApply: true, dryRunToken: 'tok_syn',
      counts: { add: 2, update: 3, skip: 4, inactive: 1, manual_confirm: manual }, evidence: { plan: { identityChanges } },
    })
    let apply = vi.fn()
    beforeEach(() => {
      apply = vi.fn(async () => ({ status: 'succeeded', apply: { counts: { created: 2, updated: 4, inactive: 1, skipped: 4, held: 0, failed: 0 } } }))
    })
    const sync = (log: string[], plan: unknown = renamedPlan()) => ({ dryRun: vi.fn(async () => { log.push('dryRun'); return plan }) as never, apply: apply as never })

    const ENTRIES: Array<[string, (log: string[]) => Promise<HTMLElement>]> = [
      ['a project pulled again', async (log) => {
        const { root } = mountPanel(log, [targetState()], { sync: sync(log) })
        await typeAndRun(root)
        await press(root, prompt + '-confirm')
        return root
      }],
      ['the shared sheet', async (log) => {
        const { root } = mountPanel(log, [disabledError()], { sync: sync(log) })
        await typeAndRun(root)
        return root
      }],
    ]

    it.each(ENTRIES)('%s: asks with the rows and the rest of the write; the yes writes', async (_label, walk) => {
      const log: string[] = []
      const root = await walk(log)
      expect(testid(root, prompt)?.dataset.prompt).toBe('write')
      expect(testid(root, prompt + '-preview')?.textContent).toContain('这次将写入 7 行(新增 2、更新 4、标成无效 1),4 行已经是最新的')
      const text = testid(root, note)?.textContent ?? ''
      expect(text).toContain('有 1 行在 PLM 里改了名称。')
      expect(text).toContain('确认后按 PLM 的新内容更新这 1 行,由人填写的列保留不变。')
      expect(apply).not.toHaveBeenCalled()
      await press(root, prompt + '-confirm')
      expect(apply.mock.calls).toEqual([[PROJECT, 'tok_syn', { acceptIdentityUpdates: true }]])
      expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('imported')
      // The report says what the question said, and nothing waits for a person any more.
      expect(testid(root, 'stock-prep-project-sync-counts')?.textContent).toContain('更新 4 行')
      expect(testid(root, 'stock-prep-project-sync-counts')?.textContent).not.toContain('人工确认')
      expect(log).not.toContain('reconcile')
      expect(testid(root, 'stock-prep-project-sync-open-queue')).toBeNull()
    })

    it.each(ENTRIES)('%s: 「先不写」 writes nothing, says so, and points at no other page', async (_label, walk) => {
      const log: string[] = []
      const root = await walk(log)
      await press(root, prompt + '-cancel')
      expect(apply).not.toHaveBeenCalled()
      expect(log).not.toContain('archive')
      const verdict = testid(root, 'stock-prep-project-sync-verdict')
      expect(verdict?.dataset.verdict).toBe('not_written')
      expect(verdict?.textContent).toContain('您看过在 PLM 里改了内容的行后选择了先不写,表里什么都没有改动')
      expect(testid(root, 'stock-prep-project-sync-open-queue')).toBeNull()
      expect(root.textContent).not.toContain('还没拉过')
      expect(root.textContent).not.toContain('拿个主意')
    })

    it.each([[1, true], [undefined, false]])('several rows and columns: each column gets its own count, and an emptied specification is said (%s)', async (clearedSpecCount, said) => {
      const changes = { rowCount: 3, changedFieldCounts: { componentCode: 1, componentName: 2, sourceVersion: 3 }, clearedSpecCount, onlyHolds: true }
      const { root } = mountPanel([], [disabledError()], { sync: sync([], renamedPlan(changes, 3)) })
      await typeAndRun(root)
      const text = testid(root, note)?.textContent ?? ''
      expect(text).toContain('有 3 行在 PLM 里改了内容:名称 2 行、图号 1 行、源版本 3 行(同一行可能改了几处)。')
      expect(text.includes('其中 1 行的「组件规格」会清空,因为新名称里没有规格了。')).toBe(said)
      expect(text.includes('会清空')).toBe(said)
    })

    it('old rows that nobody can pair: says what happens to them and to what was filled in; the yes names them', async () => {
      const changes = { rowCount: 0, changedFieldCounts: {}, replacedRowCount: 2, replacedLineCount: 1, onlyHolds: true }
      const { root } = mountPanel([], [disabledError()], { sync: sync([], renamedPlan(changes, 3)) })
      await typeAndRun(root)
      expect(testid(root, prompt + '-preview')?.textContent).toContain('新增 3、更新 3、标成无效 3')
      const text = testid(root, note)?.textContent ?? ''
      expect(text).toContain('PLM 里有零件的行变了,系统分不清表里的 2 行现在对应 PLM 的哪一行。')
      expect(text).toContain('确认后,这 2 行会标成无效,填过的内容还留在里面')
      expect(text).toContain('另外新增 1 行空白的,由人填写的列要重新填。系统不会自己搬填过的内容。')
      expect(text).not.toContain('改了')
      await press(root, prompt + '-confirm')
      expect(apply.mock.calls).toEqual([[PROJECT, 'tok_syn', { acceptIdentityUpdates: true, replacedRowCount: 2 }]])
    })

    it('a specification that left while the name stayed, next to rows that nobody can pair: both are said, in English too', async () => {
      h.locale = 'en'
      const changes = { rowCount: 1, changedFieldCounts: { componentSpec: 1 }, clearedSpecCount: 1, replacedRowCount: 1, replacedLineCount: 2, onlyHolds: true }
      const { root } = mountPanel([], [disabledError()], { sync: sync([], renamedPlan(changes, 4)) })
      await typeAndRun(root)
      const text = testid(root, note)?.textContent ?? ''
      expect(text).toContain('1 row(s) changed in PLM: Component Specification.')
      expect(text).toContain('In 1 of them “Component Specification” is emptied')
      expect(text).toContain('1 row(s) are marked inactive. What people filled in stays in them')
      expect(text).toContain('2 new row(s) are added')
      await press(root, prompt + '-confirm')
      expect(apply.mock.calls).toEqual([[PROJECT, 'tok_syn', { acceptIdentityUpdates: true, clearedSpecCount: 1, replacedRowCount: 1 }]])
    })

    it('a yes given while the note is not on screen writes nothing', async () => {
      const { root } = mountPanel([], [disabledError()], { sync: sync([]) })
      await typeAndRun(root)
      testid(root, note)!.remove()
      await press(root, prompt + '-confirm')
      expect(apply).not.toHaveBeenCalled()
      expect(root.textContent).toContain(STOCK_PREP_SYNC_REASON_PLAIN.WRITE_IDENTITY_CHANGES_NOT_SHOWN.zh)
    })
  })

  // KEPT DUPLICATES 「几条都留着」 — every way this panel reaches the write asks, says the numbers, and writes only on a yes.
  describe('kept duplicates', () => {
    const note = 'stock-prep-project-sync-target-prompt-kept-duplicates'
    const prompt = 'stock-prep-project-sync-target-prompt'
    const keptPlan = { status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 2, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
      evidence: { plan: { duplicateExpandedKeyResolution: { resolvedGroupCount: 1, resolvedRowCount: 2 } } } }
    const kept = (log: string[], thePlan: unknown = keptPlan) => ({ dryRun: vi.fn(async () => { log.push('dryRun'); return thePlan }) as never, apply: apply as never })
    /** The run's own API, logging the apply call's exact arguments. */
    const applyDouble = () => vi.fn(async () => ({ status: 'succeeded', apply: { counts: { created: 2, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } } }))
    let apply = applyDouble()
    beforeEach(() => { apply = applyDouble() })

    it('still asks about kept rows already in the sheet without promising a write', async () => {
      const log: string[] = []
      const plan = { ...keptPlan, counts: { ...keptPlan.counts, add: 0, skip: 2 } }
      const { root } = mountPanel(log, [disabledError()], { sync: kept(log, plan) })
      await typeAndRun(root)
      expect(testid(root, prompt)?.textContent).toContain('这次没有要写入的行')
      expect(testid(root, note)?.textContent).toContain(`共 2 行，已在项目 ${PROJECT} 的备料表里`)
      expect(apply).not.toHaveBeenCalled()
    })

    it.each([
      ['a kept line stays unchanged and another is added', 1, 0, 1, true],
      ['a kept line is updated and another is added', 1, 1, 0, true],
      ['only new lines', 2, 0, 0, false],
      ['only updated lines', 0, 2, 0, false],
      ['nothing to write', 0, 0, 2, false],
    ] as const)('the matching reminder before writing kept rows: %s', async (_label, add, update, skip, warn) => {
      const log: string[] = []
      const plan = { ...keptPlan, counts: { ...keptPlan.counts, add, update, skip } }
      const { root } = mountPanel(log, [disabledError()], { sync: kept(log, plan) })
      await typeAndRun(root)
      const text = testid(root, note)?.textContent ?? ''
      expect(text.includes('缺少行号时')).toBe(warn)
      if (warn) {
        expect(text).toContain('按数量等信息匹配旧行')
        expect(text).toContain('请先核对已填内容对应哪一行')
        expect(text).toContain('拿不准就点「先不写」')
      }
      await press(root, prompt + '-cancel')
      expect(apply).not.toHaveBeenCalled()
    })

    /** Each entry walks the panel to its write question. */
    const ENTRIES: Array<[string, (log: string[]) => Promise<HTMLElement>]> = [
      ['a new project', async (log) => {
        const { root } = mountPanel(log, [ABSENT(), targetState()], { sync: kept(log) })
        await typeAndRun(root)
        return root
      }],
      ['a project pulled again', async (log) => {
        const { root } = mountPanel(log, [targetState()], { sync: kept(log) })
        await typeAndRun(root)
        expect(testid(root, prompt)?.dataset.prompt).toBe('repull')
        await press(root, prompt + '-confirm')
        return root
      }],
      ['the shared sheet', async (log) => {
        const { root } = mountPanel(log, [disabledError()], { sync: kept(log) })
        await typeAndRun(root)
        return root
      }],
      ['a recreated shared project', async (log) => {
        const deletionId = 'e6b82fd3-f0be-4132-9049-cb86d384f21c'
        const dryRun = vi.fn()
          .mockRejectedValueOnce(new StockPreparationProjectSyncCallError(409, 'dry-run', { code: 'STOCK_PREPARATION_PROJECT_ABSENT' }))
          .mockResolvedValue(keptPlan)
        const root = mount(StockPreparationProjectSyncPanel as Component, {
          scope: SCOPE,
          api: syncDouble(log, { dryRun, apply: apply as never }),
          targetApi: { ...targetDouble(log, [disabledError()]), sharedRecreation: vi.fn(async (_no: string, id?: string | null) => ({ status: id ? 'ready' : 'deleted', deletionId })) },
        })
        await typeAndRun(root)
        await press(root, 'stock-prep-shared-recreate')
        return root
      }],
      ['a repaired sheet', async (log) => {
        const dryRun = vi.fn()
          .mockRejectedValueOnce(new StockPreparationProjectSyncCallError(422, 'dry-run', { code: 'TARGET_SCHEMA_INCOMPLETE' }))
          .mockResolvedValue(keptPlan)
        const { root } = mountPanel(log, [targetState()], { sync: { dryRun, apply: apply as never } })
        await typeAndRun(root)
        await press(root, prompt + '-confirm')
        await press(root, 'stock-prep-project-sync-repair-action')
        return root
      }],
    ]

    it.each(ENTRIES)('%s: the note says groups, rows and project before anything is written; the yes carries the acknowledgement', async (_label, walk) => {
      const log: string[] = []
      const root = await walk(log)
      expect(testid(root, prompt)?.dataset.prompt).toBe('write')
      const text = testid(root, note)?.textContent ?? ''
      expect(text).toContain(`有 1 组物料是按「几条都留着」写入的,共 2 行,会写进项目 ${PROJECT} 的备料表。`)
      expect(text).toContain('拿不准就点「先不写」')
      expect(apply).not.toHaveBeenCalled()
      await press(root, prompt + '-confirm')
      expect(apply.mock.calls).toEqual([[PROJECT, 'tok_syn', { acceptDuplicateResolution: true }]])
      expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('imported')
    })

    it.each(ENTRIES)('%s: 「先不写」 writes nothing and never claims the sheet is new', async (_label, walk) => {
      const log: string[] = []
      const root = await walk(log)
      await press(root, prompt + '-cancel')
      expect(apply).not.toHaveBeenCalled()
      expect(log).not.toContain('archive')
      const verdict = testid(root, 'stock-prep-project-sync-verdict')
      expect(verdict?.dataset.verdict).toBe('not_written')
      expect(verdict?.textContent).toContain('您看过「几条都留着」的说明后选择了先不写')
      expect(root.textContent).not.toContain('还没拉过')
    })

    it('a yes given while the note is not on screen writes nothing', async () => {
      const { root } = mountPanel([], [disabledError()], { sync: kept([]) })
      await typeAndRun(root)
      testid(root, note)!.remove()
      await press(root, prompt + '-confirm')
      expect(apply).not.toHaveBeenCalled()
      expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('blocked')
      expect(root.textContent).toContain(STOCK_PREP_SYNC_REASON_PLAIN.WRITE_KEPT_DUPLICATES_NOT_SHOWN.zh)
    })

    it('a plan without kept duplicates asks nothing new and sends the two-argument write', async () => {
      const { root } = mountPanel([], [disabledError()], { sync: kept([], { ...keptPlan, evidence: {} }) })
      await typeAndRun(root)
      expect(testid(root, prompt)).toBeNull()
      expect(apply.mock.calls).toEqual([[PROJECT, 'tok_syn']])
    })

    it.each([true, false])('from the home page: the same note; a stop brings its next step along (readable=%s)', async (readable) => {
      const panel = ref<{ runFromHome: () => Promise<{ open: boolean; message?: string }> } | null>(null)
      const plan = readable ? keptPlan : { ...keptPlan, evidence: { plan: { duplicateExpandedKeyResolution: {} } } }
      const root = mount({ render: () => createVNode(StockPreparationProjectSyncPanel, { ref: panel, scope: SCOPE, homePull: true, projectNo: PROJECT,
        api: syncDouble([], kept([], plan)), targetApi: targetDouble([], [disabledError()]) }) } as Component, {})
      const run = panel.value!.runFromHome()
      await flush()
      if (readable) {
        expect(testid(root, note)?.textContent).toContain('共 2 行')
        expect(apply).not.toHaveBeenCalled()
        await press(root, prompt + '-confirm')
        expect(await run).toMatchObject({ open: true })
        expect(apply.mock.calls).toEqual([[PROJECT, 'tok_syn', { acceptDuplicateResolution: true }]])
      } else {
        const plain = STOCK_PREP_SYNC_REASON_PLAIN.WRITE_KEPT_DUPLICATES_UNREADABLE
        expect(await run).toEqual({ open: false, cancelled: false, listChanged: true, message: `${plain.zh}。${plain.zhNext}` })
        expect(apply).not.toHaveBeenCalled()
      }
    })

    it('numbers that do not add up: no question, no write, and it says why and what next', async () => {
      const { root } = mountPanel([], [disabledError()], { sync: kept([], { ...keptPlan, evidence: { plan: { duplicateExpandedKeyResolution: { resolvedGroupCount: 1 } } } }) })
      await typeAndRun(root)
      expect(testid(root, prompt)).toBeNull()
      expect(apply).not.toHaveBeenCalled()
      expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('blocked')
      expect(root.textContent).toContain(STOCK_PREP_SYNC_REASON_PLAIN.WRITE_KEPT_DUPLICATES_UNREADABLE.zh)
      expect(root.textContent).toContain(STOCK_PREP_SYNC_REASON_PLAIN.WRITE_KEPT_DUPLICATES_UNREADABLE.zhNext)
    })
  })

  describe('shared project recreation', () => {
    const deletionId = 'e6b82fd3-f0be-4132-9049-cb86d384f21c'
    const state = { tenantId: SCOPE.tenantId, projectNo: PROJECT, status: 'deleted', deletionId }
    const url = `/api/integration/stock-preparation/projects/${PROJECT}/shared-recreation?tenantId=${SCOPE.tenantId}`

    function setup(get: () => Response, post: () => Response, committedOnDisconnect = false) {
      let deleted = true
      const sync = syncDouble([])
      const preview = syncDouble([]).dryRun
      vi.mocked(sync.dryRun).mockImplementation(async (projectNo, options) => {
        if (deleted) throw new StockPreparationProjectSyncCallError(409, 'dry-run', { code: 'STOCK_PREPARATION_PROJECT_ABSENT' })
        return preview(projectNo, options)
      })
      h.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
        if (path.includes('/target?')) return refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
        expect(path).toBe(url)
        if (init?.method !== 'POST') return get()
        expect(JSON.parse(String(init.body))).toEqual({ deletionId })
        if (committedOnDisconnect) deleted = false
        const result = post()
        deleted = !result.ok
        return result
      })
      const onTarget = vi.fn()
      const root = mount(StockPreparationProjectSyncPanel as Component, {
        scope: SCOPE, api: sync, targetApi: createStockPreparationProjectTargetApi(SCOPE), onProjectTargetChanged: onTarget,
      })
      return { root, sync, onTarget }
    }

    it.each([true, false])('requires both the recreation and fresh row preview decisions (write=%s)', async write => {
      const post = vi.fn(() => ok({ ...state, status: 'ready' }))
      const { root, sync, onTarget } = setup(() => ok(state), post)
      await typeAndRun(root)
      expect(testid(root, 'stock-prep-project-sync-target-prompt')?.textContent).toContain('现有定时策略')
      await press(root, 'stock-prep-project-sync-target-prompt-cancel')
      expect(post).not.toHaveBeenCalled()
      expect(sync.dryRun).toHaveBeenCalledTimes(1)
      await typeAndRun(root)
      await press(root, 'stock-prep-shared-recreate')
      expect(post).toHaveBeenCalledTimes(1)
      expect(testid(root, 'stock-prep-project-sync-target-prompt-preview')?.textContent).toContain('5')
      expect(sync.apply).not.toHaveBeenCalled()
      await press(root, write ? 'stock-prep-project-sync-target-prompt-confirm' : 'stock-prep-project-sync-target-prompt-cancel')
      expect(sync.dryRun).toHaveBeenCalledTimes(3)
      expect(sync.apply).toHaveBeenCalledTimes(write ? 1 : 0)
      expect(testid(root, 'stock-prep-project-recreated')).not.toBeNull()
      expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe(write ? 'imported' : 'not_written')
      expect(root.textContent).not.toContain('不会再建第二张表')
      expect(onTarget).not.toHaveBeenCalled()
    })

    it.each([
      () => ok({ ...state, status: 'ready', deletionId: null }),
      () => ok({ ...state, projectNo: 'other' }),
      () => ok({ ...state, tenantId: 'other' }),
      () => ok({ ...state, deletionId: null }),
      () => refused(403, 'FORBIDDEN'),
    ])('requires a current deletion in the same tenant and project', async get => {
      const post = vi.fn()
      const { root, sync } = setup(get, post)
      await typeAndRun(root)
      expect(testid(root, 'stock-prep-shared-recreate')).toBeNull()
      expect(testid(root, 'stock-prep-project-sync-target-notice')?.dataset.notice).toBe('shared_recreation_unavailable')
      expect(post).not.toHaveBeenCalled()
      expect(sync.dryRun).toHaveBeenCalledTimes(1)
      expect(sync.apply).not.toHaveBeenCalled()
    })

    it.each([
      () => refused(409, 'STOCK_PREPARATION_PROJECT_RECREATE_STALE'),
      () => ok({ ...state, status: 'ready', deletionId: 'f4ca545f-f29e-44ba-b7eb-81f092c4c8ac' }),
    ])('stops before pulling when the acknowledgement does not confirm this deletion', async post => {
      const { root, sync } = setup(() => ok(state), post)
      await typeAndRun(root)
      await press(root, 'stock-prep-shared-recreate')
      expect(testid(root, 'stock-prep-project-sync-target-notice')?.dataset.notice).toBe('shared_recreation_unavailable')
      expect(sync.dryRun).toHaveBeenCalledTimes(1)
      expect(sync.apply).not.toHaveBeenCalled()
    })

    it('recovers a lost acknowledgement by rereading the same deletion before a manual write', async () => {
      const get = vi.fn().mockImplementationOnce(() => ok(state)).mockImplementation(() => ok({ ...state, status: 'ready' }))
      const post = vi.fn(() => { throw new TypeError('connection lost after commit') })
      const { root, sync } = setup(get, post, true)
      await typeAndRun(root)
      await press(root, 'stock-prep-shared-recreate')
      expect(get).toHaveBeenCalledTimes(2)
      expect(post).toHaveBeenCalledTimes(1)
      expect(sync.apply).not.toHaveBeenCalled()
      expect(testid(root, 'stock-prep-project-sync-target-prompt')?.dataset.prompt).toBe('write')
      await press(root, 'stock-prep-project-sync-target-prompt-confirm')
      expect(sync.apply).toHaveBeenCalledWith(PROJECT, 'tok_syn')
    })
  })

  it('UNREADABLE state (fix round 1): the panel stops with a plain line and 重试; the retry reads again', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [new StockPreparationProjectTargetCallError(503, 'GET', { code: 'UPSTREAM_DOWN' }), disabledError()])
    await typeAndRun(root)
    expect(log).toEqual(['target.get'])
    const notice = testid(root, 'stock-prep-project-sync-target-notice')
    expect(notice?.dataset.notice).toBe('probe_failed')
    expect(notice?.textContent).toContain(STOCK_PREP_PROJECT_TARGET_PLAIN.probe_failed.zh)
    expect(notice?.textContent).toContain('UPSTREAM_DOWN')
    expect(testid(root, 'stock-prep-project-sync-verdict')).toBeNull()
    h.locale = 'en'
    unmountAll()
    const enLog: string[] = []
    const en = mountPanel(enLog, [new StockPreparationProjectTargetCallError(503, 'GET', { code: 'UPSTREAM_DOWN' }), disabledError()])
    await typeAndRun(en.root)
    expect(testid(en.root, 'stock-prep-project-sync-target-notice')?.textContent).toContain(STOCK_PREP_PROJECT_TARGET_PLAIN.probe_failed.en)
    // The notice is about the project that was pulled, whatever stands in the box by now.
    const box = testid(en.root, 'stock-prep-project-sync-project-no') as HTMLInputElement
    box.value = 'SYN-TYPED-LATER'
    box.dispatchEvent(new Event('input'))
    await nextTick()
    await press(en.root, 'stock-prep-project-sync-target-retry')
    expect(enLog).toEqual(['target.get', 'target.get', 'dryRun', 'apply', 'archive'])
    expect(testid(en.root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('imported')
    expect(box.value).toBe(PROJECT)
  })

  it('an account without a factory is told so, and is not offered to read again', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [new StockPreparationProjectTargetCallError(403, 'GET', { code: 'TENANT_CONTEXT_REQUIRED' })])
    await typeAndRun(root)
    expect(log).toEqual(['target.get'])
    expect(testid(root, 'stock-prep-project-sync-target-notice')?.textContent).toContain('这次登录没有确定是哪家工厂')
    expect(testid(root, 'stock-prep-project-sync-target-retry')).toBeNull()
  })

  it('missing ext columns on a PROJECT sheet: project-sheet wording + 「修复项目表（重装客户包）」 → replay POST → the pull runs again', async () => {
    const log: string[] = []
    let dryRuns = 0
    const { root } = mountPanel(log, [targetState(), targetState(), targetState({ rowCount: 9, activeRowCount: 9 })], {
      sync: {
        dryRun: vi.fn(async () => {
          log.push('dryRun')
          dryRuns += 1
          if (dryRuns === 1) throw new StockPreparationProjectSyncCallError(422, 'dry-run', { code: 'TARGET_SCHEMA_INCOMPLETE' })
          return { status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 9, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } }
        }),
      },
    })
    await typeAndRun(root)
    await press(root, 'stock-prep-project-sync-target-prompt-confirm')
    const reason = root.querySelector('[data-step="dry-run"] [data-testid="stock-prep-project-sync-step-reason"]')?.textContent ?? ''
    expect(reason).toContain(STOCK_PREP_SYNC_REASON_PLAIN.PLAN_TARGET_SCHEMA_INCOMPLETE.zh)
    expect(root.textContent).not.toContain('数据来源与体检')
    expect(testid(root, 'stock-prep-project-sync-repair-contact')).toBeNull()
    await press(root, 'stock-prep-project-sync-repair-action')
    expect(log).toEqual(['target.get', 'dryRun', 'target.get', 'target.create', 'dryRun', 'apply', 'archive', 'target.get'])
    expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict).toBe('imported')
    expect(testid(root, 'stock-prep-project-sync-repair')).toBeNull()
  })

  it('switch OFF: the same 422 keeps its pre-S2 reading, and no repair is offered', async () => {
    const log: string[] = []
    const { root } = mountPanel(log, [disabledError()], {
      sync: { dryRun: vi.fn(async () => { log.push('dryRun'); throw new StockPreparationProjectSyncCallError(422, 'dry-run', { code: 'TARGET_SCHEMA_INCOMPLETE' }) }) },
    })
    await typeAndRun(root)
    const reason = root.querySelector('[data-step="dry-run"] [data-testid="stock-prep-project-sync-step-reason"]')?.textContent ?? ''
    expect(reason).toContain(STOCK_PREP_SYNC_REASON_PLAIN.PLAN_READ_FAILED_UNKNOWN.zh)
    expect(reason).not.toContain(STOCK_PREP_SYNC_REASON_PLAIN.PLAN_TARGET_SCHEMA_INCOMPLETE.zh)
    expect(testid(root, 'stock-prep-project-sync-repair')).toBeNull()
    expect(testid(root, 'stock-prep-project-sync-repair-contact')).toBeNull()
  })

  it('the repair affordance: a puller repairs, anyone else is told whom to ask, nothing off a project sheet', () => {
    const report = { steps: [{ index: 1, id: 'dry-run', status: 'fail', reason: 'PLAN_TARGET_SCHEMA_INCOMPLETE', detail: { status: 422, code: 'TARGET_SCHEMA_INCOMPLETE' } }] } as unknown as StockPreparationProjectSyncReport
    const applyReport = { steps: [{ index: 3, id: 'apply', status: 'fail', reason: 'WRITE_FAILED', detail: { status: 422, code: 'TARGET_SCHEMA_INCOMPLETE' } }] } as unknown as StockPreparationProjectSyncReport
    expect(stockPrepProjectSheetRepairAffordance(report, { projectSheet: true, canPull: true })).toBe('repair')
    expect(stockPrepProjectSheetRepairAffordance(report, { projectSheet: true, canPull: false })).toBe('contact_puller')
    expect(stockPrepProjectSheetRepairAffordance(applyReport, { projectSheet: true, canPull: true })).toBe('repair')
    expect(stockPrepProjectSheetRepairAffordance(report, { projectSheet: false, canPull: true })).toBeNull()
    expect(stockPrepProjectSheetRepairAffordance(null, { projectSheet: true, canPull: true })).toBeNull()
  })

  it('the repair needs the pull right and stops on a refused replay', async () => {
    const log: string[] = []
    const noPull = await repairStockPreparationProjectSheet({ targetApi: targetDouble(log, [targetState()]), canPull: false, runSync: async () => { throw new Error('must not run') } }, PROJECT)
    expect(noPull).toEqual({ kind: 'contact_puller' })
    expect(log).toEqual([])
    const refusedReplay = await repairStockPreparationProjectSheet({
      targetApi: targetDouble(log, [targetState()], { create: async () => { throw new StockPreparationProjectTargetCallError(403, 'POST', { code: 'STOCK_PREPARATION_PROJECT_TARGET_TENANT_CLAIM_REQUIRED' }) } }),
      canPull: true,
      runSync: async () => { throw new Error('must not run') },
    }, PROJECT)
    expect(refusedReplay).toEqual({ kind: 'create_refused', status: 403, code: 'STOCK_PREPARATION_PROJECT_TARGET_TENANT_CLAIM_REQUIRED' })
  })
})

// ---------------------------------------------------------------------------
// PT-BOARD / PT-HOME / PT-QUERY
// ---------------------------------------------------------------------------

function routeBoardApi(): void {
  h.apiFetch.mockImplementation(async (path: string) => {
    if (path.includes('/operator/projects')) {
      return ok({ tenantId: SCOPE.tenantId, directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] })
    }
    if (path.includes('/board')) return refused(404, 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND')
    return refused(404, 'NOT_ROUTED_IN_THIS_SUITE')
  })
}

describe('PT-BOARD — 项目备料页 says which sheet is the project\'s own', () => {
  it('active: the status line, the bounded row count and 「直接打开」 with the project sheet\'s own handle', async () => {
    routeBoardApi()
    const onOpen = vi.fn()
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [targetState()]), onOpenMultitable: onOpen })
    await flush()
    const line = testid(root, 'stock-prep-project-target-status')
    expect(line?.dataset.targetStatus).toBe('active')
    expect(testid(root, 'stock-prep-project-target-rows')?.textContent).toContain('表里现在共 12 行(有效 10 行)')
    await press(root, 'stock-prep-project-target-open')
    expect(onOpen).toHaveBeenLastCalledWith({ sheetId: SHEET, viewId: FILL_VIEW })
  })

  function routeBoardWithRows(overrides: Record<string, unknown> = {}): void {
    h.apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('/board')) {
        return ok({
          tenantId: SCOPE.tenantId, projectId: 'p_syn_1', projectNo: PROJECT, projectName: null, projectStatus: 'active', lastSyncRunId: null,
          snapshotBatchCount: 0, openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0, archivedSnapshotPresent: false,
          pullTargetReady: true, pulledRowCount: 12, activePulledRowCount: 10, pulledRowCountBounded: false,
          lastChangedFromPlmAt: null, lastChangedFromPlmBounded: false, pendingDecisionCount: 0, lastExportAt: null, fillTarget: null,
          directoryReady: true, ledgerReady: true, ...overrides,
        })
      }
      return refused(404, 'NOT_ROUTED_IN_THIS_SUITE')
    })
  }

  it('says that the write is unfinished also while decisions are open, which the badge names first', async () => {
    routeBoardWithRows({ pendingDecisionCount: 2 })
    const target = targetState({ lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [target]) })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('等您拿主意 2 件')
    expect(testid(root, 'stock-prep-project-board-pull-state')?.textContent).toContain('上次没有写完,表里现在有 10 行可以用')
  })

  it.each([
    ['failed', 'STOCK_PREP_LARGE_WRITE_UNFINISHED', '上次没有写完', '表里可能只有一部分数据,请先不要导出'],
    ['previewed', 'STOCK_PREP_PULL_HELD', '上次拉取未写入', '表里还是之前拉取的数据'],
  ])('a project opened after its last pull did not reach the table says so (%s, %s)', async (lastPullOutcome, lastPullCode, word, step) => {
    routeBoardWithRows()
    for (const permissions of [PULLER, FLOOR]) {
      h.permissions = [...permissions]
      const target = targetState({ lastPullOutcome: lastPullOutcome as 'failed', lastPullCode })
      const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [target]) })
      await flush()
      expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe(word)
      const next = testid(root, 'stock-prep-project-board-next-step')
      expect(next?.textContent).toContain(step)
      expect(root.textContent).toContain(`${word},表里现在有 10 行可以用`)
      expect(root.textContent).not.toContain('都在多维表里')
      expect(testid(root, 'stock-prep-project-board-next-step-action')?.textContent?.trim()).toBe(permissions === PULLER ? '再拉取一次' : undefined)
      unmountAll()
    }
  })

  it.each([
    ['no board yet, so no badge', undefined, () => routeBoardApi()],
    ['a board without rows', '上次拉取未写入', () => routeBoardWithRows({ pulledRowCount: 0, activePulledRowCount: 0 })],
  ])('a first pull that was stopped says so, not 「还没有数据,先拉进来」 (%s)', async (_name, badge, route) => {
    route()
    const target = targetState({ rowCount: 0, activeRowCount: 0, lastPullOutcome: 'previewed', lastPullCode: 'STOCK_PREP_PULL_HELD' })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [target]) })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe(badge)
    expect(testid(root, 'stock-prep-project-board-next-step')?.dataset.nextStep).toBe('pull-gap')
    expect(root.textContent).toContain('上次拉取未写入,表里还没有数据')
    for (const wrong of ['这个项目号在您这里还没有数据', '还没从 PLM 拉过这个项目', '之前拉取的数据']) expect(root.textContent).not.toContain(wrong)
  })

  it('does not call the table empty, or full of earlier data, before it was read or when it could not be read', async () => {
    const target = targetState({ lastPullOutcome: 'previewed', lastPullCode: 'STOCK_PREP_PULL_HELD' })
    const open = () => mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [target]) })
    let answer: (response: Response) => void = () => {}
    h.apiFetch.mockImplementation((path: string) => (path.includes('/board')
      ? new Promise<Response>((resolve) => { answer = resolve }) : Promise.resolve(refused(404, 'NOT_ROUTED_IN_THIS_SUITE'))))
    const root = open()
    await flush()
    for (const wrong of ['还没有数据', '之前拉取的数据']) expect(root.textContent).not.toContain(wrong)
    for (const early of ['empty', 'next-step']) expect(testid(root, `stock-prep-project-board-${early}`), early).toBeNull()
    answer(refused(500, 'INTERNAL'))
    await flush()
    expect(testid(root, 'stock-prep-project-board-error')).not.toBeNull()
    expect(testid(root, 'stock-prep-project-board-empty')?.textContent?.trim()).toBe('上次拉取未写入。')
    unmountAll()

    // The board's 404 also stands for a table it could not read; the sheet's own count is unknown then.
    h.apiFetch.mockImplementation(() => Promise.resolve(refused(404, 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND')))
    target.rowCount = target.activeRowCount = null
    const missing = open()
    await flush()
    expect(testid(missing, 'stock-prep-project-board-empty')?.textContent?.trim()).toBe('上次拉取未写入。')
    expect(testid(missing, 'stock-prep-project-board-next-step')?.textContent).toContain('先确认')
    for (const wrong of ['还没有数据', '之前拉取的数据']) expect(missing.textContent).not.toContain(wrong)
    unmountAll()

    // The board came, but its table could not be read: the zero is only a placeholder.
    routeBoardWithRows({ pullTargetReady: false, pulledRowCount: 0, activePulledRowCount: 0 })
    const unread = open()
    await flush()
    expect(testid(unread, 'stock-prep-project-board-pull-state')?.textContent).toContain('上次拉取未写入')
    for (const wrong of ['表里还没有数据', '之前拉取的数据']) expect(unread.textContent).not.toContain(wrong)
  })

  it('on a table shared by all projects, the board itself says that the last write is unfinished', async () => {
    routeBoardWithRows({ lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [disabledError()]) })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('上次没有写完')
    expect(testid(root, 'stock-prep-project-board-pull-state')?.textContent).toContain('上次没有写完')
    expect(testid(root, 'stock-prep-project-board-next-step')?.textContent).toContain('请先不要导出')
  })

  it('a shared table with unreadable write marks shows unknown progress and disables export', async () => {
    routeBoardWithRows({ pullProgressUnread: true })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [disabledError()]) })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('看不到进度')
    expect(testid(root, 'stock-prep-project-board-pull-state')?.textContent).toContain('拉取进度')
    expect(testid(root, 'stock-prep-project-board-next-step')).toBeNull()
    expect((testid(root, 'stock-prep-project-board-export') as HTMLButtonElement).disabled).toBe(true)
    expect(root.textContent).not.toContain('上次没有写完')
  })

  it('shows the board before the sheet answers, without guessing progress or the next step', async () => {
    routeBoardWithRows()
    let answer: (state: StockPrepProjectTargetState) => void = () => {}
    const api = targetDouble([], [targetState()])
    api.get = vi.fn(() => new Promise<StockPrepProjectTargetState>((resolve) => { answer = resolve })) as never
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: api })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('看不到进度')
    expect(testid(root, 'stock-prep-project-board-next-step')).toBeNull()
    answer(targetState({ lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' }))
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('上次没有写完')
  })

  it('a failed sheet read cannot make the board or next step say ready', async () => {
    routeBoardWithRows()
    const error = new StockPreparationProjectTargetCallError(503, 'GET …/target', { code: 'SYNTHETIC' })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [error]) })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('看不到进度')
    expect(testid(root, 'stock-prep-project-board-next-step')).toBeNull()
  })

  it.each(['previewed', 'applied', null, 'disabled'] as const)('a preview, a finished pull, an old project and disabled sheets read as before (%s)', async (lastPullOutcome) => {
    routeBoardWithRows()
    const answer = lastPullOutcome === 'disabled'
      ? disabledError()
      : targetState({ lastPullOutcome, lastPullCode: null })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [answer]) })
    await flush()
    expect(testid(root, 'stock-prep-project-board-posture')?.textContent).toBe('可以导出')
    expect(testid(root, 'stock-prep-project-board-next-step')?.dataset.nextStep).toBe('fill')
  })

  it('absent: the puller is told the pull creates it; the floor operator is told to contact a pull operator', async () => {
    routeBoardApi()
    let root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [ABSENT(true)]) })
    await flush()
    expect(testid(root, 'stock-prep-project-target-status')?.dataset.targetStatus).toBe('absent')
    expect(testid(root, 'stock-prep-project-target-next')?.textContent).toContain(STOCK_PREP_PROJECT_TARGET_PLAIN.absent_can_create.zh)
    expect(testid(root, 'stock-prep-project-target-open')).toBeNull()
    unmountAll()
    h.permissions = [...FLOOR]
    root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [ABSENT(false)]) })
    await flush()
    expect(testid(root, 'stock-prep-project-target-next')?.textContent).toContain('请联系拉取人员')
  })

  it('archived: 「打开(已归档)」 and who restores it; switch OFF: no line at all', async () => {
    routeBoardApi()
    let root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [targetState({ status: 'archived', may: { create: false, archive: false, restore: true } })]) })
    await flush()
    expect(testid(root, 'stock-prep-project-target-status')?.dataset.targetStatus).toBe('archived')
    expect(testid(root, 'stock-prep-project-target-open')?.textContent).toContain('打开(已归档)')
    expect(testid(root, 'stock-prep-project-target-next')?.textContent).toContain(STOCK_PREP_PROJECT_TARGET_PLAIN.restore_pending.zh)
    unmountAll()
    root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetDouble([], [disabledError()]) })
    await flush()
    expect(testid(root, 'stock-prep-project-target-status')).toBeNull()
  })
})

describe('PT-HOME / PT-QUERY — 项目列表', () => {
  function directory(): Record<string, unknown> {
    return {
      tenantId: SCOPE.tenantId, directoryReady: true, ledgerReady: true, projectCount: 1, pendingProjectCount: 0,
      projects: [{ projectId: 'p_syn_1', projectNo: PROJECT, projectName: '合成项目甲', projectStatus: 'active', pendingDecisionCount: 0 }],
    }
  }
  const list: StockPrepProjectTargetList = {
    count: 1,
    limit: 200,
    items: [{ projectNo: PROJECT, status: 'active', sheetId: SHEET, rowCount: 8, activeRowCount: 7, countsBounded: false }],
  }

  it('switch on: 「每个项目一张备料表」 with the registered count, per-card rows, and the hint for the new world', async () => {
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: directory(), directoryLoaded: true, projectTargets: list })
    await flush()
    const line = testid(root, 'stock-prep-project-target-list')
    expect(line?.textContent).toContain('每个项目一张备料表')
    expect(line?.textContent).toContain('已经有 1 个项目建了表')
    expect(testid(root, 'stock-prep-operator-home-card-rows')?.textContent?.trim()).toBe('7 行')
    expect(testid(root, 'stock-prep-operator-home-card-rows')?.getAttribute('title')).toContain('表里现在共 8 行(有效 7 行)')
    expect(testid(root, 'stock-prep-operator-home-quick-open-hint')?.textContent).toContain(STOCK_PREP_PROJECT_TARGET_PLAIN.home_one_sheet_per_project.zhNext!)
  })

  it('switch off: no line, no card rows, and the Q8 wording — 「平台登记」, never 「归档过」', async () => {
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: directory(), directoryLoaded: true })
    await flush()
    expect(testid(root, 'stock-prep-project-target-list')).toBeNull()
    expect(testid(root, 'stock-prep-operator-home-card-rows')).toBeNull()
    const hint = testid(root, 'stock-prep-operator-home-quick-open-hint')?.textContent ?? ''
    expect(hint).toContain('平台登记的项目')
    expect(hint).not.toContain('归档过')
  })

  it('the 来源 filter\'s `mvp` label is 「平台登记」 (code key unchanged)', async () => {
    expect(STOCK_PREP_SOURCE_MVP_LABEL).toEqual({ zh: '平台登记', en: 'Platform-registered' })
    const source = await import('../src/components/integration/stockPreparation/StockPreparationOperatorHome.vue?raw')
    const text = String((source as { default: string }).default)
    expect(text).not.toMatch(/['"]归档过/)
    expect(text).toContain('mvp: [STOCK_PREP_SOURCE_MVP_LABEL.zh, STOCK_PREP_SOURCE_MVP_LABEL.en]')
  })
})

// ---------------------------------------------------------------------------
// PT-WORKSPACE — 项目接入 tab follows the project sheet (fix round 1, refuter #6)
// ---------------------------------------------------------------------------

describe('PT-WORKSPACE — 项目接入 opens the project\'s own sheet after a project-sheet run', () => {
  it('project-target-changed replaces the shell handle; switch OFF keeps it', async () => {
    const envHandle = { sheetId: 'sheet_syn_env', viewId: 'view_syn_env' }
    for (const [label, targetAnswer, expected] of [
      ['switch on', () => ok({ projectNo: PROJECT, ...targetState() }), { sheetId: SHEET, viewId: FILL_VIEW }],
      ['switch off', () => refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'), envHandle],
    ] as const) {
      h.apiFetch.mockReset()
      h.apiFetch.mockImplementation(async (path: string) => {
        if (path.includes('/target')) return targetAnswer()
        // R67 ④: the dry run is enqueued (POST, no projectNo in the query) and polled (GET …?projectNo=).
        if (path.includes('/dry-run-jobs')) {
          return path.includes('projectNo=')
            ? ok({ jobId: 'job_syn', status: 'succeeded', elapsedMs: 0, result: { status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 2, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } } })
            : ok({ jobId: 'job_syn', status: 'running', elapsedMs: 0 })
        }
        if (path.includes('/apply')) return ok({ status: 'succeeded', apply: { counts: { created: 2, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } } })
        if (path.includes('/mvp-persist')) return ok({ status: 'created', persisted: true, created: { batch: 1, lines: 2, run: 1 } })
        return refused(404, 'NOT_ROUTED_IN_THIS_SUITE')
      })
      const onOpen = vi.fn()
      const root = mount(StockPreparationProjectWorkspaceView as Component, { scope: SCOPE, fillTarget: envHandle, onOpenMultitable: onOpen })
      await flush()
      await typeAndRun(root)
      if (testid(root, 'stock-prep-project-sync-target-prompt')) await press(root, 'stock-prep-project-sync-target-prompt-confirm')
      expect(testid(root, 'stock-prep-project-sync-verdict')?.dataset.verdict, label).toBe('imported')
      await press(root, 'stock-prep-project-sync-open-multitable')
      expect(onOpen, label).toHaveBeenLastCalledWith(expected)
      unmountAll()
    }
  })
})

// ---------------------------------------------------------------------------
// PT-ALIGN — the three manifest controls, both directions, per actor
// ---------------------------------------------------------------------------

describe('PT-ALIGN — rendered project-sheet controls equal granted capabilities', () => {
  const ACTORS: Array<{ name: string; roles: string[]; permissions: string[] }> = [
    { name: 'reader', roles: [], permissions: ['stock-prep:read'] },
    { name: 'floor', roles: [], permissions: [...FLOOR] },
    { name: 'puller', roles: [], permissions: [...PULLER] },
    { name: 'workbench-admin', roles: [], permissions: ['stock-prep:admin'] },
    { name: 'platform-admin', roles: ['admin'], permissions: ['integration:admin'] },
    { name: 'pull-orphan', roles: [], permissions: ['stock-prep:pull'] },
  ]
  const PROJECT_TARGET_CAPABILITIES = ['projectTarget.read', 'projectTarget.create', 'projectTarget.list']

  /** The SERVER's grant (the plugin module itself), flattened the way the plugin flattens a principal. */
  function serverGranted(roles: readonly string[], permissions: readonly string[]): string[] {
    return backendAccess.grantedStockPrepCapabilities([...permissions, ...roles.map((role) => `role:${role}`)])
  }

  /** The routes' own gate, answered by the PLUGIN's decision — never by the client manifest under test. */
  function gatedTargetApi(state: StockPrepProjectTargetState): StockPreparationProjectTargetApi {
    const granted = () => serverGranted(h.roles, h.permissions)
    const refuse = () => new StockPreparationProjectTargetCallError(403, 'gate', { code: 'FORBIDDEN' })
    return {
      get: vi.fn(async () => {
        if (!granted().includes('projectTarget.read')) throw refuse()
        return { ...state, may: { ...state.may, create: state.status === 'absent' && granted().includes('projectTarget.create') } }
      }),
      create: vi.fn(async () => {
        if (!granted().includes('projectTarget.create')) throw refuse()
        return { status: 'active' as const, created: true, sheetId: SHEET, viewId: FILL_VIEW, todoViewId: TODO_VIEW }
      }),
      list: vi.fn(async () => {
        if (!granted().includes('projectTarget.list')) throw refuse()
        return { count: 0, limit: 200, items: [] }
      }),
    }
  }

  it('the client rows for the three capabilities are BYTE-EQUAL to the plugin module\'s (F-01 for these rows)', () => {
    const pick = (rows: readonly { capability: string }[]) => rows.filter((row) => PROJECT_TARGET_CAPABILITIES.includes(row.capability))
    const server = pick(backendAccess.STOCK_PREP_WORKBENCH_CAPABILITIES)
    expect(server.map((row: { capability: string }) => row.capability)).toEqual(PROJECT_TARGET_CAPABILITIES)
    expect(JSON.stringify(pick(STOCK_PREP_WORKBENCH_CAPABILITIES))).toBe(JSON.stringify(server))
    expect(server.map((row: { control: string }) => row.control)).toEqual([
      'stock-prep-project-target-status',
      'stock-prep-project-sync-run',
      'stock-prep-project-target-list',
    ])
  })

  it('status (board), create (pull panel) and list (home) render iff the SERVER grants them', async () => {
    for (const actor of ACTORS) {
      h.roles = actor.roles
      h.permissions = actor.permissions
      const granted = serverGranted(actor.roles, actor.permissions)
      // The client agrees with the server for this actor (the mirror under test).
      expect(grantedStockPrepCapabilities({ roles: actor.roles, permissions: actor.permissions }).filter((id) => PROJECT_TARGET_CAPABILITIES.includes(id)))
        .toEqual(granted.filter((id: string) => PROJECT_TARGET_CAPABILITIES.includes(id)))

      routeBoardApi()
      let root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: gatedTargetApi(targetState()) })
      await flush()
      expect(testid(root, 'stock-prep-project-target-status') !== null, `${actor.name}: status`).toBe(granted.includes('projectTarget.read'))
      unmountAll()

      root = mount(StockPreparationProjectSyncPanel as Component, { scope: SCOPE, api: syncDouble([]), targetApi: gatedTargetApi(ABSENT()) })
      await nextTick()
      if (testid(root, 'stock-prep-project-sync-run')) await typeAndRun(root)
      expect(testid(root, 'stock-prep-project-sync-run') !== null, `${actor.name}: create`).toBe(granted.includes('projectTarget.create'))
      unmountAll()

      routeBoardApi()
      resetStockPreparationOperatorHomeDirectoryThrottle()
      root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectTargetApi: gatedTargetApi(targetState()) })
      await flush()
      expect(testid(root, 'stock-prep-project-target-list') !== null, `${actor.name}: list`).toBe(granted.includes('projectTarget.list'))
      unmountAll()
    }
  })
})

// Keep the report type import used (the run's own shape is what the flow returns).
export type _Report = StockPreparationProjectSyncReport

// ---------------------------------------------------------------------------
// 批次标识 BI-3 (R-65; P-4): the create path's write prompt says whether the write will be recorded as a pull batch
// ---------------------------------------------------------------------------

describe('PT-PB — the write prompt carries the pull-batch preview (BI-3)', () => {
  function syncWithPreview(log: string[], pullBatch: unknown, add = 5): Partial<StockPreparationProjectSyncApi> {
    return {
      dryRun: vi.fn(async () => {
        log.push('dryRun')
        return {
          status: 'ready',
          canApply: true,
          dryRunToken: 'tok_syn',
          counts: { add, update: 1, skip: 3, inactive: 0, manual_confirm: 0 },
          ...(pullBatch === undefined ? {} : { pullBatch }),
        }
      }),
    }
  }

  it('PT-PB-WRITE: the write request carries the clamped preview; without one, null', async () => {
    for (const [pullBatch, expected] of [
      [{ preview: true, wouldStamp: true, reason: null }, { wouldStamp: true, reason: null, gapRows: null }],
      [undefined, null],
    ] as const) {
      const log: string[] = []
      const asked: StockPrepProjectTargetConfirmRequest[] = []
      const sync = { ...syncDouble(log), ...syncWithPreview(log, pullBatch) } as StockPreparationProjectSyncApi
      const outcome = await runStockPreparationProjectPull({
        targetApi: targetDouble(log, [ABSENT(), targetState({ rowCount: 5, activeRowCount: 5 })]),
        canPull: true,
        confirm: async (request) => { asked.push(request); return true },
        runSync: (hooks) => runStockPreparationProjectSync(sync, PROJECT, undefined, hooks),
      }, PROJECT)
      expect(outcome.kind).toBe('synced')
      const write = asked.find((request) => request.kind === 'write')
      expect(write && write.kind === 'write' ? write.pullBatch : 'missing').toEqual(expected)
    }
  })

  function mountPanel(log: string[], pullBatch: unknown, add = 5) {
    return mount(StockPreparationProjectSyncPanel as Component, {
      scope: SCOPE,
      api: syncDouble(log, syncWithPreview(log, pullBatch, add)),
      targetApi: targetDouble(log, [ABSENT(), targetState({ rowCount: 6, activeRowCount: 6 })]),
    })
  }

  async function reachWritePrompt(root: HTMLElement): Promise<void> {
    await typeAndRun(root)
    expect(testid(root, 'stock-prep-project-sync-target-prompt')?.dataset.prompt).toBe('write')
  }

  it('PANEL-PB-PROMPT: would stamp / installing / ledger_unreadable / history_gap say their line; absent, not_installed and add = 0 say nothing', async () => {
    const cases: Array<[unknown, number, string | null]> = [
      [{ preview: true, wouldStamp: true, reason: null }, 5, '将新增 5 行（记入新的拉取批次）'],
      [{ preview: true, wouldStamp: false, reason: 'installing' }, 5, '将新增 5 行；但这张表正在安装批次列，现在写入会被拒绝，请等安装完成。'],
      [{ preview: true, wouldStamp: false, reason: 'ledger_unreadable' }, 5, '将新增 5 行；但批次记录暂时读不到，现在写入会被拒绝，请稍后再试。'],
      [{ preview: true, wouldStamp: false, reason: 'history_gap', gapRows: 2 }, 5, '将新增 5 行（这次不记批次：有 2 行未登记批次，需要管理员补登记）'],
      [{ preview: true, wouldStamp: false, reason: 'not_installed' }, 5, null],
      [{ preview: true, wouldStamp: true, reason: null }, 0, null],
      [undefined, 5, null],
    ]
    for (const [pullBatch, add, expected] of cases) {
      const log: string[] = []
      const root = mountPanel(log, pullBatch, add)
      await reachWritePrompt(root)
      const line = testid(root, 'stock-prep-project-sync-target-prompt-pull-batch')
      if (expected === null) expect(line, JSON.stringify(pullBatch)).toBeNull()
      else expect(line?.textContent).toBe(expected)
      // The existing preview sentence is untouched either way.
      expect(testid(root, 'stock-prep-project-sync-target-prompt-preview')?.textContent).toContain('预览')
      unmountAll()
    }
  })
})

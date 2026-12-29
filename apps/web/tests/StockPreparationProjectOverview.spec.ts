import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { createRequire } from 'node:module'

// 一个项目一张备料表 — S3 项目总览表 + 项目级列 (ADR adr-stock-prep-project-sheets-20261008 §5;
// register R-37).
//
//   PO-CLIENT  GET / PATCH …/target/project-fields and POST …/project-overview/refresh | ensure: verbs, paths,
//              the scope query on the read only, the PATCH body = ONLY the changed keys, the strict clamps, a
//              422's `details.field` clamped to the whitelist (never the value), DISABLED recognised, a
//              malformed 2xx never a state; the registry list's new `overview` handles and counts.
//   PO-MIRROR  the cross-language posture mirror: the web's `stockPrepPosture` and the plugin's
//              `projectOverviewPosture` (required live, the `*-vocab-mirror` precedent) agree on
//              key / zh / en / tone over a matrix of inputs — 「已归档」 first even with pending > 0.
//   PO-HOME    今天要处理: archived projects leave the main list for a collapsed 「已归档（N）」 section
//              (absent at N = 0); registry rows carry real postures (no 「看不到进度」 where the counts
//              decide); 「刷新项目总览」 (busy, result line, refusal line) and 「打开项目总览」 (the
//              overview's own handles, routed by the board as-is).
//   PO-BOARD   项目备料页's sheet-state line: the three project-level fields, read LAZILY (never on absent,
//              never with the switch off), 保存 sends ONLY what changed, 已保存, the archived read-only
//              line, and the 409 ARCHIVED / 422 INVALID (names the field, never the value) / DISABLED lines.
//   PO-QUERY   an old 项目查询 link on 项目列表: archived projects open, tagged, and found by search and source.
//   PO-ALIGN   the three new manifest controls render for EXACTLY the actors the SERVER grants (the plugin
//              module, imported live), on the surface they live on; the client rows are byte-equal to the
//              plugin's (F-01 for these rows).
//
// FIX ROUND 1 (register R-37): PATCH (R9); the refresh's `fresh: false` cooldown answer and the 409 ABSENT
// line (R6); 「建立项目总览」 (PULL) only while the server says the overview is absent; a handle only for a
// STAMPED overview (`status: 'ready'`, R8b); 「打开项目总览」 only when the HOST says this caller can read it
// (R1, the multitable context probe), never assumed.
//
// Synthetic, obviously-fake project numbers and texts only.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:read', 'stock-prep:operate'] as string[],
  roles: [] as string[],
  apiFetch: vi.fn(),
  routerReplace: vi.fn(),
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
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: h.routerReplace }),
}))

import StockPreparationOperatorHome from '../src/components/integration/stockPreparation/StockPreparationOperatorHome.vue'
import StockPreparationProjectBoardView from '../src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue'
import {
  STOCK_PREP_PROJECT_TARGET_ERROR_CODES,
  StockPreparationProjectTargetCallError,
  clampStockPrepProjectFieldsSaved,
  clampStockPrepProjectFieldsState,
  clampStockPrepProjectOverviewEnsure,
  clampStockPrepProjectOverviewRefresh,
  clampStockPrepProjectTargetList,
  createStockPreparationProjectTargetApi,
  probeStockPreparationProjectOverviewReadable,
  isStockPrepProjectSheetsDisabled,
  saveStockPreparationProjectFields,
  stockPrepProjectFieldsChangedPatch,
  stockPrepProjectFieldsDraft,
  type StockPrepProjectFieldsState,
  type StockPrepProjectOverviewRefreshResult,
  type StockPrepProjectTargetList,
  type StockPrepProjectTargetState,
  type StockPreparationProjectTargetApi,
} from '../src/services/integration/stockPreparation/projectTarget'
import { stockPrepPosture, type StockPrepPostureInput } from '../src/services/integration/stockPreparation/projectPosture'
import { buildOperatorHomeCards, partitionOperatorHomeCards } from '../src/services/integration/stockPreparation/operatorHomeCards'
import { stockPrepListQueryFromRoute } from '../src/services/integration/stockPreparation/projectQuery'
import {
  STOCK_PREP_ERROR_GENERIC,
  STOCK_PREP_ERROR_PLAIN,
  STOCK_PREP_PROJECT_OVERVIEW_PLAIN,
  stockPrepClockText,
  stockPrepProjectOverviewRefreshText,
} from '../src/services/integration/stockPreparation/plainLanguage'
import {
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  grantedStockPrepCapabilities,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'
import type { StockPreparationOperatorDirectory } from '../src/services/integration/stockPreparation/confirmationQueue'

// The SERVER's own manifest, decision and posture, required live (the F-01 / `*-vocab-mirror` posture).
const nodeRequire = createRequire(import.meta.url)
const backendAccess = nodeRequire('../../../plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs') as {
  STOCK_PREP_WORKBENCH_CAPABILITIES: ReadonlyArray<{ capability: string; code: string; method: string; path: string; control: string | null }>
  grantedStockPrepCapabilities: (principal: string[]) => string[]
}
const backendOverview = nodeRequire('../../../plugins/plugin-integration-core/lib/stock-preparation-project-overview.cjs') as {
  projectOverviewPosture: (input: Record<string, unknown>) => { key: string; zh: string; en: string; tone: string }
}

const SCOPE = { tenantId: 'tenant-syn-s3', workspaceId: 'workspace-syn-s3' }
const PROJECT = 'PRJ-SYN-S3-01'
const PROJECT_READY = 'PRJ-SYN-S3-02'
const PROJECT_UNSTAMPED = 'PRJ-SYN-S3-03'
const PROJECT_MVP_ONLY = 'PRJ-SYN-S3-04'
const PROJECT_ARCHIVED = 'PRJ-SYN-S3-09'
const SHEET = 'sheet_syn_project_s3'
const FILL_VIEW = 'view_syn_fill_s3'
const TODO_VIEW = 'view_syn_todo_s3'
const OVERVIEW_SHEET = 'sheet_syn_overview_s3'
const OVERVIEW_ACTIVE_VIEW = 'view_syn_overview_active_s3'
const OVERVIEW_ARCHIVED_VIEW = 'view_syn_overview_archived_s3'
const SYN_OWNER = '合成负责人甲'
const SYN_NOTE = '合成备注一'
const SYN_DAY = '2026-11-30'
const REGISTRATION_VERSION = 'a'.repeat(64)
const COUNTS_AT = '2026-10-09T06:07:00.000Z'

const FLOOR = ['stock-prep:read', 'stock-prep:operate']
const S3_CAPABILITIES = ['projectFields.read', 'projectFields.update', 'projectOverview.refresh', 'projectOverview.ensure']
const READY_OVERVIEW = { status: 'ready' as const, sheetId: OVERVIEW_SHEET, activeViewId: OVERVIEW_ACTIVE_VIEW, archivedViewId: OVERVIEW_ARCHIVED_VIEW }

function ok(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status })
}

function refused(status: number, code: string, details?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'synthetic refusal with a value 合成负责人甲', ...(details ? { details } : {}) } }), { status })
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
    may: { create: false, archive: false, restore: false },
    ...overrides,
  }
}

function fieldsState(status: 'active' | 'archived' = 'active', overrides: Partial<StockPrepProjectFieldsState> = {}): StockPrepProjectFieldsState {
  return {
    status,
    registrationVersion: REGISTRATION_VERSION,
    fields: { responsibleLabel: SYN_OWNER, note: SYN_NOTE, plannedFinishOn: SYN_DAY },
    updatedAt: '2026-10-09T05:00:00.000Z',
    may: { update: status === 'active' },
    ...overrides,
  }
}

function refreshResult(overrides: Partial<StockPrepProjectOverviewRefreshResult> = {}): StockPrepProjectOverviewRefreshResult {
  return {
    fresh: true,
    sheetId: OVERVIEW_SHEET,
    activeViewId: OVERVIEW_ACTIVE_VIEW,
    archivedViewId: OVERVIEW_ARCHIVED_VIEW,
    projectCount: 3,
    countedCount: 3,
    unreadableCount: 0,
    boundedCount: 0,
    rowsCreated: 3,
    rowsUpdated: 0,
    rowsUnchanged: 0,
    rowsRemovedDuplicate: 0,
    rowsRemovedOrphan: 0,
    truncated: false,
    ledgerReady: true,
    countsAt: COUNTS_AT,
    ...overrides,
  }
}

function registryList(overview: Partial<NonNullable<StockPrepProjectTargetList['overview']>> = {}): StockPrepProjectTargetList {
  return {
    count: 1,
    limit: 200,
    items: [{ projectNo: PROJECT, status: 'active', sheetId: SHEET, rowCount: 12, activeRowCount: 10, countsBounded: false }],
    overview: { status: 'absent', sheetId: null, activeViewId: null, archivedViewId: null, ...overview },
  }
}

function dirRow(projectNo: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: null,
    projectNo,
    projectName: null,
    projectStatus: 'active',
    lastSyncRunId: null,
    snapshotBatchCount: 0,
    openExceptionCount: 0,
    heldLineCount: 0,
    readyLineCount: 0,
    pendingDecisionCount: 0,
    ...extra,
  }
}

/** Switch ON: registry rows carry `archived` / counts; one 「平台登记」-only row carries `archived: null`. */
function registryDirectory(): StockPreparationOperatorDirectory {
  return {
    tenantId: SCOPE.tenantId,
    directoryReady: true,
    ledgerReady: true,
    projectCount: 5,
    pendingProjectCount: 1,
    pullTargetReady: true,
    projects: [
      dirRow(PROJECT, { pendingDecisionCount: 2, archived: false, pulledRowCount: 12, missingComponentsCount: 0, sources: ['pull_target'] }),
      dirRow(PROJECT_READY, { archived: false, pulledRowCount: 40, missingComponentsCount: 0, sources: ['pull_target'] }),
      dirRow(PROJECT_UNSTAMPED, { archived: false, pulledRowCount: null, missingComponentsCount: null, sources: ['pull_target'] }),
      dirRow(PROJECT_MVP_ONLY, { projectId: 'p_syn_mvp', archived: null, pulledRowCount: null, missingComponentsCount: null, sources: ['mvp'] }),
      // Archived WITH a pending decision: 「已归档」 still wins.
      dirRow(PROJECT_ARCHIVED, { pendingDecisionCount: 1, archived: true, pulledRowCount: 30, missingComponentsCount: 0, sources: ['pull_target'] }),
    ],
  } as unknown as StockPreparationOperatorDirectory
}

/** Switch OFF: the S2 shape, no `archived` key anywhere. */
function legacyDirectory(): StockPreparationOperatorDirectory {
  return {
    tenantId: SCOPE.tenantId,
    directoryReady: true,
    ledgerReady: true,
    projectCount: 1,
    pendingProjectCount: 0,
    projects: [dirRow(PROJECT, { projectId: 'p_syn_1', sources: ['mvp'] })],
  } as unknown as StockPreparationOperatorDirectory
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

function testids(root: HTMLElement, id: string): HTMLElement[] {
  return Array.from(root.querySelectorAll(`[data-testid="${id}"]`)) as HTMLElement[]
}

async function press(root: HTMLElement, id: string): Promise<void> {
  const button = testid(root, id) as HTMLButtonElement | null
  expect(button, `${id} must render`).not.toBeNull()
  button!.click()
  await flush()
}

async function type(root: HTMLElement, id: string, value: string): Promise<void> {
  const input = testid(root, id) as HTMLInputElement | null
  expect(input, `${id} must render`).not.toBeNull()
  input!.value = value
  input!.dispatchEvent(new Event('input'))
  await nextTick()
}

function disabled(root: HTMLElement, id: string): boolean {
  return (testid(root, id) as HTMLButtonElement | HTMLInputElement | null)?.disabled === true
}

function callsOf(fragment: string): Array<{ path: string; method: string; body: unknown }> {
  return h.apiFetch.mock.calls
    .map(([path, init]) => ({ path: String(path), method: String((init as RequestInit | undefined)?.method ?? 'GET'), body: (init as RequestInit | undefined)?.body }))
    .filter((call) => call.path.includes(fragment))
}

/**
 * The board's API, switch ON, with the real project-target client: the plain directory, a board
 * 404, the sheet state, the registry list and the project-fields pair (answers configurable).
 */
function routeBoardApi(options: {
  target?: () => Response
  fieldsGet?: () => Response
  fieldsPut?: (body: unknown) => Response
  list?: () => Response
  directory?: () => Response
  context?: () => Response
} = {}): void {
  h.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = String(init?.method ?? 'GET')
    // Fix round 1 (R1): the HOST's own answer to "may this caller read the overview?".
    if (path.startsWith('/api/multitable/context')) return (options.context ?? (() => ok({ capabilities: { canRead: true } })))()
    if (path.includes('/target/project-fields')) {
      if (method === 'PATCH') return (options.fieldsPut ?? (() => refused(404, 'NOT_ROUTED_IN_THIS_SUITE')))(init?.body ? JSON.parse(String(init.body)) : null)
      return (options.fieldsGet ?? (() => ok(fieldsState())))()
    }
    if (path.includes('/project-targets')) return (options.list ?? (() => ok(registryList())))()
    if (path.includes('/operator/projects')) {
      return (options.directory ?? (() => ok({ tenantId: SCOPE.tenantId, directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] })))()
    }
    if (path.includes('/board')) return refused(404, 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND')
    if (/\/projects\/[^/]+\/target(\?|$)/.test(path)) return (options.target ?? (() => ok({ projectNo: PROJECT, ...targetState() })))()
    return refused(404, 'NOT_ROUTED_IN_THIS_SUITE')
  })
}

beforeEach(() => {
  h.locale = 'zh-CN'
  h.permissions = [...FLOOR]
  h.roles = []
  h.apiFetch.mockReset()
  h.routerReplace.mockReset()
  resetStockPreparationOperatorHomeDirectoryThrottle()
  try { window.localStorage.clear() } catch { /* jsdom always has it */ }
})

afterEach(() => {
  unmountAll()
  vi.clearAllMocks()
})

// ---------------------------------------------------------------------------
// PO-CLIENT
// ---------------------------------------------------------------------------

describe('PO-CLIENT — the project-fields and overview-refresh routes', () => {
  it('GET project-fields: the scope query, a strict clamp; `may.update` never true off an active sheet', async () => {
    h.apiFetch.mockImplementation(async () => ok({ projectNo: PROJECT, ...fieldsState() }))
    const api = createStockPreparationProjectTargetApi(SCOPE)
    const state = await api.getProjectFields!(PROJECT)
    expect(state).toEqual(fieldsState())
    expect(callsOf('/project-fields')).toEqual([{
      path: `/api/integration/stock-preparation/projects/${PROJECT}/target/project-fields?tenantId=${SCOPE.tenantId}&workspaceId=${SCOPE.workspaceId}`,
      method: 'GET',
      body: undefined,
    }])
    // Absent: fields null. Archived: `may.update` forced false whatever the payload says.
    expect(clampStockPrepProjectFieldsState({ status: 'absent', fields: null, updatedAt: null, may: { update: false } }))
      .toEqual({ status: 'absent', registrationVersion: null, fields: null, updatedAt: null, may: { update: false } })
    expect(clampStockPrepProjectFieldsState({ ...fieldsState('archived'), may: { update: true } })?.may.update).toBe(false)
    // Strict: an unknown status, a non-boolean `may.update`, or an existing sheet without fields is not a state.
    expect(clampStockPrepProjectFieldsState({ ...fieldsState(), status: 'deleted' })).toBeNull()
    expect(clampStockPrepProjectFieldsState({ ...fieldsState(), may: { update: 'yes' } })).toBeNull()
    expect(clampStockPrepProjectFieldsState({ ...fieldsState(), fields: null })).toBeNull()
    // A malformed day is not a day; an over-long text is not the text.
    expect(clampStockPrepProjectFieldsState({ ...fieldsState(), fields: { responsibleLabel: 'x'.repeat(81), note: null, plannedFinishOn: '30/11/2026' } })?.fields)
      .toEqual({ responsibleLabel: null, note: null, plannedFinishOn: null })
  })

  it('PATCH project-fields: NO query, send only edited keys and their originals, including null on first edit', async () => {
    h.apiFetch.mockImplementation(async () => ok({ projectNo: PROJECT, status: 'active', fields: { responsibleLabel: SYN_OWNER, note: 'n2', plannedFinishOn: null }, updatedAt: '2026-10-09T05:30:00.000Z', changed: ['note', 'plannedFinishOn'] }))
    const api = createStockPreparationProjectTargetApi(SCOPE)
    const saved = await api.updateProjectFields!(PROJECT, { note: '  n2 ', plannedFinishOn: '' }, fieldsState())
    expect(saved).toEqual({ status: 'active', fields: { responsibleLabel: SYN_OWNER, note: 'n2', plannedFinishOn: null }, updatedAt: '2026-10-09T05:30:00.000Z', changed: ['note', 'plannedFinishOn'] })
    await api.updateProjectFields!(PROJECT, { responsibleLabel: SYN_OWNER }, fieldsState('active', {
      fields: { responsibleLabel: null, note: null, plannedFinishOn: null },
    }))
    // A key outside the whitelist never leaves the browser.
    await api.updateProjectFields!(PROJECT, { note: null, sneaky: 'x' } as never, fieldsState())
    expect(callsOf('/project-fields')).toEqual([
      { path: `/api/integration/stock-preparation/projects/${PROJECT}/target/project-fields`, method: 'PATCH', body: JSON.stringify({ note: 'n2', plannedFinishOn: null, expected: { note: SYN_NOTE, plannedFinishOn: SYN_DAY }, expectedRegistrationVersion: REGISTRATION_VERSION }) },
      { path: `/api/integration/stock-preparation/projects/${PROJECT}/target/project-fields`, method: 'PATCH', body: JSON.stringify({ responsibleLabel: SYN_OWNER, expected: { responsibleLabel: null }, expectedRegistrationVersion: REGISTRATION_VERSION }) },
      { path: `/api/integration/stock-preparation/projects/${PROJECT}/target/project-fields`, method: 'PATCH', body: JSON.stringify({ note: null, expected: { note: SYN_NOTE }, expectedRegistrationVersion: REGISTRATION_VERSION }) },
    ])
    // The write only ever lands on an ACTIVE sheet; `changed` is clamped to the whitelist.
    expect(clampStockPrepProjectFieldsSaved({ status: 'archived', fields: {}, changed: [] })).toBeNull()
    expect(clampStockPrepProjectFieldsSaved({ status: 'active', fields: {}, changed: ['note', 'evil'] })?.changed).toEqual(['note'])
  })

  it('the patch is ONLY what changed — an untouched field is never sent, so a save cannot overwrite a colleague\'s column', async () => {
    const original = { responsibleLabel: SYN_OWNER, note: SYN_NOTE, plannedFinishOn: SYN_DAY }
    const draft = stockPrepProjectFieldsDraft(original)
    expect(stockPrepProjectFieldsChangedPatch(original, draft)).toEqual({})
    expect(stockPrepProjectFieldsChangedPatch(original, { ...draft, note: ` ${SYN_NOTE}  ` })).toEqual({})
    expect(stockPrepProjectFieldsChangedPatch(original, { ...draft, note: 'n2' })).toEqual({ note: 'n2' })
    expect(stockPrepProjectFieldsChangedPatch(original, { ...draft, plannedFinishOn: '' })).toEqual({ plannedFinishOn: null })
    expect(stockPrepProjectFieldsChangedPatch(null, { responsibleLabel: 'a', note: '', plannedFinishOn: '' })).toEqual({ responsibleLabel: 'a' })
    // Unchanged → NOTHING is sent.
    const update = vi.fn()
    const outcome = await saveStockPreparationProjectFields({ updateProjectFields: update } as unknown as StockPreparationProjectTargetApi, PROJECT, fieldsState(), draft)
    expect(outcome).toEqual({ kind: 'unchanged' })
    expect(update).not.toHaveBeenCalled()
  })

  it('POST refresh: NO query, an empty body, a strict clamp; a malformed 2xx is malformed, never a result', async () => {
    h.apiFetch.mockImplementation(async () => ok(refreshResult()))
    const api = createStockPreparationProjectTargetApi(SCOPE)
    expect(await api.refreshOverview!()).toEqual(refreshResult())
    expect(callsOf('/project-overview')).toEqual([{ path: '/api/integration/stock-preparation/project-overview/refresh', method: 'POST', body: '{}' }])
    expect(clampStockPrepProjectOverviewRefresh({ ...refreshResult(), sheetId: null })).toBeNull()
    expect(clampStockPrepProjectOverviewRefresh({ ...refreshResult(), countsAt: 'not a time' })).toBeNull()
    expect(clampStockPrepProjectOverviewRefresh({ ...refreshResult(), truncated: 'no' })).toBeNull()
    expect(clampStockPrepProjectOverviewRefresh({ ...refreshResult(), fresh: undefined })).toBeNull()
    // Fix round 1 (R6): the cooldown answer — nothing was done; strict on its two numbers.
    expect(clampStockPrepProjectOverviewRefresh({ fresh: false, cooldownSeconds: 60, retryAfterSeconds: 42 })).toEqual({ fresh: false, cooldownSeconds: 60, retryAfterSeconds: 42 })
    expect(clampStockPrepProjectOverviewRefresh({ fresh: false, cooldownSeconds: 60 })).toBeNull()
    // S3 follow-ups 2 (item 1): the after-INCOMPLETE cooldown keeps its flag — only the literal true.
    expect(clampStockPrepProjectOverviewRefresh({ fresh: false, cooldownSeconds: 15, retryAfterSeconds: 9, incomplete: true })).toStrictEqual({ fresh: false, cooldownSeconds: 15, retryAfterSeconds: 9, incomplete: true })
    expect(clampStockPrepProjectOverviewRefresh({ fresh: false, cooldownSeconds: 15, retryAfterSeconds: 9, incomplete: 'yes' })).toStrictEqual({ fresh: false, cooldownSeconds: 15, retryAfterSeconds: 9 })
    expect(clampStockPrepProjectOverviewRefresh({ fresh: false, cooldownSeconds: 60, retryAfterSeconds: 42 })).toStrictEqual({ fresh: false, cooldownSeconds: 60, retryAfterSeconds: 42 })
    h.apiFetch.mockImplementation(async () => ok({}))
    const malformed = await api.refreshOverview!().catch((caught) => caught)
    expect((malformed as StockPreparationProjectTargetCallError).malformed).toBe(true)
  })

  it('POST ensure (fix round 1, R6): NO query, an empty body, a strict clamp on the handle and `created`', async () => {
    h.apiFetch.mockImplementation(async () => ok({ sheetId: OVERVIEW_SHEET, created: true, activeViewId: OVERVIEW_ACTIVE_VIEW, archivedViewId: OVERVIEW_ARCHIVED_VIEW, grant: { attempted: true, skipped: null, roleCount: 2, granted: 2, alreadyGranted: 0 } }))
    const api = createStockPreparationProjectTargetApi(SCOPE)
    expect(await api.ensureOverview!()).toEqual({ sheetId: OVERVIEW_SHEET, created: true, activeViewId: OVERVIEW_ACTIVE_VIEW, archivedViewId: OVERVIEW_ARCHIVED_VIEW, grant: { attempted: true, skipped: null, roleCount: 2, granted: 2, alreadyGranted: 0 } })
    expect(callsOf('/project-overview')).toEqual([{ path: '/api/integration/stock-preparation/project-overview/ensure', method: 'POST', body: '{}' }])
    expect(clampStockPrepProjectOverviewEnsure({ created: true })).toBeNull()
    expect(clampStockPrepProjectOverviewEnsure({ sheetId: OVERVIEW_SHEET })).toBeNull()
  })

  it('the readability probe (fix round 1, R1) asks the HOST\'s multitable context and believes only an explicit canRead: true', async () => {
    const api = createStockPreparationProjectTargetApi(SCOPE)
    const handles = { sheetId: OVERVIEW_SHEET, viewId: OVERVIEW_ACTIVE_VIEW }
    h.apiFetch.mockImplementation(async () => ok({ capabilities: { canRead: true, canEditRecord: false } }))
    expect(await api.probeOverviewReadable!(handles)).toBe(true)
    expect(callsOf('/api/multitable/context').map((call) => call.path)).toEqual([`/api/multitable/context?sheetId=${OVERVIEW_SHEET}&viewId=${OVERVIEW_ACTIVE_VIEW}`])
    for (const answer of [() => refused(403, 'FORBIDDEN'), () => ok({ capabilities: { canRead: false } }), () => ok({ capabilities: {} }), () => ok({}), () => new Response('not json', { status: 200 })]) {
      h.apiFetch.mockImplementation(async () => answer())
      expect(await api.probeOverviewReadable!(handles)).toBe(false)
    }
    h.apiFetch.mockImplementation(async () => { throw new Error('network down') })
    expect(await api.probeOverviewReadable!(handles)).toBe(false)
    expect(await probeStockPreparationProjectOverviewReadable(api, null)).toBe(false)
  })

  it('all three answer the switch-off 404 as DISABLED; a 422 names the FIELD (whitelisted) and never carries the value', async () => {
    h.apiFetch.mockImplementation(async () => refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'))
    const api = createStockPreparationProjectTargetApi(SCOPE)
    for (const call of [() => api.getProjectFields!(PROJECT), () => api.updateProjectFields!(PROJECT, { note: 'x' }, fieldsState()), () => api.refreshOverview!(), () => api.ensureOverview!()]) {
      const error = await call().catch((caught) => caught)
      expect(isStockPrepProjectSheetsDisabled(error)).toBe(true)
    }
    h.apiFetch.mockImplementation(async () => refused(422, 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID', { field: 'plannedFinishOn' }))
    const invalid = await api.updateProjectFields!(PROJECT, { plannedFinishOn: '2026-02-30' }, fieldsState()).catch((caught) => caught) as StockPreparationProjectTargetCallError
    expect([invalid.status, invalid.code, invalid.field]).toEqual([422, 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID', 'plannedFinishOn'])
    expect(invalid.message).not.toContain(SYN_OWNER)
    expect(invalid.message).not.toContain('2026-02-30')
    h.apiFetch.mockImplementation(async () => refused(422, 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID', { field: 'password' }))
    const foreign = await api.updateProjectFields!(PROJECT, { note: 'x' }, fieldsState()).catch((caught) => caught) as StockPreparationProjectTargetCallError
    expect(foreign.field).toBeNull()
  })

  it('the registry list gains `overview` handles and the per-item counts — tolerant of an older server', () => {
    const list = clampStockPrepProjectTargetList({
      items: [{ projectNo: PROJECT, status: 'active', sheetId: SHEET, rowCount: 12, activeRowCount: 10, countsBounded: false, missingComponentsCount: 2, procurementOpenCount: 5, warehouseOpenCount: 7, lastPullAt: '2026-12-25T01:02:03.000Z', lastPullCode: 'TARGET_SCHEMA_INCOMPLETE' }],
      limit: 200,
      overview: { ...READY_OVERVIEW },
    })!
    expect(list.overview).toEqual(READY_OVERVIEW)
    expect(list.items[0]).toMatchObject({ missingComponentsCount: 2, procurementOpenCount: 5, warehouseOpenCount: 7, lastPullAt: '2026-12-25T01:02:03.000Z', lastPullCode: 'TARGET_SCHEMA_INCOMPLETE' })
    const older = clampStockPrepProjectTargetList({ items: [{ projectNo: PROJECT, status: 'active', sheetId: SHEET }], limit: 200 })!
    expect(older.overview).toEqual({ status: 'unavailable', sheetId: null, activeViewId: null, archivedViewId: null })
    // Fix round 1 (R8b): handles are honoured ONLY with `status: 'ready'` — any other status carries none.
    for (const status of ['absent', 'not_stamped', 'unavailable', 'bogus', undefined]) {
      const list2 = clampStockPrepProjectTargetList({ items: [], limit: 200, overview: { ...READY_OVERVIEW, status } })!
      expect(list2.overview?.sheetId, String(status)).toBeNull()
      expect(list2.overview?.activeViewId, String(status)).toBeNull()
    }
    expect(clampStockPrepProjectTargetList({ items: [], limit: 200, overview: { status: 'ready', sheetId: null } })!.overview?.status).toBe('unavailable')
    expect(older.items[0]).toMatchObject({ missingComponentsCount: null, procurementOpenCount: null, warehouseOpenCount: null, lastPullAt: null, lastPullCode: null })
  })

  it('every S3 refusal code is in the project-sheet code list and has its own two-line zh + en sentence', () => {
    for (const code of [
      'STOCK_PREPARATION_PROJECT_FIELDS_INVALID',
      'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT',
      'STOCK_PREPARATION_PROJECT_OVERVIEW_NOT_STAMPED',
      'STOCK_PREPARATION_PROJECT_OVERVIEW_SCHEMA_INCOMPLETE',
      'STOCK_PREPARATION_PROJECT_OVERVIEW_PROVISIONING_UNAVAILABLE',
      // Fix round 1.
      'STOCK_PREPARATION_PROJECT_OVERVIEW_ABSENT',
      'STOCK_PREPARATION_PROJECT_OVERVIEW_HOST_UNSUPPORTED',
      'STOCK_PREPARATION_PROJECT_ROUTE_FAILED',
      // Fix round 2 (F4): the refresh that found another overview update running.
      'STOCK_PREPARATION_PROJECT_OVERVIEW_BUSY',
      // S3 follow-up C: the refresh that could not write every project.
      'STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE',
    ]) {
      expect(STOCK_PREP_PROJECT_TARGET_ERROR_CODES).toContain(code)
      const entry = STOCK_PREP_ERROR_PLAIN[code]
      expect(entry, code).toBeTruthy()
      expect(entry).not.toBe(STOCK_PREP_ERROR_GENERIC)
      for (const key of ['zh', 'en', 'zhNext', 'enNext'] as const) {
        expect(String(entry[key] ?? '').trim().length, `${code}.${key}`).toBeGreaterThan(0)
      }
    }
    // The archived lines never say the grid is frozen (S4 fix round 1 holds for S3's words too).
    for (const key of ['fields_archived_readonly', 'fields_archived_refused'] as const) {
      const entry = STOCK_PREP_PROJECT_OVERVIEW_PLAIN[key]
      expect(`${entry.zh}${entry.zhNext ?? ''}`, key).toContain('填写')
      expect(`${entry.en}${entry.enNext ?? ''}`.toLowerCase(), key).toContain('fill')
    }
  })
})

// ---------------------------------------------------------------------------
// PO-COPY — the refresh result line, counts only
// ---------------------------------------------------------------------------

describe('PO-COPY — the refresh result line', () => {
  it('「已刷新 N 个项目（截至 hh:mm）」, plus the unreadable and truncated clauses only when they apply', () => {
    const clock = stockPrepClockText(COUNTS_AT)
    expect(stockPrepProjectOverviewRefreshText({ projectCount: 7, unreadableCount: 0, truncated: false, countsAt: COUNTS_AT }))
      .toEqual({ zh: `已刷新 7 个项目（截至 ${clock}）。`, en: `Refreshed 7 project(s) (as of ${clock}).` })
    const both = stockPrepProjectOverviewRefreshText({ projectCount: 200, unreadableCount: 2, truncated: true, countsAt: COUNTS_AT })
    expect(both).toEqual({
      zh: `已刷新 200 个项目（截至 ${clock}）;本次计数读取有 2 次未成功,请查看各项目的「截至」时间。${STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_truncated.zh}`,
      en: `Refreshed 200 project(s) (as of ${clock}); 2 count read attempt(s) failed; check each project's "as of" time. ${STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_truncated.en}`,
    })
    expect(stockPrepProjectOverviewRefreshText({ projectCount: 1, unreadableCount: null, truncated: false, countsAt: 'not a time' }))
      .toEqual({ zh: '已刷新 1 个项目。', en: 'Refreshed 1 project(s).' })
  })

  it('one project with two unreadable recounts reports two failed attempts, preserving the registered project count', () => {
    const clock = stockPrepClockText(COUNTS_AT)
    expect(stockPrepProjectOverviewRefreshText({ projectCount: 1, unreadableCount: 2, truncated: false, countsAt: COUNTS_AT })).toEqual({
      zh: `已刷新 1 个项目（截至 ${clock}）;本次计数读取有 2 次未成功,请查看各项目的「截至」时间。`,
      en: `Refreshed 1 project(s) (as of ${clock}); 2 count read attempt(s) failed; check each project's "as of" time.`,
    })
  })

  it('one failed count read attempt may have healed later and does not assert that the final numbers stayed stale', () => {
    const clock = stockPrepClockText(COUNTS_AT)
    expect(stockPrepProjectOverviewRefreshText({ projectCount: 1, unreadableCount: 1, truncated: false, countsAt: COUNTS_AT })).toEqual({
      zh: `已刷新 1 个项目（截至 ${clock}）;本次计数读取有 1 次未成功,请查看各项目的「截至」时间。`,
      en: `Refreshed 1 project(s) (as of ${clock}); 1 count read attempt(s) failed; check each project's "as of" time.`,
    })
  })
})

// ---------------------------------------------------------------------------
// PO-MIRROR
// ---------------------------------------------------------------------------

describe('PO-MIRROR — the web posture and the plugin\'s `projectOverviewPosture` are the same predicate', () => {
  const MATRIX: StockPrepPostureInput[] = [
    { archived: true, pendingDecisionCount: 3 },
    { archived: true, pendingDecisionCount: 1, missingComponentsCount: 2, pulledRowCount: 10 },
    { archived: true, missingComponentsCount: 2 },
    { archived: true, pulledRowCount: 10 },
    { archived: true },
    { archived: false, pendingDecisionCount: 1 },
    { pendingDecisionCount: 5, missingComponentsCount: 2, pulledRowCount: 9 },
    { pendingDecisionCount: 12 },
    { missingComponentsCount: 1 },
    { archived: false, missingComponentsCount: 4, pulledRowCount: 20 },
    { pulledRowCount: 1 },
    { archived: false, pulledRowCount: 1200 },
    { pendingDecisionCount: 0, missingComponentsCount: 0, pulledRowCount: 7 },
    {},
    { archived: false, pendingDecisionCount: 0, missingComponentsCount: 0, pulledRowCount: 0 },
    { archived: false },
    // Batch-refresh step 4 PR-5 (design §11, plan §5.3 U01): the refresh-state branch, every token, both sides.
    { pulledRowCount: 4, refreshStatus: 'not_governed' },
    { pulledRowCount: 4, refreshStatus: 'complete', refreshSettled: true },
    { pulledRowCount: 4, refreshStatus: 'complete' },
    { pulledRowCount: 4, refreshStatus: 'complete', refreshSettled: false },
    { pulledRowCount: 4, refreshStatus: 'pending_confirmation', refreshPendingConfirmCount: 3 },
    { pulledRowCount: 4, refreshStatus: 'pending_confirmation' },
    { pulledRowCount: 4, refreshStatus: 'confirmed_pending_execution' },
    { pulledRowCount: 4, refreshStatus: 'executing' },
    { pulledRowCount: 4, refreshStatus: 'failed_pending_recovery' },
    { pulledRowCount: 4, refreshStatus: 'executed_pending_settlement' },
    { pulledRowCount: 4, refreshStatus: 'change_pending_review' },
    { pulledRowCount: 4, refreshStatus: 'unreadable' },
    { pulledRowCount: 4, refreshStatus: 'some_future_token' },
    { pulledRowCount: 0, refreshStatus: 'pending_confirmation', refreshPendingConfirmCount: 1 },
    { archived: true, pulledRowCount: 4, refreshStatus: 'failed_pending_recovery' },
    { pendingDecisionCount: 2, pulledRowCount: 4, refreshStatus: 'failed_pending_recovery' },
    { missingComponentsCount: 1, pulledRowCount: 4, refreshStatus: 'executing' },
    // The last pull did not write everything: three words, and every neighbour that must not get one of them.
    { pulledRowCount: 100, lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' },
    { pulledRowCount: 0, lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' },
    { pulledRowCount: 4, lastPullOutcome: 'failed', lastPullCode: 'SELECT_OPTION_NOT_FOUND' },
    { pulledRowCount: 0, lastPullOutcome: 'failed', lastPullCode: 'SELECT_OPTION_NOT_FOUND' },
    { pulledRowCount: 4, lastPullOutcome: 'previewed', lastPullCode: 'STOCK_PREP_PULL_HELD' },
    { pulledRowCount: 0, lastPullOutcome: 'previewed', lastPullCode: 'STOCK_PREP_PULL_HELD' },
    { pulledRowCount: 4, lastPullOutcome: 'previewed', lastPullCode: null },
    { pulledRowCount: 4, lastPullOutcome: 'applied', lastPullCode: null },
    { pulledRowCount: 4, lastPullOutcome: 'refused', lastPullCode: 'TABLE_ACTION_PLAN_CHANGED' },
    { pulledRowCount: 4, lastPullOutcome: null, lastPullCode: null },
    { archived: true, pulledRowCount: 4, lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' },
    { pendingDecisionCount: 2, pulledRowCount: 4, lastPullOutcome: 'previewed', lastPullCode: 'STOCK_PREP_PULL_HELD' },
    { pulledRowCount: 4, refreshStatus: 'complete', refreshSettled: true, lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' },
    { pulledRowCount: 4, refreshStatus: 'not_governed', lastPullOutcome: 'failed', lastPullCode: 'STOCK_PREP_LARGE_WRITE_UNFINISHED' },
  ]

  it('drives both with the same inputs and asserts key / zh / en / tone equal', () => {
    expect(MATRIX.length).toBeGreaterThanOrEqual(12)
    const keys = new Set<string>()
    for (const input of MATRIX) {
      const web = stockPrepPosture(input)
      const server = backendOverview.projectOverviewPosture({ ...input })
      const pick = (p: { key: string; zh: string; en: string; tone: string }) => ({ key: p.key, zh: p.zh, en: p.en, tone: p.tone })
      expect(pick(web), JSON.stringify(input)).toEqual(pick(server))
      keys.add(web.key)
    }
    // Anti-vacuity: the matrix reaches all seven overview states (PR-5 adds the blocked refresh state).
    expect([...keys].sort()).toEqual(['archived', 'blocked', 'blocked_pull_state', 'not_pulled', 'pending_decision', 'pull_incomplete', 'ready'])
  })

  it('says 「可以导出」 only when nothing says that the last pull is missing from the table', () => {
    const word = (lastPullOutcome: string | null, lastPullCode: string | null, pulledRowCount = 4) =>
      stockPrepPosture({ pulledRowCount, lastPullOutcome, lastPullCode }).zh
    expect(word('failed', 'STOCK_PREP_LARGE_WRITE_UNFINISHED')).toBe('上次没有写完')
    // The rows of a write that broke off may not have been counted yet.
    expect(word('failed', 'STOCK_PREP_LARGE_WRITE_UNFINISHED', 0)).toBe('上次没有写完')
    expect(word('failed', 'SELECT_OPTION_NOT_FOUND')).toBe('有些行没有写进去')
    expect(word('previewed', 'STOCK_PREP_PULL_HELD')).toBe('上次拉取未写入')
    // A first pull that reached nothing is not 「还没拉过」.
    expect(word('previewed', 'STOCK_PREP_PULL_HELD', 0)).toBe('上次拉取未写入')
    expect(word('failed', 'SELECT_OPTION_NOT_FOUND', 0)).toBe('有些行没有写进去')
    expect(word('previewed', null, 0)).toBe('还没拉过')
    // A preview the person did not write, a finished pull, and a project from before the codes existed.
    expect(word('previewed', null)).toBe('可以导出')
    expect(word('applied', null)).toBe('可以导出')
    expect(word(null, null)).toBe('可以导出')
  })

  it('PR-5 (U01 / C04): no unfinished or unreadable refresh state is ever 「可以导出」 on either side, whatever the pulled count; only not_governed and a SETTLED complete are', () => {
    const blocked = ['pending_confirmation', 'confirmed_pending_execution', 'executing', 'failed_pending_recovery', 'executed_pending_settlement', 'change_pending_review', 'unreadable', 'some_future_token']
    for (const refreshStatus of blocked) {
      for (const pulledRowCount of [0, 1, 1200]) {
        const input = { pulledRowCount, refreshStatus, refreshSettled: true }
        expect(stockPrepPosture(input).key, JSON.stringify(input)).toBe('blocked_pull_state')
        expect(backendOverview.projectOverviewPosture(input).key, JSON.stringify(input)).toBe('blocked_pull_state')
      }
    }
    // `complete` without a settlement is 「待核对」, never 「可以导出」 — on both sides, with the same words.
    expect(stockPrepPosture({ pulledRowCount: 9, refreshStatus: 'complete' })).toEqual({ key: 'blocked_pull_state', zh: '待核对', en: 'Awaiting check', tone: 'warning' })
    expect(backendOverview.projectOverviewPosture({ pulledRowCount: 9, refreshStatus: 'complete' })).toEqual({ key: 'blocked_pull_state', zh: '待核对', en: 'Awaiting check', tone: 'warning' })
    expect(stockPrepPosture({ pulledRowCount: 9, refreshStatus: 'complete', refreshSettled: true }).key).toBe('ready')
    expect(stockPrepPosture({ pulledRowCount: 9, refreshStatus: 'not_governed' }).key).toBe('ready')
    // The words name the state: 「待确认 N 件」 carries the count, the others their fixed wording.
    expect(stockPrepPosture({ pulledRowCount: 9, refreshStatus: 'pending_confirmation', refreshPendingConfirmCount: 2 }).zh).toBe('待确认 2 件')
    expect(stockPrepPosture({ pulledRowCount: 9, refreshStatus: 'unreadable' }).zh).toBe('状态读取失败')
    expect(stockPrepPosture({ pulledRowCount: 9, refreshStatus: 'change_pending_review' }).zh).toBe('变更待复核')
  })

  it('「已归档」 comes FIRST — even over a pending decision, on both sides', () => {
    const input = { archived: true, pendingDecisionCount: 4, missingComponentsCount: 3, pulledRowCount: 2 }
    expect(stockPrepPosture(input)).toEqual({ key: 'archived', zh: '已归档', en: 'Archived', tone: 'neutral' })
    expect(backendOverview.projectOverviewPosture(input)).toEqual({ key: 'archived', zh: '已归档', en: 'Archived', tone: 'neutral' })
  })
})

// ---------------------------------------------------------------------------
// PO-HOME
// ---------------------------------------------------------------------------

describe('PO-HOME — 今天要处理: the archived section, real postures, 刷新 / 打开项目总览', () => {
  it('registry rows carry real postures; the archived one leaves the main list; an unstamped row stays honest', () => {
    const cards = buildOperatorHomeCards(registryDirectory().projects, [])
    const byNo = Object.fromEntries(cards.map((card) => [card.projectNo, card]))
    expect(byNo[PROJECT].posture.key).toBe('pending_decision')
    expect(byNo[PROJECT_READY].posture.key).toBe('ready')
    expect(byNo[PROJECT_READY].postureFromMemory).toBe(false)
    // Counts not stamped yet (null): neither 「还没拉过」 nor 「可以导出」 can be claimed.
    expect(byNo[PROJECT_UNSTAMPED].posture.key).toBe('unknown')
    expect(byNo[PROJECT_MVP_ONLY].posture.key).toBe('unknown')
    expect(byNo[PROJECT_ARCHIVED].posture.key).toBe('archived')
    expect(byNo[PROJECT_ARCHIVED].archived).toBe(true)
    const { active, archived } = partitionOperatorHomeCards(cards)
    expect(archived.map((card) => card.projectNo)).toEqual([PROJECT_ARCHIVED])
    expect(active.map((card) => card.projectNo)).not.toContain(PROJECT_ARCHIVED)
    // Switch off: the S2 merge, untouched — no `archived` anywhere, `unknown` as before.
    const legacy = buildOperatorHomeCards(legacyDirectory().projects, [])
    expect(legacy.map((card) => [card.posture.key, card.archived])).toEqual([['unknown', false]])
  })

  it('the main list excludes archived; 「已归档（N）」 is collapsed below it, each row tagged 「已归档」', async () => {
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true, projectTargets: registryList() })
    await flush()
    const mainNos = testids(root, 'stock-prep-operator-home-card').map((card) => card.dataset.projectNo)
    expect(mainNos).not.toContain(PROJECT_ARCHIVED)
    expect(mainNos).toContain(PROJECT)
    const section = testid(root, 'stock-prep-operator-home-archived') as HTMLDetailsElement | null
    expect(section).not.toBeNull()
    expect(section!.tagName).toBe('DETAILS')
    expect(section!.open, 'collapsed by default').toBe(false)
    expect(testid(root, 'stock-prep-operator-home-archived-summary')?.textContent?.trim()).toBe('已归档（1）')
    const archivedRows = testids(root, 'stock-prep-operator-home-archived-card')
    expect(archivedRows.map((row) => row.dataset.projectNo)).toEqual([PROJECT_ARCHIVED])
    expect(testid(archivedRows[0], 'stock-prep-operator-home-archived-tag')?.textContent?.trim()).toBe('已归档')
    // The five chips count the MAIN list only: 「全部」 = 4, not 5.
    expect(testid(root, 'stock-prep-operator-home-filter-all')?.textContent).toContain('4')
  })

  it('no archived project → no archived section at all; English heading reads "Archived (N)"', async () => {
    let root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true })
    await flush()
    expect(testid(root, 'stock-prep-operator-home-archived')).toBeNull()
    unmountAll()
    h.locale = 'en-US'
    root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true })
    await flush()
    expect(testid(root, 'stock-prep-operator-home-archived-summary')?.textContent?.trim()).toBe('Archived (1)')
  })

  it('a tenant whose every project is archived is not told 「这里还没有您的项目」', async () => {
    const directory = { ...registryDirectory(), projects: [dirRow(PROJECT_ARCHIVED, { archived: true, pulledRowCount: 3, missingComponentsCount: 0 })] }
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory, directoryLoaded: true })
    await flush()
    expect(testid(root, 'stock-prep-operator-home-empty')?.dataset.emptyState).not.toBe('no_projects')
    expect(testid(root, 'stock-prep-operator-home-archived')).not.toBeNull()
  })

  it('刷新项目总览: busy while in flight, then 「已刷新 N 个项目（截至 hh:mm）」; the open link is offered once the host says it is readable', async () => {
    let resolveRefresh: (value: StockPrepProjectOverviewRefreshResult) => void = () => undefined
    const refreshOverview = vi.fn(() => new Promise<StockPrepProjectOverviewRefreshResult>((resolve) => { resolveRefresh = resolve }))
    const probeOverviewReadable = vi.fn(async () => true)
    const onOverviewRefreshed = vi.fn()
    const onOpenMultitable = vi.fn()
    const root = mount(StockPreparationOperatorHome as Component, {
      scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true, projectTargets: registryList(READY_OVERVIEW),
      canRefreshOverview: true, targetApi: { refreshOverview, probeOverviewReadable } as unknown as StockPreparationProjectTargetApi,
      onOverviewRefreshed, onOpenMultitable,
    })
    await flush()
    // The host was ASKED (R1) about exactly the overview's handles.
    expect(probeOverviewReadable).toHaveBeenCalledWith({ sheetId: OVERVIEW_SHEET, viewId: OVERVIEW_ACTIVE_VIEW })
    ;(testid(root, 'stock-prep-project-overview-refresh') as HTMLButtonElement).click()
    await nextTick()
    expect(disabled(root, 'stock-prep-project-overview-refresh')).toBe(true)
    expect(testid(root, 'stock-prep-project-overview-refresh')?.textContent).toContain('正在刷新')
    ;(testid(root, 'stock-prep-project-overview-refresh') as HTMLButtonElement).click()
    expect(refreshOverview).toHaveBeenCalledTimes(1)
    resolveRefresh(refreshResult())
    await flush()
    expect(disabled(root, 'stock-prep-project-overview-refresh')).toBe(false)
    const clock = stockPrepClockText(COUNTS_AT)!
    expect(clock).toMatch(/^\d{2}:\d{2}$/)
    const result = testid(root, 'stock-prep-project-overview-result')
    expect(result?.dataset.result).toBe('done')
    expect(result?.textContent).toContain(`已刷新 3 个项目（截至 ${clock}）`)
    expect(onOverviewRefreshed).toHaveBeenCalledWith(refreshResult())
    await press(root, 'stock-prep-project-overview-open')
    expect(onOpenMultitable).toHaveBeenCalledWith({ sheetId: OVERVIEW_SHEET, viewId: OVERVIEW_ACTIVE_VIEW })
  })

  it('a refused refresh shows the refusal\'s own plain line and code; DISABLED reads as the switch-off sentence', async () => {
    for (const [code, status] of [['STOCK_PREPARATION_PROJECT_OVERVIEW_NOT_STAMPED', 409], ['STOCK_PREPARATION_PROJECT_OVERVIEW_ABSENT', 409], ['STOCK_PREPARATION_PROJECT_OVERVIEW_HOST_UNSUPPORTED', 503], ['STOCK_PREPARATION_PROJECT_OVERVIEW_BUSY', 409], ['STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE', 503], ['STOCK_PREPARATION_PROJECT_SHEETS_DISABLED', 404]] as const) {
      const refreshOverview = vi.fn(async () => { throw new StockPreparationProjectTargetCallError(status, 'POST', { code }) })
      const root = mount(StockPreparationOperatorHome as Component, {
        scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true, projectTargets: registryList(READY_OVERVIEW),
        canRefreshOverview: true, targetApi: { refreshOverview } as unknown as StockPreparationProjectTargetApi,
      })
      await flush()
      await press(root, 'stock-prep-project-overview-refresh')
      const result = testid(root, 'stock-prep-project-overview-result')
      expect(result?.dataset.result, code).toBe('refused')
      expect(result?.textContent, code).toContain(STOCK_PREP_ERROR_PLAIN[code].zh)
      expect(result?.textContent, code).toContain(code)
      unmountAll()
    }
  })

  it('a refresh inside the server\'s cooldown says so and does nothing else (fix round 1, R6)', async () => {
    const refreshOverview = vi.fn(async () => ({ fresh: false as const, cooldownSeconds: 60, retryAfterSeconds: 37 }))
    const onOverviewRefreshed = vi.fn()
    const root = mount(StockPreparationOperatorHome as Component, {
      scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true, projectTargets: registryList(READY_OVERVIEW),
      canRefreshOverview: true, targetApi: { refreshOverview } as unknown as StockPreparationProjectTargetApi, onOverviewRefreshed,
    })
    await flush()
    await press(root, 'stock-prep-project-overview-refresh')
    const result = testid(root, 'stock-prep-project-overview-result')
    expect(result?.dataset.result).toBe('cooled')
    expect(result?.textContent).toContain(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_cooled.zh)
    expect(onOverviewRefreshed).not.toHaveBeenCalled()
  })

  it('S3 follow-ups 2 (item 1): the cooldown after an INCOMPLETE refresh says the overview is NOT current — never 「数字已经是最新的」', async () => {
    const refreshOverview = vi.fn(async () => ({ fresh: false as const, cooldownSeconds: 15, retryAfterSeconds: 9, incomplete: true as const }))
    const onOverviewRefreshed = vi.fn()
    const root = mount(StockPreparationOperatorHome as Component, {
      scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true, projectTargets: registryList(READY_OVERVIEW),
      canRefreshOverview: true, targetApi: { refreshOverview } as unknown as StockPreparationProjectTargetApi, onOverviewRefreshed,
    })
    await flush()
    await press(root, 'stock-prep-project-overview-refresh')
    const result = testid(root, 'stock-prep-project-overview-result')
    expect(result?.dataset.result).toBe('cooled')
    expect(result?.textContent).toContain(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_cooled_incomplete.zh)
    expect(result?.textContent).not.toContain(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_cooled.zh)
    expect(result?.textContent).not.toContain('数字已经是最新的')
    expect(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_cooled_incomplete.zh).toContain('还不是最新的')
    expect(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_cooled_incomplete.en).toContain('not current')
    expect(onOverviewRefreshed).not.toHaveBeenCalled()
  })

  it('S3 follow-ups 2 (item 2): the INCOMPLETE next step promises only what survives a server restart — a later refresh redoes every project; nothing is said to be "remembered"', () => {
    const entry = STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE
    expect(entry.zhNext).toContain('有项目没写进去,稍后再点「刷新项目总览」会重做全部项目')
    expect(entry.zhNext).not.toMatch(/记下|记住|记着/)
    expect(entry.enNext).toContain('redoes every project')
    expect(String(entry.enNext).toLowerCase()).not.toMatch(/remember/)
  })

  it('S3 follow-ups 2 fix round 2: the BUSY next step never promises the overview will be current — the running update can itself end INCOMPLETE', () => {
    const entry = STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_PROJECT_OVERVIEW_BUSY
    expect(entry.zhNext).toContain('稍等一会儿再点「刷新项目总览」')
    expect(entry.zhNext).not.toContain('最新')
    expect(entry.enNext).toContain('Refresh the project overview')
    expect(String(entry.enNext).toLowerCase()).not.toContain('current')
  })

  it('「打开项目总览」 is offered ONLY when the host says this caller can read the overview (fix round 1, R1); never for a non-ready handle', async () => {
    const onOpenMultitable = vi.fn()
    // (a) readable: a floor operator WITHOUT the refresh right gets the link (a deep link grants nothing).
    let probe = vi.fn(async () => true)
    let root = mount(StockPreparationOperatorHome as Component, {
      scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true,
      projectTargets: registryList(READY_OVERVIEW), targetApi: { probeOverviewReadable: probe } as unknown as StockPreparationProjectTargetApi,
      onOpenMultitable,
    })
    await flush()
    expect(testid(root, 'stock-prep-project-overview-refresh')).toBeNull()
    await press(root, 'stock-prep-project-overview-open')
    expect(onOpenMultitable).toHaveBeenCalledWith({ sheetId: OVERVIEW_SHEET, viewId: OVERVIEW_ACTIVE_VIEW })
    unmountAll()
    // (b) the host says NO (no read grant on the overview): no link, however the handles look.
    probe = vi.fn(async () => false)
    root = mount(StockPreparationOperatorHome as Component, {
      scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true,
      projectTargets: registryList(READY_OVERVIEW), targetApi: { probeOverviewReadable: probe } as unknown as StockPreparationProjectTargetApi,
    })
    await flush()
    expect(probe).toHaveBeenCalledTimes(1)
    expect(testid(root, 'stock-prep-project-overview-open')).toBeNull()
    unmountAll()
    // (c) handles without a READY status (or half handles): no probe, no link.
    for (const overview of [{ ...READY_OVERVIEW, status: 'not_stamped' as const }, { status: 'ready' as const, sheetId: OVERVIEW_SHEET, activeViewId: null, archivedViewId: null }]) {
      probe = vi.fn(async () => true)
      root = mount(StockPreparationOperatorHome as Component, {
        scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true, projectTargets: registryList(overview),
        targetApi: { probeOverviewReadable: probe } as unknown as StockPreparationProjectTargetApi,
      })
      await flush()
      expect(probe).not.toHaveBeenCalled()
      expect(testid(root, 'stock-prep-project-overview-open')).toBeNull()
      unmountAll()
    }
    root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: legacyDirectory(), directoryLoaded: true, canRefreshOverview: true })
    await flush()
    expect(testid(root, 'stock-prep-project-overview-refresh')).toBeNull()
    expect(testid(root, 'stock-prep-project-overview-open')).toBeNull()
  })

  it('the board routes 「打开项目总览」 as-is and 「打开备料多维表」 through its fill-target resolver, unchanged', async () => {
    const list = registryList(READY_OVERVIEW)
    const targetApi = {
      get: vi.fn(async () => targetState()),
      create: vi.fn(async () => { throw new Error('unexpected create') }),
      list: vi.fn(async () => list),
      probeOverviewReadable: vi.fn(async () => true),
    } as StockPreparationProjectTargetApi
    routeBoardApi({ directory: () => ok({ ...legacyDirectory(), fillTarget: { sheetId: 'sheet_syn_env', viewId: 'view_syn_env' } }) })
    const onOpenMultitable = vi.fn()
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectTargetApi: targetApi, onOpenMultitable })
    await flush()
    await press(root, 'stock-prep-project-overview-open')
    expect(onOpenMultitable).toHaveBeenLastCalledWith({ sheetId: OVERVIEW_SHEET, viewId: OVERVIEW_ACTIVE_VIEW })
    await press(root, 'stock-prep-operator-home-open-multitable')
    expect(onOpenMultitable).toHaveBeenLastCalledWith({ sheetId: 'sheet_syn_env', viewId: 'view_syn_env' })
  })
})

// ---------------------------------------------------------------------------
// PO-BOARD
// ---------------------------------------------------------------------------

describe('PO-BOARD — 项目备料页\'s project-level fields', () => {
  it('active: the three fields render; 保存 is disabled until something changes and then sends ONLY that key', async () => {
    let putBody: unknown = null
    routeBoardApi({
      fieldsPut: (body) => {
        putBody = body
        return ok({ projectNo: PROJECT, status: 'active', fields: { responsibleLabel: SYN_OWNER, note: 'n2', plannedFinishOn: SYN_DAY }, updatedAt: '2026-10-09T05:30:00.000Z', changed: ['note'] })
      },
    })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    const form = testid(root, 'stock-prep-project-fields')
    expect(form?.dataset.fieldsStatus).toBe('active')
    expect((testid(root, 'stock-prep-project-fields-responsible') as HTMLInputElement).value).toBe(SYN_OWNER)
    expect((testid(root, 'stock-prep-project-fields-note') as HTMLInputElement).value).toBe(SYN_NOTE)
    expect((testid(root, 'stock-prep-project-fields-planned-finish') as HTMLInputElement).value).toBe(SYN_DAY)
    expect(disabled(root, 'stock-prep-project-fields-save'), 'nothing changed yet').toBe(true)
    await type(root, 'stock-prep-project-fields-note', 'n2')
    expect(disabled(root, 'stock-prep-project-fields-save')).toBe(false)
    await press(root, 'stock-prep-project-fields-save')
    const expectedBody = { note: 'n2', expected: { note: SYN_NOTE }, expectedRegistrationVersion: REGISTRATION_VERSION }
    expect(putBody).toEqual(expectedBody)
    expect(callsOf('/project-fields').filter((call) => call.method === 'PATCH').map((call) => call.body)).toEqual([JSON.stringify(expectedBody)])
    const result = testid(root, 'stock-prep-project-fields-result')
    expect(result?.dataset.result).toBe('saved')
    expect(result?.textContent).toContain('已保存')
    expect(disabled(root, 'stock-prep-project-fields-save'), 'saved = nothing left to save').toBe(true)
  })

  it('asks for a refresh before saving from an incomplete read', async () => {
    for (const state of [fieldsState('active', { registrationVersion: null }), { ...fieldsState(), fields: { responsibleLabel: null, plannedFinishOn: null } }]) {
      h.apiFetch.mockReset()
      routeBoardApi({ fieldsGet: () => ok(state) })
      const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
      await flush()
      await type(root, 'stock-prep-project-fields-note', 'draft')
      await press(root, 'stock-prep-project-fields-save')
      expect(callsOf('/project-fields').map(call => call.method)).toEqual(['GET'])
      expect(testid(root, 'stock-prep-project-fields-result')?.textContent).toContain('刷新')
      unmountAll()
    }
  })

  it('keeps the draft on its original project when a conflict read finds a replacement', async () => {
    let reads = 0
    routeBoardApi({
      fieldsGet: () => ok(++reads === 1 ? fieldsState() : fieldsState('active', { registrationVersion: 'b'.repeat(64) })),
      fieldsPut: () => refused(409, 'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT'),
    })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    await type(root, 'stock-prep-project-fields-note', 'draft')
    await press(root, 'stock-prep-project-fields-save')
    expect(callsOf('/project-fields').map(call => call.method)).toEqual(['GET', 'PATCH', 'GET'])
    expect(testid(root, 'stock-prep-project-fields-result')?.textContent).toContain('重新建立')
    expect((testid(root, 'stock-prep-project-fields-note') as HTMLInputElement).value).toBe('draft')
    expect(disabled(root, 'stock-prep-project-fields-save')).toBe(true)
  })

  it('409 on a first edit: read the latest values, resolve each conflict, then save only the retained draft', async () => {
    const empty = fieldsState('active', { fields: { responsibleLabel: null, note: null, plannedFinishOn: null }, updatedAt: null })
    const patches: unknown[] = []
    routeBoardApi({
      fieldsGet: () => ok(patches.length ? fieldsState() : empty),
      fieldsPut: (body) => {
        patches.push(body)
        if (patches.length === 1) return refused(409, 'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT')
        return ok({ ...fieldsState(), fields: { ...fieldsState().fields, note: 'draft' }, changed: ['note'] })
      },
    })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    await type(root, 'stock-prep-project-fields-note', 'draft')
    await type(root, 'stock-prep-project-fields-responsible', 'draft owner')
    await press(root, 'stock-prep-project-fields-save')
    expect(callsOf('/project-fields').map((call) => call.method)).toEqual(['GET', 'PATCH', 'GET'])
    expect(patches).toEqual([{ note: 'draft', responsibleLabel: 'draft owner', expected: { note: null, responsibleLabel: null }, expectedRegistrationVersion: REGISTRATION_VERSION }])
    const conflict = testid(root, 'stock-prep-project-fields-conflict')
    expect(conflict?.textContent).toContain(SYN_NOTE)
    expect(conflict?.textContent).toContain(SYN_OWNER)
    expect((testid(root, 'stock-prep-project-fields-note') as HTMLInputElement).value).toBe('draft')
    expect((testid(root, 'stock-prep-project-fields-responsible') as HTMLInputElement).value).toBe('draft owner')
    expect(disabled(root, 'stock-prep-project-fields-save')).toBe(true)
    await press(root, 'stock-prep-project-fields-use-latest-responsibleLabel')
    expect(disabled(root, 'stock-prep-project-fields-save')).toBe(true)
    await press(root, 'stock-prep-project-fields-keep-draft-note')
    expect((testid(root, 'stock-prep-project-fields-responsible') as HTMLInputElement).value).toBe(SYN_OWNER)
    expect((testid(root, 'stock-prep-project-fields-planned-finish') as HTMLInputElement).value).toBe(SYN_DAY)
    expect(patches).toHaveLength(1)
    await press(root, 'stock-prep-project-fields-save')
    expect(patches[1]).toEqual({ note: 'draft', expected: { note: SYN_NOTE }, expectedRegistrationVersion: REGISTRATION_VERSION })
    expect(testid(root, 'stock-prep-project-fields-result')?.dataset.result).toBe('saved')
  })

  it('a failed conflict read can be retried without writing or losing an unrelated edit', async () => {
    let reads = 0
    routeBoardApi({
      fieldsGet: () => {
        if (++reads === 1) return ok(fieldsState())
        if (reads === 2) return refused(503, 'UNAVAILABLE')
        return ok(fieldsState('active', { fields: { ...fieldsState().fields!, note: 'latest' } }))
      },
      fieldsPut: () => refused(409, 'STOCK_PREPARATION_PROJECT_FIELDS_CONFLICT'),
    })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    await type(root, 'stock-prep-project-fields-note', 'draft')
    await type(root, 'stock-prep-project-fields-planned-finish', '')
    await press(root, 'stock-prep-project-fields-save')
    expect((testid(root, 'stock-prep-project-fields-note') as HTMLInputElement).value).toBe('draft')
    expect(disabled(root, 'stock-prep-project-fields-save')).toBe(true)
    await press(root, 'stock-prep-project-fields-retry')
    await press(root, 'stock-prep-project-fields-use-latest-note')
    expect(callsOf('/project-fields').map((call) => call.method)).toEqual(['GET', 'PATCH', 'GET', 'GET'])
    expect((testid(root, 'stock-prep-project-fields-note') as HTMLInputElement).value).toBe('latest')
    expect((testid(root, 'stock-prep-project-fields-planned-finish') as HTMLInputElement).value).toBe('')
    expect(disabled(root, 'stock-prep-project-fields-save')).toBe(false)
  })

  it('LAZY: no fields read on an absent sheet, nor with the switch off', async () => {
    routeBoardApi({ target: () => ok({ projectNo: PROJECT, ...targetState({ status: 'absent', sheetId: null, viewId: null, todoViewId: null, rowCount: null, activeRowCount: null, rowCountBounded: null }) }) })
    let root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    expect(testid(root, 'stock-prep-project-target-status')?.dataset.targetStatus).toBe('absent')
    expect(testid(root, 'stock-prep-project-fields')).toBeNull()
    expect(callsOf('/project-fields')).toEqual([])
    unmountAll()
    h.apiFetch.mockReset()
    routeBoardApi({ target: () => refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED') })
    root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    expect(testid(root, 'stock-prep-project-target-status')).toBeNull()
    expect(testid(root, 'stock-prep-project-fields')).toBeNull()
    expect(callsOf('/project-fields')).toEqual([])
  })

  it('archived: read-only with 「已归档，不能改」, no 保存', async () => {
    routeBoardApi({
      target: () => ok({ projectNo: PROJECT, ...targetState({ status: 'archived', archivedAt: '2026-10-09T00:00:00.000Z' }) }),
      fieldsGet: () => ok({ projectNo: PROJECT, ...fieldsState('archived') }),
    })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    expect(testid(root, 'stock-prep-project-fields')?.dataset.fieldsStatus).toBe('archived')
    expect(testid(root, 'stock-prep-project-fields-save')).toBeNull()
    for (const id of ['stock-prep-project-fields-responsible', 'stock-prep-project-fields-note', 'stock-prep-project-fields-planned-finish']) {
      expect(disabled(root, id), id).toBe(true)
    }
    expect(testid(root, 'stock-prep-project-fields-archived')?.textContent).toContain('已归档，不能改')
  })

  it('active, but the server says `may.update: false`: read-only, no 保存 — the page never offers a write the server declined', async () => {
    routeBoardApi({ fieldsGet: () => ok({ projectNo: PROJECT, ...fieldsState('active'), may: { update: false } }) })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    expect(testid(root, 'stock-prep-project-fields')?.dataset.fieldsStatus).toBe('active')
    expect(testid(root, 'stock-prep-project-fields-save')).toBeNull()
    expect(disabled(root, 'stock-prep-project-fields-note')).toBe(true)
  })

  it('422 names the FIELD and never echoes the value; 409 ARCHIVED and DISABLED each get their own line', async () => {
    const TYPED = '2026-02-30'
    for (const [answer, expectZh, field] of [
      [() => refused(422, 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID', { field: 'plannedFinishOn' }), STOCK_PREP_PROJECT_OVERVIEW_PLAIN.fields_invalid_plannedFinishOn.zh, 'plannedFinishOn'],
      [() => refused(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED'), STOCK_PREP_PROJECT_OVERVIEW_PLAIN.fields_archived_refused.zh, ''],
      // Fix round 1 (R13): the 400 control-character refusal reads as its own line, whichever field it names.
      [() => refused(400, 'STOCK_PREPARATION_PROJECT_FIELDS_INVALID', { field: 'note', reason: 'control_character' }), STOCK_PREP_PROJECT_OVERVIEW_PLAIN.fields_invalid_control.zh, 'note'],
      [() => refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'), STOCK_PREP_ERROR_PLAIN.STOCK_PREPARATION_PROJECT_SHEETS_DISABLED.zh, ''],
    ] as const) {
      h.apiFetch.mockReset()
      routeBoardApi({ fieldsPut: answer })
      const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
      await flush()
      await type(root, 'stock-prep-project-fields-planned-finish', TYPED)
      ;(testid(root, 'stock-prep-project-fields-save') as HTMLButtonElement).click()
      await flush()
      const result = testid(root, 'stock-prep-project-fields-result')
      expect(result?.dataset.result, expectZh).toBe('refused')
      expect(result?.dataset.field, expectZh).toBe(field)
      expect(result?.textContent, expectZh).toContain(expectZh)
      expect(result?.textContent, 'never the value').not.toContain(TYPED)
      unmountAll()
    }
  })

  it('a 409 ARCHIVED on save re-reads the sheet state, and the form follows it to read-only', async () => {
    let archived = false
    routeBoardApi({
      target: () => ok({ projectNo: PROJECT, ...targetState(archived ? { status: 'archived' } : {}) }),
      fieldsGet: () => ok({ projectNo: PROJECT, ...fieldsState(archived ? 'archived' : 'active') }),
      fieldsPut: () => { archived = true; return refused(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED') },
    })
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT })
    await flush()
    await type(root, 'stock-prep-project-fields-note', 'n3')
    await press(root, 'stock-prep-project-fields-save')
    await flush()
    expect(testid(root, 'stock-prep-project-target-status')?.dataset.targetStatus).toBe('archived')
    expect(testid(root, 'stock-prep-project-fields')?.dataset.fieldsStatus).toBe('archived')
    expect(testid(root, 'stock-prep-project-fields-save')).toBeNull()
    expect(testid(root, 'stock-prep-project-fields-result')?.textContent).toContain(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.fields_archived_refused.zh)
  })
})

// ---------------------------------------------------------------------------
// PO-QUERY
// ---------------------------------------------------------------------------

describe('PO-QUERY — an old 项目查询 link on 项目列表: archived projects are still found', () => {
  const query = (tab: string, extra: Record<string, string> = {}) => stockPrepListQueryFromRoute({ tab, ...extra })
  const archivedNos = (root: HTMLElement) => testids(root, 'stock-prep-operator-home-archived-card').map((row) => row.dataset.projectNo)

  it('the link opens the archived section, tags the row and shows its source; a plain visit keeps it folded', async () => {
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true, listQuery: query('project-query') })
    await flush()
    const section = testid(root, 'stock-prep-operator-home-archived') as HTMLDetailsElement
    expect(section.open).toBe(true)
    expect(archivedNos(root)).toEqual([PROJECT_ARCHIVED])
    expect(testid(section, 'stock-prep-operator-home-archived-tag')?.textContent?.trim()).toBe('已归档')
    expect(testid(section, 'stock-prep-operator-home-card-details')?.textContent).toContain('来源：自助拉取')
    const mvpCard = testids(root, 'stock-prep-operator-home-card').find((card) => card.dataset.projectNo === PROJECT_MVP_ONLY)
    expect(testid(mvpCard!, 'stock-prep-operator-home-card-details')?.textContent).toContain('来源：平台登记')

    const plain = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true })
    await flush()
    expect((testid(plain, 'stock-prep-operator-home-archived') as HTMLDetailsElement).open).toBe(false)
  })

  it('an old link with a status keeps the section folded: that page listed archived projects under 「全部」 only', async () => {
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true, listQuery: query('project-query', { status: 'ready' }) })
    await flush()
    const section = testid(root, 'stock-prep-operator-home-archived') as HTMLDetailsElement
    expect(section.open).toBe(false)
    expect(archivedNos(root), 'still one click away').toEqual([PROJECT_ARCHIVED])
  })

  it('search and source apply to archived projects, and the empty list says where the match is', async () => {
    const root = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true, listQuery: query('home', { q: PROJECT_ARCHIVED }) })
    await flush()
    expect(testids(root, 'stock-prep-operator-home-card')).toHaveLength(0)
    expect(archivedNos(root)).toEqual([PROJECT_ARCHIVED])
    expect((testid(root, 'stock-prep-operator-home-archived') as HTMLDetailsElement).open).toBe(true)
    expect(testid(root, 'stock-prep-operator-home-filter-empty')?.textContent).toContain('下面「已归档」里有 1 个')

    const mvpOnly = mount(StockPreparationOperatorHome as Component, { scope: SCOPE, directory: registryDirectory(), directoryLoaded: true, listQuery: query('home', { source: 'mvp' }) })
    await flush()
    expect(testid(mvpOnly, 'stock-prep-operator-home-archived')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// PO-ALIGN
// ---------------------------------------------------------------------------

describe('PO-ALIGN — rendered S3 controls equal granted capabilities', () => {
  const ACTORS: Array<{ name: string; roles: string[]; permissions: string[] }> = [
    { name: 'reader', roles: [], permissions: ['stock-prep:read'] },
    { name: 'floor', roles: [], permissions: [...FLOOR] },
    { name: 'puller', roles: [], permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] },
    { name: 'workbench-admin', roles: [], permissions: ['stock-prep:admin'] },
    { name: 'platform-admin', roles: ['admin'], permissions: ['integration:admin'] },
    { name: 'pull-orphan', roles: [], permissions: ['stock-prep:pull'] },
    { name: 'pull-without-operate', roles: [], permissions: ['stock-prep:read', 'stock-prep:pull'] },
  ]

  /** The SERVER's grant (the plugin module itself), flattened the way the plugin flattens a principal. */
  function serverGranted(roles: readonly string[], permissions: readonly string[]): string[] {
    return backendAccess.grantedStockPrepCapabilities([...permissions, ...roles.map((role) => `role:${role}`)])
  }

  function forbidden(): StockPreparationProjectTargetCallError {
    return new StockPreparationProjectTargetCallError(403, 'gate', { code: 'FORBIDDEN' })
  }

  /**
   * The routes as the SERVER answers them for the current actor (`gated`), or answering everyone
   * (`gated: false`) — the second isolates the CLIENT's own guard: with the server out of the way,
   * only the page's capability check can keep a control off screen.
   */
  function targetApi(options: { gated: boolean; list?: StockPrepProjectTargetList }): StockPreparationProjectTargetApi & { getProjectFields: ReturnType<typeof vi.fn>; refreshOverview: ReturnType<typeof vi.fn>; ensureOverview: ReturnType<typeof vi.fn> } {
    const granted = (capability: string) => !options.gated || serverGranted(h.roles, h.permissions).includes(capability)
    return {
      get: vi.fn(async () => {
        if (!granted('projectTarget.read')) throw forbidden()
        return targetState()
      }),
      create: vi.fn(async () => { throw new Error('unexpected create') }),
      list: vi.fn(async () => {
        if (!granted('projectTarget.list')) throw forbidden()
        return options.list ?? registryList()
      }),
      getProjectFields: vi.fn(async () => {
        if (!granted('projectFields.read')) throw forbidden()
        return { ...fieldsState(), may: { update: granted('projectFields.update') } }
      }),
      updateProjectFields: vi.fn(async () => {
        if (!granted('projectFields.update')) throw forbidden()
        return { status: 'active' as const, fields: fieldsState().fields!, updatedAt: null, changed: ['note' as const] }
      }),
      refreshOverview: vi.fn(async () => {
        if (!granted('projectOverview.refresh')) throw forbidden()
        return refreshResult()
      }),
      ensureOverview: vi.fn(async () => {
        if (!granted('projectOverview.ensure')) throw forbidden()
        return { sheetId: OVERVIEW_SHEET, created: true, activeViewId: OVERVIEW_ACTIVE_VIEW, archivedViewId: OVERVIEW_ARCHIVED_VIEW, grant: { attempted: false, skipped: 'no_roles_configured', roleCount: 0, granted: 0, alreadyGranted: 0 } }
      }),
      probeOverviewReadable: vi.fn(async () => true),
    }
  }

  it('the client rows for the four S3 capabilities are BYTE-EQUAL to the plugin module\'s (F-01 for these rows)', () => {
    const pick = (rows: readonly { capability: string }[]) => rows.filter((row) => S3_CAPABILITIES.includes(row.capability))
    const server = pick(backendAccess.STOCK_PREP_WORKBENCH_CAPABILITIES)
    expect(server.map((row) => row.capability)).toEqual(S3_CAPABILITIES)
    expect(JSON.stringify(pick(STOCK_PREP_WORKBENCH_CAPABILITIES))).toBe(JSON.stringify(server))
    expect((server as Array<{ code: string; method: string; control: string }>).map((row) => [row.code, row.method, row.control])).toEqual([
      ['stock-prep:operate', 'GET', 'stock-prep-project-fields'],
      ['stock-prep:operate', 'PATCH', 'stock-prep-project-fields-save'],
      ['stock-prep:operate', 'POST', 'stock-prep-project-overview-refresh'],
      ['stock-prep:pull', 'POST', 'stock-prep-project-overview-ensure'],
    ])
    // Position: right after the S4 lifecycle rows, in both manifests.
    const order = (rows: readonly { capability: string }[]) => rows.map((row) => row.capability)
    const clientOrder = order(STOCK_PREP_WORKBENCH_CAPABILITIES)
    expect(clientOrder.slice(clientOrder.indexOf('projectTarget.restore'), clientOrder.indexOf('projectTarget.restore') + 5))
      .toEqual(['projectTarget.restore', ...S3_CAPABILITIES])
    expect(clientOrder).toEqual(order(backendAccess.STOCK_PREP_WORKBENCH_CAPABILITIES))
  })

  it('the fields form and 保存 render iff the SERVER grants them (server-gated routes)', async () => {
    let fieldsRendered = 0
    let saveRendered = 0
    for (const actor of ACTORS) {
      h.roles = actor.roles
      h.permissions = actor.permissions
      const granted = serverGranted(actor.roles, actor.permissions)
      expect(grantedStockPrepCapabilities({ roles: actor.roles, permissions: actor.permissions }).filter((id) => S3_CAPABILITIES.includes(id)), actor.name)
        .toEqual(granted.filter((id: string) => S3_CAPABILITIES.includes(id)))
      routeBoardApi()
      const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: targetApi({ gated: true }) })
      await flush()
      const form = testid(root, 'stock-prep-project-fields') !== null
      const save = testid(root, 'stock-prep-project-fields-save') !== null
      expect(form, `${actor.name}: stock-prep-project-fields`).toBe(granted.includes('projectFields.read'))
      expect(save, `${actor.name}: stock-prep-project-fields-save`).toBe(granted.includes('projectFields.update'))
      if (form) fieldsRendered += 1
      if (save) {
        saveRendered += 1
        // ...and actionable: the server takes the write for this actor.
        await type(root, 'stock-prep-project-fields-note', 'n-align')
        await press(root, 'stock-prep-project-fields-save')
        expect(testid(root, 'stock-prep-project-fields-result')?.dataset.result, actor.name).toBe('saved')
      }
      unmountAll()
    }
    // Anti-vacuity: floor, puller, stock-prep:admin and the platform admin.
    expect([fieldsRendered, saveRendered]).toEqual([4, 4])
  })

  it('the CLIENT guard alone keeps the fields off screen (routes answer everyone) — and sends no read for a non-holder', async () => {
    for (const actor of ACTORS) {
      h.roles = actor.roles
      h.permissions = actor.permissions
      const granted = serverGranted(actor.roles, actor.permissions)
      routeBoardApi()
      const api = targetApi({ gated: false })
      const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectNo: PROJECT, projectTargetApi: api })
      await flush()
      expect(testid(root, 'stock-prep-project-fields') !== null, `${actor.name}: fields`).toBe(granted.includes('projectFields.read'))
      expect(testid(root, 'stock-prep-project-fields-save') !== null, `${actor.name}: save`).toBe(granted.includes('projectFields.update'))
      expect(api.getProjectFields.mock.calls.length > 0, `${actor.name}: fields read sent`).toBe(granted.includes('projectFields.read'))
      unmountAll()
    }
  })

  it('刷新项目总览 renders iff the SERVER grants projectOverview.refresh, and every rendered button is actionable', async () => {
    let rendered = 0
    for (const gated of [true, false]) {
      for (const actor of ACTORS) {
        h.roles = actor.roles
        h.permissions = actor.permissions
        const granted = serverGranted(actor.roles, actor.permissions)
        routeBoardApi()
        resetStockPreparationOperatorHomeDirectoryThrottle()
        // The list answers everyone here so the button's OWN guard is what decides (the list's gate is PT-ALIGN's).
        // A STAMPED overview exists (fix round 1: the refresh renders only then).
        const api = targetApi({ gated })
        api.list = vi.fn(async () => registryList(READY_OVERVIEW))
        const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectTargetApi: api })
        await flush()
        expect(testid(root, 'stock-prep-project-target-list'), `${actor.name}: the list line is on screen`).not.toBeNull()
        const button = testid(root, 'stock-prep-project-overview-refresh')
        expect(button !== null, `${actor.name} (gated=${gated}): refresh`).toBe(granted.includes('projectOverview.refresh'))
        if (button) {
          rendered += 1
          await press(root, 'stock-prep-project-overview-refresh')
          expect(testid(root, 'stock-prep-project-overview-result')?.dataset.result, actor.name).toBe('done')
        }
        unmountAll()
      }
    }
    // Anti-vacuity: floor, puller, stock-prep:admin and the platform admin — in both runs.
    expect(rendered).toBe(8)
  })

  it('建立项目总览 (fix round 1, R6) renders iff the SERVER grants projectOverview.ensure — and only while the overview is absent; every rendered button is actionable', async () => {
    let rendered = 0
    for (const gated of [true, false]) {
      for (const actor of ACTORS) {
        h.roles = actor.roles
        h.permissions = actor.permissions
        const granted = serverGranted(actor.roles, actor.permissions)
        routeBoardApi()
        resetStockPreparationOperatorHomeDirectoryThrottle()
        const api = targetApi({ gated })
        api.list = vi.fn(async () => registryList())
        const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectTargetApi: api })
        await flush()
        const button = testid(root, 'stock-prep-project-overview-ensure')
        expect(button !== null, `${actor.name} (gated=${gated}): ensure`).toBe(granted.includes('projectOverview.ensure'))
        // A refresh holder who cannot create it is told who can.
        expect(testid(root, 'stock-prep-project-overview-absent') !== null, `${actor.name}: absent hint`)
          .toBe(granted.includes('projectOverview.refresh') && !granted.includes('projectOverview.ensure'))
        if (button) {
          rendered += 1
          await press(root, 'stock-prep-project-overview-ensure')
          const result = testid(root, 'stock-prep-project-overview-result')
          expect(result?.dataset.result, actor.name).toBe('done')
          expect(result?.textContent).toContain(STOCK_PREP_PROJECT_OVERVIEW_PLAIN.overview_ensured.zh)
          expect(api.ensureOverview).toHaveBeenCalledTimes(1)
        }
        unmountAll()
      }
    }
    // Anti-vacuity: puller, stock-prep:admin and the platform admin — in both runs.
    expect(rendered).toBe(6)
    // A READY overview offers no ensure button to anyone.
    h.roles = ['admin']
    h.permissions = ['integration:admin']
    routeBoardApi()
    resetStockPreparationOperatorHomeDirectoryThrottle()
    const api = targetApi({ gated: true })
    api.list = vi.fn(async () => registryList(READY_OVERVIEW))
    const root = mount(StockPreparationProjectBoardView as Component, { scope: SCOPE, projectTargetApi: api })
    await flush()
    expect(testid(root, 'stock-prep-project-overview-ensure')).toBeNull()
  })
})

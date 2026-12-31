import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h as vh, nextTick, reactive, ref, type App as VueApp, type Component } from 'vue'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'

// 备料分批拉取第一期 step 4 PR-7 — the COMPONENT half (design §13, §17 PR-7 row; plan §8, §9.5 U03-U04).
//
//   RQ-RENDER  「物料变更确认」's renderings: 未选项目 / 未启用 / 读取失败 / 无待处理 / holds / refused.
//   RQ-PAGE    the read receipt id rides every later read (更多, 下一页对照); confirm is disabled until EVERY pair page
//              of the hold was served, plus the history acknowledgement and the typed project number.
//   RQ-BODY    each body is EXACTLY within the server's closed allow-list (parsed out of the plugin source, so a server
//              change reds here); `acknowledge` only for history_unknown; NO `workspaceId` anywhere.
//   RQ-RECONF  a re-confirm needs the relationship's detail read and sends `continuation: { id, revision }`.
//   RQ-END     release offered only for an integer count of 0 and sends factsHoldId + factsHoldFingerprint; a null or
//              absent count offers no release (delta review N-7); escalate sends neither facts key.
//   RQ-KEEP    「暂不处理」 echoes the hold fingerprint and auto-fills confirmProjectNo (R-62 ⑧).
//   RQ-NEXT    `nextStep: 'preview_again'` ⇒ 「必须重新试算」 + 「去重新试算」 → 项目备料 on this project (E-4).
//   RQ-CHURN   409 CONFIRM_STALE / receipt fingerprint_moved ⇒ page 1 re-read + 「这一项已经更新」 (hold-id churn).
//   RQ-O11     a governed project that left the pilot shows the asymmetry note.
//   RQ-VALUES  hold values never reach localStorage, an emit payload, the error banner or the copy payload.
//   RQ-ALIGN   through the REAL shell, per actor: the six refresh control ids rendered == the manifest's grant ∩ six.
//   PB-RS      项目备料页: banner per status, ledger split, 「可以导出」 never from exportAllowed, export reason copy,
//              not-governed / absent stanza ⇒ the page as before (dormancy), the board's own 409 copy.
//   SP-*       the sync panel: suspended verdict + link (PULL only), awaiting recovery, 「核对」 (dry-run only, the
//              board's re-read is the only authority for 「核对通过」).
// PR-7b (the PR-7 review's pre-pilot fixes):
//   RQ-END-KIND   「结束沿用关系」 only for relationship_reconfirm (N1).
//   RQ-WORDS      every hold kind / reason / shape / history / relationship / comparison token in words (N2, N8).
//   RQ-TYPED-SENT the TYPED number is sent; a mismatch past a broken client mirror is refused by the server (N3).
//   RQ-ACK / RQ-TYPED / RQ-DETAIL-ID / RQ-SWITCH  the history acknowledgement, the typed check, the detail-id
//                 match and clearing values on a project switch, each pinned (N4).
// #6324 review N1 (main-side fix):
//   SP-CHK-2      a late 「核对」 answer is dropped (no line, no synced) after a project / scope / session change.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] as string[],
  roles: [] as string[],
  apiFetch: vi.fn(),
  route: { path: '/stock-prep', fullPath: '/stock-prep', meta: {} as Record<string, unknown>, query: {} as Record<string, unknown> },
  router: { push: vi.fn(), replace: vi.fn() },
  clipboard: vi.fn(),
  /** PR-7b (N3): stand-in for a broken client mirror of the typed check — the server's own check must catch it. */
  forceTypedMatch: false,
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ locale: ref(h.locale), isZh: ref(h.locale === 'zh-CN'), setLocale: vi.fn() }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), roles: h.roles, permissions: h.permissions }),
    hasAdminAccess: () => h.roles.includes('admin'),
    hasPermission: (permission: string) => h.permissions.includes(permission),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return { ...actual, useRoute: () => h.route, useRouter: () => h.router }
})

vi.mock('../src/views/plm/plmClipboard', () => ({
  copyTextToClipboard: (text: string) => { h.clipboard(text); return Promise.resolve(true) },
}))

// PR-7b (N3): a pass-through of the typed-number mirror; `h.forceTypedMatch` makes it answer "match" for anything,
// standing in for a broken client check so RQ-TYPED-SENT can show the TYPED value reaching the server's own check.
vi.mock('../src/services/integration/stockPreparation/projectTarget', async () => {
  const actual = await vi.importActual<typeof import('../src/services/integration/stockPreparation/projectTarget')>('../src/services/integration/stockPreparation/projectTarget')
  return {
    ...actual,
    stockPrepProjectNumbersMatch: (projectNo: string, typed: string) => (h.forceTypedMatch ? true : actual.stockPrepProjectNumbersMatch(projectNo, typed)),
  }
})

import StockPreparationRefreshQueueView from '../src/components/integration/stockPreparation/StockPreparationRefreshQueueView.vue'
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import StockPreparationProjectBoardView from '../src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue'
import StockPreparationProjectSyncPanel from '../src/components/integration/stockPreparation/StockPreparationProjectSyncPanel.vue'
import {
  STOCK_PREP_REFRESH_CONFIRM_REQUEST_KEYS,
  STOCK_PREP_REFRESH_DETAIL_QUERY_KEYS,
  STOCK_PREP_REFRESH_END_REQUEST_KEYS,
  STOCK_PREP_REFRESH_EVIDENCE_QUERY_KEYS,
  STOCK_PREP_REFRESH_HOLDS_QUERY_KEYS,
  STOCK_PREP_REFRESH_KEEP_REQUEST_KEYS,
  buildCandidateConfirmBody,
  buildReconfirmBody,
  releaseAdmissibleOnPage,
  type StockPrepParentChange,
  type StockPrepRefreshHold,
  type StockPrepRefreshReceipt,
} from '../src/services/integration/stockPreparation/refreshQueue'
import {
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  visibleStockPrepControls,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import { readStockPreparationOperatorHomeDirectory, resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'
import type { StockPreparationProjectSyncApi } from '../src/services/integration/stockPreparation/projectSync'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const nodeRequire = createRequire(import.meta.url)
const PLUGIN_LIB = '../../../plugins/plugin-integration-core/lib/'
const HTTP_ROUTES_SOURCE = readFileSync(resolve(REPO_ROOT, 'plugins/plugin-integration-core/lib/http-routes.cjs'), 'utf8').replace(/\r\n/g, '\n')

const SCOPE = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
const PROJECT = 'SYN-PROJ-0001'
const SENTINEL = 'SYN-PART-SENTINEL'
const RECEIPT_ID = '0123456789abcdef0123456789abcdef'
const ISO = '2026-10-26T00:00:00.000Z'

const REFRESH_CONTROLS = [
  'stock-prep-refresh-holds',
  'stock-prep-refresh-evidence',
  'stock-prep-refresh-keep',
  'stock-prep-refresh-confirm',
  'stock-prep-refresh-continuation',
  'stock-prep-refresh-end',
]

// ---------------------------------------------------------------------------
// the synthetic server (the PR-4 routes' shapes; every value synthetic)
// ---------------------------------------------------------------------------

function comparison(): Record<string, unknown> {
  return {
    outcome: 'match',
    items: [{ relativePath: [], componentSourceId: SENTINEL, root: true, fields: { componentCode: { item: 1, status: 'equal', old: SENTINEL, new: SENTINEL } } }],
    parentEdgeUsage: null,
  }
}

function candidateHold(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'hold_syn_cand',
    kind: 'continuation_candidate',
    status: 'open',
    confirmable: true,
    notConfirmableReason: null,
    shapeToken: null,
    runbookOnly: false,
    continuationId: null,
    fingerprint: 'a'.repeat(64),
    comparisonFingerprint: 'b'.repeat(64),
    evidenceFingerprint: 'c'.repeat(64),
    pairingFingerprint: 'd'.repeat(64),
    openedAt: ISO,
    lastSeenAt: ISO,
    history: 'history_unknown',
    candidates: [{ candidateId: 'd'.repeat(64), pairs: [{ relativePath: [], componentSourceId: SENTINEL }], comparison: comparison(), history: 'history_unknown' }],
    verification: null,
    contentChanges: [],
    detail: null,
    pairPage: { index: 0, count: 2, size: 200, next: 1 },
    ...overrides,
  }
}

function relationshipHold(overrides: Record<string, unknown> = {}, verification: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'hold_syn_rel',
    kind: 'relationship_reconfirm',
    status: 'open',
    confirmable: true,
    notConfirmableReason: null,
    shapeToken: null,
    runbookOnly: false,
    continuationId: 'cont_syn_1',
    fingerprint: 'e'.repeat(64),
    comparisonFingerprint: 'f'.repeat(64),
    evidenceFingerprint: '1'.repeat(64),
    pairingFingerprint: null,
    openedAt: ISO,
    lastSeenAt: ISO,
    history: 'relationship_snapshot',
    candidates: [],
    verification: { verdict: 'new_position_removed', statusReason: 'new_position_removed', steps: {}, pairs: [], comparison: comparison(), demand: null, componentNewPositionCount: 0, ...verification },
    contentChanges: [],
    detail: null,
    pairPage: { index: 0, count: 1, size: 200, next: null },
    ...overrides,
  }
}

interface ServerState {
  holds: Array<Record<string, unknown>>
  status: string
  governed: string
  readable: boolean
  served: Record<string, number[]>
  /** Answer for the next POST (status + body), else success. */
  postAnswer?: { status: number; body: unknown } | null
  holdsAnswer?: { status: number; body: unknown } | null
  executions?: (cursor: string | null) => Response | Promise<Response>
  evidence?: (holdId: string) => Response | Promise<Response>
  confirmation?: () => Response | Promise<Response>
  parentChanges?: () => Response | Promise<Response>
  parentAnswer?: () => Response | Promise<Response>
  requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>
  /** The id the next page of holds starts at; none by default. */
  nextPage?: string
  /** PR-7b (N4): the id the relationship detail route answers (default: the id asked for). */
  detailId?: string
}

function serverState(overrides: Partial<ServerState> = {}): ServerState {
  return {
    holds: [candidateHold(), relationshipHold()],
    status: 'pending_confirmation',
    governed: 'pilot',
    readable: true,
    served: {},
    postAnswer: null,
    holdsAnswer: null,
    requests: [],
    ...overrides,
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

function receiptOf(state: ServerState): Record<string, unknown> {
  const holds: Record<string, unknown> = {}
  for (const hold of state.holds) {
    const page = hold.pairPage as { count: number }
    const served = state.served[String(hold.id)] ?? []
    holds[String(hold.id)] = { pageCount: page.count, pagesServed: served.slice().sort(), complete: served.length >= page.count }
  }
  return { id: RECEIPT_ID, expiresAt: ISO, holds }
}

function refreshRouter(state: ServerState) {
  return async (path: string, init: { method?: string; body?: string } = {}): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null
    state.requests.push({ url: path, method, body })
    const url = new URL(path, 'https://api.example.test')
    if (method === 'GET' && url.pathname.endsWith('/operator/projects')) {
      return json(200, { ok: true, data: { tenantId: SCOPE.tenantId, projects: [], pendingProjectCount: state.holds.length ? 1 : 0 } })
    }
    if (method === 'GET' && url.pathname.endsWith('/refresh/executions') && state.executions) {
      return state.executions(url.searchParams.get('cursor'))
    }
    if (method === 'GET' && url.pathname.endsWith('/confirmed-changes') && state.confirmation) {
      return state.confirmation()
    }
    if (method === 'POST' && url.pathname.endsWith('/carry/confirm') && state.parentAnswer) return state.parentAnswer()
    if (url.pathname.endsWith('/refresh/holds') && method === 'GET') {
      if (url.searchParams.has('parentChanges') && state.parentChanges) return state.parentChanges()
      if (state.holdsAnswer) return json(state.holdsAnswer.status, state.holdsAnswer.body)
      const holdId = url.searchParams.get('holdId')
      const pairCursor = Number(url.searchParams.get('pairCursor') ?? 0)
      let holds = state.holds
      if (holdId) {
        holds = state.holds.filter((hold) => hold.id === holdId).map((hold) => {
          const count = (hold.pairPage as { count: number }).count
          return { ...hold, pairPage: { index: pairCursor, count, size: 200, next: pairCursor + 1 < count ? pairCursor + 1 : null } }
        })
        state.served[holdId] = Array.from(new Set([...(state.served[holdId] ?? []), pairCursor]))
      } else {
        for (const hold of state.holds) state.served[String(hold.id)] = Array.from(new Set([...(state.served[String(hold.id)] ?? []), 0]))
      }
      return json(200, {
        ok: true,
        data: {
          refresh: { readable: state.readable, status: state.status, governed: state.governed, counts: { pendingConfirm: state.holds.length, confirmable: 2, openExecutions: 0, pendingReviews: 0, continuations: 1 }, pilot: state.governed === 'pilot' },
          ...(state.parentChanges && { parentChangesAvailable: true }),
          holdSetFingerprint: '9'.repeat(64),
          decisionVersion: 3,
          page: { holds, next: state.nextPage ?? null, limit: 20, pairLimit: 200 },
          readReceipt: state.status === 'not_governed' ? null : receiptOf(state),
        },
      })
    }
    if (url.pathname.includes('/evidence')) {
      const id = decodeURIComponent(url.pathname.split('/').at(-2)!)
      if (state.evidence) return state.evidence(id)
      const hold = state.holds.find(item => item.id === id)
      if (!hold) throw new Error('Unknown synthetic hold')
      return json(200, { ok: true, data: { holdId: hold.id, kind: hold.kind, status: hold.status, current: { observations: [{ role: 'old_root', componentSourceId: SENTINEL }], completeness: { status: 'complete' } }, history: { status: 'history_unknown' }, next: null } })
    }
    if (url.pathname.includes('/continuations/cont_syn_1') && method === 'GET') {
      return json(200, { ok: true, data: { continuation: { id: state.detailId ?? 'cont_syn_1', status: 'needs_reconfirmation', revision: 2, statusReason: 'new_position_removed' }, members: [{ recordId: 'rec_syn_1' }], holds: [] } })
    }
    if (method === 'POST' && url.pathname.includes('/refresh/')) {
      // The server's typed check (http-routes.cjs stockPreparationRefreshDecisionContext): `confirmProjectNo`,
      // trimmed, must repeat the path's project number — pure, before anything else (PR-7b, N3).
      const pathProject = decodeURIComponent(url.pathname.split('/projects/')[1]?.split('/')[0] ?? '')
      const typed = typeof body?.confirmProjectNo === 'string' ? body.confirmProjectNo.trim() : ''
      if (typed !== pathProject) {
        return json(400, { ok: false, error: { code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', message: 'confirmProjectNo must repeat the project number of the path', details: { field: 'confirmProjectNo' } } })
      }
      if (state.postAnswer) {
        const answer = state.postAnswer
        state.postAnswer = null
        return json(answer.status, answer.body)
      }
      if (url.pathname.endsWith('/keep')) return json(200, { ok: true, data: { kept: true, holdId: 'hold_syn_cand' } })
      if (url.pathname.endsWith('/confirm')) {
        state.holds = state.holds.filter((hold) => hold.id !== body?.holdId)
        return json(201, { ok: true, data: { continuationId: 'cont_syn_2', revision: 1, state: 'confirmed_pending_execution', nextStep: 'preview_again' } })
      }
      if (url.pathname.endsWith('/end')) {
        state.holds = state.holds.filter((hold) => hold.id !== 'hold_syn_rel')
        return json(200, { ok: true, data: { continuationId: 'cont_syn_1', status: 'ended', endedOutcome: body?.outcome, nextStep: 'preview_again' } })
      }
    }
    return json(200, { ok: true, data: {} })
  }
}

// ---------------------------------------------------------------------------
// mounting
// ---------------------------------------------------------------------------

let app: VueApp | null = null
let container: HTMLDivElement | null = null

async function flush(turns = 8): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise((done) => { setTimeout(done, 0) })
    await nextTick()
  }
}

function setup(): void {
  h.locale = 'zh-CN'
  h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
  h.roles = []
  h.route.query = {}
  h.apiFetch.mockReset()
  h.router.push.mockReset()
  h.router.replace.mockReset()
  h.clipboard.mockReset()
  h.forceTypedMatch = false
  resetStockPreparationOperatorHomeDirectoryThrottle()
  try { window.localStorage.clear() } catch { /* jsdom always has it */ }
  container = document.createElement('div')
  document.body.appendChild(container)
}

function teardown(): void {
  if (app) app.unmount()
  if (container) container.remove()
  app = null
  container = null
}

const emitted: Array<{ event: string; args: unknown[] }> = []

async function mountView(state: ServerState, projectNo = PROJECT): Promise<HTMLDivElement> {
  emitted.length = 0
  h.apiFetch.mockImplementation(refreshRouter(state))
  app = createApp(StockPreparationRefreshQueueView as Component, {
    scope: SCOPE,
    projectNo,
    onNavigateStage: (...args: unknown[]) => emitted.push({ event: 'navigate-stage', args }),
    onRefreshChanged: (...args: unknown[]) => emitted.push({ event: 'refresh-changed', args }),
  })
  app.mount(container!)
  await flush()
  return container!
}

async function mountReactiveQueue(viewProps: { projectNo: string }, scope = SCOPE): Promise<HTMLDivElement> {
  app = createApp(defineComponent({ setup: () => () => vh(StockPreparationRefreshQueueView as Component, { scope, projectNo: viewProps.projectNo }) }))
  app.mount(container!)
  await flush()
  return container!
}

function holdEl(root: HTMLElement, kind: string): HTMLElement {
  const el = root.querySelector(`[data-testid="stock-prep-refresh-hold"][data-hold-kind="${kind}"]`) as HTMLElement | null
  expect(el, `hold ${kind} renders`).not.toBeNull()
  return el!
}

function control(scope: HTMLElement, testid: string): HTMLButtonElement {
  const el = scope.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement | null
  expect(el, `${testid} renders`).not.toBeNull()
  return el!
}

async function click(el: HTMLElement): Promise<void> {
  el.click()
  await flush()
}

async function typeNo(scope: HTMLElement, value: string): Promise<void> {
  const input = scope.querySelector('[data-testid="stock-prep-refresh-typed-project-no"]') as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input'))
  await flush(2)
}

async function ack(scope: HTMLElement): Promise<void> {
  const box = scope.querySelector('[data-testid="stock-prep-refresh-history-ack"] input') as HTMLInputElement
  box.checked = true
  box.dispatchEvent(new Event('change'))
  await flush(2)
}

/** Every localStorage / sessionStorage entry, key and value, as one string (the polyfill does not spread). */
function storageDump(): string {
  const out: string[] = []
  for (const storage of [window.localStorage, window.sessionStorage]) {
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null) out.push(`${key}=${storage.getItem(key)}`)
    }
  }
  return out.join('\n')
}

/** The server's closed allow-list, read out of the PLUGIN SOURCE (so a server change reds here). */
function serverAllowList(name: string): string[] {
  const match = HTTP_ROUTES_SOURCE.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`))
  expect(match, `${name} in http-routes.cjs`).not.toBeNull()
  return [...match![1].matchAll(/'([A-Za-z]+)'/g)].map((entry) => entry[1])
}

// ---------------------------------------------------------------------------

describe('pull execution history on the authorized refresh queue', () => {
  beforeEach(setup)
  afterEach(teardown)
  const key = (suffix: string) => 'stock-prep-execution-history-' + suffix
  const selector = (suffix: string) => `[data-testid="${key(suffix)}"]`
  const entries = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>(selector('item'))]
  const record = (id: string, extra: Record<string, unknown> = {}) => ({
    id, startedAt: ISO, finishedAt: ISO, status: 'succeeded', verifiedAt: null, verifiedResult: null,
    closedMode: null, written: 1, attemptedWrites: 2, recoverable: false, binding: { changePlanBound: true },
    ...extra,
  })
  const response = (items: unknown[], total = items.length, nextCursor: string | null = null) =>
    json(200, { ok: true, data: { items, total, nextCursor } })
  const reads = (state: ServerState) => state.requests.filter(r => r.url.includes('/executions'))

  it('reads the chosen execution’s original changes on demand, separate from the sheet and the live decision', async () => {
    const state = serverState({
      executions: () => response([record('exec_b'), record('exec_a', { binding: { changePlanBound: false } })]),
      confirmation: () => json(200, { ok: true, data: {
        executionId: 'exec_b', confirmedAt: ISO, planFingerprint: 'e'.repeat(64),
        recordCursor: 0, recordCount: 1, nextCursor: null,
        records: [{ key: '导向滑块', fields: {
          totalQuantity: { before: 4, after: 6 }, componentSpec: { before: '20 mm', after: '25 mm' },
        } }],
      } }),
    })
    const root = await mountView(state)
    const before = emitted.length
    await click(control(root, key('toggle')))
    const [bound, other] = entries(root)
    const summary = bound.querySelector('summary')!
    await click(summary)
    expect(reads(state)).toHaveLength(1)
    expect(root.textContent).not.toContain('25 mm')
    await click(control(bound, 'stock-prep-execution-confirmation-open'))
    const path = `/api/integration/stock-preparation/projects/${PROJECT}/refresh/executions/exec_b/confirmed-changes?tenantId=${SCOPE.tenantId}&recordCursor=0`
    expect(h.apiFetch).toHaveBeenCalledWith(path, expect.objectContaining({ cache: 'no-store' }))
    expect(reads(state)).toHaveLength(2)
    expect(reads(state)[1]).toEqual({ url: path, method: 'GET', body: null })
    const panel = bound.querySelector('[data-testid="stock-prep-execution-confirmation-panel"]')
    expect(panel?.textContent).toContain('导向滑块')
    expect(panel?.textContent).toContain('20 mm')
    expect(panel?.textContent).toContain('25 mm')
    expect(bound.textContent).toContain('执行时确认写入 1 行')
    expect(storageDump()).not.toContain('25 mm')
    await click(summary)
    await click(other.querySelector('summary')!)
    expect(root.textContent).not.toContain('25 mm')
    expect(root.querySelector('[data-testid="stock-prep-execution-confirmation-open"]')).toBeNull()
    expect(reads(state)).toHaveLength(2)
    expect(state.requests.every(r => r.method === 'GET')).toBe(true)
    expect(emitted).toHaveLength(before)
  })

  it.each(['history', 'confirmed changes'])('drops the queue and ignores a late holds response when %s loses the shared grant', async surface => {
    let refuse!: (response: Response) => void
    const refusal = new Promise<Response>(resolve => { refuse = resolve })
    const state = serverState({
      executions: () => surface === 'history' ? refusal : response([record('exec_a')]),
      confirmation: () => refusal,
    })
    const root = await mountView(state)
    await click(control(root, key('toggle')))
    if (surface === 'confirmed changes') {
      const [item] = entries(root)
      await click(item.querySelector('summary')!)
      await click(control(item, 'stock-prep-execution-confirmation-open'))
    }
    let finish!: (answer: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const late = await refreshRouter(state)('/refresh/holds')
    h.apiFetch.mockImplementationOnce(() => pending)
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(control(root, 'stock-prep-refresh-holds').disabled).toBe(true)
    const code = 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'
    refuse(json(403, { ok: false, error: { code, message: SENTINEL, details: { field: 'PRIVATE_FIELD' } } }))
    await flush()
    finish(late)
    await flush()
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('refused')
    expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
    expect(root.querySelector(selector('toggle'))).toBeNull()
    expect(control(root, 'stock-prep-refresh-holds').disabled).toBe(false)
    expect(root.textContent).toContain(code)
    expect(root.textContent).not.toContain(SENTINEL)
    expect(root.textContent).not.toContain('PRIVATE_FIELD')
    expect(emitted.at(-1)).toEqual({ event: 'refresh-changed', args: [null] })
  })

  it('only reads on demand, filters loaded rows without combining reused batch labels and keeps the original hold controls intact', async () => {
    const batch = { batchNo: 2, label: '第2批（2026-12-18）', status: 'closed' }
    const state = serverState({ executions: cursor => cursor
      ? response([record('exec_a', { batch: null })], 3)
      : response([
        record('exec_c', { batch, errorCodes: ['PRIVATE_RAW_ERROR'] }),
        record('exec_b', { batch: { ...batch, status: 'void' }, written: 0, binding: { changePlanBound: false } }),
      ], 3, 'exec_b'),
    })
    const root = await mountView(state)
    const toggle = control(root, key('toggle'))
    const candidate = holdEl(root, 'continuation_candidate')
    await typeNo(candidate, PROJECT)
    const before = emitted.length
    expect(reads(state)).toHaveLength(0)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await click(toggle)
    expect(entries(root)).toHaveLength(2)
    expect(entries(root)[0].textContent).toContain('本次执行已结束')
    expect(entries(root)[0].textContent).toContain('执行时确认写入 1 行')
    expect(entries(root)[1].textContent).toContain('执行时确认写入 0 行')
    expect(entries(root)[1].textContent).toContain('已作废')
    expect(entries(root)[1].textContent).toContain('未关联')
    const details = entries(root)[0].querySelector('details')!
    await click(details.querySelector('summary')!)
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('exec_c')
    expect(root.textContent).not.toContain('PRIVATE_RAW_ERROR')
    const filter = root.querySelector<HTMLSelectElement>(selector('filter'))!
    filter.value = '2'
    filter.dispatchEvent(new Event('change'))
    await nextTick()
    expect(reads(state)).toHaveLength(1)
    await click(control(root, key('more')))
    expect(entries(root)).toHaveLength(2)
    expect(details.open).toBe(true)
    expect(filter.value).toBe('2')
    expect(root.querySelector(selector('more'))).toBeNull()
    expect(root.querySelector(selector('panel'))?.textContent).toContain('已加载 3 / 3 次，显示 2 次')
    filter.value = 'none'
    filter.dispatchEvent(new Event('change'))
    await nextTick()
    expect(entries(root)).toHaveLength(1)
    expect(entries(root)[0].textContent).toContain('未关联批次')
    const url = `/api/integration/stock-preparation/projects/${PROJECT}/refresh/executions?tenantId=${SCOPE.tenantId}`
    expect(reads(state).map(r => r.url)).toEqual([url, url + '&cursor=exec_b'])
    expect(h.apiFetch).toHaveBeenCalledWith(url, expect.objectContaining({ cache: 'no-store', assertSession: expect.any(Function) }))
    expect(state.requests.every(r => r.method === 'GET')).toBe(true)
    expect(emitted).toHaveLength(before)
    expect(storageDump()).not.toContain('exec_c')
    expect((candidate.querySelector('input[type=text]') as HTMLInputElement).value).toBe(PROJECT)
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(document.activeElement).toBe(toggle)
    expect(root.querySelector(selector('panel'))).toBeNull()
    await click(toggle)
    expect(entries(root)).toHaveLength(2)
    expect(reads(state).map(r => r.url)).toEqual([url, url + '&cursor=exec_b', url])
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(root.querySelector(selector('panel'))).toBeNull()
    expect(reads(state)).toHaveLength(3)
  })

  it('keeps a runbook close, missing counts and a lost write lease distinct, without showing a disabled batch feature', async () => {
    const state = serverState({ holds: [], status: 'complete', governed: 'protected', executions: () => response([
      record('exec_c', { status: 'verified_closed', verifiedResult: 'unknown', closedMode: 'legacy_runbook', verifiedAt: ISO, written: null, attemptedWrites: null }),
      record('exec_b', { status: 'running', finishedAt: null, recoverable: true }),
      record('exec_a', { status: 'running', finishedAt: null }),
    ]) })
    const root = await mountView(state)
    await click(control(root, key('toggle')))
    const [closed, interrupted, active] = entries(root)
    expect(closed.textContent).toContain('结果未知')
    expect(closed.textContent).toContain('确认写入 — 行')
    expect(closed.textContent).not.toContain('已核对结束')
    expect(interrupted.textContent).toContain('执行结果待核对')
    expect(active.textContent).toContain('写入中')
    expect(root.querySelector(selector('panel'))?.textContent).not.toContain('批次')
    expect(root.querySelector(selector('filter'))).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-recover"]')).toBeNull()
  })

  it('drops stale pages on refusal or inconsistent data, and distinguishes a successful empty list', async () => {
    const row = record('exec_c', { batch: { batchNo: null, label: null, status: null } })
    const state = serverState({ executions: cursor => cursor ? response([row], 2) : response([row], 2, 'exec_c') })
    const root = await mountView(state)
    await click(control(root, key('toggle')))
    expect(entries(root)[0].textContent).toContain('批次信息不可用')
    await click(control(root, key('more')))
    expect(entries(root)).toHaveLength(0)
    expect(root.querySelector(selector('error'))).not.toBeNull()
    state.executions = () => json(403, { ok: false, error: { code: 'FORBIDDEN', message: 'PRIVATE_RAW_ERROR' } })
    await click(control(root, key('reload')))
    expect(root.querySelector(selector('error'))).not.toBeNull()
    expect(root.textContent).not.toContain('PRIVATE_RAW_ERROR')
    expect(root.querySelector(selector('empty'))).toBeNull()
    state.executions = () => response([])
    await click(control(root, key('reload')))
    expect(root.querySelector(selector('empty'))).not.toBeNull()
    expect(root.querySelector(selector('error'))).toBeNull()
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(false)
  })

  it.each(['close', 'project', 'workspace', 'session', 'storage'])('discards late reads on %s change', async change => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const state = serverState({ executions: async () => {
      await gate
      return response([record('exec_private_A')])
    } })
    h.apiFetch.mockImplementation(refreshRouter(state))
    const viewProps = reactive({ projectNo: PROJECT })
    const scope = reactive({ ...SCOPE })
    const root = await mountReactiveQueue(viewProps, scope)
    await click(control(root, key('toggle')))
    expect(reads(state)).toHaveLength(1)
    if (change === 'close') await click(control(root, key('toggle')))
    if (change === 'project') viewProps.projectNo = 'SYN-PROJ-0002'
    if (change === 'workspace') scope.workspaceId = 'other-workspace'
    if (change === 'session') notifyAuthPrincipalChange()
    if (change === 'storage') window.localStorage.setItem('auth_token', 'synthetic-session-change')
    await flush()
    release()
    await flush()
    expect(root.textContent).not.toContain('exec_private_A')
    expect(root.querySelector(selector('panel'))).toBeNull()
    expect(reads(state)).toHaveLength(1)
  })

  it.each([
    { governed: 'none', status: 'not_governed' }, { readable: false },
    { governed: 'unknown' }, { status: 'unreadable' }, { status: 'future_status' },
  ])('offers no history on an unproven queue %o', async overrides => {
    const state = serverState({ ...overrides, holds: [] })
    const root = await mountView(state)
    expect(root.querySelector(selector('toggle'))).toBeNull()
    expect(reads(state)).toHaveLength(0)
  })
})

describe('parent changes on Material Changes', () => {
  beforeEach(setup)
  afterEach(teardown)

  const binding = { componentSourceId: 'X', sourceId: 'src', sourceVersion: 2, targetId: 'dst', targetVersion: 5, moveId: 'move-syn' }
  const move: StockPrepParentChange = {
    kind: 'choice', partNumber: 'PART-SYN', partName: 'Bracket', fields: ['notes', 'procurementReply', 'issueConfirmDate'],
    oldParents: ['A'], newParents: ['B'], binding,
  }
  const page = (items: StockPrepParentChange[], canAnswer = true) => json(200, { ok: true, data: { canAnswer, items } })
  const section = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-testid="stock-prep-parent-changes"]')!
  const copy = 'stock-prep-parent-copy'
  const leave = 'stock-prep-parent-leave'

  it.each(['copy', 'leave'] as const)('binds %s to both displayed versions and preserves the separate holds', async answer => {
    const ordinary = answer === 'copy'
    if (!ordinary) h.locale = 'en-US'
    const state = serverState({
      ...(ordinary ? { status: 'not_governed', governed: 'none', holds: [] } : {}),
      parentChanges: () => page([move]),
      parentAnswer: () => json(200, { ok: true, data: { completed: true, answer } }),
    })
    const root = await mountView(state)
    const text = section(root).textContent
    expect(text).toContain('PART-SYN Bracket')
    expect(text).toContain(ordinary ? '从上级 A 移到了上级 B' : 'Moved from parent A to parent B')
    expect(text).toContain(ordinary ? '备注、采购回复、发料确认日期' : 'Notes, Procurement Reply, Issue confirmation date')
    expect(text).toContain(ordinary ? '沿用只填新行的空格' : 'Copy only into empty fields')
    expect(root.textContent).not.toContain('这里没有需要您处理的事')
    expect(state.requests[1].url).toBe(`/api/integration/stock-preparation/projects/${PROJECT}/refresh/holds?tenantId=${SCOPE.tenantId}&parentChanges=true`)
    expect(JSON.stringify(emitted) + storageDump()).not.toContain(move.partNumber)
    if (!ordinary) await typeNo(holdEl(root, 'continuation_candidate'), PROJECT)
    state.parentChanges = () => page([])
    await click(control(root, ordinary ? copy : leave))
    expect(state.requests.filter(r => r.method === 'POST')).toEqual([{
      method: 'POST', url: '/api/integration/stock-preparation/carry/confirm',
      body: { tenantId: SCOPE.tenantId, parentChange: { projectNo: PROJECT, ...binding, answer } },
    }])
    expect(section(root).querySelector('button')).toBeNull()
    expect(section(root).textContent).toContain(ordinary ? '沿用已完成' : 'The new row is unchanged')
    expect(state.requests.filter(r => !r.url.includes('parentChanges=') && r.url.includes('/refresh/holds'))).toHaveLength(1)
    if (!ordinary) expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-typed-project-no"]')?.value).toBe(PROJECT)
  })

  it.each(['zh-CN', 'en-US'])('lets a clerk close a single possible match without copying (%s)', async locale => {
    h.locale = locale
    const zh = locale === 'zh-CN'
    const state = serverState({
      parentChanges: () => page([{ ...move, kind: 'check', newParents: ['D'] }]),
      parentAnswer: () => json(200, { ok: true, data: { completed: true, answer: 'leave' } }),
    })
    const root = await mountView(state)
    const text = section(root).textContent
    expect(text).toContain(zh ? '换了上级的物料' : 'Parts with a new parent')
    expect(text).toContain(zh ? '原位置为上级 A，可能的新位置为上级 D' : 'Previous position · parent A. Possible new position · parent D')
    expect(text).toContain(zh ? '手动补填' : 'by hand')
    expect(text).toContain(zh ? '填齐后重新读取，或点「已核对，不沿用」，此项消失' : 'This item clears')
    expect(section(root).querySelectorAll('button')).toHaveLength(1)
    expect(control(root, leave).textContent).toBe(zh ? '已核对，不沿用' : 'Checked, do not copy')
    state.parentChanges = () => page([])
    await click(control(root, leave))
    expect(state.requests.filter(r => r.method === 'POST').map(r => r.body)).toEqual([
      { tenantId: SCOPE.tenantId, parentChange: { projectNo: PROJECT, ...binding, answer: 'leave' } },
    ])
    expect(section(root).textContent).not.toContain(move.partNumber)
  })

  it('checks several later uses of one old row together and sends every displayed version', async () => {
    const group = { ...binding, otherTargets: [['later', 3]] as [string, number][] }
    const state = serverState({
      parentChanges: () => page([{ ...move, kind: 'manual', newParents: ['B', 'D'], binding: group }]),
      parentAnswer: () => json(200, { ok: true, data: { completed: true, answer: 'leave' } }),
    })
    const root = await mountView(state)
    expect(section(root).textContent).toContain('上级 B、上级 D')
    expect(section(root).querySelectorAll('button')).toHaveLength(1)
    expect(control(root, leave).textContent).toBe('已核对，不沿用')
    state.parentChanges = () => page([])
    await click(control(root, leave))
    expect(state.requests.filter(r => r.method === 'POST').map(r => r.body)).toEqual([
      { tenantId: SCOPE.tenantId, parentChange: { projectNo: PROJECT, ...group, answer: 'leave' } },
    ])
  })

  it('shows manual, unverified and interrupted cases without a copy control', async () => {
    const root = await mountView(serverState({ governed: 'protected', parentChanges: () => page([
      { ...move, kind: 'manual', oldParents: ['', 'A'], newParents: ['B', 'D'], binding: undefined },
      { ...move, kind: 'check', newParents: ['B', 'D'] },
      { ...move, kind: 'check', binding: undefined },
      { ...move, kind: 'interrupted', binding: undefined },
      { ...move, kind: 'unavailable', binding: undefined },
    ]) }))
    expect(section(root).textContent).toContain('原位置为顶层、上级 A，可能的新位置为上级 B、上级 D')
    expect(section(root).textContent).toContain('多个可能的位置')
    expect(section(root).textContent).toContain('填齐后重新读取，此项消失')
    expect(section(root).textContent).toContain('无法核实复制结果')
    expect(section(root).textContent).toContain('暂时无法保存选择，请联系管理员')
    expect(section(root).textContent).not.toMatch(/确认账本|父件变更/)
    expect(section(root).querySelector('button')).toBeNull()
  })

  it('shows the entries to a reader and directs them to an administrator', async () => {
    const root = await mountView(serverState({ parentChanges: () => page([move], false) }))
    expect(section(root).textContent).toContain('采购回复')
    expect(section(root).textContent).toContain('请管理员决定')
    expect(section(root).querySelector('button')).toBeNull()
  })

  it.each(['archived', 'unfinished'])('explains an %s project without offering actions', async reason => {
    const root = await mountView(serverState({
      parentChanges: () => json(200, { ok: true, data: {
        canAnswer: false, [reason]: true, items: reason === 'archived' ? [move] : [],
      } }),
    }))
    expect(section(root).textContent).toContain(reason === 'archived' ? '项目已归档' : '拉取尚未完成')
    expect(section(root).querySelector('button')).toBeNull()
  })

  it('keeps holds usable when parent changes cannot be read', async () => {
    const root = await mountView(serverState({ parentChanges: () => json(503, { ok: false }) }))
    expect(section(root).textContent).toContain('换了上级的物料读取失败')
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(false)
  })

  it('checks an uncertain write and only offers to finish the recorded answer', async () => {
    const state = serverState({
      parentChanges: () => page([move]),
      parentAnswer: () => json(503, { ok: false, error: { code: 'UNAVAILABLE' } }),
    })
    const root = await mountView(state)
    state.parentChanges = () => page([{ ...move, kind: 'retry' }])
    control(root, copy).click()
    control(root, leave).click()
    await flush()
    expect(state.requests.filter(r => r.method === 'POST')).toHaveLength(1)
    expect(section(root).textContent).toContain('已记录沿用')
    expect(section(root).querySelectorAll('button')).toHaveLength(1)
    expect(control(root, copy).textContent).toContain('重试沿用')
    state.parentAnswer = () => json(200, { ok: true, data: { completed: true, answer: 'copy' } })
    state.parentChanges = () => page([])
    await click(control(root, copy))
    expect(section(root).textContent).toContain('沿用已完成')
  })

  it('rereads on conflict without repeating the previous answer', async () => {
    const state = serverState({
      parentChanges: () => page([move]),
      parentAnswer: () => json(409, { ok: false, error: { code: 'STALE' } }),
    })
    const root = await mountView(state)
    state.parentChanges = () => page([{ ...move, kind: 'check', binding: undefined }])
    await click(control(root, leave))
    expect(section(root).textContent).toContain('请核对最新结果')
    expect(section(root).querySelector('button')).toBeNull()
    expect(state.requests.filter(r => r.method === 'POST')).toHaveLength(1)
  })

  it.each([
    ['recovery', 'STOCK_PREP_REFRESH_RECOVERY_PENDING', '先恢复'],
    ['specialist', 'STOCK_PREP_PULL_SUSPENDED', '专人处理'],
  ] as const)('explains %s on a refused answer and on rereading', async (blockedBy, code, explanation) => {
    const state = serverState({
      parentChanges: () => page([move]),
      parentAnswer: () => json(409, { ok: false, error: {
        code, details: blockedBy === 'specialist' ? { reason: 'runbook_only_hold' } : { state: 'failed_pending_recovery' },
      } }),
    })
    const root = await mountView(state)
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    state.parentChanges = () => pending
    await click(control(root, copy))
    expect(section(root).textContent).toContain(explanation)
    expect(section(root).textContent).not.toContain('行内容或确认状态已变更')
    finish(json(200, { ok: true, data: { canAnswer: false, blockedBy, items: [move] } }))
    await flush()
    expect(section(root).textContent).toContain(explanation)
    expect(section(root).textContent).toContain(move.partNumber)
    expect(section(root).querySelector('button')).toBeNull()
  })

  it('shows the specialist explanation on first load for a choice and an interrupted copy', async () => {
    h.locale = 'en-US'
    const root = await mountView(serverState({
      parentChanges: () => json(200, { ok: true, data: {
        canAnswer: false, blockedBy: 'specialist', items: [move, { ...move, kind: 'retry', binding: { ...binding, moveId: 'retry' } }],
      } }),
    }))
    expect(section(root).textContent).toContain('A specialist must repair')
    expect(section(root).textContent).toContain('Confirmation is still pending')
    expect(section(root).querySelector('button')).toBeNull()
  })

  it('discards a late private read after the project changes', async () => {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const state = serverState({ parentChanges: () => pending })
    h.apiFetch.mockImplementation(refreshRouter(state))
    const project = reactive({ projectNo: PROJECT })
    const root = await mountReactiveQueue(project)
    const parentReads = () => state.requests.filter(r => r.url.includes('parentChanges=true'))
    expect(parentReads()).toHaveLength(1)
    expect(parentReads()[0].url).toContain('/projects/' + PROJECT + '/')
    const second = { ...move, partNumber: 'SECOND-PART', binding: { ...binding, moveId: 'second-move' } }
    state.parentChanges = () => page([second])
    project.projectNo = 'SYN-PROJECT-B'
    await flush()
    expect(parentReads()).toHaveLength(2)
    expect(parentReads()[1].url).toContain('/projects/SYN-PROJECT-B/')
    expect(section(root).textContent).toContain(second.partNumber)
    finish(page([move]))
    await flush()
    expect(root.textContent).not.toContain(move.partNumber)
    expect(section(root).textContent).toContain(second.partNumber)
  })
})

describe('「物料变更确认」 — StockPreparationRefreshQueueView (RQ)', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('RQ-RENDER: 未选项目 / 未启用 / 读取失败 / 无待处理 / holds / refused are distinct', async () => {
    let root = await mountView(serverState(), '')
    expect(root.querySelector('[data-testid="stock-prep-refresh-queue"]')?.getAttribute('data-refresh-rendering')).toBe('no_project')
    // 没打开项目时菜单里没有「项目备料」,所以指路指向「项目列表」。
    const noProject = root.querySelector('[data-testid="stock-prep-refresh-state"]')?.textContent ?? ''
    expect(noProject).toContain('还没有打开项目')
    expect(noProject).toContain('先在「项目列表」里打开一个项目')
    expect(noProject).not.toContain('「项目备料」')
    expect(h.apiFetch).not.toHaveBeenCalled()
    teardown(); setup()

    root = await mountView(serverState({ status: 'not_governed', governed: 'none', holds: [] }))
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('not_governed')
    expect(root.querySelector('[data-testid="stock-prep-refresh-state"]')?.textContent).toContain('未启用')
    teardown(); setup()

    root = await mountView(serverState({ readable: false, status: 'unreadable', governed: 'unknown', holds: [] }))
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('unreadable')
    expect(root.querySelector('[data-testid="stock-prep-refresh-state"]')?.textContent).toContain('读取失败')
    teardown(); setup()

    root = await mountView(serverState({ holdsAnswer: { status: 503, body: { ok: false, error: { code: 'STOCK_PREP_REFRESH_STORE_FAILED', message: 'x', details: { store: 'hold', operation: 'read' } } } } }))
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('unreadable')
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"]')?.textContent).toContain('稍后再试')
    teardown(); setup()

    root = await mountView(serverState({ status: 'complete', holds: [] }))
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('none_pending')
    expect(root.querySelector('[data-testid="stock-prep-refresh-state"]')?.textContent).toContain('无待处理')
    teardown(); setup()

    root = await mountView(serverState({ holdsAnswer: { status: 403, body: { ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_REQUIRED', message: 'x' } } } }))
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('refused')
    teardown(); setup()

    root = await mountView(serverState())
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('holds')
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]').length).toBe(2)
  })

  it('RQ-PAGE: the receipt id rides later reads; confirm opens only after page 2 + ack + typed number', async () => {
    const state = serverState()
    const root = await mountView(state)
    const first = state.requests.find((request) => request.url.includes('/refresh/holds'))!
    expect(first.url).not.toContain('receipt=')
    const cand = holdEl(root, 'continuation_candidate')
    expect(cand.querySelector('[data-testid="stock-prep-refresh-pages"]')?.textContent).toContain('已看 1 / 2 页')
    await ack(cand)
    await typeNo(cand, PROJECT)
    expect(control(cand, 'stock-prep-refresh-confirm').disabled, 'page 1 of 2 only').toBe(true)
    await click(control(cand, 'stock-prep-refresh-next-pair-page'))
    const second = state.requests.filter((request) => request.url.includes('/refresh/holds')).pop()!
    expect(second.url).toContain(`receipt=${RECEIPT_ID}`)
    expect(second.url).toContain('holdId=hold_syn_cand')
    expect(second.url).toContain('pairCursor=1')
    const after = holdEl(root, 'continuation_candidate')
    expect(after.querySelector('[data-testid="stock-prep-refresh-pages"]')?.textContent).toContain('已看 2 / 2 页')
    expect(control(after, 'stock-prep-refresh-confirm').disabled).toBe(false)
  })

  it.each([[401, 'OPERATOR_SCOPE_UNAUTHENTICATED'], [403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'],
    [503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE']] as const)(
    'withdraws the whole queue on a refused reread and starts fresh if the same holds return (%s)', async (status, code) => {
      const state = serverState()
      const root = await mountView(state)
      const candidate = holdEl(root, 'continuation_candidate')
      await ack(candidate)
      await typeNo(candidate, PROJECT)
      await click(control(candidate, 'stock-prep-refresh-evidence'))
      await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
      expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]')).not.toBeNull()

      state.holdsAnswer = { status, body: { ok: false, error: { code, message: SENTINEL } } }
      await click(control(root, 'stock-prep-refresh-holds'))
      expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
      expect(root.textContent).not.toContain(SENTINEL)
      expect(emitted.at(-1)).toEqual({ event: 'refresh-changed', args: [null] })
      state.holdsAnswer = null
      await click(control(root, 'stock-prep-refresh-holds'))
      expect(state.requests.filter(r => r.url.includes('/refresh/holds')).at(-1)?.url).not.toContain('receipt=')
      expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]')).toBeNull()
      const restored = holdEl(root, 'continuation_candidate')
      expect(restored.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-typed-project-no"]')?.value).toBe('')
      expect(restored.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-history-ack"] input')?.checked).toBe(false)
      expect(state.requests.every(r => r.method === 'GET')).toBe(true)
    },
  )

  it('blocks the first outgoing action after the URL tenant changes with the session token unchanged', async () => {
    const original = window.location.href
    const state = serverState()
    const root = await mountView(state)
    const reads = state.requests.length
    try {
      const keep = control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep')
      window.history.replaceState(null, '', '?tenantId=synthetic-next')
      await click(keep)
      expect(root.querySelector('[data-testid="stock-prep-refresh-session-expired"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
      expect(state.requests).toHaveLength(reads)
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  it('RQ-BODY: the candidate confirm body is exactly the allow-listed keys; acknowledge for history_unknown; no workspaceId', async () => {
    expect([...STOCK_PREP_REFRESH_HOLDS_QUERY_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_HOLDS_QUERY_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_EVIDENCE_QUERY_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_EVIDENCE_QUERY_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_DETAIL_QUERY_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_DETAIL_QUERY_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_CONFIRM_REQUEST_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CONFIRM_REQUEST_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_KEEP_REQUEST_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_KEEP_REQUEST_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_END_REQUEST_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_END_REQUEST_KEYS').sort())

    const state = serverState()
    const root = await mountView(state)
    let cand = holdEl(root, 'continuation_candidate')
    await click(control(cand, 'stock-prep-refresh-next-pair-page'))
    cand = holdEl(root, 'continuation_candidate')
    await ack(cand)
    await typeNo(cand, PROJECT)
    await click(control(cand, 'stock-prep-refresh-confirm'))
    const post = state.requests.find((request) => request.method === 'POST' && request.url.endsWith('/continuations/confirm'))!
    expect(post, 'the confirm was sent').toBeDefined()
    expect(Object.keys(post.body!).sort()).toEqual(['acknowledge', 'basis', 'candidateId', 'comparisonFingerprint', 'confirmProjectNo', 'evidenceFingerprint', 'holdFingerprint', 'holdId', 'readReceipt', 'tenantId'])
    for (const key of Object.keys(post.body!)) expect(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CONFIRM_REQUEST_KEYS'), key).toContain(key)
    expect(post.body).toMatchObject({ confirmProjectNo: PROJECT, holdId: 'hold_syn_cand', candidateId: 'd'.repeat(64), readReceipt: RECEIPT_ID, acknowledge: { historyUnknown: true }, basis: { kind: 'puller_confirmed_same_demand' }, tenantId: SCOPE.tenantId })
    for (const request of state.requests) {
      expect(request.url, request.url).not.toContain('workspaceId')
      expect(JSON.stringify(request.body ?? {}), request.url).not.toContain('workspaceId')
    }
  })

  it('does not submit a prepared confirmation under a silently replaced session', async () => {
    localStorage.setItem('auth_token', 'synthetic-A')
    const state = serverState({ holds: [candidateHold()] })
    const root = await mountView(state)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-next-pair-page'))
    const candidate = holdEl(root, 'continuation_candidate')
    await ack(candidate)
    await typeNo(candidate, PROJECT)
    const button = control(candidate, 'stock-prep-refresh-confirm')
    expect(button.disabled).toBe(false)
    const reads = state.requests.length
    localStorage.setItem('auth_token', 'synthetic-B')
    await click(button)
    expect(state.requests).toHaveLength(reads)
    expect(state.holds).toHaveLength(1)
    expect(root.textContent).not.toContain(PROJECT)
    expect(root.querySelector('[data-testid="stock-prep-refresh-session-expired"]')).not.toBeNull()
    expect(emitted.at(-1)).toEqual({ event: 'refresh-changed', args: [null] })
  })

  it('discards a late first page after a silent account change and blocks subsequent project reads', async () => {
    const state = serverState()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const reply = refreshRouter(state)
    h.apiFetch.mockImplementation(async (path: string) => {
      const response = await reply(path)
      await gate
      return response
    })
    const props = reactive({ projectNo: PROJECT })
    const root = await mountReactiveQueue(props)
    expect(state.requests).toHaveLength(1)
    localStorage.setItem('auth_token', 'synthetic-new')
    release()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
    expect(root.textContent).not.toContain(PROJECT)
    expect(root.textContent).not.toContain(SENTINEL)
    props.projectNo = 'SYN-new'
    await flush()
    expect(state.requests).toHaveLength(1)
  })

  it('drops the home directory cache after a decision without fetching the directory in the queue', async () => {
    const state = serverState({ holds: [candidateHold()] })
    const root = await mountView(state)
    const before = await readStockPreparationOperatorHomeDirectory(SCOPE)
    expect(before.pendingProjectCount).toBe(1)
    expect(await readStockPreparationOperatorHomeDirectory(SCOPE)).toBe(before)
    const directoryReads = () => state.requests.filter(request => request.url.includes('/operator/projects')).length
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-next-pair-page'))
    const candidate = holdEl(root, 'continuation_candidate')
    await ack(candidate)
    await typeNo(candidate, PROJECT)
    await click(control(candidate, 'stock-prep-refresh-confirm'))
    expect(state.holds).toHaveLength(0)
    expect(directoryReads()).toBe(1)
    expect((await readStockPreparationOperatorHomeDirectory(SCOPE)).pendingProjectCount).toBe(0)
    expect(directoryReads()).toBe(2)
  })

  it('RQ-RECONF: a re-confirm needs the detail read and sends continuation { id, revision }', async () => {
    const state = serverState({ holds: [relationshipHold()] })
    const root = await mountView(state)
    const rel = holdEl(root, 'relationship_reconfirm')
    await typeNo(rel, PROJECT)
    expect(control(rel, 'stock-prep-refresh-confirm').disabled, 'no detail read yet').toBe(true)
    await click(control(rel, 'stock-prep-refresh-continuation'))
    const after = holdEl(root, 'relationship_reconfirm')
    expect(control(after, 'stock-prep-refresh-confirm').disabled).toBe(false)
    await click(control(after, 'stock-prep-refresh-confirm'))
    const post = state.requests.find((request) => request.method === 'POST' && request.url.endsWith('/continuations/confirm'))!
    expect(post.body).toMatchObject({ continuation: { id: 'cont_syn_1', revision: 2 }, holdId: 'hold_syn_rel' })
    expect(post.body).not.toHaveProperty('candidateId')
    expect(post.body).not.toHaveProperty('basis')
    expect(post.body).not.toHaveProperty('acknowledge')
  })

  it('RQ-END: release only for an integer count of 0 (both facts keys); null / absent offers none; escalate sends no facts keys', async () => {
    expect(releaseAdmissibleOnPage({ kind: 'relationship_reconfirm', runbookOnly: false, verification: { verdict: 'new_position_removed', statusReason: null, componentNewPositionCount: 0 } })).toBe(true)
    expect(releaseAdmissibleOnPage({ kind: 'relationship_reconfirm', runbookOnly: false, verification: { verdict: 'new_position_removed', statusReason: null, componentNewPositionCount: null } })).toBe(false)
    expect(releaseAdmissibleOnPage({ kind: 'relationship_reconfirm', runbookOnly: false, verification: { verdict: 'new_position_removed', statusReason: null } })).toBe(false)
    expect(releaseAdmissibleOnPage({ kind: 'relationship_reconfirm', runbookOnly: false, verification: { verdict: 'new_position_removed', statusReason: null, componentNewPositionCount: 1 } })).toBe(false)

    const state = serverState({ holds: [relationshipHold()] })
    const root = await mountView(state)
    let rel = holdEl(root, 'relationship_reconfirm')
    await click(control(rel, 'stock-prep-refresh-continuation'))
    rel = holdEl(root, 'relationship_reconfirm')
    const release = rel.querySelector('[data-testid="stock-prep-refresh-end-release"] input') as HTMLInputElement
    expect(release, 'release offered for count 0').not.toBeNull()
    release.checked = true
    release.dispatchEvent(new Event('change'))
    await typeNo(rel, PROJECT)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-end'))
    const endPost = state.requests.find((request) => request.method === 'POST' && request.url.endsWith('/end'))!
    expect(endPost.body).toMatchObject({ outcome: 'release_to_normal_refresh', revision: 2, factsHoldId: 'hold_syn_rel', factsHoldFingerprint: 'e'.repeat(64), confirmProjectNo: PROJECT })
    teardown(); setup()

    for (const verification of [{ componentNewPositionCount: null }, { componentNewPositionCount: undefined }]) {
      const absent = serverState({ holds: [relationshipHold({}, verification)] })
      const absentRoot = await mountView(absent)
      const hold = holdEl(absentRoot, 'relationship_reconfirm')
      expect(hold.querySelector('[data-testid="stock-prep-refresh-end-release"]'), 'no release for no count').toBeNull()
      expect(hold.querySelector('[data-testid="stock-prep-refresh-end-no-release"]')?.textContent).toContain('没有记录新位置数')
      teardown(); setup()
    }

    const escalate = serverState({ holds: [relationshipHold({}, { verdict: 'structure_changed', componentNewPositionCount: 2 })] })
    const escRoot = await mountView(escalate)
    let esc = holdEl(escRoot, 'relationship_reconfirm')
    await click(control(esc, 'stock-prep-refresh-continuation'))
    esc = holdEl(escRoot, 'relationship_reconfirm')
    const radio = esc.querySelector('[data-testid="stock-prep-refresh-end-escalate"] input') as HTMLInputElement
    radio.checked = true
    radio.dispatchEvent(new Event('change'))
    await flush(2)
    expect(holdEl(escRoot, 'relationship_reconfirm').querySelector('[data-testid="stock-prep-refresh-escalate-warning"]')?.textContent).toContain('运行手册')
    await typeNo(holdEl(escRoot, 'relationship_reconfirm'), PROJECT)
    await click(control(holdEl(escRoot, 'relationship_reconfirm'), 'stock-prep-refresh-end'))
    const escPost = escalate.requests.find((request) => request.method === 'POST' && request.url.endsWith('/end'))!
    expect(escPost.body).toMatchObject({ outcome: 'escalate_special_repair', revision: 2 })
    expect(escPost.body).not.toHaveProperty('factsHoldId')
    expect(escPost.body).not.toHaveProperty('factsHoldFingerprint')
  })

  it.each(['plan', 'review'])('serializes queue reloads with the %s decision and honours its result', async kind => {
    const review = kind === 'review'
    const recordPage = { index: 0, count: 1, size: 100, next: null }
    const record = { recordId: 'rec_syn_1', key: SENTINEL, present: true, fields: { totalQuantity: { before: 1, after: 2 } } }
    const content = candidateHold({
      id: 'hold_syn_content', kind: 'content_change', confirmable: false, previouslyKept: false,
      candidates: [], contentChanges: [record], pairPage: recordPage,
    })
    const state = serverState(review ? { holds: [], status: 'change_pending_review' } : { holds: [content, candidateHold()] })
    const route = refreshRouter(state)
    const digest = 'b'.repeat(64)
    const written = {
      id: 'plan_syn_w', status: 'written', recordCount: 1, recordPage, records: [record], planFingerprint: 'a'.repeat(64),
      currentContentDigest: digest, writtenContentDigest: digest, contentMatchesWrite: true, absorbedChangePlanIds: [],
    }
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const decision = vi.fn(() => pending)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.endsWith(review ? '/change-reviews/complete' : '/change-plans/confirm')) return decision()
      if (!path.includes('/change-plans/current')) return route(path, init)
      return json(200, { ok: true, data: {
        refresh: { readable: true, status: state.status, governed: 'pilot', counts: { pendingConfirm: state.holds.length } },
        proposal: {
          blocked: review ? 'no_content_hold' : null, holdIds: review ? [] : [content.id], holdSetFingerprint: '9'.repeat(64),
          planFingerprint: review ? null : 'a'.repeat(64), sourceContentDigest: digest, recordCount: review ? 0 : 1,
          structureHoldOpen: false, runbookHoldOpen: false, candidates: [], recordPage, records: review ? [] : [record],
        },
        current: { confirmed: null, written: review ? written : null },
        readReceipt: review ? { id: RECEIPT_ID, expiresAt: ISO, holds: { [written.id]: { pageCount: 1, pagesServed: [0], complete: true } } } : null,
      } })
    })
    const root = await mountReactiveQueue({ projectNo: PROJECT })
    const prefix = 'stock-prep-refresh-change-' + kind + '-'
    const submit = control(root, prefix + (review ? 'complete' : 'confirm'))
    const reload = control(root, 'stock-prep-refresh-holds')
    const ready = async () => {
      const choice = review ? 'conclusion-handled' : 'ack'
      root.querySelector<HTMLInputElement>(`[data-testid="${prefix + choice}"] input`)!.click()
      const typed = root.querySelector<HTMLInputElement>(`[data-testid="${prefix}typed-project-no"]`)!
      typed.value = PROJECT
      typed.dispatchEvent(new Event('input'))
      await nextTick()
      expect(submit.disabled).toBe(false)
    }
    await ready()
    let release!: () => void
    const reading = new Promise<void>(resolve => { release = resolve })
    h.apiFetch.mockImplementationOnce(async (path: string) => {
      await reading
      return route(path)
    })
    await click(reload)
    expect(submit.disabled).toBe(true)
    submit.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(decision).not.toHaveBeenCalled()
    release()
    await flush()
    expect(submit.disabled).toBe(true)
    await ready()
    submit.click()
    reload.click() // The click may already be queued before Vue patches the disabled attribute.
    await flush()
    expect(reload.disabled).toBe(true)
    expect(submit.disabled).toBe(true)
    if (!review) {
      for (const suffix of ['keep', 'evidence', 'next-pair-page']) {
        const button = control(root, 'stock-prep-refresh-' + suffix)
        expect(button.disabled).toBe(true)
        button.click()
      }
    }
    reload.click()
    submit.click()
    await flush()
    expect(state.requests).toHaveLength(2)
    expect(decision).toHaveBeenCalledOnce()
    if (review) {
      state.status = 'executed_pending_settlement'
      finish(json(200, { ok: true, data: { changePlanId: written.id, status: 'reviewed' } }))
    } else {
      finish(json(409, { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE', details: { reason: 'hold_set_moved' } } }))
    }
    await flush()
    expect(state.requests).toHaveLength(3)
    expect(reload.disabled).toBe(false)
    expect(decision).toHaveBeenCalledOnce()
    if (review) expect(root.querySelector('[data-testid="stock-prep-refresh-preview-again"]')?.getAttribute('data-preview-again')).toBe('reviewed')
    else expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent).toContain('这一项已经更新')
  })


  const relationshipActions = [
    { action: 'confirm', kind: 'continuation_candidate', button: 'confirm', refusal: '本次未确认沿用关系。' },
    { action: 'reconfirm', kind: 'relationship_reconfirm', button: 'confirm', refusal: '本次未重新确认沿用关系。' },
    { action: 'end', kind: 'relationship_reconfirm', button: 'end', refusal: '本次未结束沿用关系。' },
  ] as const

  for (const { action, kind, button, refusal } of relationshipActions) {
    const prepareDecision = async (root: HTMLElement) => {
      const candidate = holdEl(root, 'continuation_candidate')
      await click(control(candidate, 'stock-prep-refresh-next-pair-page'))
      await ack(candidate)
      const relationship = holdEl(root, 'relationship_reconfirm')
      await click(control(relationship, 'stock-prep-refresh-continuation'))
      relationship.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-end-release"] input')!.click()
      const hold = holdEl(root, kind)
      await typeNo(hold, PROJECT)
      const submit = control(hold, 'stock-prep-refresh-' + button)
      expect(submit.disabled).toBe(false)
      return submit
    }

    it.each([
      [403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'],
      [409, 'STOCK_PREP_REFRESH_DECISION_STALE'],
    ] as const)(`RQ-RELATIONSHIP: ${action} refuses %i %s and requires a fresh manual read`, async (status, code) => {
      const state = serverState()
      const root = await mountView(state)
      const candidate = holdEl(root, 'continuation_candidate')
      await click(control(candidate, 'stock-prep-refresh-keep'))
      expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent).toContain('已列入暂缓清单')
      await click(control(candidate, 'stock-prep-refresh-evidence'))
      const submit = await prepareDecision(root)
      const before = state.requests.length
      state.postAnswer = { status, body: { ok: false, error: { code, message: SENTINEL } } }
      await click(submit)
      expect(state.requests.slice(before).map(request => request.method)).toEqual(['POST'])
      expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent?.trim()).toBe(refusal)
      expect(emitted.at(-1)).toEqual({ event: 'refresh-changed', args: [null] })
      expect(root.textContent).not.toContain(SENTINEL)
      expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-preview-again"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-error"] code')?.textContent).toBe(code)

      await click(control(root, 'stock-prep-refresh-holds'))
      const reads = state.requests.slice(before + 1)
      expect(reads[0].url).toContain('/refresh/holds')
      expect(reads[0].url).not.toContain('receipt=')
      expect(reads.every(request => request.method === 'GET')).toBe(true)
      expect(control(holdEl(root, kind), 'stock-prep-refresh-' + button).disabled).toBe(true)
      expect(holdEl(root, kind).querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-typed-project-no"]')?.value).toBe('')
      expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-history-ack"] input')?.checked).toBe(false)
      expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-end-release"] input')?.checked).toBe(false)
      for (const suffix of ['notice', 'evidence-result', 'continuation-result']) {
        expect(root.querySelector(`[data-testid="stock-prep-refresh-${suffix}"]`)).toBeNull()
      }
    })

    it.each(['success', 'refusal'])(`RQ-RELATIONSHIP: late ${action} %s leaves the new project intact`, async outcome => {
      const state = serverState()
      const route = refreshRouter(state)
      let finish!: (response: Response) => void
      const pending = new Promise<Response>(resolve => { finish = resolve })
      const post = vi.fn(() => pending)
      h.apiFetch.mockImplementation((path: string, init?: { method?: string; body?: string }) =>
        init?.method === 'POST' ? post() : route(path, init))
      const project = reactive({ projectNo: PROJECT })
      const root = await mountReactiveQueue(project)
      await click(await prepareDecision(root))
      expect(post).toHaveBeenCalledOnce()
      project.projectNo = 'SYN-SECOND-PROJECT'
      await flush()
      const hold = holdEl(root, kind)
      await click(control(hold, 'stock-prep-refresh-evidence'))
      await typeNo(hold, project.projectNo)
      const before = state.requests.length
      finish(outcome === 'success'
        ? json(200, { ok: true, data: { nextStep: 'preview_again' } })
        : json(403, { ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' } }))
      await flush()
      expect(root.querySelector('[data-testid="stock-prep-refresh-project"]')?.textContent).toBe(project.projectNo)
      expect(holdEl(root, kind).querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-typed-project-no"]')?.value).toBe(project.projectNo)
      expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
      for (const suffix of ['error', 'preview-again', 'notice']) {
        expect(root.querySelector(`[data-testid="stock-prep-refresh-${suffix}"]`)).toBeNull()
      }
      expect(state.requests).toHaveLength(before)
      expect(post).toHaveBeenCalledOnce()
    })
  }

  it('RQ-KEEP: 「暂不处理」 echoes the fingerprint and auto-fills confirmProjectNo', async () => {
    const state = serverState()
    const root = await mountView(state)
    const beforeKeep = state.requests.length
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep'))
    const keepRequests = state.requests.slice(beforeKeep)
    expect(keepRequests).toHaveLength(1)
    const [post] = keepRequests
    expect(post.method).toBe('POST')
    expect(post.url).toMatch(/\/holds\/hold_syn_cand\/keep$/)
    expect(post.body).toEqual({ tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdFingerprint: 'a'.repeat(64) })
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent?.trim())
      .toBe('本项已列入暂缓清单，稍后可继续核对。「变更计划」里能打开「下发本行」的其他物料可单独下发。')
    const toggle = control(root, 'stock-prep-refresh-deferred-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toContain('已加载 1 项')
    const total = state.requests.length
    await click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await click(control(root, 'stock-prep-refresh-deferred-jump'))
    const candidate = holdEl(root, 'continuation_candidate')
    expect(document.activeElement).toBe(candidate)
    expect(control(candidate, 'stock-prep-refresh-keep').disabled).toBe(true)
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-keep').disabled).toBe(false)
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(2)
    expect(state.requests).toHaveLength(total)
  })

  it.each([
    [401, 'OPERATOR_SCOPE_UNAUTHENTICATED', '重新登录'],
    [403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', '核对账号归属'],
    [403, 'PRIVATE_SYNTHETIC_CODE', '管理员'],
    [503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', '重新读取'],
    [409, 'STOCK_PREP_REFRESH_DECISION_STALE', '核对备料项目'],
  ] as const)('RQ-KEEP-REFUSAL: withdraws a rejected keep, then rereads older deferrals (%i, %s)', async (status, code, next) => {
    const state = serverState({ holds: [candidateHold(), relationshipHold({ previouslyKept: true })] })
    const root = await mountView(state)
    const candidate = holdEl(root, 'continuation_candidate')
    await click(control(candidate, 'stock-prep-refresh-evidence'))
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await ack(candidate)
    await typeNo(candidate, PROJECT)
    await click(control(root, 'stock-prep-refresh-deferred-toggle'))
    expect(root.textContent).toContain(SENTINEL)
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-badge"]')).not.toBeNull()
    const beforeKeep = state.requests.length
    state.postAnswer = { status, body: { ok: false, error: { code, message: SENTINEL } } }
    await click(control(candidate, 'stock-prep-refresh-keep'))
    expect(state.requests.slice(beforeKeep).map(request => request.method)).toEqual(['POST'])
    expect(emitted.at(-1)).toEqual({ event: 'refresh-changed', args: [null] })
    expect(root.textContent).not.toContain(SENTINEL)
    expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-summary"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-preview-again"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent).toContain('本次未登记暂缓')
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"]')?.textContent).toContain(next)
    expect(root.textContent).not.toContain('PRIVATE_SYNTHETIC_CODE')

    await click(control(root, 'stock-prep-refresh-holds'))
    const [reread] = state.requests.slice(beforeKeep + 1)
    expect(reread.url).toContain('/refresh/holds')
    expect(reread.url).not.toContain('receipt=')
    expect(state.requests.slice(beforeKeep + 1).every(request => request.method === 'GET')).toBe(true)
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-keep').disabled).toBe(true)
    const restored = holdEl(root, 'continuation_candidate')
    expect(control(restored, 'stock-prep-refresh-keep').disabled).toBe(false)
    expect(restored.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-typed-project-no"]')?.value).toBe('')
    expect(restored.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-history-ack"] input')?.checked).toBe(false)
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')).toBeNull()
  })

  it('RQ-KEEP-ERROR: an ordinary failure keeps the earlier badge but clears the prior success notice', async () => {
    const state = serverState()
    const root = await mountView(state)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent).toContain('已列入暂缓清单')
    const beforeKeep = state.requests.length
    state.postAnswer = { status: 503, body: { ok: false, error: { code: 'STOCK_PREPARATION_CONFIRM_REQUEST_FAILED' } } }
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-keep'))
    expect(state.requests.slice(beforeKeep).map(request => request.method)).toEqual(['POST'])
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(true)
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-keep').disabled).toBe(false)
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"] code')?.textContent).toBe('STOCK_PREPARATION_CONFIRM_REQUEST_FAILED')
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')).toBeNull()
  })

  it.each(['success', 'refusal'])('RQ-KEEP-SWITCH: drops a late %s for the prior project with reused hold ids', async outcome => {
    const state = serverState({ holds: [candidateHold(), relationshipHold({ previouslyKept: true })] })
    const router = refreshRouter(state)
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const keepPost = vi.fn(() => pending)
    h.apiFetch.mockImplementation((path: string, init?: { method?: string; body?: string }) =>
      path.endsWith('/keep') ? keepPost() : router(path, init))
    const project = reactive({ projectNo: PROJECT })
    const root = await mountReactiveQueue(project)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep'))
    expect(keepPost).toHaveBeenCalledOnce()
    project.projectNo = 'SYN-SECOND-PROJECT'
    await flush()
    const candidate = holdEl(root, 'continuation_candidate')
    await click(control(candidate, 'stock-prep-refresh-evidence'))
    const requestCount = state.requests.length
    finish(outcome === 'success'
      ? json(200, { ok: true, data: { kept: true, holdId: 'hold_syn_cand' } })
      : json(403, { ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' } }))
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-refresh-project"]')?.textContent).toBe(project.projectNo)
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(false)
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-keep').disabled).toBe(true)
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"]')).toBeNull()
    expect(state.requests).toHaveLength(requestCount)
    expect(keepPost).toHaveBeenCalledOnce()
  })

  it('reopens only server-marked items, without trusting a local or prior batch marker', async () => {
    const state = serverState({ holds: [candidateHold({ previouslyKept: true }), relationshipHold({ previouslyKept: null })] })
    const root = await mountView(state)
    expect(control(root, 'stock-prep-refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-unavailable"]')).not.toBeNull()
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-deferred-badge"]')).toHaveLength(1)
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-summary"]')?.textContent).not.toContain(SENTINEL)
    await click(control(root, 'stock-prep-refresh-deferred-toggle'))
    state.holds = [candidateHold({ id: 'hold_syn_new', previouslyKept: false }), relationshipHold()]
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-summary"]')).toBeNull()
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(2)
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(false)
    expect(state.requests.every(req => req.method === 'GET')).toBe(true)
  })

  it('shows the history of a changed deferral without treating it as deferred again', async () => {
    const changed = candidateHold({
      kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', candidates: [],
      previouslyKept: false, reviewAfterDeferral: true,
    })
    const state = serverState({ holds: [changed, relationshipHold({ previouslyKept: true, reviewAfterDeferral: true })] })
    const root = await mountView(state)
    const card = holdEl(root, 'content_change')
    const reminder = '[data-testid="stock-prep-refresh-review-after-deferral"]'
    expect(root.querySelectorAll(reminder)).toHaveLength(1)
    expect(card.querySelector(reminder)?.textContent?.trim()).toBe('与上次暂缓相比有变化，请重新核对。')
    expect(card.querySelector('[data-testid="stock-prep-refresh-deferred-badge"]')).toBeNull()
    expect(control(root, 'stock-prep-refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    expect(state.requests.every(req => req.method === 'GET')).toBe(true)

    const keep = control(card, 'stock-prep-refresh-keep')
    expect(keep.disabled).toBe(false)
    await click(keep)
    expect(state.requests.find(request => request.url.endsWith('/holds/hold_syn_cand/keep'))?.body).toEqual({
      tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdFingerprint: changed.fingerprint,
    })
    expect(card.querySelector(reminder)).toBeNull()
    expect(card.querySelector('[data-testid="stock-prep-refresh-deferred-badge"]')).not.toBeNull()
    expect(control(root, 'stock-prep-refresh-deferred-toggle').textContent).toContain('已加载 2 项')
  })

  it.each([{ kept: true, holdId: 'other' }, { kept: false, holdId: 'hold_syn_cand' }])('requires the matching keep acknowledgement %o', async data => {
    const state = serverState({ postAnswer: { status: 200, body: { ok: true, data } } })
    const root = await mountView(state)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-summary"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')).toBeNull()
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(false)
  })

  it.each([{ holdId: 'other' }, { holdId: undefined }, { kind: 'relationship_reconfirm' }, { status: 'closed' }])(
    'withdraws old evidence and rejects a mismatched reply %o', async mismatch => {
      const state = serverState()
      const root = await mountView(state)
      const button = control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-evidence')
      await click(button)
      expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
      state.evidence = holdId => json(200, { ok: true, data: {
        holdId, kind: 'continuation_candidate', status: 'open', ...mismatch,
        current: { observations: [{ componentSourceId: 'SYN-OTHER-OBSERVATION' }] },
      } })
      await click(button)
      expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-error"]')).not.toBeNull()
      expect(root.textContent).not.toContain('SYN-OTHER-OBSERVATION')
    },
  )

  it('withdraws evidence, relationship detail and acknowledgements as soon as a full reread begins', async () => {
    const state = serverState()
    const root = await mountView(state)
    const candidate = holdEl(root, 'continuation_candidate')
    await click(control(candidate, 'stock-prep-refresh-evidence'))
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await ack(candidate)
    await typeNo(candidate, PROJECT)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const router = refreshRouter(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      await gate
      return router(path, init)
    })
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]')).toBeNull()
    expect(candidate.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-history-ack"] input')?.checked).toBe(false)
    release()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]')).toBeNull()
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-evidence'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
  })

  it.each(['success', 'refusal'])('ignores a late evidence %s after returning to the same project and hold', async outcome => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const state = serverState({ evidence: async holdId => {
      await gate
      return outcome === 'success'
        ? json(200, { ok: true, data: { holdId, kind: 'continuation_candidate', status: 'open', current: { observations: [{ componentSourceId: 'SYN-FIRST-VISIT' }] } } })
        : json(403, { ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' } })
    } })
    h.apiFetch.mockImplementation(refreshRouter(state))
    const project = reactive({ projectNo: PROJECT })
    const root = await mountReactiveQueue(project)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-evidence'))
    project.projectNo = 'SYN-OTHER-VISIT'
    await flush()
    project.projectNo = PROJECT
    await flush()
    state.evidence = undefined
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-evidence'))
    release()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
    expect(root.textContent).not.toContain('SYN-FIRST-VISIT')
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"]')).toBeNull()
  })

  function mockPagedHolds(state: ServerState, rotate = false) {
    const router = refreshRouter(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      const response = await router(path, init)
      const url = new URL(path, 'https://api.example.test')
      if (!url.pathname.endsWith('/refresh/holds')) return response
      const envelope = await response.json()
      const data = envelope.data
      if (rotate && (url.searchParams.has('cursor') || url.searchParams.has('holdId') || url.searchParams.has('deferredOnly'))) {
        data.readReceipt.id = 'e'.repeat(32)
      }
      data.holdPageIdentity = '7'.repeat(64)
      if (url.searchParams.has('deferredOnly')) {
        Object.assign(data.page, { holds: [state.holds[0]], next: null, deferredOnly: true, deferredCount: 1 })
      } else if (url.searchParams.has('cursor')) {
        data.page.holds = [state.holds[1]]
      } else if (!url.searchParams.has('holdId')) {
        Object.assign(data.page, { holds: [state.holds[0]], next: state.holds[0].id })
      }
      return json(200, envelope)
    })
  }

  it('preserves evidence while paging the same comparison and changing the deferred filter', async () => {
    const state = serverState({ holds: [candidateHold({ previouslyKept: true }), relationshipHold()] })
    mockPagedHolds(state)
    const root = await mountReactiveQueue({ projectNo: PROJECT })
    const candidate = holdEl(root, 'continuation_candidate')
    await click(control(candidate, 'stock-prep-refresh-evidence'))
    await click(control(candidate, 'stock-prep-refresh-next-pair-page'))
    await click(control(root, 'stock-prep-refresh-only-deferred'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-filtered"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
    await click(control(root, 'stock-prep-refresh-show-all'))
    await click(control(root, 'stock-prep-refresh-more'))
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(2)
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
    expect(state.requests.filter(request => request.url.includes('/evidence'))).toHaveLength(1)
  })

  it('shows prior deferral only from a served page in the current queue', async () => {
    const changed = candidateHold({
      id: 'hold_syn_changed', kind: 'content_change', confirmable: false, candidates: [],
      previouslyKept: false, reviewAfterDeferral: true,
    })
    const state = serverState({ holds: [candidateHold({ previouslyKept: true }), changed] })
    mockPagedHolds(state)
    const root = await mountReactiveQueue({ projectNo: PROJECT })
    const reminder = '[data-testid="stock-prep-refresh-review-after-deferral"]'
    expect(root.querySelector(reminder)).toBeNull()
    await click(control(root, 'stock-prep-refresh-more'))
    expect(holdEl(root, 'content_change').querySelector(reminder)?.textContent?.trim())
      .toBe('与上次暂缓相比有变化，请重新核对。')
    expect(control(root, 'stock-prep-refresh-deferred-toggle').textContent).toContain('已加载 1 项')
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(root.querySelector(reminder)).toBeNull()
    expect(state.requests.every(req => req.method === 'GET')).toBe(true)
  })

  it('withdraws an already displayed historic reminder when paging rotates the read receipt', async () => {
    const changed = candidateHold({
      id: 'hold_syn_changed', kind: 'content_change', confirmable: false, candidates: [],
      previouslyKept: false, reviewAfterDeferral: true,
    })
    const state = serverState({ holds: [changed, relationshipHold()] })
    mockPagedHolds(state, true)
    const root = await mountReactiveQueue({ projectNo: PROJECT })
    const reminder = '[data-testid="stock-prep-refresh-review-after-deferral"]'
    expect(root.querySelector(reminder)).not.toBeNull()
    await click(control(root, 'stock-prep-refresh-more'))
    expect(root.querySelector(reminder)).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()

    delete (state.holds[0] as Record<string, unknown>).reviewAfterDeferral
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(holdEl(root, 'content_change').querySelector(reminder)).toBeNull()
    const holds = state.requests.filter(request => request.url.split('?')[0].endsWith('/refresh/holds'))
    expect(holds.at(-1)?.url).not.toContain('receipt=')
    expect(state.requests.every(req => req.method === 'GET')).toBe(true)
  })

  it.each(['more', 'next-pair-page', 'only-deferred'])(
    'withdraws the entire queue after a receipt rotation on %s', async action => {
      const state = serverState({ holds: [candidateHold({ previouslyKept: true }), relationshipHold()] })
      mockPagedHolds(state, true)
      const root = await mountReactiveQueue({ projectNo: PROJECT })
      const candidate = holdEl(root, 'continuation_candidate')
      await click(control(candidate, 'stock-prep-refresh-evidence'))
      await ack(candidate)
      await typeNo(candidate, PROJECT)
      const holdReads = () => state.requests.filter(request => request.url.split('?')[0].endsWith('/refresh/holds'))
      await click(control(root, 'stock-prep-refresh-' + action))
      expect(holdReads()).toHaveLength(2)
      expect(holdReads().at(-1)?.url).toContain('receipt=' + RECEIPT_ID)
      expect(root.querySelector('[data-testid="stock-prep-refresh-error"]')?.textContent).toContain('STOCK_PREP_REFRESH_DECISION_STALE')
      expect(root.textContent).not.toContain(SENTINEL)
      expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-refresh-filtered"]')).toBeNull()

      await click(control(root, 'stock-prep-refresh-holds'))
      expect(holdReads()).toHaveLength(3)
      expect(holdReads().at(-1)?.url).not.toContain('receipt=')
      const fresh = holdEl(root, 'continuation_candidate')
      expect(fresh.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
      expect(fresh.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-typed-project-no"]')?.value).toBe('')
      expect(fresh.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-history-ack"] input')?.checked).toBe(false)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    },
  )

  it('drops old evidence when a legacy pair page changes the evidence of a previously loaded hold', async () => {
    const state = serverState()
    const root = await mountView(state)
    const candidate = holdEl(root, 'continuation_candidate')
    await click(control(candidate, 'stock-prep-refresh-evidence'))
    state.holds[0].evidenceFingerprint = '8'.repeat(64)
    await click(control(candidate, 'stock-prep-refresh-next-pair-page'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent).toContain('这一项已经更新')
  })

  it.each(['keep', 'evidence'])('drops a late %s response after switching to a workspace with the same synthetic hold ids', async action => {
    const state = serverState()
    const router = refreshRouter(state)
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    let waiting = false
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.includes('/' + action)) {
        waiting = true
        await gate
      }
      return router(path, init)
    })
    const scope = reactive({ ...SCOPE })
    const root = await mountReactiveQueue({ projectNo: PROJECT }, scope)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-' + action))
    expect(waiting).toBe(true)
    scope.workspaceId = 'workspace-syn-other'
    await flush()
    release()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-refresh-deferred-summary"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).toBeNull()
    expect(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep').disabled).toBe(false)
  })

  it('RQ-NEXT: a decision says 「必须重新试算」 and 「去重新试算」 opens 项目备料 on this project', async () => {
    const state = serverState({ holds: [relationshipHold()] })
    const root = await mountView(state)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await typeNo(holdEl(root, 'relationship_reconfirm'), PROJECT)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-confirm'))
    const banner = root.querySelector('[data-testid="stock-prep-refresh-preview-again"]') as HTMLElement
    expect(banner?.textContent).toContain('必须重新试算')
    expect(root.querySelector('[data-testid="stock-prep-refresh-rekey-note"]')?.textContent).toContain('重新对账')
    // The hold list was re-read after the decision.
    expect(state.requests.filter((request) => request.method === 'GET' && request.url.includes('/refresh/holds')).length).toBeGreaterThanOrEqual(2)
    await click(control(root, 'stock-prep-refresh-go-preview'))
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['project-board', PROJECT])
  })

  it('RQ-CHURN: 409 CONFIRM_STALE re-reads page 1 (same receipt) and says the item was updated', async () => {
    const state = serverState({ holds: [relationshipHold()] })
    const root = await mountView(state)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await typeNo(holdEl(root, 'relationship_reconfirm'), PROJECT)
    state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_CONTINUATION_CONFIRM_STALE', message: 'stale', details: { reason: 'fingerprint' } } } }
    const readsBefore = state.requests.filter((request) => request.method === 'GET' && request.url.includes('/refresh/holds')).length
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-confirm'))
    const reads = state.requests.filter((request) => request.method === 'GET' && request.url.includes('/refresh/holds'))
    expect(reads.length).toBe(readsBefore + 1)
    expect(reads[reads.length - 1].url).toContain(`receipt=${RECEIPT_ID}`)
    expect(root.querySelector('[data-testid="stock-prep-refresh-notice"]')?.textContent).toContain('这一项已经更新')
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"] code')?.textContent).toBe('STOCK_PREP_CONTINUATION_CONFIRM_STALE')
  })

  it('RQ-O11: a protected (non-pilot) governed project shows the asymmetry', async () => {
    const root = await mountView(serverState({ governed: 'protected' }))
    expect(root.querySelector('[data-testid="stock-prep-refresh-asymmetry"]')?.textContent).toContain('数量和规格')
    // PR-7b (PR-7 review N7): a structure / parent change still suspends on a governed non-pilot project (D-4).
    expect(root.querySelector('[data-testid="stock-prep-refresh-asymmetry"]')?.textContent).toContain('结构或上级')
    teardown(); setup()
    const pilot = await mountView(serverState({ governed: 'pilot' }))
    expect(pilot.querySelector('[data-testid="stock-prep-refresh-asymmetry"]')).toBeNull()
  })

  it('RQ-VALUES: hold values never reach storage, an emit, the error banner or the copy payload', async () => {
    const state = serverState()
    const root = await mountView(state)
    // The values ARE shown on this PULL-tier page…
    expect(root.textContent).toContain(SENTINEL)
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-evidence'))
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent).toContain(SENTINEL)
    state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_CONTINUATION_CONFIRM_NOT_ALLOWED', message: SENTINEL, details: { reason: SENTINEL } } } }
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-keep'))
    const banner = root.querySelector('[data-testid="stock-prep-refresh-error"]') as HTMLElement
    expect(banner).not.toBeNull()
    expect(banner.textContent).not.toContain(SENTINEL)
    await click(control(root, 'stock-prep-refresh-error-copy'))
    expect(h.clipboard).toHaveBeenCalled()
    expect(JSON.stringify(h.clipboard.mock.calls)).not.toContain(SENTINEL)
    // …and nowhere else.
    expect(storageDump()).not.toContain(SENTINEL)
    expect(JSON.stringify(emitted)).not.toContain(SENTINEL)
    expect(JSON.stringify(emitted)).not.toContain('a'.repeat(64))
  })

  // ── PR-7b: the pre-pilot fixes from the PR-7 review ────────────────────────────────────────────────

  it('RQ-END-KIND (PR-7b, N1): 「结束沿用关系」 renders only for relationship_reconfirm; a relationship_content_change hold offers none', async () => {
    const contentChange = relationshipHold({ id: 'hold_syn_rcc', kind: 'relationship_content_change', confirmable: false, notConfirmableReason: 'needs_step5' })
    const root = await mountView(serverState({ holds: [contentChange, relationshipHold()] }))
    const rcc = holdEl(root, 'relationship_content_change')
    // The store refuses to end a relationship that is not needs_reconfirmation: no control that can only loop.
    expect(rcc.querySelector('[data-testid="stock-prep-refresh-end"]'), 'no end control').toBeNull()
    expect(rcc.querySelector('[data-testid="stock-prep-refresh-end-escalate"]'), 'no escalate choice').toBeNull()
    expect(rcc.querySelector('[data-testid="stock-prep-refresh-typed-project-no"]'), 'no dead typed field').toBeNull()
    // Reading the relationship stays (read-only), and the hold still says why it cannot be confirmed.
    expect(rcc.querySelector('[data-testid="stock-prep-refresh-continuation"]')).not.toBeNull()
    expect(rcc.querySelector('[data-testid="stock-prep-refresh-not-confirmable"]')?.textContent).toContain('变更复核')
    // A relationship awaiting re-confirmation still offers it.
    expect(holdEl(root, 'relationship_reconfirm').querySelector('[data-testid="stock-prep-refresh-end"]')).not.toBeNull()
  })

  it('RQ-END-RUNBOOK (PR-9, N1b): an ESCALATED (runbook-only) relationship offers no end, no typed field and no acknowledgement; an ordinary one keeps its end', async () => {
    const escalated = relationshipHold({ id: 'hold_syn_runbook', continuationId: 'cont_syn_9', runbookOnly: true, confirmable: false, notConfirmableReason: 'specialist_repair', history: 'history_unknown' })
    const root = await mountView(serverState({ holds: [escalated, relationshipHold()] }))
    const holds = [...root.querySelectorAll('[data-testid="stock-prep-refresh-hold"][data-hold-kind="relationship_reconfirm"]')] as HTMLElement[]
    expect(holds.length).toBe(2)
    const runbook = holds.find((el) => el.querySelector('[data-testid="stock-prep-refresh-runbook-only"]'))!
    const ordinary = holds.find((el) => el !== runbook)!
    expect(runbook, 'the escalated hold renders').toBeDefined()
    // The store refuses its end (409 CONFIRM_STALE continuation_ended): no control that can only loop.
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-end-fieldset"]'), 'no end fieldset').toBeNull()
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-end"]'), 'no end').toBeNull()
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-end-escalate"]'), 'no escalate').toBeNull()
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-typed-project-no"]'), 'no dead typed field').toBeNull()
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-history-ack"]'), 'no dead acknowledgement').toBeNull()
    // 「暂不处理」 and the runbook note stay.
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-keep"]')).not.toBeNull()
    expect(runbook.querySelector('[data-testid="stock-prep-refresh-runbook-only"]')?.textContent).toContain('运行手册')
    // The ordinary relationship awaiting re-confirmation keeps its end fieldset.
    expect(ordinary.querySelector('[data-testid="stock-prep-refresh-end-fieldset"]')).not.toBeNull()
    expect(ordinary.querySelector('[data-testid="stock-prep-refresh-typed-project-no"]')).not.toBeNull()
  })

  it('RQ-CONTENT-PTR (PR-9): a content hold card says it is confirmed in the 「变更计划」 below and points there while that section shows', async () => {
    const content = candidateHold({ id: 'hold_syn_content', kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', candidates: [], contentChanges: [{ recordId: 'rec_syn_1', key: SENTINEL, reason: 'plm_system_refresh', fields: { totalQuantity: { before: 1, after: 2 } } }], pairPage: { index: 0, count: 1, size: 200, next: null } })
    const state = serverState({ holds: [content, relationshipHold()] })
    const base = refreshRouter(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.includes('/change-plans/current')) {
        return json(200, { ok: true, data: { refresh: { readable: true, status: 'pending_confirmation', governed: 'pilot', counts: { pendingConfirm: 2, pendingReviews: 0 }, pilot: true }, proposal: { blocked: null, holdIds: ['hold_syn_content'], holdSetFingerprint: '9'.repeat(64), planFingerprint: 'a'.repeat(64), sourceContentDigest: 'b'.repeat(64), recordCount: 1, structureHoldOpen: false, runbookHoldOpen: false, candidates: [], recordPage: { index: 0, count: 1, size: 100, next: null }, records: [] }, current: { confirmed: null, written: null }, readReceipt: null } })
      }
      return base(path, init)
    })
    app = createApp(StockPreparationRefreshQueueView as Component, { scope: SCOPE, projectNo: PROJECT })
    app.mount(container!)
    await flush()
    const card = holdEl(container!, 'content_change')
    expect(card.querySelector('[data-testid="stock-prep-refresh-content-plan-pointer"]')?.textContent).toContain('在下方的「变更计划」核对')
    expect(card.querySelector('[data-testid="stock-prep-refresh-go-change-plan"]'), 'the section is on the page').not.toBeNull()
    // The reason reads in words (needs_step5: the change plan below), never 「上线后」.
    expect(card.querySelector('[data-testid="stock-prep-refresh-not-confirmable"]')?.textContent).toContain('变更计划')
    expect(card.querySelector('[data-testid="stock-prep-refresh-not-confirmable"]')?.textContent).not.toContain('上线')
    // A non-content hold has no pointer.
    expect(holdEl(container!, 'relationship_reconfirm').querySelector('[data-testid="stock-prep-refresh-content-plan-pointer"]')).toBeNull()
    teardown(); setup()
    // The plan read failed ({}): the sentence stays, the button does not (nothing to point at).
    const root = await mountView(serverState({ holds: [content] }))
    const failed = holdEl(root, 'content_change')
    expect(failed.querySelector('[data-testid="stock-prep-refresh-content-plan-pointer"]')).not.toBeNull()
    expect(failed.querySelector('[data-testid="stock-prep-refresh-go-change-plan"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-refresh-change-plan-state"]')).not.toBeNull()
  })

  it('RQ-REVIEW-RENDER (PR-9): 0 holds + a pending review is the review_pending rendering, never 无待处理', async () => {
    const state = serverState({ holds: [], status: 'change_pending_review' })
    const base = refreshRouter(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      const response = await base(path, init)
      if (!path.includes('/refresh/holds')) return response
      const payload = await response.json() as { data: { refresh: { counts: Record<string, number> } } }
      payload.data.refresh.counts.pendingReviews = 1
      return json(200, payload)
    })
    app = createApp(StockPreparationRefreshQueueView as Component, { scope: SCOPE, projectNo: PROJECT })
    app.mount(container!)
    await flush()
    expect(container!.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('review_pending')
    expect(container!.querySelector('[data-testid="stock-prep-refresh-state"]')?.textContent).toContain('等您复核')
    expect(container!.querySelector('[data-testid="stock-prep-refresh-state"]')?.textContent).not.toContain('无待处理')
  })

  it('RQ-WORDS (PR-7b, N2 / N8): every hold kind the server opens reads in words, every non-confirmable one says why, and no raw token sits in the text', async () => {
    const pairing = nodeRequire(`${PLUGIN_LIB}stock-preparation-continuation-pairing.cjs`) as { HOLD_KINDS: readonly string[]; NOT_CONFIRMABLE_REASONS: readonly string[]; SHAPE_TOKENS: readonly string[] }
    const store = nodeRequire(`${PLUGIN_LIB}stock-preparation-continuation-store.cjs`) as { EVIDENCE_HISTORY_STATUSES: readonly string[] }
    const statuses = ['equal', 'differs', 'incomplete', 'not_compared_spec_undeclared', 'excluded_root_order_quantity']
    const everyStatus = {
      outcome: 'differs',
      items: [{ relativePath: [], componentSourceId: SENTINEL, root: true, fields: Object.fromEntries(statuses.map((status, index) => [`field${index}`, { item: index + 1, status, old: SENTINEL, new: SENTINEL }])) }],
      parentEdgeUsage: null,
    }
    const holds = pairing.HOLD_KINDS.map((kind, index) => {
      const confirmable = kind === 'continuation_candidate'
      const relationship = kind.startsWith('relationship_')
      const base = relationship ? relationshipHold() : candidateHold()
      return {
        ...base,
        id: `hold_syn_${index}`,
        kind,
        confirmable,
        notConfirmableReason: confirmable ? null : pairing.NOT_CONFIRMABLE_REASONS[index % pairing.NOT_CONFIRMABLE_REASONS.length],
        shapeToken: pairing.SHAPE_TOKENS[index % pairing.SHAPE_TOKENS.length],
        history: store.EVIDENCE_HISTORY_STATUSES[index % store.EVIDENCE_HISTORY_STATUSES.length],
        candidates: relationship ? [] : [{ candidateId: 'd'.repeat(64), pairs: [], comparison: everyStatus, history: 'history_unknown' }],
        ...(relationship ? { verification: { verdict: 'evidence_changed', statusReason: 'evidence_changed', steps: {}, pairs: [], comparison: everyStatus, demand: null, componentNewPositionCount: null } } : {}),
      }
    })
    const root = await mountView(serverState({ holds }))
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]').length).toBe(pairing.HOLD_KINDS.length)
    for (const hold of holds) {
      const el = root.querySelector(`[data-testid="stock-prep-refresh-hold"][data-hold-kind="${hold.kind}"]`) as HTMLElement
      const title = el.querySelector('h4')?.textContent ?? ''
      expect(title, hold.kind).not.toContain(hold.kind)
      expect(title, `${hold.kind}: its own words`).not.toContain('其他待确认项')
      expect(el.querySelector('[data-testid="stock-prep-refresh-unknown-token"]'), `${hold.kind}: nothing unrecognised`).toBeNull()
      const why = el.querySelector('[data-testid="stock-prep-refresh-not-confirmable"]')
      if (hold.confirmable) {
        expect(why, `${hold.kind}: confirmable`).toBeNull()
      } else {
        // Plan W7: a not-confirmable reason in words for EVERY non-confirmable kind (not only the two with a confirm).
        expect(why, `${hold.kind}: says why`).not.toBeNull()
        expect(why!.textContent, hold.kind).toContain('不能确认:')
        expect(why!.textContent, hold.kind).not.toContain(String(hold.notConfirmableReason))
      }
      expect(el.textContent, `${hold.kind}: shape in words`).toContain('BOM 形态')
      const cells = [...el.querySelectorAll('table[data-testid="stock-prep-refresh-comparison"] tbody tr td:last-child')].map((cell) => cell.textContent?.trim() ?? '')
      expect(cells, `${hold.kind}: the comparison column reads words`).toEqual(['一致', '不同', '缺数据,没法比较', '规格列没有声明,不比较', '根件的订单数量,不参与比较'])
    }
    // The greyed confirm of a non-confirmable relationship points at the worded reason instead of repeating it.
    expect(holdEl(root, 'relationship_reconfirm').querySelector('[data-testid="stock-prep-refresh-confirm-why"]')?.textContent?.trim()).toBe('原因见上。')
    // No raw server token anywhere in the page's text.
    const text = root.textContent ?? ''
    for (const token of [...pairing.HOLD_KINDS, ...pairing.NOT_CONFIRMABLE_REASONS, ...pairing.SHAPE_TOKENS, ...store.EVIDENCE_HISTORY_STATUSES, ...statuses]) {
      expect(text, token).not.toContain(token)
    }
    // The history and the relationship status read in words too (evidence / detail reads).
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-evidence'))
    const evidence = root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')?.textContent ?? ''
    expect(evidence).toContain('历史: 无法查证')
    expect(evidence).not.toContain('history_unknown')
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    const detail = root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]')?.textContent ?? ''
    expect(detail).toContain('沿用关系: 待重新确认')
    expect(detail).not.toContain('needs_reconfirmation')
  })

  it('RQ-WORDS (PR-7b): a token the page does not know reads 「未识别」 with the token apart from the sentence', async () => {
    const root = await mountView(serverState({ holds: [candidateHold({ kind: 'candidate_from_a_newer_server', confirmable: false, notConfirmableReason: 'reason_from_a_newer_server', shapeToken: 'shape_from_a_newer_server' })] }))
    const el = holdEl(root, 'candidate_from_a_newer_server')
    const tokens = [...el.querySelectorAll('[data-testid="stock-prep-refresh-unknown-token"]')].map((code) => code.textContent)
    expect(tokens).toEqual(['candidate_from_a_newer_server', 'shape_from_a_newer_server', 'reason_from_a_newer_server'])
    expect(el.querySelector('h4')?.textContent).toContain('其他待确认项')
    expect(el.querySelector('[data-testid="stock-prep-refresh-shape"]')?.textContent).toContain('未识别的形态')
    expect(el.querySelector('[data-testid="stock-prep-refresh-not-confirmable"]')?.textContent).toContain('原因未识别')
  })

  it('RQ-TYPED-SENT (PR-7b, N3): confirm and end send the TYPED number; a mismatch that slips past the client mirror is refused by the server', async () => {
    // (a) The mirror on: the typed value, trimmed, is what goes out.
    let state = serverState({ holds: [relationshipHold()] })
    let root = await mountView(state)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await typeNo(holdEl(root, 'relationship_reconfirm'), `  ${PROJECT}  `)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-confirm'))
    expect(state.requests.find((request) => request.method === 'POST' && request.url.endsWith('/continuations/confirm'))?.body?.confirmProjectNo).toBe(PROJECT)
    teardown(); setup()

    // (b) The mirror broken (forced to "match"): the TYPED mismatch is sent and the server refuses it — nothing recorded.
    const wrong = 'SYN-PROJ-9999'
    h.forceTypedMatch = true
    state = serverState({ holds: [relationshipHold()] })
    root = await mountView(state)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await typeNo(holdEl(root, 'relationship_reconfirm'), wrong)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-confirm'))
    const confirmPost = state.requests.find((request) => request.method === 'POST' && request.url.endsWith('/continuations/confirm'))
    expect(confirmPost?.body?.confirmProjectNo, 'the typed value, not the opened project').toBe(wrong)
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"] code')?.textContent).toBe('STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
    expect(root.querySelector('[data-testid="stock-prep-refresh-preview-again"]'), 'nothing was recorded').toBeNull()

    // (c) The same for an end.
    const escalate = holdEl(root, 'relationship_reconfirm').querySelector('[data-testid="stock-prep-refresh-end-escalate"] input') as HTMLInputElement
    escalate.checked = true
    escalate.dispatchEvent(new Event('change'))
    await flush(2)
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-end'))
    const endPost = state.requests.find((request) => request.method === 'POST' && request.url.endsWith('/end'))
    expect(endPost?.body?.confirmProjectNo, 'the typed value, not the opened project').toBe(wrong)
    expect(root.querySelector('[data-testid="stock-prep-refresh-error"] code')?.textContent).toBe('STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
    expect(root.querySelector('[data-testid="stock-prep-refresh-preview-again"]'), 'nothing was recorded').toBeNull()
  })

  it('RQ-ACK (PR-7b, N4): every page read and the number typed, confirm stays disabled until the history acknowledgement is ticked', async () => {
    const complete: StockPrepRefreshReceipt = { id: RECEIPT_ID, expiresAt: ISO, holds: { hold_syn_cand: { pageCount: 2, pagesServed: [0, 1], complete: true }, hold_syn_rel: { pageCount: 1, pagesServed: [0], complete: true } } }
    const cand = candidateHold() as unknown as StockPrepRefreshHold
    expect(buildCandidateConfirmBody(cand, complete, { confirmProjectNo: PROJECT, historyAcknowledged: false }), 'candidate, no acknowledgement').toBeNull()
    expect(buildCandidateConfirmBody(cand, complete, { confirmProjectNo: PROJECT, historyAcknowledged: true })).toMatchObject({ acknowledge: { historyUnknown: true } })
    const rel = relationshipHold({ history: 'history_unknown' }) as unknown as StockPrepRefreshHold
    const header = { id: 'cont_syn_1', status: 'needs_reconfirmation', revision: 2 }
    expect(buildReconfirmBody(rel, complete, header, { confirmProjectNo: PROJECT, historyAcknowledged: false }), 're-confirm, no acknowledgement').toBeNull()
    expect(buildReconfirmBody(rel, complete, header, { confirmProjectNo: PROJECT, historyAcknowledged: true })).toMatchObject({ acknowledge: { historyUnknown: true } })

    const root = await mountView(serverState({ holds: [candidateHold()] }))
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-next-pair-page'))
    await typeNo(holdEl(root, 'continuation_candidate'), PROJECT)
    let after = holdEl(root, 'continuation_candidate')
    expect(after.querySelector('[data-testid="stock-prep-refresh-pages"]')?.textContent).toContain('已看 2 / 2 页')
    expect(control(after, 'stock-prep-refresh-confirm').disabled, 'every page + typed, no acknowledgement').toBe(true)
    expect(after.querySelector('[data-testid="stock-prep-refresh-confirm-why"]')?.textContent).toContain('勾选')
    await ack(after)
    after = holdEl(root, 'continuation_candidate')
    expect(control(after, 'stock-prep-refresh-confirm').disabled).toBe(false)
  })

  it('RQ-TYPED (PR-7b, N4): a wrong typed number keeps confirm AND end disabled; the right one opens both', async () => {
    const root = await mountView(serverState({ holds: [relationshipHold()] }))
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    const escalate = holdEl(root, 'relationship_reconfirm').querySelector('[data-testid="stock-prep-refresh-end-escalate"] input') as HTMLInputElement
    escalate.checked = true
    escalate.dispatchEvent(new Event('change'))
    await flush(2)
    for (const typed of ['', 'SYN-PROJ-0002', `${PROJECT}X`, PROJECT.toLowerCase()]) {
      await typeNo(holdEl(root, 'relationship_reconfirm'), typed)
      const rel = holdEl(root, 'relationship_reconfirm')
      expect(control(rel, 'stock-prep-refresh-confirm').disabled, `confirm with ${JSON.stringify(typed)}`).toBe(true)
      expect(rel.querySelector('[data-testid="stock-prep-refresh-confirm-why"]')?.textContent, typed).toContain('输入本项目的项目号')
      expect(control(rel, 'stock-prep-refresh-end').disabled, `end with ${JSON.stringify(typed)}`).toBe(true)
      expect(rel.querySelector('[data-testid="stock-prep-refresh-end-why"]')?.textContent, typed).toContain('输入本项目的项目号')
    }
    await typeNo(holdEl(root, 'relationship_reconfirm'), PROJECT)
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-confirm').disabled).toBe(false)
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-end').disabled).toBe(false)
  })

  it('RQ-DETAIL-ID (PR-7b, N4): a detail read that names ANOTHER relationship never opens the re-confirm', async () => {
    const complete: StockPrepRefreshReceipt = { id: RECEIPT_ID, expiresAt: ISO, holds: { hold_syn_rel: { pageCount: 1, pagesServed: [0], complete: true } } }
    const rel = relationshipHold() as unknown as StockPrepRefreshHold
    const options = { confirmProjectNo: PROJECT, historyAcknowledged: false }
    expect(buildReconfirmBody(rel, complete, { id: 'cont_syn_other', status: 'needs_reconfirmation', revision: 2 }, options)).toBeNull()
    expect(buildReconfirmBody(rel, complete, { id: 'cont_syn_1', status: 'needs_reconfirmation', revision: 2 }, options)).toMatchObject({ continuation: { id: 'cont_syn_1', revision: 2 } })

    const root = await mountView(serverState({ holds: [relationshipHold()], detailId: 'cont_syn_other' }))
    await click(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-continuation'))
    await typeNo(holdEl(root, 'relationship_reconfirm'), PROJECT)
    expect(root.querySelector('[data-testid="stock-prep-refresh-continuation-result"]'), 'other relationship detail is withheld').toBeNull()
    expect(control(holdEl(root, 'relationship_reconfirm'), 'stock-prep-refresh-confirm').disabled).toBe(true)
  })

  it('RQ-SWITCH (PR-7b, N4): switching projects drops every value of the previous one before the next is read', async () => {
    const OTHER = 'SYN-PROJ-0002'
    const state = serverState()
    const router = refreshRouter(state)
    let release: () => void = () => {}
    const otherGate = new Promise<void>((done) => { release = done })
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.includes(`/projects/${OTHER}/`)) await otherGate
      return router(path, init)
    })
    const viewProps = reactive({ projectNo: PROJECT })
    const root = await mountReactiveQueue(viewProps)
    // Values of project A on the page: the comparison, the evidence, a typed number and an acknowledgement.
    await click(control(holdEl(root, 'continuation_candidate'), 'stock-prep-refresh-evidence'))
    await ack(holdEl(root, 'continuation_candidate'))
    await typeNo(holdEl(root, 'continuation_candidate'), PROJECT)
    expect(root.textContent).toContain(SENTINEL)
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]')).not.toBeNull()

    viewProps.projectNo = OTHER
    await flush()
    // While B is being read, nothing of A is on the page.
    expect(root.querySelector('[data-testid="stock-prep-refresh-hold"]'), 'no hold of A while B loads').toBeNull()
    expect(root.textContent, 'no value of A while B loads').not.toContain(SENTINEL)
    release()
    await flush()
    // B's holds (same synthetic ids) start from nothing: no evidence, no acknowledgement, no typed number.
    const cand = holdEl(root, 'continuation_candidate')
    expect(root.querySelector('[data-testid="stock-prep-refresh-evidence-result"]'), 'A\'s evidence is gone').toBeNull()
    expect((cand.querySelector('[data-testid="stock-prep-refresh-history-ack"] input') as HTMLInputElement).checked, 'A\'s acknowledgement is gone').toBe(false)
    expect((cand.querySelector('[data-testid="stock-prep-refresh-typed-project-no"]') as HTMLInputElement).value, 'A\'s typed number is gone').toBe('')
    expect(root.querySelector('[data-testid="stock-prep-refresh-project"]')?.textContent).toBe(OTHER)
  })
})

// ---------------------------------------------------------------------------
// RQ-ALIGN — presence = grant, through the real shell, per actor
// ---------------------------------------------------------------------------

const ALIGN_ACTORS: Array<{ name: string; roles: string[]; permissions: string[] }> = [
  { name: 'no codes', roles: [], permissions: [] },
  { name: 'integration:write holder', roles: [], permissions: ['integration:write'] },
  { name: 'read', roles: [], permissions: ['stock-prep:read'] },
  { name: 'floor (read+operate)', roles: [], permissions: ['stock-prep:read', 'stock-prep:operate'] },
  { name: 'puller (read+operate+pull)', roles: [], permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] },
  { name: 'pull without operate', roles: [], permissions: ['stock-prep:read', 'stock-prep:pull'] },
  { name: 'orphan pull', roles: [], permissions: ['stock-prep:pull'] },
  { name: 'workbench admin', roles: [], permissions: ['stock-prep:read', 'stock-prep:admin'] },
  { name: 'platform admin', roles: ['admin'], permissions: ['integration:admin'] },
  { name: 'integration:admin without role', roles: [], permissions: ['integration:admin'] },
  { name: 'stock-prep:* wildcard', roles: [], permissions: ['stock-prep:*'] },
]

describe('物料变更确认 says what it is for, what happens otherwise, and where the other queue is', () => {
  beforeEach(setup)
  afterEach(teardown)

  const text = (root: HTMLElement, id: string): string =>
    root.querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

  it('opens with one title and the consequence, in both languages and in every state', async () => {
    for (const [state, project] of [[serverState(), ''], [serverState({ status: 'complete', holds: [] }), PROJECT], [serverState(), PROJECT]] as const) {
      const root = await mountView(state, project)
      expect([...root.querySelectorAll('h2')].map(node => node.textContent)).toEqual(['物料变更确认'])
      expect(text(root, 'stock-prep-refresh-lead')).toBe('分批拉取遇到待确认的变更会暂停，确认前不会写入新数据。PLM 已移除的行会标为无效。核对换了上级的物料不影响继续拉取。')
      teardown(); setup()
    }
    h.locale = 'en-US'
    const root = await mountView(serverState(), '')
    expect(text(root, 'stock-prep-refresh-lead')).toContain('the pull writes nothing new')
    expect(text(root, 'stock-prep-refresh-lead')).toContain('Rows removed in PLM are marked inactive')
    expect(text(root, 'stock-prep-refresh-lead')).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('gives its old name in the notes, for people with the old manual', async () => {
    const root = await mountView(serverState(), '')
    expect(control(root, 'stock-prep-refresh-notes-old-name').closest('details')).not.toBeNull()
    expect(text(root, 'stock-prep-refresh-notes-old-name')).toBe('这一页原来叫「拉取待确认」。')
  })

  it('without a project, offers the project list and says how to see only the waiting ones', async () => {
    const root = await mountView(serverState(), '')
    expect(text(root, 'stock-prep-refresh-state')).toContain('只看物料变更确认')
    await click(control(root, 'stock-prep-refresh-go-projects'))
    expect(emitted).toEqual([{ event: 'navigate-stage', args: ['home'] }])
  })

  it('points to 数据冲突确认, keeping the open project', async () => {
    let root = await mountView(serverState())
    emitted.length = 0
    expect(text(root, 'stock-prep-refresh-other-page')).toContain('同步后，同一物料出现多行')
    await click(control(root, 'stock-prep-refresh-go-confirmation'))
    expect(emitted).toEqual([{ event: 'navigate-stage', args: ['confirmation-queue', PROJECT] }])
    teardown(); setup()
    root = await mountView(serverState(), '')
    await click(control(root, 'stock-prep-refresh-go-confirmation'))
    expect(emitted).toEqual([{ event: 'navigate-stage', args: ['confirmation-queue'] }])
  })

  it('counts what is waiting, and puts past records after the work', async () => {
    let root = await mountView(serverState())
    expect(text(root, 'stock-prep-refresh-count')).toBe('还有 2 项没解决')
    const hold = root.querySelector('[data-testid="stock-prep-refresh-hold"]')!
    const history = root.querySelector('[data-testid="stock-prep-execution-history-toggle"]')!
    expect(hold.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    teardown(); setup()
    root = await mountView(serverState({ status: 'complete', holds: [] }))
    expect(root.querySelector('[data-testid="stock-prep-refresh-count"]')).toBeNull()
  })

  it('never states a total while another page of holds is unread', async () => {
    const root = await mountView(serverState({ nextPage: 'hold_syn_rel' }))
    expect(text(root, 'stock-prep-refresh-count')).toBe('已读出 2 项，还有更多')
    expect(control(root, 'stock-prep-refresh-more')).toBeTruthy()
  })

  it('the longer notes stay on the page, closed', async () => {
    const root = await mountView(serverState())
    const notes = root.querySelector('[data-testid="stock-prep-refresh-notes"]') as HTMLDetailsElement
    expect(notes.open).toBe(false)
    expect(notes.textContent).toContain('确认后要重新试算并写入。变更写入后，再回来完成变更复核。')
    expect(notes.textContent).toContain('「变更计划」里能打开「下发本行」的物料，可以单独下发')
    expect(notes.textContent).toContain('不会写到 ERP/K3')
  })
})

describe('RQ-ALIGN — the six refresh controls render for exactly the actors the manifest grants', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('RQ-ALIGN: rendered refresh control ids == visibleStockPrepControls ∩ six, both directions, every actor', async () => {
    // The manifest assigns all six (PR-4 left them null).
    for (const id of REFRESH_CONTROLS) {
      expect(STOCK_PREP_WORKBENCH_CAPABILITIES.some((capability) => capability.control === id), id).toBe(true)
    }
    for (const actor of ALIGN_ACTORS) {
      teardown(); setup()
      h.permissions = actor.permissions
      h.roles = actor.roles
      h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
      h.apiFetch.mockImplementation(refreshRouter(serverState()))
      app = createApp(StockPreparationWorkspace as Component)
      app.mount(container!)
      await flush(12)
      const rendered = REFRESH_CONTROLS.filter((id) => container!.querySelector(`[data-testid="${id}"]`) !== null)
      const granted = visibleStockPrepControls({ roles: actor.roles, permissions: actor.permissions }).filter((id) => REFRESH_CONTROLS.includes(id))
      expect(rendered.sort(), actor.name).toEqual(granted.sort())
      const history = container!.querySelector('[data-testid="stock-prep-execution-history-toggle"]')
      const mayReadHistory = visibleStockPrepControls({ roles: actor.roles, permissions: actor.permissions }).includes('stock-prep-refresh-executions')
      expect(Boolean(history), actor.name).toBe(mayReadHistory)
      expect(h.apiFetch.mock.calls.some(([path]) => String(path).includes('/refresh/executions')), actor.name).toBe(false)
      // The tab itself follows the same grant.
      expect(container!.querySelector('[data-testid="stock-prep-tab-refresh-queue"]') !== null, `${actor.name} tab`).toBe(granted.length > 0)
    }
  })

  it('RQ-RAIL: the rail count shows the open project\'s holds to a puller only', async () => {
    h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
    h.apiFetch.mockImplementation(refreshRouter(serverState()))
    app = createApp(StockPreparationWorkspace as Component)
    app.mount(container!)
    await flush(12)
    expect(container!.querySelector('[data-testid="stock-prep-rail-count-refresh-queue"]')?.textContent?.trim()).toBe('2')
    expect(container!.querySelector('[data-testid="stock-prep-rail-count-refresh-queue"]')?.getAttribute('aria-hidden')).toBe('true')
  })
})

// ---------------------------------------------------------------------------
// PB-RS — 项目备料页 consumes the stanza
// ---------------------------------------------------------------------------

function boardPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: SCOPE.tenantId,
    projectId: null,
    projectNo: PROJECT,
    projectName: null,
    projectStatus: 'active',
    lastSyncRunId: null,
    snapshotBatchCount: 0,
    openExceptionCount: 0,
    heldLineCount: 0,
    readyLineCount: 0,
    archivedSnapshotPresent: false,
    pullTargetReady: true,
    pulledRowCount: 12,
    activePulledRowCount: 12,
    pulledRowCountBounded: false,
    lastChangedFromPlmAt: null,
    lastChangedFromPlmBounded: false,
    pendingDecisionCount: 0,
    lastExportAt: null,
    fillTarget: null,
    directoryReady: true,
    ledgerReady: true,
    ...overrides,
  }
}

function stanza(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { readable: status !== 'unreadable', status, statusLabel: 'x', governed: status === 'not_governed' ? 'none' : 'pilot', exportAllowed: status === 'complete' || status === 'not_governed', settled: false, counts: { pendingConfirm: 3, confirmable: 1, openExecutions: 0, pendingReviews: 0, continuations: 1 }, ...extra }
}

function boardSyncApi(): StockPreparationProjectSyncApi {
  return {
    dryRun: vi.fn().mockResolvedValue({ status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 0, update: 0, skip: 3, inactive: 0, manual_confirm: 0 } }),
    reconcile: vi.fn().mockResolvedValue({ counts: { pending: 0 } }),
    apply: vi.fn().mockResolvedValue({ status: 'succeeded', apply: { counts: { created: 0, updated: 0, inactive: 0, skipped: 3, held: 0, failed: 0 } } }),
    archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true, created: { batch: 1, lines: 3, run: 1 } }),
  } as StockPreparationProjectSyncApi
}

async function mountBoard(options: { board?: () => Response; exportAnswer?: () => Response } = {}): Promise<HTMLDivElement> {
  emitted.length = 0
  h.apiFetch.mockImplementation(async (path: string) => {
    if (path.includes('/operator/projects')) return json(200, { ok: true, data: { tenantId: SCOPE.tenantId, directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] } })
    if (path.includes('/prep-lines/export')) return options.exportAnswer ? options.exportAnswer() : json(500, { ok: false })
    if (path.includes('/board')) return options.board ? options.board() : json(200, { ok: true, data: boardPayload() })
    if (path.includes('/handoff')) return new Response('', { status: 404 })
    if (path.includes('/target')) return json(404, { ok: false, error: { code: 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED' } })
    return json(200, { ok: true, data: {} })
  })
  app = createApp(StockPreparationProjectBoardView as Component, {
    scope: SCOPE,
    projectNo: PROJECT,
    syncApi: boardSyncApi(),
    onNavigateStage: (...args: unknown[]) => emitted.push({ event: 'navigate-stage', args }),
    onRefreshChanged: (...args: unknown[]) => emitted.push({ event: 'refresh-changed', args }),
  })
  app.mount(container!)
  await flush(10)
  return container!
}

function boardWith(refresh: unknown, overrides: Record<string, unknown> = {}): () => Response {
  return () => json(200, { ok: true, data: boardPayload({ ...(refresh === undefined ? {} : { refresh }), ...overrides }) })
}

describe('PB-RS — 项目备料页 and the refresh stanza', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('PB-RS-1/2: an absent stanza and a not_governed one render the page as before (no banner, same posture)', async () => {
    let root = await mountBoard({ board: boardWith(undefined) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')).toBeNull()
    const absentPosture = root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent
    const absentNext = root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')
    teardown(); setup()
    root = await mountBoard({ board: boardWith(stanza('not_governed', { settled: false })) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent).toBe(absentPosture)
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')).toBe(absentNext)
    expect(absentPosture).toContain('可以导出')
  })

  it('PB-RS-3: holds go to the banner; 「等您拿主意」 counts the ledger part only', async () => {
    let root = await mountBoard({ board: boardWith(stanza('pending_confirmation'), { pendingDecisionCount: 5 }) })
    const banner = root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]') as HTMLElement
    expect(banner.textContent).toContain('本项目有 3 项待拉取人员确认')
    expect(banner.getAttribute('data-refresh-status')).toBe('pending_confirmation')
    expect(root.querySelector('[data-testid="stock-prep-project-board-pending"]')?.textContent).toContain('2 件事')
    expect(root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent).toContain('等您拿主意 2 件')
    // Rule 3 of the 下一步 bar reads the LEDGER part too (never the union).
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')).toBe('pending')
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.textContent).toContain('有 2 件')
    teardown(); setup()
    root = await mountBoard({ board: boardWith(stanza('pending_confirmation'), { pendingDecisionCount: 3 }) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-pending"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent).toContain('待确认 3 件')
  })

  it('PB-RS-4: a puller gets the link and the next-step action; a floor operator neither', async () => {
    let root = await mountBoard({ board: boardWith(stanza('pending_confirmation')) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-open-queue"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')).toBe('refresh')
    await click(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]') as HTMLElement)
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['refresh-queue'])
    teardown(); setup()
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    root = await mountBoard({ board: boardWith(stanza('pending_confirmation')) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-open-queue"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.textContent).toContain('请联系拉取人员')
  })

  it('PB-RS-5: complete + exportAllowed + NOT settled is 「待核对」, never 「可以导出」 (#6566 review N5)', async () => {
    const root = await mountBoard({ board: boardWith(stanza('complete', { exportAllowed: true, settled: false, counts: { pendingConfirm: 0 } })) })
    const posture = root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent ?? ''
    expect(posture).toContain('待核对')
    expect(posture).not.toContain('可以导出')
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')?.getAttribute('data-refresh-status')).toBe('unsettled')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-check"]'), 'the puller is offered 「核对」').not.toBeNull()
  })

  it('PB-RS-6: unreadable ⇒ 读取失败 banner and posture', async () => {
    const root = await mountBoard({ board: boardWith({ readable: false, status: 'unreadable', statusLabel: '状态读取失败', governed: 'unknown', exportAllowed: false, settled: false, counts: null, unreadable: { reason: 'store_read_failed', store: 'continuation' } }) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')?.textContent).toContain('读取失败')
    expect(root.querySelector('[data-testid="stock-prep-project-board-posture"]')?.textContent).toContain('状态读取失败')
  })

  it('PB-RS-7: the export refusal reads by its reason (lease_in_flight ≠ not_settled)', async () => {
    const texts: string[] = []
    for (const reason of ['lease_in_flight', 'not_settled']) {
      teardown(); setup()
      const root = await mountBoard({
        board: boardWith(stanza('not_governed')),
        exportAnswer: () => json(409, { ok: false, error: { code: 'STOCK_PREP_EXPORT_BLOCKED', message: 'x', details: { reason, status: 'not_governed', partial: false } } }),
      })
      const button = root.querySelector('[data-testid="stock-prep-project-board-export"]') as HTMLButtonElement
      expect(button, 'export renders').not.toBeNull()
      await click(button)
      const error = root.querySelector('[data-testid="stock-prep-project-board-error"]') as HTMLElement
      expect(error, reason).not.toBeNull()
      texts.push(error.textContent ?? '')
    }
    expect(texts[0]).toContain('占着写入')
    expect(texts[1]).toContain('还没有核对过')
    expect(texts[0]).not.toBe(texts[1])
  })

  it('PB-RS-8: the board records blocked_pull_state in this browser\'s memory', async () => {
    await mountBoard({ board: boardWith(stanza('pending_confirmation')) })
    // Also the positive control for `storageDump` (RQ-VALUES reads storage through it).
    expect(storageDump()).toContain('blocked_pull_state')
  })

  it('PB-RS-9: the board read\'s own 409 RETARGETED reads as the board\'s refusal, not the generic read sentence', async () => {
    const root = await mountBoard({ board: () => json(409, { ok: false, error: { code: 'STOCK_PREP_REFRESH_TARGET_RETARGETED', message: 'x', details: {} } }) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-error"]')?.textContent).toContain('另一张备料表')
  })

  // PR-9 (R-77 ⑥): a written change awaiting review sends a PULLER to 「物料变更确认」 (banner link + 「去复核」); the floor
  // gets the banner and the sentence, no link and no action (R-11).
  it('PB-RS-11 (PR-9): change_pending_review — the banner links a puller to 物料变更确认 and the next step says 去复核; the floor gets neither', async () => {
    const review = stanza('change_pending_review', { counts: { pendingConfirm: 0, confirmable: 0, openExecutions: 0, pendingReviews: 1, continuations: 0 } })
    let root = await mountBoard({ board: boardWith(review) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')?.getAttribute('data-refresh-status')).toBe('change_pending_review')
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-open-queue"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step"]')?.getAttribute('data-next-step')).toBe('refresh')
    const action = root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]') as HTMLElement
    expect(action?.textContent).toContain('去复核')
    await click(action)
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['refresh-queue'])
    teardown(); setup()
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    root = await mountBoard({ board: boardWith(review) })
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-banner"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-refresh-open-queue"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-board-next-step-action"]')).toBeNull()
  })

  it('PB-RS-10: the board emits its values-free stanza for the rail count', async () => {
    await mountBoard({ board: boardWith(stanza('pending_confirmation')) })
    const last = emitted.filter((entry) => entry.event === 'refresh-changed').pop()
    expect((last?.args[0] as { counts?: { pendingConfirm?: number } } | null)?.counts?.pendingConfirm).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// SP — the sync panel
// ---------------------------------------------------------------------------

function panelApi(overrides: Partial<StockPreparationProjectSyncApi> = {}): StockPreparationProjectSyncApi {
  return {
    dryRun: vi.fn().mockResolvedValue({ status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 0, update: 0, skip: 3, inactive: 0, manual_confirm: 0 } }),
    reconcile: vi.fn().mockResolvedValue({ counts: { pending: 0 } }),
    apply: vi.fn().mockResolvedValue({ status: 'succeeded', apply: { counts: { created: 0, updated: 0, inactive: 0, skipped: 3, held: 0, failed: 0 } } }),
    archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true, created: { batch: 1, lines: 3, run: 1 } }),
    ...overrides,
  } as StockPreparationProjectSyncApi
}

const panelProps = reactive<Record<string, unknown>>({})

function mountPanel(props: Record<string, unknown>): HTMLDivElement {
  emitted.length = 0
  for (const key of Object.keys(panelProps)) delete panelProps[key]
  Object.assign(panelProps, { projectNo: PROJECT, ...props })
  const Host = defineComponent({
    setup() {
      return () => vh(StockPreparationProjectSyncPanel as Component, {
        ...panelProps,
        onNavigateStage: (...args: unknown[]) => emitted.push({ event: 'navigate-stage', args }),
        onSynced: (...args: unknown[]) => emitted.push({ event: 'synced', args }),
        onReceivedArchiveAvailable: (...args: unknown[]) => emitted.push({ event: 'received-archive-available', args }),
        onOpenProjectBatches: (...args: unknown[]) => emitted.push({ event: 'open-project-batches', args }),
      })
    },
  })
  app = createApp(Host)
  app.mount(container!)
  return container!
}

async function runPanel(root: HTMLElement): Promise<void> {
  await click(root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLElement)
}

describe('SP — the sync panel learns the batch refresh', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('SP-SUS-1: a suspended run says so with its count; the 物料变更确认 link is PULL-only; never the ledger queue link', async () => {
    const suspended = panelApi({ dryRun: vi.fn().mockResolvedValue({ status: 'suspended', canApply: false, dryRunToken: null, counts: { add: 0, update: 0, skip: 2, inactive: 0, manual_confirm: 2 }, refreshHold: { held: true, holdCount: 2, confirmableCount: 1, kinds: {} } }) })
    let root = mountPanel({ api: suspended, canOpenRefreshQueue: true })
    await flush(2)
    await runPanel(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('suspended')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict-count"]')?.textContent).toContain('2 项待拉取人员确认')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-queue"]'), 'never the ledger queue link').toBeNull()
    await click(root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-queue"]') as HTMLElement)
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['refresh-queue', PROJECT])
    expect(suspended.apply).not.toHaveBeenCalled()
    teardown(); setup()
    root = mountPanel({ api: panelApi({ dryRun: suspended.dryRun }), canOpenRefreshQueue: false })
    await flush(2)
    await runPanel(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-queue"]')).toBeNull()
  })

  it.each([
    { status: 'suspended', token: null, reason: 'protected_spec_change', reopened: true },
    { status: 'suspended', token: null, reason: undefined, reopened: false },
    { status: 'suspended', token: null, reason: 'some_other_reason', reopened: false },
    { status: 'suspended', token: 'unexpected-token', reason: 'protected_spec_change', reopened: false },
    { status: 'suspended', token: undefined, reason: 'protected_spec_change', reopened: false },
    { status: 'ready', token: null, reason: 'protected_spec_change', reopened: false },
  ])('SP-SUS: shows reopened holds only for the explicit protected specification response ($status, $token, $reason)', async ({ status, token, reason, reopened }) => {
    const api = panelApi({ dryRun: vi.fn().mockResolvedValue({
      status, canApply: false, dryRunToken: token, counts: { manual_confirm: 1 },
      refreshHold: { held: true, holdCount: 1, confirmableCount: 0, reopenedReason: reason },
    }) })
    const root = mountPanel({ api, canOpenRefreshQueue: true })
    await flush(2)
    await runPanel(root)

    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')
    expect(verdict).not.toBeNull()
    const words = verdict?.textContent ?? ''
    if (reopened) {
      expect(words).toContain('旧确认已失效')
      expect(words).toContain('原规格保留在原行')
      expect(words).toContain('本批已回到待确认，可重新核对或暂缓')
      await click(root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-queue"]') as HTMLElement)
      expect(emitted.filter(entry => entry.event === 'navigate-stage').pop()?.args).toEqual(['refresh-queue', PROJECT])
    } else {
      expect(words).not.toMatch(/旧确认已失效|原规格保留在原行|本批已回到待确认/)
    }
    expect(api.apply).not.toHaveBeenCalled()
    expect(api.archive).not.toHaveBeenCalled()
  })

  it('shows only the latest suspended preview’s intake status across sync and settlement checks', async () => {
    const plan = { status: 'suspended', canApply: false, dryRunToken: null, refreshHold: { held: true, holdCount: 1 } }
    const api = panelApi({ dryRun: vi.fn()
      .mockResolvedValueOnce({ ...plan, receivedArchive: 'unavailable' })
      .mockResolvedValueOnce({ ...plan, receivedArchive: 'available' })
      .mockResolvedValueOnce({ ...plan, receivedArchive: 'SYN-UNKNOWN' })
      .mockResolvedValueOnce(plan)
      .mockResolvedValueOnce({ ...plan, receivedArchive: 'available' }) })
    const root = mountPanel({ api, refreshStatus: 'executed_pending_settlement', canOpenRefreshQueue: true })
    const sync = () => root.querySelector('[data-testid="stock-prep-project-sync-received-archive"]')
    const check = () => root.querySelector('[data-testid="stock-prep-project-sync-check-received-archive"]')
    const archiveEvents = () => emitted.filter(entry => entry.event === 'received-archive-available')
    await flush(2)
    await runPanel(root)
    expect(sync()?.textContent).toBe('原始接收归档暂不可用，待确认项仍可处理。')
    expect(archiveEvents()).toHaveLength(0)
    expect(sync()?.getAttribute('data-archive-status')).toBe('unavailable')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-queue"]')).not.toBeNull()
    await click(root.querySelector('[data-testid="stock-prep-project-sync-check"]') as HTMLElement)
    expect(sync()).toBeNull()
    expect(check()?.textContent).toBe('原始接收已归档，可按批次查看。')
    expect(check()?.getAttribute('data-archive-status')).toBe('available')
    expect(archiveEvents()).toHaveLength(1)
    await runPanel(root)
    expect(check()).toBeNull()
    expect(sync()).toBeNull()
    expect(root.textContent).not.toContain('SYN-UNKNOWN')
    await runPanel(root)
    expect(root.textContent).not.toContain('原始接收')
    expect(archiveEvents()).toHaveLength(1)
    await runPanel(root)
    expect(sync()?.getAttribute('data-archive-status')).toBe('available')
    expect(archiveEvents()).toHaveLength(2)
    expect(api.dryRun).toHaveBeenCalledTimes(5)
    expect(api.apply).not.toHaveBeenCalled()
    expect(api.reconcile).not.toHaveBeenCalled()
    expect(api.archive).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'confirmed creation', archive: { status: 'created', persisted: true, registeredIntakeAvailable: true }, events: 1 },
    { name: 'confirmed existing archive', archive: { status: 'skipped_existing', persisted: false, registeredIntakeAvailable: true }, events: 1 },
    { name: 'generic archive success', archive: { status: 'created', persisted: true }, events: 0 },
    { name: 'malformed availability', archive: { status: 'created', persisted: true, registeredIntakeAvailable: 'true' }, events: 0 },
    { name: 'malformed persistence result', archive: { status: 'created', registeredIntakeAvailable: true }, events: 0 },
  ])('offers the project batch list and refreshes it only for a confirmed post-write result ($name)', async ({ archive, events }) => {
    const api = panelApi({ archive: vi.fn().mockResolvedValue(archive) })
    const root = mountPanel({ api, canOpenProjectBatches: true })
    await flush(2)
    await runPanel(root)

    expect(api.archive).toHaveBeenCalledTimes(1)
    expect(emitted.filter(entry => entry.event === 'received-archive-available')).toHaveLength(events)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-received-archive"]')).toBeNull()
    expect(root.querySelector('[data-step="archive"] [data-testid="stock-prep-project-sync-step-next"]')?.textContent?.trim()).toBe(events
      ? '本次原始接收可按批次查看。'
      : '请在「按批次查看」核对本次原始接收是否已列出。')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-diff"]')).toBeNull()
    const batches = control(root, 'stock-prep-project-sync-open-project-batches')
    expect(batches.textContent?.trim()).toBe('按批次查看')
    await click(batches)
    expect(emitted.filter(entry => entry.event === 'open-project-batches')).toEqual([{ event: 'open-project-batches', args: [] }])
    expect(emitted.filter(entry => entry.event === 'navigate-stage')).toHaveLength(0)
    expect(api.archive).toHaveBeenCalledTimes(1)
  })

  it('SP-REV-1 (PR-9): a review-pending run — verdict review_pending, the PULL-only 去复核 link, never the ledger link; 「核对」 says the review is pending, never 「核对通过」', async () => {
    const reviewPlan = { status: 'review_pending', canApply: false, dryRunToken: null, counts: { add: 0, update: 1, skip: 2, inactive: 0, manual_confirm: 2 }, refreshReview: { pending: true, pendingReviews: 1, blocksMint: true } }
    const api = panelApi({ dryRun: vi.fn().mockResolvedValue(reviewPlan) })
    let root = mountPanel({ api, canOpenRefreshQueue: true })
    await flush(2)
    await runPanel(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('review_pending')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-queue"]'), 'never the ledger queue link').toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-queue"]'), 'not the suspended link').toBeNull()
    const link = root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-review"]') as HTMLElement
    expect(link?.textContent).toContain('复核')
    expect(link?.textContent).toContain('(1)')
    await click(link)
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['refresh-queue', PROJECT])
    expect(api.apply).not.toHaveBeenCalled()
    teardown(); setup()
    root = mountPanel({ api: panelApi({ dryRun: vi.fn().mockResolvedValue(reviewPlan) }), canOpenRefreshQueue: false })
    await flush(2)
    await runPanel(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-refresh-review"]'), 'PULL only').toBeNull()
    teardown(); setup()
    // 「核对」 meeting review_pending: the review is pending — never 「核对通过」, never a failed check.
    const check = panelApi({ dryRun: vi.fn().mockResolvedValue(reviewPlan) })
    root = mountPanel({ api: check, refreshStatus: 'executed_pending_settlement', refreshSettled: false })
    await flush(2)
    await click(root.querySelector('[data-testid="stock-prep-project-sync-check"]') as HTMLElement)
    const line = root.querySelector('[data-testid="stock-prep-project-sync-check-result"]') as HTMLElement
    expect(line.getAttribute('data-check')).toBe('review_pending')
    expect(line.textContent).toContain('等待复核')
    expect(line.textContent).toContain('复核不代替核对')
    expect(line.textContent).not.toContain('核对通过')
    expect(line.textContent).not.toContain('没有完成')
    // Review fix (R-77 ⑨): after the review a 核对 is only MAYBE still needed — when the board shows 「已执行待核对」.
    expect(line.textContent).toContain('已执行待核对')
    expect(line.textContent).not.toMatch(/复核后还要核对一次|再点一次「核对」/)
    expect(check.apply).not.toHaveBeenCalled()
  })

  it('SP-LABEL-EN (PR-9): the English 「核对」 sentence never carries a raw status token; an unknown one reads "not recognised"', async () => {
    h.locale = 'en-US'
    const api = panelApi()
    const root = mountPanel({ api, refreshStatus: 'executed_pending_settlement', refreshSettled: false })
    await flush(2)
    await click(root.querySelector('[data-testid="stock-prep-project-sync-check"]') as HTMLElement)
    const line = () => root.querySelector('[data-testid="stock-prep-project-sync-check-result"]') as HTMLElement
    panelProps.refreshStatus = 'change_pending_review'
    await flush(2)
    expect(line().textContent).toContain('change awaiting review')
    expect(line().textContent).not.toContain('change_pending_review')
    panelProps.refreshStatus = 'status_from_a_newer_server'
    await flush(2)
    expect(line().textContent).toContain('not recognised')
    expect(line().textContent).not.toContain('status_from_a_newer_server')
  })

  it('SP-REC-1: awaiting recovery names the platform admin, not the source', async () => {
    const root = mountPanel({ api: panelApi({ dryRun: vi.fn().mockResolvedValue({ status: 'recovery_pending', canApply: false, dryRunToken: null, counts: {}, refreshRecovery: { pending: true, openExecutions: 1 } }) }) })
    await flush(2)
    await runPanel(root)
    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('awaiting_recovery')
    expect(verdict.textContent).toContain('平台管理员')
    expect(verdict.textContent).not.toContain('源数据')
  })

  it('SP-CHK-1: 「核对」 only for a puller with a written-not-checked project; one dry run; 「核对通过」 only after the board says so', async () => {
    const api = panelApi()
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    let root = mountPanel({ api, refreshStatus: 'executed_pending_settlement', refreshSettled: false })
    await flush(2)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-check"]'), 'absent for a floor operator').toBeNull()
    teardown(); setup()
    root = mountPanel({ api, refreshStatus: 'not_governed', refreshSettled: false })
    await flush(2)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-check"]'), 'absent when not governed').toBeNull()
    teardown(); setup()
    root = mountPanel({ api, refreshStatus: 'executed_pending_settlement', refreshSettled: false })
    await flush(2)
    await click(root.querySelector('[data-testid="stock-prep-project-sync-check"]') as HTMLElement)
    expect(api.dryRun).toHaveBeenCalledTimes(1)
    expect(api.reconcile).not.toHaveBeenCalled()
    expect(api.apply).not.toHaveBeenCalled()
    expect(api.archive).not.toHaveBeenCalled()
    expect(emitted.filter((entry) => entry.event === 'synced').pop()?.args).toEqual([null])
    const line = () => root.querySelector('[data-testid="stock-prep-project-sync-check-result"]') as HTMLElement
    expect(line().getAttribute('data-check')).toBe('settled')
    expect(line().textContent).toContain('核对已提交')
    expect(line().textContent).not.toContain('核对通过')
    expect(line().textContent).not.toContain('已完成')
    // The board re-read still says executed_pending_settlement: nothing moves, the line stays 「核对已提交」.
    panelProps.refreshStatus = 'executed_pending_settlement'
    await flush(2)
    expect(line().textContent).not.toContain('核对通过')
    // A re-read that moved but is complete ∧ NOT settled is still not 「核对通过」 (and never 「已完成」).
    panelProps.refreshStatus = 'complete'
    panelProps.refreshSettled = false
    await flush(2)
    expect(line().getAttribute('data-check-phase')).toBe('answered')
    expect(line().textContent).not.toContain('核对通过')
    expect(line().textContent).not.toContain('已完成')
    // The board re-read answers complete ∧ settled — only now.
    panelProps.refreshSettled = true
    await flush(2)
    expect(line().textContent).toContain('核对通过')
  })

  // SP-CHK-2 (#6324 review N1, lens 1): a 「核对」 answer belongs to the project, scope and session it was asked for.
  // One that lands after the board opened another project, the scope moved, or another principal took the session
  // is DROPPED — no result line (「核对发现还有 N 处要写入…」 on the wrong project) and no synced(null).
  function deferredCheckApi(): { api: StockPreparationProjectSyncApi; answer: () => void } {
    let resolveDryRun!: (value: Record<string, unknown>) => void
    const pending = new Promise<Record<string, unknown>>((done) => { resolveDryRun = done })
    const api = panelApi({ dryRun: vi.fn().mockReturnValue(pending) })
    const answer = () => resolveDryRun({ status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 3, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } })
    return { api, answer }
  }
  const checkResultLine = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-check-result"]') as HTMLElement | null
  const syncedEmits = () => emitted.filter((entry) => entry.event === 'synced')

  async function pressCheckAndHold(): Promise<{ root: HTMLElement; api: StockPreparationProjectSyncApi; answer: () => void }> {
    const { api, answer } = deferredCheckApi()
    const root = mountPanel({ api, scope: { ...SCOPE }, refreshStatus: 'executed_pending_settlement', refreshSettled: false })
    await flush(2)
    await click(root.querySelector('[data-testid="stock-prep-project-sync-check"]') as HTMLElement)
    expect(api.dryRun).toHaveBeenCalledTimes(1)
    expect((api.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT)
    expect(checkResultLine(root), 'still reading').toBeNull()
    return { root, api, answer }
  }

  it('SP-CHK-2 control: an undisturbed 「核对」 shows its own answer and asks the board to re-read once', async () => {
    const { root, answer } = await pressCheckAndHold()
    answer()
    await flush(2)
    expect(checkResultLine(root)?.getAttribute('data-check')).toBe('changes_pending')
    expect(checkResultLine(root)?.textContent).toContain('核对发现还有 3 处要写入')
    expect(syncedEmits().map((entry) => entry.args)).toEqual([[null]])
  })

  it.each([
    ['the board opened another project', () => { panelProps.projectNo = 'SYN-PROJ-0002'; panelProps.refreshStatus = null }],
    ['the scope moved', () => { panelProps.scope = { ...SCOPE, workspaceId: 'workspace-syn-other' } }],
    ['another principal took the session', () => {
      h.permissions = ['stock-prep:read']
      window.localStorage.setItem('auth_token', 'synthetic-other-session')
      notifyAuthPrincipalChange()
    }],
    ['another tab replaced the session (no notification)', () => { window.localStorage.setItem('auth_token', 'synthetic-other-tab-session') }],
  ])('SP-CHK-2: a late 「核对」 answer is dropped after %s', async (_label, change) => {
    const { root, answer } = await pressCheckAndHold()
    change()
    await flush(2)
    answer()
    await flush(2)
    expect(checkResultLine(root), 'no result line for a check the board moved away from').toBeNull()
    expect(root.textContent).not.toContain('核对发现还有')
    expect(syncedEmits(), 'no synced(null) for a dropped answer').toEqual([])
  })
})

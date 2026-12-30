import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h as vh, nextTick, reactive, ref, type App as VueApp, type Component } from 'vue'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'

// 备料分批拉取第一期 step 5 PR-9 (design §10.3, §13, §17 PR-9 row; register R-77) — 「物料变更确认」's 「变更计划」 and
// 「变更复核」 sections (StockPreparationRefreshChangePlan.vue) and the client they are built from (refreshChangePlan.ts).
//
//   CP-DORMANT   not_governed / unreadable / a governed project with only candidate or relationship holds read NO change
//                plan; a bad answer ({}, 404, 501) is never "nothing to do" — one state line, no confirm, no review.
//   CP-RENDER    the sections per state; the review_pending rendering; root / continuation / earlier-write / human
//                presence words; field labels (a pack column reads 「其他列」 with its id apart).
//   CP-BODY      the confirm body ⊆ the server's allow-list (parsed out of http-routes.cjs); every echo from the
//                proposal verbatim (an id on an unloaded later hold page included); the page's receipt; the typed
//                number trimmed; tenantId only when non-blank; never workspaceId.
//   CP-CONTRACT  the web-built bodies pass the plugin's REAL body normalizers; the store's control-character rule is
//                source-pinned and the web helper driven over every code point it refuses; the mirrored constants.
//   CP-RECEIPT   the confirm waits for every named hold complete on the receipt (pair page 2; a hold read via
//                「更多待确认项」); one receipt id rides every holds and plan read; pages_missing shows its words.
//   CP-ACK / CP-TYPED / CP-CMB / CP-BLOCKED / CP-XCHECK / CP-CHURN / CP-NEXT
//   RV-RECEIPT / RV-BODY / RV-DIGEST / RV-NOTES / RV-BLOCKED / RV-SELF / RV-PERMISSION / RV-NEXT
//   CP-VALUES    values on the page, never in storage, an emit, the error banner, the clipboard or any console call.
//   CP-ALIGN     through the REAL shell, per actor: the three change-plan control ids rendered == the manifest grant ∩ three.
//   CP-RAIL      the rail badge = holds + reviews for a puller; none for the floor.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] as string[],
  roles: [] as string[],
  apiFetch: vi.fn(),
  route: { path: '/stock-prep', fullPath: '/stock-prep', matched: [] as unknown[], meta: {} as Record<string, unknown>, query: {} as Record<string, unknown> },
  router: { push: vi.fn(), replace: vi.fn() },
  clipboard: vi.fn(),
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

import StockPreparationRefreshQueueView from '../src/components/integration/stockPreparation/StockPreparationRefreshQueueView.vue'
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import {
  STOCK_PREP_CHANGE_PLAN_BASIS_NOTE_MAX_LENGTH,
  STOCK_PREP_CHANGE_PLAN_RECORD_PAGE_DEFAULT,
  STOCK_PREP_CHANGE_REVIEW_CONCLUSIONS,
  STOCK_PREP_CHANGE_REVIEW_NOTES_MAX_LENGTH,
  STOCK_PREP_CONTENT_CLASS_HOLD_KINDS,
  STOCK_PREP_REFRESH_CHANGE_PLAN_CONFIRM_KEYS,
  STOCK_PREP_REFRESH_CHANGE_PLAN_QUERY_KEYS,
  STOCK_PREP_REFRESH_CHANGE_REVIEW_KEYS,
  buildChangePlanConfirmBody,
  buildChangeReviewBody,
  reviewOriginFor,
  stockPrepReviewNotesProblem,
  type StockPrepChangePlanPage,
  type StockPrepChangePlanView,
} from '../src/services/integration/stockPreparation/refreshChangePlan'
import type { StockPrepRefreshReceipt } from '../src/services/integration/stockPreparation/refreshQueue'
import { STOCK_PREP_REFRESH_CHANGE_PLAN_BLOCKED_PLAIN } from '../src/services/integration/stockPreparation/plainLanguage'
import { STOCK_PREP_WORKBENCH_CAPABILITIES, visibleStockPrepControls } from '../src/services/integration/stockPreparation/workbenchAccess'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'

const REPO_ROOT = resolve(__dirname, '..', '..', '..')
const nodeRequire = createRequire(import.meta.url)
const PLUGIN_LIB = '../../../plugins/plugin-integration-core/lib/'
const HTTP_ROUTES_SOURCE = readFileSync(resolve(REPO_ROOT, 'plugins/plugin-integration-core/lib/http-routes.cjs'), 'utf8').replace(/\r\n/g, '\n')
const decisions = nodeRequire(`${PLUGIN_LIB}stock-preparation-refresh-decisions.cjs`) as {
  RECORD_PAGE_LIMIT_DEFAULT: number
  __internals: { normalizeChangePlanConfirmBody: (body: unknown) => unknown; normalizeReviewBody: (body: unknown) => unknown }
}
const store = nodeRequire(`${PLUGIN_LIB}stock-preparation-continuation-store.cjs`) as {
  REVIEW_CONCLUSIONS: readonly string[]
  REVIEW_NOTES_MAX_LENGTH: number
  BASIS_NOTE_MAX_LENGTH: number
}
const pairing = nodeRequire(`${PLUGIN_LIB}stock-preparation-continuation-pairing.cjs`) as { CONTENT_CLASS_HOLD_KINDS: readonly string[] }

const SCOPE = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
const PROJECT = 'SYN-PROJ-0001'
const SENTINEL = 'SYN-CELL-SENTINEL'
const RECEIPT_ID = 'fedcba9876543210fedcba9876543210'
const ISO = '2026-11-06T00:00:00.000Z'
const HOLD_SET = '9'.repeat(64)
const PLAN_FP = 'a'.repeat(64)
const SOURCE_DIGEST = 'b'.repeat(64)
const WRITTEN_DIGEST = 'c'.repeat(64)
const PLAN_CONTROLS = ['stock-prep-refresh-change-plan', 'stock-prep-refresh-change-plan-confirm', 'stock-prep-refresh-change-review-complete']

// ---------------------------------------------------------------------------
// the synthetic server (decisions.cjs `listHolds` / `readChangePlanCurrent` / `confirmChangePlan` /
// `completeChangeReview` shapes, key for key; every value synthetic)
// ---------------------------------------------------------------------------

function contentHold(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'hold_syn_c1',
    kind: 'content_change',
    status: 'open',
    confirmable: false,
    notConfirmableReason: 'needs_step5',
    shapeToken: null,
    runbookOnly: false,
    continuationId: null,
    fingerprint: '1'.repeat(64),
    comparisonFingerprint: null,
    evidenceFingerprint: null,
    pairingFingerprint: null,
    openedAt: ISO,
    lastSeenAt: ISO,
    history: 'history_unknown',
    candidates: [],
    verification: null,
    contentChanges: [{ recordId: 'rec_syn_1', recordVersion: 3, key: 'SYN-KEY-1', reason: 'plm_system_refresh', fields: { totalQuantity: { before: 1, after: 2 } }, inContinuation: null, humanColumnsPresent: { procurementReply: true } }],
    detail: null,
    pairPage: { index: 0, count: 1, size: 200, next: null },
    ...overrides,
  }
}

function relationshipContentHold(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return contentHold({ id: 'hold_syn_c2', kind: 'relationship_content_change', continuationId: 'cont_syn_1', fingerprint: '2'.repeat(64), contentChanges: [], pairPage: { index: 0, count: 2, size: 200, next: 1 }, ...overrides })
}

function candidateHold(): Record<string, unknown> {
  return contentHold({ id: 'hold_syn_cand', kind: 'continuation_candidate', confirmable: true, notConfirmableReason: null, contentChanges: [], comparisonFingerprint: 'e'.repeat(64), evidenceFingerprint: 'f'.repeat(64), pairingFingerprint: 'd'.repeat(64), candidates: [{ candidateId: 'd'.repeat(64), pairs: [], comparison: null, history: 'history_unknown' }] })
}

function planRecord(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    recordId: `rec_syn_${index}`,
    dispositionCheck: 'verified',
    key: `SYN-KEY-${index}`,
    root: index === 1,
    inContinuation: index === 2 ? { continuationId: 'cont_syn_1' } : null,
    present: true,
    humanColumnsPresent: { procurementReply: true, notes: false },
    fields: {
      totalQuantity: { baseline: 1, before: 1, after: 2, reviewOnly: false, current: 2 },
      ext_syn_pack_column: { baseline: SENTINEL, before: SENTINEL, after: `${SENTINEL}-NEW`, reviewOnly: index === 2, current: `${SENTINEL}-NEW` },
    },
    ...overrides,
  }
}

interface ServerState {
  holds: Array<Record<string, unknown>>
  /** Holds per page (all on one page when absent). */
  holdsPageSize?: number
  holdPageIdentity?: string
  status: string
  governed: string
  readable: boolean
  pilot: boolean
  holdSetFingerprint: string
  served: Record<string, number[]>
  /** The proposal — `null` makes the change-plan route answer `{}` (the fail-closed case). */
  proposal: Record<string, unknown> | null
  proposalRecords: Array<Record<string, unknown>>
  selectedDispatch?: unknown
  confirmed: Record<string, unknown> | null
  written: Record<string, unknown> | null
  writtenRecords: Array<Record<string, unknown>>
  /** The written plan's CURRENT digest per read (index = read count); the last one repeats. */
  writtenDigests: string[]
  recordPageSize: number
  writtenReads: number
  receiptId?: string
  holdsAnswer?: { status: number; body: unknown }
  planAnswer: { status: number; body: unknown } | null
  postAnswer: { status: number; body: unknown } | null
  dispatchAnswer?: () => Response
  reductionAnswer?: (body: Record<string, unknown>) => Response
  myReductionsAnswer?: () => Response
  pendingReviews: number
  rulesBinding?: Record<string, unknown>
  receiptRules?: unknown
  rulesResponse?: (method: string, body: Record<string, unknown> | null) => Response | Promise<Response>
  originalResponse?: () => Response | Promise<Response>
  requests: Array<{ url: string; method: string; body: Record<string, unknown> | null }>
}

function serverState(overrides: Partial<ServerState> = {}): ServerState {
  const holds = overrides.holds ?? [contentHold()]
  const contentIds = holds.filter((hold) => pairing.CONTENT_CLASS_HOLD_KINDS.includes(String(hold.kind))).map((hold) => String(hold.id)).sort()
  return {
    holds,
    status: 'pending_confirmation',
    governed: 'pilot',
    readable: true,
    pilot: true,
    holdSetFingerprint: HOLD_SET,
    served: {},
    proposal: {
      blocked: null,
      holdIds: contentIds,
      holdSetFingerprint: HOLD_SET,
      planFingerprint: PLAN_FP,
      sourceContentDigest: SOURCE_DIGEST,
      recordCount: 1,
      structureHoldOpen: false,
      runbookHoldOpen: false,
      candidates: [],
    },
    proposalRecords: [{ recordId: 'rec_syn_1', key: 'SYN-KEY-1', root: true, inContinuation: null, fields: { totalQuantity: { before: 1, after: 2 }, ext_syn_pack_column: { before: SENTINEL, after: `${SENTINEL}-NEW` } }, present: true, humanColumnsPresent: { procurementReply: true, notes: false } }],
    confirmed: null,
    written: null,
    writtenRecords: [],
    writtenDigests: [WRITTEN_DIGEST],
    recordPageSize: STOCK_PREP_CHANGE_PLAN_RECORD_PAGE_DEFAULT,
    writtenReads: 0,
    planAnswer: null,
    postAnswer: null,
    pendingReviews: 0,
    rulesBinding: { projectNo: PROJECT, targetId: 'target-syn', sheetId: 'sheet-syn', version: 3, status: 'active' },
    requests: [],
    ...overrides,
  }
}

/** A written plan awaiting review: two record pages (page size 1), confirmed by this actor. */
function reviewState(overrides: Partial<ServerState> = {}): ServerState {
  return serverState({
    holds: [],
    status: 'change_pending_review',
    pendingReviews: 1,
    proposal: { blocked: 'no_content_hold', holdIds: [], holdSetFingerprint: HOLD_SET, planFingerprint: null, sourceContentDigest: SOURCE_DIGEST, recordCount: 0, structureHoldOpen: false, runbookHoldOpen: false, candidates: [] },
    proposalRecords: [],
    written: { id: 'plan_syn_w', status: 'written', recordCount: 2, writeRecordCount: 2, planFingerprint: PLAN_FP, reviewBaselineDigest: null, absorbedChangePlanIds: ['plan_syn_old'], confirmedAt: ISO, confirmedBySelf: true, writtenAt: ISO, writtenContentDigest: WRITTEN_DIGEST },
    writtenRecords: [planRecord(1), planRecord(2)],
    recordPageSize: 1,
    ...overrides,
  })
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status })
}

function receiptOf(state: ServerState): Record<string, unknown> {
  const holds: Record<string, unknown> = {}
  for (const [id, served] of Object.entries(state.served)) {
    const hold = state.holds.find((entry) => entry.id === id)
    const count = hold ? (hold.pairPage as { count: number }).count : (id === state.written?.id ? Math.max(1, Math.ceil(state.writtenRecords.length / state.recordPageSize)) : 1)
    holds[id] = { pageCount: count, pagesServed: served.slice().sort(), complete: served.length >= count }
  }
  return { id: state.receiptId ?? RECEIPT_ID, expiresAt: ISO, holds }
}

function serve(state: ServerState, id: string, index: number): void {
  state.served[id] = Array.from(new Set([...(state.served[id] ?? []), index]))
}

function page<T>(list: T[], cursor: number, size: number): { slice: T[]; page: { index: number; count: number; size: number; next: number | null } } {
  const count = Math.max(1, Math.ceil(list.length / size))
  return { slice: cursor < count ? list.slice(cursor * size, cursor * size + size) : [], page: { index: cursor, count, size, next: cursor + 1 < count ? cursor + 1 : null } }
}

function summaryOf(state: ServerState): Record<string, unknown> {
  return {
    readable: state.readable,
    status: state.status,
    governed: state.governed,
    counts: { pendingConfirm: state.holds.length, confirmable: 0, openExecutions: 0, pendingReviews: state.pendingReviews, continuations: 0 },
    pilot: state.pilot,
    holdSetFingerprint: state.holdSetFingerprint,
    decisionVersion: 4,
  }
}

function router(state: ServerState) {
  return async (path: string, init: { method?: string; body?: string } = {}): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null
    state.requests.push({ url: path, method, body })
    const url = new URL(path, 'https://api.example.test')
    if (method === 'GET' && url.pathname.endsWith('/refresh/executions/exec_origin/confirmed-changes') && state.originalResponse) {
      return state.originalResponse()
    }
    if (url.pathname.endsWith('/target/material-change-rules')) {
      if (state.rulesResponse) return state.rulesResponse(method, body)
      const admin = h.permissions.includes('stock-prep:admin') || h.permissions.includes('integration:admin') || h.roles.includes('admin')
      return orderRules({ may: { set: admin } })
    }
    if (method === 'POST' && url.pathname.endsWith('/change-plans/recover-my-reductions')) {
      return state.myReductionsAnswer?.() ?? json(501, { ok: false })
    }
    // The change-plan routes FIRST: `…/change-plans/confirm` would otherwise read as a generic `/confirm`.
    if (url.pathname.includes('/refresh/change-plans/') || url.pathname.includes('/refresh/change-reviews/')) {
      if (method === 'POST') {
        const pathProject = decodeURIComponent(url.pathname.split('/projects/')[1]?.split('/')[0] ?? '')
        const typed = typeof body?.confirmProjectNo === 'string' ? body.confirmProjectNo.trim() : ''
        if (typed !== pathProject) return json(400, { ok: false, error: { code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', message: 'x', details: { field: 'confirmProjectNo' } } })
        if (state.postAnswer) {
          const answer = state.postAnswer
          state.postAnswer = null
          return json(answer.status, answer.body)
        }
        if (url.pathname.endsWith('/change-plans/apply-reduction')) return state.reductionAnswer?.(body!) ?? json(501, { ok: false })
        if (url.pathname.endsWith('/change-plans/dispatch-selected')) return state.dispatchAnswer?.() ?? json(501, { ok: false })
        if (url.pathname.endsWith('/change-plans/confirm')) {
          const ids = new Set(Array.isArray(body?.holdIds) ? body!.holdIds as string[] : [])
          state.holds = state.holds.filter((hold) => !ids.has(String(hold.id)))
          state.confirmed = { id: 'plan_syn_c', status: 'confirmed', recordCount: 1, writeRecordCount: 1, planFingerprint: PLAN_FP, reviewBaselineDigest: null, absorbedChangePlanIds: [], confirmedAt: ISO, confirmedBySelf: true, writtenAt: null, writtenContentDigest: null }
          state.status = 'confirmed_pending_execution'
          if (state.proposal) state.proposal = { ...state.proposal, holdIds: [], blocked: 'no_content_hold', planFingerprint: null, recordCount: 0 }
          state.proposalRecords = []
          return json(201, { ok: true, data: { changePlanId: 'plan_syn_c', recordCount: 1, holdCount: ids.size, continuationIds: [], decisionVersion: 5, generation: 7, state: 'confirmed_pending_execution', nextStep: 'preview_again' } })
        }
        if (url.pathname.endsWith('/change-reviews/complete')) {
          state.written = null
          state.writtenRecords = []
          state.pendingReviews = 0
          state.status = 'executed_pending_settlement'
          return json(200, { ok: true, data: { changePlanId: body?.changePlanId, status: 'reviewed', recordCount: 2, reviewedContentDigest: WRITTEN_DIGEST, decisionVersion: 6, nextStep: 'preview_again' } })
        }
      }
      if (method === 'GET' && url.pathname.endsWith('/change-plans/current')) {
        if (state.planAnswer) return json(state.planAnswer.status, state.planAnswer.body)
        if (!state.proposal) return json(200, { ok: true, data: {} })
        const cursor = Number(url.searchParams.get('recordCursor') ?? 0)
        const size = state.recordPageSize
        const proposalPage = page(state.proposalRecords, cursor, size)
        let written: Record<string, unknown> | null = null
        if (state.written) {
          const digest = state.writtenDigests[Math.min(state.writtenReads, state.writtenDigests.length - 1)]
          state.writtenReads += 1
          const writtenPage = page(state.writtenRecords, cursor, size)
          if (cursor < writtenPage.page.count) serve(state, String(state.written.id), cursor)
          written = { ...state.written, currentContentDigest: digest, contentMatchesWrite: digest === state.written.writtenContentDigest, recordPage: writtenPage.page, records: writtenPage.slice }
        }
        const confirmed = state.confirmed ? { ...state.confirmed, recordPage: page([], cursor, size).page, records: [] } : null
        return json(200, {
          ok: true,
          data: {
            refresh: summaryOf(state),
            materialRulesBinding: state.rulesBinding,
            materialRulesAtReceipt: state.receiptRules,
            selectedDispatch: state.selectedDispatch,
            proposal: { ...state.proposal, recordPage: proposalPage.page, records: proposalPage.slice },
            current: { confirmed, written },
            readReceipt: state.status === 'not_governed' || !state.written ? null : receiptOf(state),
          },
        })
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'x' } })
    }
    if (url.pathname.endsWith('/refresh/holds') && method === 'GET') {
      if (state.holdsAnswer) return json(state.holdsAnswer.status, state.holdsAnswer.body)
      const holdId = url.searchParams.get('holdId')
      const pairCursor = Number(url.searchParams.get('pairCursor') ?? 0)
      const deferredOnly = url.searchParams.get('deferredOnly') === 'true'
      const source = deferredOnly ? state.holds.filter(hold => hold.previouslyKept === true) : state.holds
      let holds = source
      let next: string | null = null
      if (holdId) {
        holds = source.filter((hold) => hold.id === holdId).map((hold) => {
          const count = (hold.pairPage as { count: number }).count
          return { ...hold, pairPage: { index: pairCursor, count, size: 200, next: pairCursor + 1 < count ? pairCursor + 1 : null } }
        })
        serve(state, holdId, pairCursor)
      } else {
        const cursor = url.searchParams.get('cursor')
        const start = cursor ? source.findIndex((hold) => hold.id === cursor) + 1 : 0
        const size = state.holdsPageSize ?? state.holds.length
        holds = source.slice(start, start + size)
        next = start + size < source.length ? String(holds[holds.length - 1].id) : null
        for (const hold of holds) serve(state, String(hold.id), 0)
      }
      const summary = summaryOf(state)
      return json(200, {
        ok: true,
        data: {
          refresh: summary,
          holdSetFingerprint: state.holdSetFingerprint,
          decisionVersion: 4,
          holdPageIdentity: state.holdPageIdentity ?? '6'.repeat(64),
          page: { holds, next, limit: state.holdsPageSize ?? 20, pairLimit: 200,
            ...(deferredOnly ? { deferredOnly, deferredCount: source.length } : {}) },
          readReceipt: state.status === 'not_governed' || (deferredOnly && !holds.length) ? null : receiptOf(state),
        },
      })
    }
    if (url.pathname.endsWith('/keep') && method === 'POST') {
      return json(200, { ok: true, data: { kept: true, holdId: url.pathname.split('/').at(-2) } })
    }
    return json(200, { ok: true, data: {} })
  }
}

// ---------------------------------------------------------------------------
// mounting
// ---------------------------------------------------------------------------

let app: VueApp | null = null
let container: HTMLDivElement | null = null
const emitted: Array<{ event: string; args: unknown[] }> = []

async function flush(turns = 10): Promise<void> {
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
  h.route.matched = []
  h.apiFetch.mockReset()
  h.router.push.mockReset()
  h.router.replace.mockReset()
  h.clipboard.mockReset()
  resetStockPreparationOperatorHomeDirectoryThrottle()
  try { window.localStorage.clear(); window.sessionStorage.clear() } catch { /* jsdom always has them */ }
  container = document.createElement('div')
  document.body.appendChild(container)
}

function teardown(): void {
  if (app) app.unmount()
  if (container) container.remove()
  app = null
  container = null
}

async function mountView(
  state: ServerState, projectNo = PROJECT, scope = SCOPE, openDispatchedHistory?: (projectNo: string) => void,
): Promise<HTMLDivElement> {
  emitted.length = 0
  h.apiFetch.mockImplementation(router(state))
  app = createApp(StockPreparationRefreshQueueView as Component, {
    scope,
    projectNo,
    openDispatchedHistory,
    onNavigateStage: (...args: unknown[]) => emitted.push({ event: 'navigate-stage', args }),
    onRefreshChanged: (...args: unknown[]) => emitted.push({ event: 'refresh-changed', args }),
  })
  app.mount(container!)
  await flush()
  return container!
}

function q(root: ParentNode, testid: string): HTMLElement | null {
  return root.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null
}

function control(root: ParentNode, testid: string): HTMLButtonElement {
  const el = q(root, testid) as HTMLButtonElement | null
  expect(el, `${testid} renders`).not.toBeNull()
  return el!
}

async function click(el: HTMLElement): Promise<void> {
  el.click()
  await flush()
}

async function typeInto(root: ParentNode, testid: string, value: string): Promise<void> {
  const input = q(root, testid) as HTMLInputElement
  expect(input, `${testid} renders`).not.toBeNull()
  input.value = value
  input.dispatchEvent(new Event('input'))
  await flush(2)
}

async function tick(root: ParentNode, selector: string, checked = true): Promise<void> {
  const box = root.querySelector(selector) as HTMLInputElement
  expect(box, selector).not.toBeNull()
  box.checked = checked
  box.dispatchEvent(new Event('change'))
  await flush(2)
}

function planReads(state: ServerState): Array<{ url: string }> {
  return state.requests.filter((request) => request.method === 'GET' && request.url.includes('/change-plans/current'))
}

function holdReads(state: ServerState): Array<{ url: string }> {
  return state.requests.filter((request) => request.method === 'GET' && request.url.includes('/refresh/holds'))
}

function posts(state: ServerState, suffix: string): Array<{ url: string; body: Record<string, unknown> | null }> {
  return state.requests.filter((request) => request.method === 'POST' && request.url.split('?')[0].endsWith(suffix))
}

/** The server's closed allow-list, read out of the PLUGIN SOURCE (so a server change reds here). */
function serverAllowList(name: string): string[] {
  const match = HTTP_ROUTES_SOURCE.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`))
  expect(match, `${name} in http-routes.cjs`).not.toBeNull()
  return [...match![1].matchAll(/'([A-Za-z]+)'/g)].map((entry) => entry[1])
}

/** Ready the confirm: ack + typed number (every named hold is already complete on page 1 for a single content hold). */
async function readyConfirm(root: HTMLElement, typed = PROJECT): Promise<void> {
  await tick(root, '[data-testid="stock-prep-refresh-change-plan-ack"] input')
  await typeInto(root, 'stock-prep-refresh-change-plan-typed-project-no', typed)
}

/** Ready the review: walk to page 2 (recordPage.next), choose a conclusion, type the number. */
async function readyReview(root: HTMLElement, options: { conclusion?: 'handled' | 'handled_with_notes'; notes?: string; walk?: boolean } = {}): Promise<void> {
  if (options.walk !== false) await click(control(root, 'stock-prep-refresh-change-review-next'))
  await tick(root, `[data-testid="stock-prep-refresh-change-review-conclusion-${options.conclusion === 'handled_with_notes' ? 'handled-with-notes' : 'handled'}"] input`)
  if (options.notes !== undefined) await typeInto(root, 'stock-prep-refresh-change-review-notes', options.notes)
  await typeInto(root, 'stock-prep-refresh-change-review-typed-project-no', PROJECT)
}

// ---------------------------------------------------------------------------

function orderRules(extra: Record<string, unknown> = {}): Response {
  return json(200, { ok: true, data: {
    projectNo: PROJECT, targetId: 'target-syn', sheetId: 'sheet-syn', version: 3, status: 'active', may: { set: false },
    rules: { active: { preset: 'std', name: '标准设备', overrides: {} }, saved: [] },
    ...extra,
  } })
}

describe('Single-row dispatch from the current change plan', () => {
  beforeEach(setup)
  afterEach(teardown)

  const snapshot = { candidateSetFingerprint: '2'.repeat(64), snapshotBatchId: 'batch-3', snapshotLineId: 'line-3', snapshotVersion: 3 }
  const selection2 = { ...snapshot, demandId: 'demand-2', references: [{ recordId: 'rec_syn_1', recordVersion: 1 }] }
  const selection5 = { ...snapshot, demandId: 'demand-5', references: [{ recordId: 'rec_syn_2', recordVersion: 1 }] }
  const selectedDispatch = { holds: [{ holdId: 'hold_syn_c1', sourceQuantity: 6, allowedModes: ['supplement', 'independent'], candidates: [
    { basis: 2, delta: 4, modelTreatmentRequired: false, selection: selection2 },
    { basis: 5, delta: 1, modelTreatmentRequired: false, selection: selection5 },
  ] }] }
  const restored = {
    snapshotLineId: 'line-restored', componentCode: 'PART', model: 'M1',
    receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
  }
  const restoredGroup = 'stock-prep-restored-quantity-reviews'

  it('shows restored quantity evidence above the change rows for manual review, with no action or POST', async () => {
    const state = serverState({ selectedDispatch: { ...selectedDispatch, restoredQuantityReviews: [restored] } })
    const root = await mountView(state)
    const review = q(root, restoredGroup)!
    const records = q(root, 'stock-prep-refresh-change-plan-records')!
    expect(review.compareDocumentPosition(records) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(review.textContent).toContain('数量差异待人工核对')
    expect(review.textContent).toContain('PART / M1')
    expect(review.textContent).toContain('本批 PLM 需求 4 件 · 备料记录合计 6 件 · 多出 2 件')
    expect(review.textContent).not.toContain('line-restored')
    expect(review.querySelector('button, a, input, select, [tabindex]')).toBeNull()
    expect(records.querySelectorAll('[data-testid="stock-prep-refresh-change-plan-row"]')).toHaveLength(2)
    expect(q(records, 'stock-prep-selected-dispatch-open')).not.toBeNull()
    expect(state.requests.filter(request => request.method === 'POST')).toEqual([])
  })

  it('suppresses the whole restored quantity summary when a row, count or label is malformed', async () => {
    const state = serverState({ selectedDispatch: { holds: [], restoredQuantityReviews: [restored] } })
    const root = await mountView(state)
    expect(q(root, restoredGroup)).not.toBeNull()
    const invalid = [
      restored,
      [restored, { ...restored, componentCode: 'SYN-OTHER' }],
      [{ ...restored, holdId: 'hold_syn_c1' }],
      [{ ...restored, snapshotLineId: undefined }],
      [{ ...restored, componentCode: ' PART' }],
      [{ ...restored, model: `M${String.fromCharCode(0x2028)}1` }],
      [{ ...restored, designUnit: '' }],
      [{ ...restored, model: 'M'.repeat(257) }],
      [{ ...restored, receivedQuantity: '4' }],
      [{ ...restored, receivedQuantity: 0 }],
      [{ ...restored, receivedQuantity: 4.5 }],
      [{ ...restored, comparisonQuantity: 4 }],
      [{ ...restored, comparisonQuantity: Number.MAX_SAFE_INTEGER + 1 }],
      Array.from({ length: 13 }, (_, index) => ({ ...restored, snapshotLineId: `line-${index}` })),
    ]
    for (const rows of invalid) {
      state.selectedDispatch = { holds: [], restoredQuantityReviews: rows }
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, restoredGroup), JSON.stringify(rows)).toBeNull()
    }
    expect(q(root, 'stock-prep-refresh-change-plan-records')).not.toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    expect(state.requests.filter(request => request.method === 'POST')).toEqual([])
  })

  it('suppresses restored quantity evidence outside the first page of the current proposal', async () => {
    const state = serverState({
      selectedDispatch: { holds: [], restoredQuantityReviews: [restored] },
      recordPageSize: 1,
      proposalRecords: [planRecord(1), planRecord(2)],
      proposal: { ...serverState().proposal!, recordCount: 2 },
    })
    const root = await mountView(state)
    expect(q(root, restoredGroup)).not.toBeNull()
    await click(control(root, 'stock-prep-refresh-change-plan-next'))
    expect(q(root, restoredGroup)).toBeNull()
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, restoredGroup)).not.toBeNull()
    state.written = reviewState().written
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, 'stock-prep-refresh-change-review')).not.toBeNull()
    expect(q(root, restoredGroup)).toBeNull()
    state.written = null
    state.proposal = { ...state.proposal!, holdSetFingerprint: '8'.repeat(64) }
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')).not.toBeNull()
    expect(q(root, restoredGroup)).toBeNull()
    expect(state.requests.filter(request => request.method === 'POST')).toEqual([])
  })

  async function choose(root: HTMLElement, value: string) {
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    field.value = value
    field.dispatchEvent(new Event('change'))
    await flush(2)
  }

  const boundSelection = { ...selection5, comparisonFingerprint: 'a'.repeat(64) }
  const labeledCandidates = [
    { basisLabel: '原需求（第 1 批）', basis: 2, delta: 4, effect: 'supplement', modelTreatmentRequired: false, selection: selection2 },
    { basisLabel: '第 2 批独立需求', basis: 5, delta: 1, effect: 'supplement', modelTreatmentRequired: false, selection: boundSelection },
  ]
  function offered(candidates: unknown[], allowedModes = ['supplement', 'independent']) {
    return { holds: [{ ...selectedDispatch.holds[0], candidates, allowedModes }] }
  }

  it('projects exactly the selected addition while preserving the original quantity and dispatch confirmation', async () => {
    const state = serverState({ selectedDispatch: offered(labeledCandidates) })
    const root = await mountView(state)
    const preview = () => control(root, 'stock-prep-plan-sheet-preview')
    const rows = () => [...preview().querySelectorAll<HTMLTableRowElement>('tbody tr')]
    expect(rows()).toHaveLength(1)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-1')
    expect(rows().map(row => [row.cells[2].textContent, row.cells[4].textContent])).toEqual([['1', '1'], ['—', '1']])
    expect(rows()[1].dataset.effect).toBe('append')
    await choose(root, 'independent')
    expect(rows()[1].cells[4].textContent).toBe('6')
    expect(rows()[1].textContent).toContain('独立需求')
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(rows()).toHaveLength(1)
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  it.each([false, true])('requires a fresh dispatch decision only if field levels changed (%s)', async changedLevel => {
    const record = planRecord(1, { fields: {
      totalQuantity: { before: 2, after: 6 }, sourceVersion: { before: 'SYN-V1', after: 'SYN-V2' },
    } })
    const state = serverState({
      holds: [contentHold({ contentChanges: [record] })], proposalRecords: [record], selectedDispatch: offered(labeledCandidates),
    })
    const root = await mountView(state)
    const open = () => click(control(root, 'stock-prep-selected-dispatch-open'))
    const submit = () => control(root, 'stock-prep-selected-dispatch-submit')
    const panel = control(root, 'stock-prep-project-material-change-rules-status')
    async function pressRule(text: string) {
      const button = [...panel.querySelectorAll('button')].find(item => item.textContent?.trim() === text)
      expect(button, text).toBeTruthy()
      await click(button!)
    }

    await open()
    await choose(root, 'supplement-1')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(submit().disabled).toBe(false)
    await pressRule('更多')
    await pressRule('改名或自定义字段')
    const name = panel.querySelector('input[type="text"]') as HTMLInputElement
    name.value = '合成规则改名'
    name.dispatchEvent(new Event('input'))
    if (changedLevel) {
      const version = [...panel.querySelectorAll('label')].find(label => label.querySelector('span')?.textContent === '版本变更')!
      const level = version.querySelector('select')!
      level.value = 'must'
      level.dispatchEvent(new Event('change'))
    }
    await flush()
    await pressRule('应用到本项目预览')

    const note = () => q(root, 'stock-prep-material-rules-review-required')
    if (changedLevel) {
      expect(note()?.textContent).toContain('字段处置方式已变化')
      expect(q(root, 'stock-prep-selected-dispatch')).toBeNull()
      await open()
      expect((q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement).value).toBe('')
      expect((q(root, 'stock-prep-selected-dispatch-project-no') as HTMLInputElement).value).toBe('')
      expect(submit().disabled).toBe(true)
      await choose(root, 'supplement-1')
      expect(note()).toBeNull()
      expect(submit().disabled).toBe(true)
    } else {
      expect(note()).toBeNull()
      expect(submit().disabled).toBe(false)
    }
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  it('keeps linked material rows in review even if the response also contains old single-row offers', async () => {
    const records = [1, 2, 3].map(index => planRecord(index, { inContinuation: null }))
    const [parent, child, independent] = records.map((record, index) => contentHold({
      id: `hold_syn_c${index + 1}`, contentChanges: [{ ...record, recordVersion: 3 }], previouslyKept: index < 2,
    }))
    const holds = [parent, child, independent]
    const choices = holds.map(hold => ({
      ...selectedDispatch.holds[0], holdId: hold.id, allowedModes: ['independent'], candidates: [],
    }))
    const state = serverState({
      holds, proposalRecords: records,
      selectedDispatch: { holds: choices, linkedHoldIds: [parent.id, child.id, 'syn-not-in-plan'] },
    })
    const root = await mountView(state)
    const comparison = q(root, 'stock-prep-refresh-change-plan-records')!
    const row = (key: string) => Array.from(comparison.querySelectorAll('tr')).find(entry => entry.textContent?.includes(key))!
    for (const key of ['SYN-KEY-1', 'SYN-KEY-2']) {
      expect(q(row(key), 'stock-prep-selected-linked-hold')?.textContent).toContain('与其他物料关联，需一起核对。')
      expect(q(row(key), 'stock-prep-selected-dispatch-open')).toBeNull()
    }
    expect(comparison.querySelectorAll('[data-testid="stock-prep-selected-linked-hold"]')).toHaveLength(2)
    expect(q(row('SYN-KEY-3'), 'stock-prep-selected-linked-hold')).toBeNull()
    await click(control(row('SYN-KEY-3'), 'stock-prep-selected-dispatch-open'))
    expect(q(root, 'stock-prep-selected-dispatch')?.textContent).toContain('SYN-KEY-3')
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  it.each([
    { title: 'a fully covered split demand', sourceQuantity: 5, bases: [5], label: '原行差 +3' },
    { title: 'an already split demand that needs one more', sourceQuantity: 6, bases: [5], label: '原行差 +4' },
    { title: 'two separate demand bases', sourceQuantity: 6, bases: [2, 5], label: '原行差 +4' },
    { title: 'a sole basis matching the original row', sourceQuantity: 5, bases: [2], label: '总量差 +3' },
    { title: 'an independent-only offer without a comparison basis', sourceQuantity: 5, bases: [], label: '总量差 +3' },
  ])('labels the displayed quantity difference for $title', async ({ sourceQuantity, bases, label }) => {
    const fields = { totalQuantity: { before: 2, after: sourceQuantity } }
    const record = planRecord(1, { fields })
    const candidates = bases.map(basis => ({
      ...(basis === 2 ? labeledCandidates[0] : labeledCandidates[1]),
      basis, delta: sourceQuantity - basis, effect: basis === sourceQuantity ? 'no_change' : 'supplement',
    }))
    const state = serverState({
      holds: [contentHold({ contentChanges: [record] })],
      proposalRecords: [record],
      selectedDispatch: { holds: [{
        holdId: 'hold_syn_c1', sourceQuantity, candidates, allowedModes: bases.length ? ['supplement'] : ['independent'],
      }] },
    })
    const root = await mountView(state)
    const comparison = q(root, 'stock-prep-refresh-change-plan-records')
    expect(comparison?.querySelector('.sp-plan__delta')?.textContent?.trim()).toBe(label)
    expect(q(root, 'stock-prep-selected-no-dispatch') !== null).toBe(bases.includes(sourceQuantity))
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  it.each([
    { index: 0, title: '原需求（第 1 批）', basis: 2, delta: 4, selection: selection2 },
    { index: 1, title: '第 2 批独立需求', basis: 5, delta: 1, selection: boundSelection },
  ])('requires an explicit choice for $title and echoes its exact basis of $basis for source quantity 6', async ({ index, title, basis, delta, selection }) => {
    const state = serverState({ selectedDispatch: offered(labeledCandidates) })
    state.dispatchAnswer = () => {
      state.holds = []
      state.status = 'ready'
      state.selectedDispatch = undefined
      return json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'],
        deferredHoldIds: [], receipt: { operationId: 'op', recordId: 'new', recordVersion: 1, quantity: delta, replayed: false, mode: 'supplement' } } })
    }
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(field.value).toBe('')
    expect(Array.from(field.options, item => item.textContent)).toEqual([
      '请选择', '原需求（第 1 批） · 基准数量 2 · 补差新增 4', '第 2 批独立需求 · 基准数量 5 · 补差新增 1', '另建独立需求 · 新增 6',
    ])
    expect(q(root, 'stock-prep-selected-dispatch')?.textContent).toContain('本批来源数量 6')
    expect(root.textContent).not.toContain(boundSelection.comparisonFingerprint)
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    const submit = control(root, 'stock-prep-selected-dispatch-submit')
    expect(submit.disabled).toBe(true)
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
    await choose(root, `supplement-${index}`)
    expect(q(root, 'stock-prep-selected-dispatch-basis')?.textContent).toContain(`${title} · 基准数量 ${basis} · 补差新增 ${delta}`)
    await click(submit)
    expect(posts(state, '/change-plans/dispatch-selected').map(post => post.body?.disposition)).toEqual([
      { holdId: 'hold_syn_c1', mode: 'supplement', comparisonSelection: selection },
    ])
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain(`新增数量 ${delta}`)
  })

  function registeredSheet(extra: Record<string, unknown> = {}) {
    return json(200, { ok: true, data: {
      projectNo: PROJECT, status: 'active', sheetId: 'sheet-syn', viewId: 'fill-all', todoViewId: 'todo:syn',
      may: { create: false, archive: false, restore: false }, ...extra,
    } })
  }

  async function dispatchInWorkspace(options: {
    target?: () => Response | Promise<Response>; unbound?: boolean; unverified?: boolean; recordId?: string
    context?: () => Response | Promise<Response>
  } = {}) {
    const state = serverState({ selectedDispatch })
    if (options.unbound) delete state.rulesBinding
    state.dispatchAnswer = () => {
      state.holds = []
      state.status = 'ready'
      state.selectedDispatch = undefined
      return json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5,
        selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [], receipt: {
          operationId: 'op', recordId: options.recordId ?? 'row-syn-new:10',
          recordVersion: 1, quantity: options.unverified ? 6 : 4, replayed: false, mode: 'supplement',
        } } })
    }
    const request = router(state)
    const target = vi.fn(options.target ?? (() => registeredSheet()))
    const context = vi.fn(options.context ?? (() => json(200, { ok: true, data: {
      sheet: { id: 'sheet-syn' }, capabilities: { canRead: true },
      views: [{ id: 'todo:syn', sheetId: 'sheet-syn', type: 'grid', config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } } }],
      viewPermissions: { 'todo:syn': { canAccess: true } },
    } })))
    h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
    h.apiFetch.mockImplementation((path: string, init?: { method?: string; body?: string }) => {
      if (new URL(path, 'https://example.test').pathname.endsWith('/target')) {
        expect(init?.method ?? 'GET').toBe('GET')
        expect(path).toContain('/projects/' + PROJECT + '/target')
        return target()
      }
      if (path.startsWith('/api/multitable/context')) {
        expect(init?.method ?? 'GET').toBe('GET')
        expect(path).toBe('/api/multitable/context?sheetId=sheet-syn&viewId=todo%3Asyn')
        return context()
      }
      return request(path, init)
    })
    app = createApp(StockPreparationWorkspace as Component)
    const root = container!
    app.mount(root)
    await flush(14)
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    expect(target).not.toHaveBeenCalled()
    expect(context).not.toHaveBeenCalled()
    expect(h.router.push).not.toHaveBeenCalled()
    return { root, state, target, context }
  }

  function siblingDispatchState(status: number, missingReceipt = false) {
    const sibling = planRecord(2, { inContinuation: null, fields: { totalQuantity: { before: 1, after: 3 } } })
    const kept = contentHold({ id: 'hold_syn_c2', fingerprint: '2'.repeat(64), previouslyKept: true,
      contentChanges: [{ ...sibling, reason: 'plm_system_refresh' }] })
    const state = serverState({ holds: [contentHold({ previouslyKept: true }), kept], selectedDispatch })
    state.proposalRecords.push(sibling)
    state.proposal!.recordCount = 2
    state.dispatchAnswer = () => {
      state.holds = [kept]
      state.holdSetFingerprint = '8'.repeat(64)
      state.proposal = { ...state.proposal, holdIds: [kept.id], holdSetFingerprint: state.holdSetFingerprint, recordCount: 1 }
      state.proposalRecords = [sibling]
      state.selectedDispatch = undefined
      state.served = {}
      if (status === 403) state.holdsAnswer = { status, body: { ok: false, error: { code: 'FORBIDDEN' } } }
      return json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5,
        selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [kept.id], receipt: missingReceipt ? undefined : {
          operationId: 'op', recordId: 'row-syn-new:10', recordVersion: 1, quantity: 4, replayed: false, mode: 'supplement',
        } } })
    }
    return state
  }

  it('offers one scoped batch history action on an unverified dispatch with a remaining sibling', async () => {
    const state = siblingDispatchState(200, true)
    const open = vi.fn()
    const root = await mountView(state, PROJECT, SCOPE, open)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    expect(holdReads(state)).toHaveLength(2)
    expect(q(root, 'stock-prep-refresh-deferred-toggle')?.textContent).toContain('已加载 1 项')
    expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    expect(open).not.toHaveBeenCalled()
    const warning = q(root, 'stock-prep-selected-dispatch-error')!
    expect(warning.textContent).toContain('没有收到可核对的下发回执')
    const testid = 'stock-prep-dispatch-open-batch-history'
    expect(root.querySelectorAll(`[data-testid="${testid}"]`)).toHaveLength(1)
    const history = control(warning, testid)
    expect(history.textContent?.trim()).toBe('按批次查看')
    await click(history)
    expect(open.mock.calls).toEqual([[PROJECT]])
    expect(state.requests.filter(entry => entry.method === 'POST')).toHaveLength(1)
  })

  async function submitWithPendingReload(state: ServerState, pause: 'holds' | 'plan' = 'holds') {
    let resume!: () => void
    const wait = new Promise<void>(resolve => { resume = resolve })
    const request = router(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      const response = await request(path, init)
      if (pause === 'holds' && path.includes('/refresh/holds?') && holdReads(state).length === 2) await wait
      if (pause === 'plan' && path.includes('/change-plans/current') && planReads(state).length === 2) await wait
      return response
    })
    h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
    app = createApp(StockPreparationWorkspace as Component)
    const root = container!
    app.mount(root)
    await flush(14)
    const count = () => q(root, 'stock-prep-rail-count-refresh-queue')?.textContent?.trim()
    const deferred = () => q(root, 'stock-prep-refresh-deferred-toggle')?.textContent
    expect(count()).toBe('2')
    expect(deferred()).toContain('已加载 2 项')
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    expect(holdReads(state)).toHaveLength(2)
    return { root, count, deferred, resume }
  }

  function staleDispatchState(outcome: string) {
    const state = siblingDispatchState(outcome === 'denied' ? 403 : 200)
    const advance = state.dispatchAnswer!
    state.dispatchAnswer = () => {
      advance()
      if (outcome === 'empty') {
        state.holds = []
        state.status = 'executed_pending_settlement'
      }
      if (outcome === 'unavailable') {
        state.holdsAnswer = { status: 503, body: { ok: false, error: { code: 'STOCK_PREP_REFRESH_STORE_FAILED' } } }
      }
      return json(409, { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } })
    }
    return state
  }

  it('keeps the stale dispatch comparison hidden until the new plan arrives after fresh holds', async () => {
    const state = staleDispatchState('sibling')
    const { root, count, resume } = await submitWithPendingReload(state, 'plan')
    expect(planReads(state)).toHaveLength(2)
    expect(count()).toBe('1')
    const proposal = q(root, 'stock-prep-refresh-change-plan-proposal')!
    expect(proposal.textContent).toContain('SYN-KEY-1')
    expect(proposal.style.display).toBe('none')
    expect(q(root, 'stock-prep-refresh-change-plan-loading')).not.toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain('下发依据已变化')
    resume()
    await flush()
    expect(q(root, 'stock-prep-refresh-change-plan-loading')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-proposal')).toBe(proposal)
    expect(proposal.style.display).not.toBe('none')
    expect(proposal.textContent).not.toContain('SYN-KEY-1')
    expect(proposal.textContent).toContain('SYN-KEY-2')
    expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain('下发依据已变化')
    expect(state.requests.filter(entry => entry.method === 'POST')).toHaveLength(1)
  })

  it.each(['sibling', 'empty', 'unavailable', 'denied'])('hides superseded counts during a stale dispatch reread (%s)', async outcome => {
    const state = staleDispatchState(outcome)
    const { root, count, deferred, resume } = await submitWithPendingReload(state)
    expect(count()).toBeUndefined()
    expect(deferred()).toBeUndefined()
    expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-section')?.style.display).toBe('none')
    expect(holdReads(state)[1].url).not.toContain('receipt=')
    resume()
    await flush()
    expect(state.requests.filter(entry => entry.method === 'POST')).toHaveLength(1)
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    const notice = q(root, 'stock-prep-refresh-notice')
    if (outcome === 'sibling') {
      expect(count()).toBe('1')
      expect(deferred()).toContain('已加载 1 项')
      expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain('下发依据已变化')
      expect(notice).toBeNull()
    } else if (outcome === 'denied') {
      expect(notice).toBeNull()
      expect(q(root, 'stock-prep-dispatch-open-batch-history')).toBeNull()
    } else {
      expect(notice?.textContent).toContain('下发依据已变化，本次请求未下发')
      expect(q(root, 'stock-prep-dispatch-open-batch-history')).not.toBeNull()
    }
  })

  it.each([200, 403])('retires the old queue and rail after verified dispatch while the next holds page is pending (%i)', async status => {
    const state = siblingDispatchState(status)
    const { root, count, deferred, resume } = await submitWithPendingReload(state)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('下发回执已确认')
    expect(count()).toBeUndefined()
    expect(deferred()).toBeUndefined()
    expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    expect(holdReads(state)[1].url).not.toContain('receipt=')
    resume()
    await flush()
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(1)
    if (status === 403) {
      expect(q(root, 'stock-prep-refresh-queue')?.dataset.refreshRendering).toBe('refused')
      expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
      expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
      expect(count()).toBeUndefined()
      return
    }
    expect(count()).toBe('1')
    expect(deferred()).toContain('已加载 1 项')
    expect(q(root, 'stock-prep-dispatched-todo')).not.toBeNull()
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(1)
  })

  it('opens the exact receipt row in the verified pending view without a handoff or notification', async () => {
    const { root, state, target, context } = await dispatchInWorkspace()
    const notice = q(root, 'stock-prep-refresh-notice')!
    expect(notice.textContent).toContain('下发回执已确认')
    const open = control(notice, 'stock-prep-dispatched-todo')
    expect(open.textContent?.trim()).toBe('在待填写中打开本行')
    const reads = state.requests.length
    await click(open)
    expect(target).toHaveBeenCalledTimes(1)
    expect(context).toHaveBeenCalledTimes(1)
    expect(context.mock.invocationCallOrder[0]).toBeGreaterThan(target.mock.invocationCallOrder[0])
    expect(state.requests.slice(reads).map(entry => entry.method)).toEqual(['GET'])
    expect(state.requests.at(-1)?.url).toContain('/target/material-change-rules')
    expect(h.router.push.mock.calls).toEqual([[{
      name: 'multitable', params: { sheetId: 'sheet-syn', viewId: 'todo:syn' }, query: { recordId: 'row-syn-new:10' },
    }]])
    expect(state.requests.filter(entry => entry.method === 'POST')).toHaveLength(1)
    expect(state.requests.some(entry => /handoff|notification/.test(entry.url))).toBe(false)
  })

  it('keeps the verified project pending view available for an older opaque receipt it cannot deep-link', async () => {
    const { root, target } = await dispatchInWorkspace({ recordId: 'legacy/row handle' })
    const open = control(root, 'stock-prep-dispatched-todo')
    expect(open.textContent?.trim()).toBe('打开待填写')
    await click(open)
    expect(target).toHaveBeenCalledTimes(1)
    expect(h.router.push.mock.calls).toEqual([[{ path: '/multitable/sheet-syn/todo%3Asyn' }]])
  })

  it.each([{ unbound: true }, { unverified: true }, { recordId: '' }])('withholds the pending view when proof is incomplete: %j', async options => {
    const { root } = await dispatchInWorkspace(options)
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    if (!options.unbound) expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('本次下发结果未能核实')
  })

  it.each([200, 503, 403])('retains uncertainty after a missing dispatch receipt when the plan disappears (%i)', async status => {
    const state = serverState({ selectedDispatch })
    state.dispatchAnswer = () => {
      state.holds = []
      state.status = 'executed_pending_settlement'
      state.selectedDispatch = undefined
      if (status !== 200) state.holdsAnswer = { status, body: { ok: false, error: {
        code: status === 403 ? 'FORBIDDEN' : 'STOCK_PREP_REFRESH_STORE_FAILED',
      } } }
      return json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5,
        selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [] } })
    }
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    expect(holdReads(state)).toHaveLength(2)
    expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch-submit')).toBeNull()
    const notice = q(root, 'stock-prep-refresh-notice')
    if (status === 403) {
      expect(notice).toBeNull()
      expect(q(root, 'stock-prep-refresh-queue')?.dataset.refreshRendering).toBe('refused')
    } else {
      expect(notice?.textContent?.trim()).toBe('本次下发结果未能核实。请先到「按批次查看」核对实际下发，再决定是否重试。')
    }
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it.each([
    { status: 'archived' }, { sheetId: 'sheet-elsewhere' }, { todoViewId: null }, { todoViewId: 'fill-all' }, { todoViewId: '..' },
  ])('does not substitute the default or a different sheet when pending view handles change: %j', async changed => {
    const { root } = await dispatchInWorkspace({ target: () => registeredSheet(changed) })
    await click(control(root, 'stock-prep-dispatched-todo'))
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('暂时无法核对本项目的待填写视图')
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    expect(h.router.push).not.toHaveBeenCalled()
  })

  it('keeps a dispatch receipt local when the host no longer exposes its pending view', async () => {
    const { root, state, context } = await dispatchInWorkspace({ context: () => json(200, { ok: true, data: { views: [] } }) })
    const reads = state.requests.length
    await click(control(root, 'stock-prep-dispatched-todo'))
    expect(context).toHaveBeenCalledTimes(1)
    expect(state.requests).toHaveLength(reads)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('暂时无法核对本项目的待填写视图')
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    expect(h.router.push).not.toHaveBeenCalled()
  })

  it('rechecks the registration after resolving the todo view and refuses reuse of the same sheet', async () => {
    const { root, state } = await dispatchInWorkspace()
    state.rulesResponse = () => orderRules({ targetId: 'new-registration' })
    await click(control(root, 'stock-prep-dispatched-todo'))
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('暂时无法核对本项目的待填写视图')
    expect(h.router.push).not.toHaveBeenCalled()
  })

  it('checks the puller permission again immediately before opening the registered pending view', async () => {
    const { root, state } = await dispatchInWorkspace()
    state.rulesResponse = () => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      return orderRules()
    }
    await click(control(root, 'stock-prep-dispatched-todo'))
    expect(h.router.push).not.toHaveBeenCalled()
  })

  it('discards a slow target read after the queue moves and prevents a duplicate click', async () => {
    let finish!: (response: Response) => void
    const { root, target } = await dispatchInWorkspace({ target: () => new Promise(resolve => { finish = resolve }) })
    const open = control(root, 'stock-prep-dispatched-todo')
    await click(open)
    expect(open.disabled).toBe(true)
    await click(open)
    expect(target).toHaveBeenCalledTimes(1)
    await click(control(root, 'stock-prep-refresh-holds'))
    finish(registeredSheet())
    await flush()
    expect(q(root, 'stock-prep-dispatched-todo')).toBeNull()
    expect(h.router.push).not.toHaveBeenCalled()
  })

  it('withdraws private queue details on refusal instead of opening another view', async () => {
    const { root } = await dispatchInWorkspace({ target: () => json(403, { ok: false, error: { code: 'FORBIDDEN' } }) })
    await click(control(root, 'stock-prep-dispatched-todo'))
    expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
    expect(q(root, 'stock-prep-refresh-queue')?.dataset.refreshRendering).toBe('refused')
    expect(h.router.push).not.toHaveBeenCalled()
  })

  const modelCandidate = {
    basis: 4, delta: 2, effect: 'supplement', modelTreatmentRequired: true, selection: selection2,
    modelChange: { priorModel: 'M1', receivedModel: 'M2' },
  }

  it('preserves four M1 and uses M2 for the two added only after explicit confirmation', async () => {
    const fields = { totalQuantity: { before: 4, after: 6 }, componentSpec: { before: 'M1', after: 'M2' } }
    const state = serverState({
      holds: [contentHold({ contentChanges: [{ recordId: 'rec_syn_1', recordVersion: 1, key: 'SYN-KEY-1', fields }] })],
      proposalRecords: [planRecord(1, { fields })],
      selectedDispatch: offered([modelCandidate]),
      dispatchAnswer: () => json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5,
        selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [], receipt: { operationId: 'op', recordId: 'new',
          recordVersion: 1, quantity: 2, replayed: false, mode: 'supplement' } } }),
    })
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    const submit = control(root, 'stock-prep-selected-dispatch-submit')
    expect(field.value).toBe('')
    expect(field.options[1]?.textContent).toBe('保留 M1 × 4 · 新增 M2 × 2')
    expect(q(root, 'stock-prep-selected-dispatch')?.textContent).toContain('本批来源数量 6')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(submit.disabled).toBe(true)
    expect(q(root, 'stock-prep-selected-dispatch-basis')).toBeNull()
    await choose(root, 'supplement-0')
    const explanation = q(root, 'stock-prep-selected-dispatch-basis')?.textContent
    expect(explanation).toContain('原有数量 4 保留型号 M1，仅新增的 2 使用型号 M2')
    expect(explanation).not.toMatch(/已完成|件/)
    await choose(root, 'independent')
    expect(q(root, 'stock-prep-selected-dispatch-basis')).toBeNull()
    await choose(root, 'supplement-0')
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
    await click(submit)
    const requests = posts(state, '/change-plans/dispatch-selected')
    expect(requests.map(post => post.body?.disposition)).toEqual([
      { holdId: 'hold_syn_c1', mode: 'supplement', comparisonSelection: selection2, treatment: 'increment' },
    ])
    expect(JSON.stringify(requests[0]?.body)).not.toMatch(/M1|M2|modelChange|appendQuantity/)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('新增数量 2')
  })

  it('retains all six across mixed models and offers only the two new M2 without an extra confirmation step', async () => {
    const selection = { ...selection2, references: [...selection2.references, { recordId: 'rec_syn_3', recordVersion: 2 }] }
    const candidate = { ...modelCandidate, basis: 6, selection, modelChange: { ...modelCandidate.modelChange, mixedBasis: true } }
    const fields = { totalQuantity: { before: 4, after: 8 }, componentSpec: { before: 'M1', after: 'M2' } }
    const state = serverState({
      holds: [contentHold({ contentChanges: [{ recordId: 'rec_syn_1', recordVersion: 1, key: 'SYN-KEY-1', fields }] })],
      proposalRecords: [planRecord(1, { fields })],
      selectedDispatch: { holds: [{ ...selectedDispatch.holds[0], sourceQuantity: 8, candidates: [candidate] }] },
      dispatchAnswer: () => json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5,
        selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [], receipt: { operationId: 'op', recordId: 'new',
          recordVersion: 1, quantity: 2, replayed: false, mode: 'supplement' } } }),
    })
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    const field = q(panel, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    const submit = control(panel, 'stock-prep-selected-dispatch-submit')
    expect(field.value).toBe('')
    expect(field.options[1]?.textContent).toBe('保留原有各型号共 6 · 新增 M2 × 2')
    expect(panel.querySelector('input[type=checkbox]')).toBeNull()
    expect(submit.disabled).toBe(true)
    await choose(root, 'supplement-0')
    expect(q(panel, 'stock-prep-selected-dispatch-basis')?.textContent).toContain('原有数量 6 保留各自型号，仅新增的 2 使用型号 M2')
    expect(panel.textContent).not.toMatch(/M1 × 6|保留型号 M1|已完成/)
    expect(submit.disabled).toBe(true)
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(submit.disabled).toBe(false)
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
    await click(submit)
    const requests = posts(state, '/change-plans/dispatch-selected')
    expect(requests.map(request => request.body?.disposition)).toEqual([
      { holdId: 'hold_syn_c1', mode: 'supplement', comparisonSelection: selection, treatment: 'increment' },
    ])
    expect(JSON.stringify(requests[0].body)).not.toMatch(/mixedBasis|M1|M2|modelChange|appendQuantity/)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('新增数量 2')
  })

  it('keeps older model offers usable without deriving a model name from another row', async () => {
    const state = serverState({ selectedDispatch: offered([{ ...modelCandidate, modelChange: undefined }], ['supplement']) })
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(field.options[1]?.textContent).toBe('基准数量 4 · 新型号补差新增 2，保留原型号')
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(false)
    expect(q(root, 'stock-prep-selected-dispatch-basis')).toBeNull()
  })

  it('keeps malformed and out-of-scope model descriptions out of dispatch and refuses an inconsistent amount', async () => {
    const state = serverState({ selectedDispatch: offered([
      { ...modelCandidate, modelChange: { priorModel: 'M1' } },
      { ...modelCandidate, modelChange: { priorModel: 'M1', receivedModel: 'M1' } },
      { ...modelCandidate, modelChange: { priorModel: 'M1', receivedModel: 'M2\nM3' } },
      { ...modelCandidate, modelChange: null },
      { ...modelCandidate, modelChange: { ...modelCandidate.modelChange, mixedBasis: true } },
      { ...modelCandidate, modelChange: { ...modelCandidate.modelChange, mixedBasis: 'true' } },
      { ...modelCandidate, modelChange: { ...modelCandidate.modelChange, mixedBasis: false } },
      { ...modelCandidate, selection: boundSelection },
      { ...modelCandidate, modelTreatmentRequired: false },
      { ...modelCandidate, delta: 3 },
    ], ['supplement']) })
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(field.options).toHaveLength(10)
    expect(Array.from(field.options).every(option => option.disabled)).toBe(true)
    expect(field.textContent).not.toMatch(/M1|M2|M3/)
    for (let index = 0; index < 10; index++) {
      await choose(root, `supplement-${index}`)
      expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
      expect(q(root, 'stock-prep-selected-dispatch-basis')).toBeNull()
    }
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  const protectedM1 = { model: 'M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 }
  const unknownM2 = { model: 'M2', quantity: 2, protectedQuantity: 0, unknownQuantity: 2, maxReduction: 0 }
  const reduction = {
    requestedReduction: 1, protectedQuantity: 4, unknownQuantity: 2, maxReduction: 0, designUnit: '件',
    models: [protectedM1, unknownM2], incomingModel: 'M2',
  }
  const reducedCandidate = {
    ...labeledCandidates[0], basis: 6, delta: -1, effect: 'review_reduction', reduction,
    selection: { ...selection2, references: [...selection2.references, { recordId: 'rec_syn_3', recordVersion: 1 }] },
  }
  function reductionState(candidates: unknown[], allowedModes: string[], fields: Record<string, unknown> = { totalQuantity: { before: 6, after: 5 } }, sourceQuantity = 5) {
    return serverState({
      holds: [contentHold({ contentChanges: [{ recordId: 'rec_syn_1', recordVersion: 1, key: 'SYN-KEY-1', fields }] })],
      proposalRecords: [planRecord(1, { fields })],
      selectedDispatch: { holds: [{ holdId: 'hold_syn_c1', sourceQuantity, allowedModes, candidates }] },
    })
  }

  const preflight = {
    fingerprint: 'f'.repeat(64),
    rows: [
      { ...reducedCandidate.selection.references[0], model: 'M1', quantity: 4, maxReduction: 0 },
      { ...reducedCandidate.selection.references[1], model: 'M2', quantity: 2, maxReduction: 1 },
    ],
  }
  const preflightCandidate = {
    ...reducedCandidate,
    reduction: { ...reduction, maxReduction: 1, unknownQuantity: 0,
      models: [protectedM1, { ...unknownM2, unknownQuantity: 0, maxReduction: 1 }], preflight },
  }
  const allocations = preflight.rows.map(({ recordId, recordVersion, maxReduction }) => ({ recordId, recordVersion, reduceBy: maxReduction }))
  const verifiedPreflight = { status: 'verified', canApply: false, holdId: 'hold_syn_c1', demandId: selection2.demandId,
    fingerprint: preflight.fingerprint, requestedReduction: 1, allocations }
  const preflightControl = 'stock-prep-selected-reduction-preflight'

  async function fillReduction(root: ParentNode, index: number, value: string) {
    const amount = root.querySelectorAll<HTMLInputElement>('[data-testid="stock-prep-reduction-amount"]')[index]
    amount.value = value
    amount.dispatchEvent(new Event('input'))
    await flush(2)
  }

  async function openAndFillPreflight(root: ParentNode) {
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await click(control(root, 'stock-prep-reduction-edit'))
    await fillReduction(root, 0, '0')
    await fillReduction(root, 1, '1')
    await tick(root, '[data-testid="stock-prep-reduction-keep"]')
    await typeInto(root, 'stock-prep-reduction-project', PROJECT)
  }

  it.each([false, true])('keeps independent 5 to 4 read-only alongside the original supplement (old preflight=%s)', async legacy => {
    const selection = { ...boundSelection, demandId: 'demand:v1:' + 'b'.repeat(64) }
    const model = { model: 'M1', quantity: 5, protectedQuantity: 0, unknownQuantity: 4, maxReduction: 1 }
    const prior = { fingerprint: preflight.fingerprint,
      rows: [{ ...selection.references[0], model: 'M1', quantity: 5, maxReduction: 1 }] }
    const independent = { ...labeledCandidates[1], selection, effect: 'review_reduction', delta: -1,
      reduction: { ...reduction, incomingModel: 'M1', models: [model], protectedQuantity: 0, unknownQuantity: 4,
        maxReduction: 1, ...(legacy ? { preflight: prior } : {}) } }
    const state = reductionState([{ ...labeledCandidates[0], delta: 2 }, independent], ['supplement', 'independent'],
      { totalQuantity: { before: 2, after: 4 } }, 4)
    const root = await mountView(state)
    const summary = q(root, 'stock-prep-selected-reduction-summary')?.textContent
    expect(summary).toContain('需减 1 件')
    expect(summary).toContain('仅供核对')
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const note = q(root, 'stock-prep-selected-reduction-next-step')?.textContent
    expect(note).toContain('这里只能扣减原需求及其补差')
    expect(note).toMatch(/待确认.*发起人/)
    // One model: the page shows no total row.
    expect(q(root, 'stock-prep-selected-reduction')?.querySelector('tbody td:last-child')?.textContent).toBe('1')
    expect(q(root, 'stock-prep-reduction-edit')).toBeNull()
    expect(q(root, preflightControl)).toBeNull()
    expect(q(root, 'stock-prep-selected-reduction-apply')).toBeNull()
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(Array.from(field.options, option => option.disabled)).toEqual([true, false, true, false])
    await choose(root, 'independent')
    expect(q(root, 'stock-prep-selected-dispatch-basis')?.textContent).not.toContain('原需求的减量')
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(false)
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it.each(['preflight', 'apply'])('explains an independent reduction refusal during %s without offering recovery', async stage => {
    const state = reductionState([preflightCandidate], [])
    const root = await mountView(state)
    await openAndFillPreflight(root)
    if (stage === 'apply') {
      state.postAnswer = { status: 200, body: { ok: true, data: { ...verifiedPreflight, applyEnabled: true } } }
      await click(control(root, preflightControl))
      await tick(root, '[data-testid="stock-prep-reduction-confirm"]')
    }
    state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
      message: SENTINEL, details: { reason: 'independent_reduction', partial: false } } } }
    await click(control(root, stage === 'apply' ? 'stock-prep-selected-reduction-apply' : preflightControl))
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toMatch(/独立需求.*扣减.*待确认.*发起人/)
    expect(root.textContent).not.toContain(SENTINEL)
    expect(q(root, 'stock-prep-reduction-recover')).toBeNull()
    expect(q(root, 'stock-prep-selected-reduction-apply')).toBeNull()
  })

  it.each(['ok', 'wrong-version', 'wrong-operation', 'wrong-amount'])('requires separate confirmation and a matching reduction receipt (%s)', async scenario => {
    const state = reductionState([preflightCandidate], [])
    const root = await mountView(state)
    await openAndFillPreflight(root)
    const run = async () => {
      state.postAnswer = { status: 200, body: { ok: true, data: { ...verifiedPreflight, applyEnabled: true } } }
      await click(control(root, preflightControl))
    }
    const apply = 'stock-prep-selected-reduction-apply'
    expect(q(root, apply)).toBeNull()
    await run()
    expect(control(root, apply).disabled).toBe(true)
    expect(q(root, 'stock-prep-reduction-form')?.textContent).toContain('2 → 1 件')
    await tick(root, '[data-testid="stock-prep-reduction-confirm"]')
    await fillReduction(root, 1, '0')
    expect(q(root, apply)).toBeNull()
    await fillReduction(root, 1, '1')
    await run()
    expect(control(root, apply).disabled).toBe(true)
    await tick(root, '[data-testid="stock-prep-reduction-confirm"]')
    state.reductionAnswer = body => {
      const rows = allocations.map((row, i) => ({ ...row, afterQuantity: preflight.rows[i]!.quantity - row.reduceBy,
        afterVersion: row.recordVersion + (row.reduceBy ? 1 : 0) }))
      if (scenario === 'wrong-version') rows[0]!.afterVersion++
      if (scenario === 'wrong-amount') rows[1]!.afterQuantity++
      return json(200, { ok: true, data: {
        state: 'selection_applied', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [],
        receipt: { mode: 'reduce', operationId: scenario === 'wrong-operation' ? 'another' : body.operationId,
          holdId: 'hold_syn_c1', demandId: verifiedPreflight.demandId, replayed: false, requestedReduction: 1, allocations: rows },
      } })
    }
    await click(control(root, apply))
    const calls = posts(state, '/change-plans/apply-reduction')
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({ ...posts(state, '/change-plans/preflight-reduction')[1].body,
      operationId: expect.stringMatching(/^[a-f0-9-]{36}$/), confirmReduction: true })
    expect(root.textContent).toContain(scenario === 'ok' ? '扣减回执已核对，本组已减 1' : '未能核实扣减结果')
    expect(q(root, apply)).toBeNull()
  })

  it.each([false, true, undefined])('distinguishes a no-write refusal from an uncertain reduction (partial=%s)', async partial => {
    const state = reductionState([preflightCandidate], [])
    const root = await mountView(state)
    await openAndFillPreflight(root)
    state.postAnswer = { status: 200, body: { ok: true, data: { ...verifiedPreflight, applyEnabled: true } } }
    await click(control(root, preflightControl))
    await tick(root, '[data-testid="stock-prep-reduction-confirm"]')
    state.reductionAnswer = () => json(409, { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE',
      details: { reason: 'hold_set_moved', partial } } })
    await click(control(root, 'stock-prep-selected-reduction-apply'))
    expect(root.textContent).toContain(partial === false ? '本次请求未扣减' : '未能核实扣减结果')
    expect(!!q(root, 'stock-prep-reduction-recover')).toBe(partial !== false)
    expect(posts(state, '/change-plans/apply-reduction')).toHaveLength(1)
    expect(posts(state, '/change-plans/recover-reduction')).toHaveLength(0)
  })

  it('keeps a pending request separate from personal receipts and withdraws the whole queue on a lookup refusal', async () => {
    const state = reductionState([preflightCandidate], [])
    const root = await mountView(state)
    await openAndFillPreflight(root)
    state.postAnswer = { status: 200, body: { ok: true, data: { ...verifiedPreflight, applyEnabled: true } } }
    await click(control(root, preflightControl))
    await tick(root, '[data-testid="stock-prep-reduction-confirm"]')
    state.reductionAnswer = () => { throw new Error('lost response') }
    await click(control(root, 'stock-prep-selected-reduction-apply'))
    const apply = '/change-plans/apply-reduction'
    const find = '/change-plans/recover-my-reductions'
    const operationId = String(posts(state, apply)[0].body!.operationId)
    expect(posts(state, find)).toHaveLength(0)
    await click(control(root, 'stock-prep-refresh-holds'))
    state.myReductionsAnswer = () => json(200, { ok: true, data: {
      view: 'my_reductions', registeredTarget: { projectNo: PROJECT, sheetId: 'sheet-syn', registrationId: 'reg-syn' },
      page: { index: 0, next: null }, rows: [{
        operationId, committedAt: ISO, snapshotBatchId: 'batch-syn', snapshotVersion: 1, snapshotLineId: 'line-syn',
        designUnit: '件', beforeQuantity: 6, requestedReduction: 1, afterQuantity: 5,
        allocations: allocations.map((row, i) => ({ ...row, model: preflight.rows[i]!.model, beforeQuantity: preflight.rows[i]!.quantity,
          afterQuantity: preflight.rows[i]!.quantity - row.reduceBy, afterVersion: row.recordVersion + (row.reduceBy ? 1 : 0) })),
      }],
    } })
    await click(control(root, 'stock-prep-reduction-recover-mine'))
    expect(q(root, 'stock-prep-reduction-history-row')?.textContent).toContain(operationId)
    expect(q(root, 'stock-prep-reduction-recovery')?.textContent).toContain(operationId)
    expect(q(root, 'stock-prep-reduction-recover')).not.toBeNull()
    expect(root.textContent).not.toContain('原扣减回执已核实')
    await typeInto(root, 'stock-prep-reduction-recovery-id', operationId)
    state.myReductionsAnswer = () => json(403, { ok: false, error: { code: 'OPERATOR_SCOPE_TIER_REQUIRED', message: SENTINEL } })
    await click(control(root, 'stock-prep-reduction-recovery-search'))
    expect(posts(state, find).map(request => request.body)).toEqual([
      { page: 0, tenantId: SCOPE.tenantId }, { page: 0, tenantId: SCOPE.tenantId, operationId },
    ])
    expect(posts(state, apply)).toHaveLength(1)
    expect(posts(state, '/change-plans/recover-reduction')).toHaveLength(0)
    for (const id of ['stock-prep-reduction-recovery', 'stock-prep-reduction-recover-mine', 'stock-prep-reduction-history-load',
      'stock-prep-reduction-recovery-id', 'stock-prep-refresh-change-plan-section']) expect(q(root, id)).toBeNull()
    expect(root.textContent).not.toContain(operationId)
    expect(root.textContent).not.toContain(SENTINEL)
    expect(JSON.stringify(emitted)).not.toContain(operationId)
  })

  it.each(['recover', 'denied'])('checks the exact lost response without ever resending the deduction (%s)', async scenario => {
    const state = reductionState([preflightCandidate], [])
    const root = await mountView(state)
    await openAndFillPreflight(root)
    const check = 'stock-prep-reduction-recover'
    expect(q(root, check)).toBeNull()
    state.postAnswer = { status: 200, body: { ok: true, data: { ...verifiedPreflight, applyEnabled: true } } }
    await click(control(root, preflightControl))
    await tick(root, '[data-testid="stock-prep-reduction-confirm"]')
    state.reductionAnswer = () => { throw new Error('lost response') }
    await click(control(root, 'stock-prep-selected-reduction-apply'))
    const applyPath = '/change-plans/apply-reduction'
    const recoveryPath = '/change-plans/recover-reduction'
    const original = posts(state, applyPath)[0].body!
    expect(posts(state, recoveryPath)).toHaveLength(0)
    expect(q(root, 'stock-prep-reduction-recovery')?.textContent).toContain(original.operationId)
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(q(root, check)).not.toBeNull()
    const rows = allocations.map((row, i) => ({ ...row, afterQuantity: preflight.rows[i]!.quantity - row.reduceBy,
      afterVersion: row.recordVersion + (row.reduceBy ? 1 : 0) }))
    const result = (extra: Record<string, unknown>) => ({ status: 200, body: { ok: true, data: {
      state: 'selection_applied', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [],
      receipt: { mode: 'reduce', operationId: original.operationId, holdId: 'hold_syn_c1',
        demandId: verifiedPreflight.demandId, replayed: true, requestedReduction: 1, allocations: rows, ...extra },
    } } })
    const invalidReplies = [
      { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED' } } },
      { status: 200, body: { data: result({}).body.data } },
      { status: 200, body: { ok: 'true', data: result({}).body.data } },
      { status: 200, body: { ...result({}).body, error: {} } },
      result({ replayed: false }), result({ operationId: 'another' }), result({ allocations: rows.slice(1) }),
    ]
    for (const answer of invalidReplies) {
      state.postAnswer = answer
      await click(control(root, check))
      expect(q(root, 'stock-prep-reduction-unresolved')?.textContent).toContain('请勿重复提交')
      expect(root.textContent).not.toContain('原扣减回执已核实')
    }
    state.postAnswer = scenario === 'recover' ? result({})
      : { status: 403, body: { ok: false, error: { code: 'OPERATOR_SCOPE_TIER_REQUIRED' } } }
    await click(control(root, check))
    expect(q(root, check)).toBeNull()
    expect(root.textContent).not.toContain(original.operationId)
    if (scenario === 'recover') expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('当时已减 1，本次未重复扣减')
    else {
      expect(q(root, 'stock-prep-reduction-history-load')).toBeNull()
      expect(root.textContent).not.toContain('原扣减回执已核实')
    }
    expect(posts(state, applyPath)).toHaveLength(1)
    expect(posts(state, recoveryPath).map(call => call.body)).toEqual(Array(invalidReplies.length + 1).fill(original))
    expect(JSON.stringify(emitted)).not.toContain(original.operationId)
    for (const storage of [window.localStorage, window.sessionStorage]) {
      expect(JSON.stringify(storage)).not.toContain(original.operationId)
      expect(JSON.stringify(storage)).not.toContain(RECEIPT_ID)
    }
  })

  it('preflights only explicitly entered amounts from one reviewed candidate and clears verification after edits', async () => {
    const other = { ...preflightCandidate, basisLabel: '另一批', selection: { ...reducedCandidate.selection, demandId: 'demand-other' } }
    const state = reductionState([other, preflightCandidate], ['independent'])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const edit = root.querySelectorAll<HTMLElement>('[data-testid="stock-prep-reduction-edit"]')
    expect(edit).toHaveLength(2)
    await click(edit[1])
    const submit = control(root, preflightControl)
    expect([...root.querySelectorAll<HTMLInputElement>('[data-testid="stock-prep-reduction-amount"]')].map(row => row.value)).toEqual(['', ''])
    await typeInto(root, 'stock-prep-reduction-project', PROJECT)
    await tick(root, '[data-testid="stock-prep-reduction-keep"]')
    await fillReduction(root, 1, '1')
    expect(submit.disabled).toBe(true)
    await fillReduction(root, 0, '1')
    expect(submit.disabled).toBe(true)
    await fillReduction(root, 0, '0')
    for (const invalid of ['0', '-1', '1.5', '1e0', '2']) {
      await fillReduction(root, 1, invalid)
      expect(submit.disabled).toBe(true)
    }
    await fillReduction(root, 1, '1')
    expect(q(root, 'stock-prep-reduction-total')?.textContent).toContain('已填合计 1 / 需减 1 件')
    await typeInto(root, 'stock-prep-reduction-project', 'wrong')
    expect(submit.disabled).toBe(true)
    await typeInto(root, 'stock-prep-reduction-project', PROJECT)
    await tick(root, '[data-testid="stock-prep-reduction-keep"]', false)
    expect(submit.disabled).toBe(true)
    await tick(root, '[data-testid="stock-prep-reduction-keep"]')
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
    expect(submit.disabled).toBe(false)
    state.postAnswer = { status: 200, body: { ok: true, data: verifiedPreflight } }
    await click(submit)
    expect(posts(state, '/change-plans/preflight-reduction').map(request => request.body)).toEqual([{
      tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdIds: ['hold_syn_c1'], deferredHoldIds: [],
      holdSetFingerprint: HOLD_SET, planFingerprint: PLAN_FP, sourceContentDigest: SOURCE_DIGEST, decisionVersion: 4,
      readReceipt: RECEIPT_ID, disposition: { mode: 'reduce', holdId: 'hold_syn_c1', comparisonSelection: reducedCandidate.selection,
        treatment: 'keep', fingerprint: preflight.fingerprint, allocations },
    }])
    expect(q(root, 'stock-prep-reduction-verified')?.textContent).toContain('仅本次核对通过，未更改备料数量')
    const projected = [...control(root, 'stock-prep-plan-sheet-preview').querySelectorAll<HTMLTableRowElement>('tbody tr')]
    expect(projected.map(row => [row.cells[1].textContent?.trim(), row.cells[4].textContent])).toEqual([['M1', '4'], ['M2', '1']])
    expect(projected[1].cells[0].textContent).toBe('关联备料记录')
    expect(projected.every(row => row.textContent?.includes('单独确认扣减'))).toBe(true)
    expect(q(root, 'stock-prep-selected-reduction-apply')).toBeNull()
    expect(submit.disabled).toBe(true)
    await fillReduction(root, 1, '0')
    expect(q(root, 'stock-prep-reduction-verified')).toBeNull()
    await click(edit[0])
    expect((q(root, 'stock-prep-reduction-project') as HTMLInputElement).value).toBe('')
    await choose(root, 'independent')
    expect(q(root, 'stock-prep-reduction-form')).toBeNull()
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it.each([
    { status: 409, data: null },
    { status: 200, data: { ...verifiedPreflight, canApply: true } },
    { status: 200, data: { ...verifiedPreflight, executionToken: 'unexpected' } },
    { status: 200, data: { ...verifiedPreflight, demandId: 'different-demand' } },
    { status: 200, data: { ...verifiedPreflight, allocations: [...allocations].reverse() } },
    { status: 200, data: { ...verifiedPreflight, allocations: [allocations[0], { ...allocations[1], recordVersion: 2 }] } },
  ])('requires a fresh review after a stale or inconsistent preflight reply %#', async ({ status, data }) => {
    const state = reductionState([preflightCandidate], [])
    const root = await mountView(state)
    await openAndFillPreflight(root)
    state.postAnswer = { status, body: data ? { ok: true, data } : { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } } }
    await click(control(root, preflightControl))
    expect(q(root, 'stock-prep-reduction-verified')).toBeNull()
    const error = q(root, 'stock-prep-reduction-error')!
    expect(error.textContent).toContain('重新核对行版本')
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(q(root, 'stock-prep-reduction-edit')).toBeNull()
    await click(error.querySelector('button')!)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await click(control(root, 'stock-prep-reduction-edit'))
    expect(control(root, preflightControl).disabled).toBe(true)
    expect((q(root, 'stock-prep-reduction-project') as HTMLInputElement).value).toBe('')
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it('waits for every plan page and hold receipt, echoes deferred holds, and discards preflight on reread', async () => {
    const base = reductionState([preflightCandidate], [])
    const state = serverState({
      holds: [...base.holds, relationshipContentHold()], recordPageSize: 1,
      proposalRecords: [base.proposalRecords[0], planRecord(2)], selectedDispatch: base.selectedDispatch,
    })
    state.proposal!.recordCount = 2
    const root = await mountView(state)
    await openAndFillPreflight(root)
    expect(control(root, preflightControl).disabled).toBe(true)
    expect(q(root, 'stock-prep-reduction-form')?.textContent).toContain('打开本计划的每一项和每一页')
    await click(control(root, 'stock-prep-refresh-change-plan-next'))
    expect(q(root, 'stock-prep-reduction-form')).toBeNull()
    await click(control(root, 'stock-prep-refresh-change-plan-prev'))
    await openAndFillPreflight(root)
    expect(control(root, preflightControl).disabled).toBe(true)
    const hold = root.querySelector<HTMLElement>('[data-testid="stock-prep-refresh-hold"][data-hold-kind="relationship_content_change"]')!
    await click(control(hold, 'stock-prep-refresh-next-pair-page'))
    expect(control(root, preflightControl).disabled).toBe(false)
    state.postAnswer = { status: 200, body: { ok: true, data: verifiedPreflight } }
    await click(control(root, preflightControl))
    expect(q(root, 'stock-prep-reduction-verified')).not.toBeNull()
    expect(posts(state, '/change-plans/preflight-reduction')[0].body?.deferredHoldIds).toEqual(['hold_syn_c2'])
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, 'stock-prep-reduction-verified')).toBeNull()
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await click(control(root, 'stock-prep-reduction-edit'))
    expect(control(root, preflightControl).disabled).toBe(true)
    expect((q(root, 'stock-prep-reduction-project') as HTMLInputElement).value).toBe('')
    expect(state.requests.filter(request => request.method !== 'GET')).toHaveLength(1)
  })

  it('degrades malformed row proofs to a read-only model summary', async () => {
    const bad = [
      { ...preflight, fingerprint: 'X'.repeat(64) }, { ...preflight, rows: preflight.rows.slice(1) },
      { ...preflight, rows: [...preflight.rows].reverse() },
      ...[{ recordVersion: 2 }, { maxReduction: 0 }, { maxReduction: 2 }, { recordId: 'different-record' },
        { model: 'M1' }, { quantity: 3 }, { writeToken: 'bad' }].map(change => ({
        ...preflight, rows: [preflight.rows[0], { ...preflight.rows[1], ...change }],
      })),
    ]
    const state = reductionState(bad.map(proof => ({ ...preflightCandidate, reduction: { ...preflightCandidate.reduction, preflight: proof } })), [])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(root.querySelectorAll('[data-testid="stock-prep-selected-reduction"]')).toHaveLength(bad.length)
    expect(q(root, 'stock-prep-reduction-edit')).toBeNull()
    expect(state.requests.filter(request => request.method !== 'GET')).toHaveLength(0)
  })

  it.each([{ allowedModes: [] }, { allowedModes: ['supplement'] }])(
    'explains the protected and unknown models without any reduction action for $allowedModes', async ({ allowedModes }) => {
      const state = reductionState([reducedCandidate], allowedModes)
      const root = await mountView(state)
      expect(q(root, 'stock-prep-selected-reduction-summary')?.textContent?.trim()).toBe(
        '原需求（第 1 批） · 核对基准 6 件 · 需减 1 件，当前证据最多可减 0 件 · 受保护 4 件 · 完成情况待核对 2 件 · 待人工复核',
      )
      expect(q(root, 'stock-prep-selected-reduction')).toBeNull()
      const open = control(root, 'stock-prep-selected-dispatch-open')
      expect(open.textContent).toBe('减量复核')
      expect(open.getAttribute('aria-label')).toContain('复核第 1 行减量')
      await click(open)
      const panel = q(root, 'stock-prep-selected-dispatch')!
      const table = q(panel, 'stock-prep-selected-reduction')!
      expect(q(panel, 'stock-prep-selected-reduction-intake')?.textContent).toContain('本批 PLM 接收型号 M2，共 5 件')
      const gap = q(panel, 'stock-prep-selected-reduction-gap')?.textContent
      expect(gap).toContain('仍需核对如何减 1 件')
      expect(gap).toContain('请核实这些型号尚未执行的数量：M2')
      expect(gap).not.toContain('M1')
      expect(table.querySelector('caption')?.textContent).toContain('原需求（第 1 批） · 需减 1 件，最多可减 0 件')
      expect(Array.from(table.querySelectorAll('th[scope=col]'), cell => cell.textContent)).toEqual([
        '型号', '现有数量', '已标记完成，受保护', '完成情况未知', '最多可减',
      ])
      expect(Array.from(table.querySelectorAll('tbody tr, tfoot tr'), row =>
        Array.from(row.querySelectorAll('th, td'), cell => cell.textContent))).toEqual([
        ['M1', '4', '4', '0', '0'], ['M2', '2', '0', '2', '0'], ['合计', '6', '4', '2', '0'],
      ])
      expect(q(panel, 'stock-prep-selected-reduction-next-step')?.textContent).toContain(
        '原记录及现有完成标记继续有效。 请向对应岗位核实未执行数量，核实前可保留为待确认。',
      )
      expect(panel.textContent).toContain('岗位回填进度只记录字段是否已填')
      expect(panel.querySelector('input, select, textarea')).toBeNull()
      expect(Array.from(panel.querySelectorAll('button'), button => button.textContent)).toEqual(['关闭'])
      expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
      await readyConfirm(root)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(false)
      expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
    },
  )

  it.each([
    {
      locale: 'zh-CN', signals: ['issue_confirmed'], evidence: '已填发料确认日期，可能已有执行。', absent: '实际到货日期',
      guidance: '请核实未执行数量，本项需求暂不可减。',
    },
    {
      locale: 'zh-CN', signals: ['arrival_recorded'], evidence: '已填实际到货日期，可能已有执行。', absent: '发料确认日期',
      guidance: '请核实未执行数量，本项需求暂不可减。',
    },
    {
      locale: 'en-US', signals: ['arrival_recorded', 'issue_confirmed'], absent: 'issue_confirmed',
      evidence: '(actual arrival date and issue confirmation date) suggests work may have started.',
      guidance: 'Verify the unexecuted quantity. This demand cannot be reduced yet.',
    },
  ])('shows $signals only beside the affected model in $locale', async ({ locale, signals, evidence, absent, guidance }) => {
    h.locale = locale
    const state = reductionState([{ ...reducedCandidate, reduction: {
      ...reduction, models: [protectedM1, { ...unknownM2, executionSignals: signals }],
    } }], [])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    const rows = q(panel, 'stock-prep-selected-reduction')!.querySelectorAll('tbody tr')
    expect(rows[0].querySelector('th')?.textContent).toBe('M1')
    const hint = q(rows[1], 'stock-prep-reduction-execution-signals')!
    expect(hint.closest('th')?.textContent).toContain('M2')
    expect(hint.textContent).toContain(evidence)
    expect(hint.textContent).toContain(guidance)
    expect(hint.textContent).not.toContain(absent)
    expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
    expect(state.requests.filter(request => request.method !== 'GET')).toEqual([])
  })

  it.each([
    { locale: 'zh-CN', hint: '原记录及现有完成标记继续有效。', caption: '需减 1 件，最多可减 1 件', close: '关闭', total: '合计' },
    { locale: 'en-US', hint: 'The original records and their completion marks stay in effect.', caption: 'Requested reduction 1 件, maximum 1 件', close: 'Close', total: 'Total' },
  ])('keeps reductions review-only in $locale when evidence covers the request', async ({ locale, hint, caption, close, total }) => {
    h.locale = locale
    const state = reductionState([{
      ...reducedCandidate,
      reduction: {
        ...reduction,
        unknownQuantity: 1,
        maxReduction: 1,
        models: [protectedM1, { ...unknownM2, unknownQuantity: 1, maxReduction: 1 }],
      },
    }], ['supplement'])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    const table = q(panel, 'stock-prep-selected-reduction')!
    expect(table.querySelector('caption')?.textContent).toContain(caption)
    expect(Array.from(table.querySelectorAll('tbody tr, tfoot tr'), row =>
      Array.from(row.querySelectorAll('th, td'), cell => cell.textContent))).toEqual([
      ['M1', '4', '4', '0', '0'], ['M2', '2', '0', '1', '1'], [total, '6', '4', '1', '1'],
    ])
    expect(panel.textContent).toContain(hint)
    expect(q(panel, 'stock-prep-selected-reduction-gap')).toBeNull()
    expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
    expect(Array.from(panel.querySelectorAll('button'), button => button.textContent)).toEqual([close])
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it('keeps a fully protected reduction pending and directs the puller to the initiator', async () => {
    const state = reductionState([{ ...reducedCandidate, reduction: {
      ...reduction,
      protectedQuantity: 6,
      unknownQuantity: 0,
      models: [protectedM1, { ...unknownM2, protectedQuantity: 2, unknownQuantity: 0 }],
    } }], [])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    expect(q(panel, 'stock-prep-selected-reduction-next-step')?.textContent).toContain(
      '现有数量均受保护。请与发起人核对本批需求，核对前可保留为待确认。',
    )
    expect(q(panel, 'stock-prep-selected-reduction-gap')).toBeNull()
    expect(panel.textContent).not.toContain('岗位回填进度')
    expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
    await click(panel.querySelector('button')!)
    expect(q(root, 'stock-prep-selected-dispatch')).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch-open')).not.toBeNull()
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it('opens batch history for the active project without sending a reduction or batch selection', async () => {
    const state = reductionState([reducedCandidate], [])
    const openHistory = vi.fn()
    const root = await mountView(state, PROJECT, SCOPE, openHistory)
    const historyId = 'stock-prep-selected-reduction-open-history'
    expect(q(root, historyId)).toBeNull()
    expect(openHistory).not.toHaveBeenCalled()
    await click(control(root, 'stock-prep-selected-dispatch-open'))

    const panel = q(root, 'stock-prep-selected-dispatch')!
    const history = control(panel, historyId)
    expect(history.textContent?.trim()).toBe('按批次查看')
    expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
    await click(history)
    expect(openHistory.mock.calls).toEqual([[PROJECT]])

    state.holdsAnswer = { status: 403, body: { ok: false, error: { code: 'FORBIDDEN' } } }
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(q(root, historyId)).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    expect(openHistory.mock.calls).toEqual([[PROJECT]])
    expect(state.requests.filter(request => request.method !== 'GET')).toHaveLength(0)
  })

  it.each([
    { label: 'absent', incomingModel: undefined },
    { label: 'untrimmed', incomingModel: ' M2' },
    { label: 'multiline', incomingModel: 'M2\nM3' },
    { label: 'not text', incomingModel: 7 },
  ])('keeps verified reduction counts when a source model label is $label', async ({ incomingModel }) => {
    const state = reductionState([{ ...reducedCandidate, reduction: { ...reduction, incomingModel } }], [])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    expect(q(panel, 'stock-prep-selected-reduction-intake')).toBeNull()
    expect(q(panel, 'stock-prep-selected-reduction')?.textContent).toContain('最多可减 0 件')
    expect(q(panel, 'stock-prep-selected-reduction-gap')?.textContent).toContain('M2')
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it('explains the separate increase before choosing it while a reduction needs review', async () => {
    const meterReduction = { ...reduction, designUnit: '米' }
    const state = reductionState([{ ...reducedCandidate, reduction: meterReduction }], ['supplement', 'independent'])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'independent')
    expect(q(root, 'stock-prep-selected-dispatch-basis')?.textContent).toContain(
      '原需求继续保留，独立需求会新增 5 米。原需求的减量仍待核对。',
    )
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it('keeps holds pending and directs the puller to individual dispatch after a split-append confirmation refusal', async () => {
    const state = serverState({ holds: [contentHold({ previouslyKept: true })], selectedDispatch: offered(labeledCandidates) })
    const root = await mountView(state)
    await readyConfirm(root)
    const holdsBefore = holdReads(state).length
    const plansBefore = planReads(state).length
    state.postAnswer = { status: 409, body: { ok: false, error: {
      code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED', message: SENTINEL,
      details: { reason: 'selected_append_review_required', partial: false },
    } } }
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))

    const error = q(root, 'stock-prep-refresh-change-plan-error')?.textContent
    expect(error).toContain('本次整批确认未执行')
    expect(error).toContain('按物料确认并下发')
    expect(error).toContain('STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED')
    expect(error).not.toContain(SENTINEL)
    expect(q(root, 'stock-prep-refresh-preview-again')).toBeNull()
    expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('1 项已暂缓')
    expect(q(root, 'stock-prep-selected-dispatch-open')).not.toBeNull()
    expect(holdReads(state)).toHaveLength(holdsBefore)
    expect(planReads(state)).toHaveLength(plansBefore)
    expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it('keeps a refused whole-plan reduction pending and its model breakdown available for review', async () => {
    const state = reductionState([reducedCandidate], [])
    const root = await mountView(state)
    await readyConfirm(root)
    const holdsBefore = holdReads(state).length
    state.postAnswer = { status: 409, body: { ok: false, error: {
      code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', message: SENTINEL,
      details: { reason: 'reduction_requires_review', partial: false },
    } } }
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
    expect(holdReads(state)).toHaveLength(holdsBefore)
    const error = q(root, 'stock-prep-refresh-change-plan-error')?.textContent
    expect(error).toContain('计划未确认，原数量保留')
    expect(error).toContain('请按型号核对完成情况和可减量')
    expect(error).not.toContain(SENTINEL)
    expect(q(root, 'stock-prep-refresh-preview-again')).toBeNull()
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(q(root, 'stock-prep-selected-reduction')?.textContent).toContain('需减 1 件，最多可减 0 件')
    expect(q(root, 'stock-prep-selected-dispatch-submit')).toBeNull()
  })

  it('keeps per-model caps within a shared requested reduction, even on an independent comparison', async () => {
    const models = [protectedM1, unknownM2].map(row => ({ ...row, protectedQuantity: 0, unknownQuantity: 0, maxReduction: 1 }))
    const state = reductionState([{
      ...reducedCandidate, basisLabel: '第 2 批独立需求',
      selection: { ...reducedCandidate.selection, comparisonFingerprint: boundSelection.comparisonFingerprint },
      reduction: { ...reduction, protectedQuantity: 0, unknownQuantity: 0, maxReduction: 1, models },
    }], [])
    const root = await mountView(state)
    const summary = q(root, 'stock-prep-selected-reduction-summary')?.textContent
    expect(summary).toContain('当前证据最多可减 1 件 · 待人工复核')
    expect(summary).not.toMatch(/受保护|完成情况待核对/)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const table = q(root, 'stock-prep-selected-reduction')!
    expect(table.querySelector('caption')?.textContent).toContain('第 2 批独立需求 · 需减 1 件，最多可减 1 件')
    expect(table.querySelector('tfoot td:last-child')?.textContent).toBe('1')
    expect(q(root, 'stock-prep-selected-dispatch-submit')).toBeNull()
    state.pilot = false
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    expect(q(root, 'stock-prep-selected-reduction')).toBeNull()
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  it('routes each reduction separately when only one basis is fully protected', async () => {
    const alternate = {
      ...reducedCandidate, basisLabel: '第 2 批独立需求', basis: 7, delta: -2,
      selection: { ...boundSelection, references: [...boundSelection.references, { recordId: 'rec_syn_4', recordVersion: 1 }] },
      reduction: {
        ...reduction, requestedReduction: 2, protectedQuantity: 7, unknownQuantity: 0,
        models: [protectedM1, { ...unknownM2, quantity: 3, protectedQuantity: 3, unknownQuantity: 0 }],
      },
    }
    const state = reductionState([reducedCandidate, alternate], [])
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    const reviews = panel.querySelectorAll('.sp-plan__reduction')
    expect(reviews).toHaveLength(2)
    expect(reviews[0].textContent).toContain('原需求（第 1 批）')
    expect(reviews[0].textContent).toContain('请向对应岗位核实未执行数量')
    expect(reviews[1].textContent).toContain('第 2 批独立需求')
    expect(reviews[1].textContent).toContain('现有数量均受保护。请与发起人核对本批需求')
    expect(reviews[1].textContent).not.toContain('向对应岗位核实')
    expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
    expect(state.requests.filter(request => request.method !== 'GET')).toEqual([])
  })

  it('shows each verified reduction basis inline without adding the two caps', async () => {
    const alternate = {
      ...reducedCandidate, basisLabel: '第 2 批独立需求', basis: 7, delta: -2,
      selection: { ...boundSelection, references: [...boundSelection.references, { recordId: 'rec_syn_4', recordVersion: 1 }] },
      reduction: {
        ...reduction, requestedReduction: 2, maxReduction: 1,
        models: [protectedM1, { ...unknownM2, quantity: 3, maxReduction: 1 }],
      },
    }
    const state = reductionState([reducedCandidate, alternate], [])
    const root = await mountView(state)
    const summary = q(root, 'stock-prep-selected-reduction-summary')
    expect(Array.from(summary?.querySelectorAll('li') ?? [], row => row.textContent?.trim())).toEqual([
      '原需求（第 1 批） · 核对基准 6 件 · 需减 1 件，当前证据最多可减 0 件 · 受保护 4 件 · 完成情况待核对 2 件 · 待人工复核',
      '第 2 批独立需求 · 核对基准 7 件 · 需减 2 件，当前证据最多可减 1 件 · 受保护 4 件 · 完成情况待核对 2 件 · 待人工复核',
    ])
    expect(q(root, 'stock-prep-selected-reduction')).toBeNull()
    expect(state.requests.filter(request => request.method === 'POST')).toEqual([])
  })

  it('labels the original row change separately from the verified mixed-model reduction', async () => {
    const fields = { componentSpec: { before: 'M1', after: 'M2' }, totalQuantity: { before: 4, after: 5 } }
    const state = reductionState([{ ...reducedCandidate, basisLabel: undefined }], ['supplement'], fields)
    const root = await mountView(state)
    const table = q(root, 'stock-prep-refresh-change-plan-records')
    const rows = table?.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows?.[0]?.textContent).toContain('组件规格')
    expect(rows?.[1]?.querySelector('[data-label="原来"]')?.textContent?.trim()).toBe('4')
    expect(rows?.[1]?.querySelector('[data-label="改为"] .sp-plan__delta')?.textContent?.trim()).toBe('原行差 +1')
    expect(rows?.[1]?.querySelector('[data-label="改为"]')?.textContent?.trim()).toMatch(/^5\s+原行差 \+1/)
    expect(q(root, 'stock-prep-selected-reduction-summary')?.textContent?.trim())
      .toBe('核对基准 6 件 · 需减 1 件，当前证据最多可减 0 件 · 受保护 4 件 · 完成情况待核对 2 件 · 待人工复核')
    expect(table?.textContent).not.toContain('总量差 +1')
  })

  it('keeps the aggregate reduction visible when the held original row has a model-only change', async () => {
    const state = reductionState([{
      ...reducedCandidate, delta: -2, reduction: { ...reduction, requestedReduction: 2 },
    }], [], { componentSpec: { before: 'M1', after: 'M2' } }, 4)
    Object.assign(state.holds[0], { previouslyKept: false, reviewAfterDeferral: true })
    const root = await mountView(state)
    const table = q(root, 'stock-prep-refresh-change-plan-records')!
    const [row] = table.querySelectorAll('tbody tr')
    expect(table.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(row.textContent).toContain('组件规格')
    expect(row.querySelector('[data-label="原来"]')?.textContent?.trim()).toBe('M1')
    expect(row.querySelector('[data-label="改为"]')?.textContent?.trim()).toBe('M2')
    expect(q(root, 'stock-prep-refresh-review-after-deferral')?.textContent).toContain('与上次暂缓相比有变化，请重新核对。')
    expect(q(row, 'stock-prep-selected-reduction-summary')?.textContent).toContain('核对基准 6 件 · 需减 2 件，当前证据最多可减 0 件')
    await click(control(row, 'stock-prep-selected-dispatch-open'))
    const panel = q(root, 'stock-prep-selected-dispatch')!
    expect(q(panel, 'stock-prep-selected-reduction-intake')?.textContent).toContain('本批 PLM 接收型号 M2，共 4 件')
    expect(q(panel, 'stock-prep-selected-reduction-next-step')?.textContent).toContain(
      '原记录及现有完成标记继续有效。',
    )
    expect(Array.from(panel.querySelectorAll('button'), button => button.textContent)).toEqual(['关闭'])
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(0)
  })

  it('keeps the reduced group disabled, sends only the explicitly chosen independent basis and clears a stale summary', async () => {
    const alternate = { ...labeledCandidates[1], basis: 2, delta: 3 }
    const state = reductionState([reducedCandidate, alternate], ['supplement', 'independent'])
    state.dispatchAnswer = () => {
      state.selectedDispatch = undefined
      return json(409, { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } })
    }
    const root = await mountView(state)
    expect(q(root, 'stock-prep-selected-reduction-summary')?.textContent).toContain('需减 1 件，当前证据最多可减 0 件')
    expect(control(root, 'stock-prep-selected-dispatch-open').textContent).toBe('下发选项')
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(field.value).toBe('')
    expect(Array.from(field.options, option => option.disabled)).toEqual([true, true, false, false])
    expect(q(root, 'stock-prep-selected-reduction')?.textContent).toContain('原需求（第 1 批）')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await choose(root, 'supplement-0')
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    await choose(root, 'supplement-1')
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    const requests = posts(state, '/change-plans/dispatch-selected')
    expect(requests.map(request => request.body?.disposition)).toEqual([
      { holdId: 'hold_syn_c1', mode: 'supplement', comparisonSelection: boundSelection },
    ])
    expect(JSON.stringify(requests[0].body)).not.toMatch(/reduction|protectedQuantity|models|M1|M2/)
    expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain('下发依据已变化')
    expect(q(root, 'stock-prep-selected-reduction')).toBeNull()
    expect(q(root, 'stock-prep-selected-reduction-summary')).toBeNull()
  })

  it('allows a separate demand only when offered and never includes the reduction in that request', async () => {
    const state = reductionState([{ ...reducedCandidate, reduction: {
      ...reduction, models: [protectedM1, { ...unknownM2, executionSignals: ['issue_confirmed'] }],
    } }], ['independent'])
    state.dispatchAnswer = () => json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5,
      selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [], receipt: { operationId: 'op', recordId: 'new',
        recordVersion: 1, quantity: 5, replayed: false, mode: 'independent' } } })
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(q(root, 'stock-prep-selected-reduction')?.textContent).toContain('需减 1 件')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    await choose(root, 'independent')
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    const requests = posts(state, '/change-plans/dispatch-selected')
    expect(requests.map(request => request.body?.disposition)).toEqual([{ holdId: 'hold_syn_c1', mode: 'independent' }])
    expect(JSON.stringify(requests[0].body)).not.toMatch(/reduction|protectedQuantity|models|M1|M2|executionSignals|issue_confirmed/)
  })

  it('rejects inconsistent reduction numbers, malformed models and summaries attached to a positive candidate', async () => {
    const invalid = [
      { requestedReduction: 2 }, { protectedQuantity: 3 }, { unknownQuantity: 0 }, { maxReduction: 1 },
      { unknownQuantity: 0, models: [protectedM1, { ...unknownM2, unknownQuantity: 0, maxReduction: 1 }] },
      { protectedQuantity: 5, unknownQuantity: 0, maxReduction: 1, models: [
        { ...protectedM1, quantity: 5, protectedQuantity: 5 },
        { ...unknownM2, quantity: 1, unknownQuantity: 0, maxReduction: 1 },
      ] },
      { designUnit: '件\n箱' }, { models: [] }, { models: [protectedM1, { ...unknownM2, model: 'M1' }] },
      { models: [protectedM1, { ...unknownM2, model: ' M2' }] },
      { models: [protectedM1, { ...unknownM2, quantity: 3 }] },
      { models: [protectedM1, { ...unknownM2, maxReduction: 1 }] },
      { models: [protectedM1, { ...unknownM2, unknownQuantity: -1 }] },
      { models: [protectedM1, { ...unknownM2, quantity: Number.MAX_SAFE_INTEGER + 1 }] },
      { models: [protectedM1, { ...unknownM2, quantity: 2.5 }] },
      ...[null, [], 'issue_confirmed', ['issue_confirmed', 'issue_confirmed'], ['2020-01-01'],
        ['arrival_recorded', 'issue_confirmed', 'arrival_recorded'], [{ arrival_recorded: true }]]
        .map(executionSignals => ({ models: [protectedM1, { ...unknownM2, executionSignals }] })),
      { models: [{ ...protectedM1, executionSignals: ['arrival_recorded'] }, unknownM2] },
      { models: [protectedM1, { ...unknownM2, executionSignals: ['issue_confirmed'], rawDate: '2020-01-01' }] },
      { protectedQuantity: 3, maxReduction: 1, models: [
        { ...protectedM1, protectedQuantity: 3, maxReduction: 1 }, { ...unknownM2, executionSignals: ['arrival_recorded'] },
      ] },
      { unknownQuantity: 1, maxReduction: 1, models: [
        protectedM1, { ...unknownM2, unknownQuantity: 1, maxReduction: 1, executionSignals: ['issue_confirmed'] },
      ] },
    ].map(change => ({ ...reducedCandidate, reduction: { ...reduction, ...change } }))
    const state = reductionState([
      ...invalid, { ...reducedCandidate, delta: -2 }, { ...labeledCandidates[0], delta: 3, reduction },
    ], ['supplement'])
    const root = await mountView(state)
    expect(q(root, 'stock-prep-selected-reduction-summary')).toBeNull()
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(q(root, 'stock-prep-selected-reduction')).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch')?.textContent).toContain('本批数量减少，请人工复核')
    expect(q(root, 'stock-prep-selected-dispatch-submit')).toBeNull()
    state.selectedDispatch = reductionState([invalid[0]], []).selectedDispatch
    await click(control(root, 'stock-prep-refresh-change-plan'))
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(q(root, 'stock-prep-selected-reduction')).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch')?.textContent).toContain('本批数量减少，请人工复核')
    expect(q(root, 'stock-prep-selected-dispatch-submit')).toBeNull()
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  it('shows a covered quantity as read-only while another item stays deferred', async () => {
    const covered = planRecord(1, { fields: { totalQuantity: { before: 2, after: 6 } } })
    const deferred = planRecord(2, { inContinuation: null, fields: { totalQuantity: { before: 4, after: 7 } } })
    const state = serverState({
      holds: [contentHold({ contentChanges: [covered] }), contentHold({
        id: 'hold_syn_c2', fingerprint: '2'.repeat(64), previouslyKept: true, contentChanges: [deferred],
      })],
      proposalRecords: [covered, deferred],
      selectedDispatch: offered([{ ...labeledCandidates[0], basis: 6, delta: 0, effect: 'no_change' }], ['supplement']),
    })
    state.proposal!.recordCount = 2
    const root = await mountView(state)
    const trigger = control(root, 'stock-prep-selected-dispatch-open')
    expect(trigger.textContent).toContain('查看数量依据')
    expect(q(root, 'stock-prep-selected-no-dispatch')?.textContent).toContain('无需再次下发')
    expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('1 项已暂缓')
    expect(q(root, 'stock-prep-refresh-queue')?.getAttribute('data-refresh-rendering')).toBe('holds')

    await click(trigger)
    const panel = q(root, 'stock-prep-selected-dispatch')!
    expect(panel.querySelector('legend')?.textContent).toContain('数量核对')
    expect(panel.textContent).toContain('本批来源数量 6')
    expect(q(panel, 'stock-prep-selected-covered-bases')?.textContent).toContain('原需求（第 1 批） · 基准数量 6 · 数量未变，无需补差')
    expect(q(panel, 'stock-prep-selected-dispatch-choice')).toBeNull()
    expect(q(panel, 'stock-prep-selected-dispatch-project-no')).toBeNull()
    expect(q(panel, 'stock-prep-selected-dispatch-submit')).toBeNull()
    expect(state.requests.filter(request => request.method !== 'GET')).toEqual([])
  })

  function changedSpecificationAtEqualQuantity(candidates: unknown[], model = 'M3') {
    const record = planRecord(1, { fields: { totalQuantity: { before: 4, after: 7 }, componentSpec: { before: 'M1', after: model } } })
    return serverState({
      holds: [contentHold({ contentChanges: [record] })], proposalRecords: [record],
      selectedDispatch: { holds: [{ holdId: 'hold_syn_c1', sourceQuantity: 7, allowedModes: ['supplement', 'independent'], candidates }] },
    })
  }

  const unchangedDemandCandidate = {
    basis: 7, delta: 0, effect: 'no_change', modelTreatmentRequired: false,
    selection: { ...selection2, references: [
      { recordId: 'rec_syn_1', recordVersion: 1 }, { recordId: 'split-syn-4', recordVersion: 1 },
      { recordId: 'split-syn-6', recordVersion: 1 },
    ] },
  }
  const originalQuantityBasis = { ...unchangedDemandCandidate, basisLabel: '原需求（第 1 批）' }
  const separateQuantityBasis = {
    ...unchangedDemandCandidate, basisLabel: '第 8 批独立需求',
    selection: { ...unchangedDemandCandidate.selection, demandId: 'demand-8', references: [{ recordId: 'rec-syn-8', recordVersion: 1 }] },
  }

  it('shows two distinct verified quantity bases and keeps only separate demand actionable', async () => {
    const state = changedSpecificationAtEqualQuantity([originalQuantityBasis, separateQuantityBasis], 'M2')
    const root = await mountView(state)
    const rows = q(root, 'stock-prep-refresh-change-plan-records')!
    expect(rows.querySelector('[data-label="原来"]')?.textContent?.trim()).toBe('M1')
    expect(rows.querySelector('[data-label="改为"]')?.textContent?.trim()).toBe('M2')
    const bases = q(rows, 'stock-prep-selected-multiple-quantity-bases')!
    expect(bases.textContent).toContain('请分别核对需求归属及记录型号')
    expect([...bases.querySelectorAll('li')].map(item => item.textContent?.trim())).toEqual([
      '原需求（第 1 批） · 基准数量 7', '第 8 批独立需求 · 基准数量 7',
    ])
    expect(bases.querySelector('button, input, select')).toBeNull()
    expect(rows.querySelector('.sp-plan__delta')?.textContent?.trim()).toBe('原行差 +3')
    expect(q(rows, 'stock-prep-selected-specification-review')).toBeNull()
    expect(q(rows, 'stock-prep-selected-no-dispatch')).toBeNull()

    await click(control(rows, 'stock-prep-selected-dispatch-open'))
    const choices = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(choices.value).toBe('')
    expect([...choices.options].map(option => option.disabled)).toEqual([true, true, true, false])
    expect(choices.options[3].textContent).toBe('另建独立需求 · 保留现有需求并新增 7')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    for (const id of ['supplement-0', 'supplement-1']) {
      await choose(root, id)
      expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    }
    await choose(root, 'independent')
    expect(q(root, 'stock-prep-selected-dispatch-basis')?.textContent).toContain('现有需求的记录均保留，另建独立需求会新增 7。')
    expect(state.requests.filter(request => request.method !== 'GET')).toEqual([])
  })

  it.each([
    { ...separateQuantityBasis, basisLabel: originalQuantityBasis.basisLabel },
    { ...separateQuantityBasis, effect: 'supplement' },
    { ...separateQuantityBasis, selection: { ...separateQuantityBasis.selection, references: originalQuantityBasis.selection.references } },
    { ...separateQuantityBasis, selection: { ...separateQuantityBasis.selection, snapshotLineId: 'another-syn-line' } },
  ])('does not show the dual-basis review for inconsistent proof', async candidate => {
    const root = await mountView(changedSpecificationAtEqualQuantity([originalQuantityBasis, candidate], 'M2'))
    expect(q(root, 'stock-prep-selected-multiple-quantity-bases')).toBeNull()
  })

  it('prioritizes a changed specification at the verified demand quantity and explains the independent option', async () => {
    const state = changedSpecificationAtEqualQuantity([unchangedDemandCandidate])
    const root = await mountView(state)
    const rows = q(root, 'stock-prep-refresh-change-plan-records')!
    expect(rows.querySelector('[data-label="原来"]')?.textContent?.trim()).toBe('M1')
    expect(rows.querySelector('[data-label="改为"]')?.textContent?.trim()).toBe('M3')
    expect(q(rows, 'stock-prep-selected-specification-review')?.textContent).toContain('规格有变化。请核对各记录的型号，已完成记录保留原型号。')
    expect(q(rows, 'stock-prep-selected-no-dispatch')).toBeNull()
    expect(rows.querySelector('.sp-plan__delta')?.textContent).toContain('原行差 +3')
    await click(control(rows, 'stock-prep-selected-dispatch-open'))
    const choices = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(choices.options[1].textContent).toBe('基准数量 7 · 数量一致，规格待核对')
    expect(choices.options[1].disabled).toBe(true)
    expect(choices.options[2].textContent).toBe('另建独立需求 · 保留原需求并新增 7')
    expect(choices.options[2].disabled).toBe(false)
    await choose(root, 'independent')
    expect(q(root, 'stock-prep-selected-dispatch-basis')?.textContent).toContain('原需求的现有记录保留，另建独立需求会新增 7。')
    expect(state.requests.filter(request => request.method !== 'GET')).toEqual([])
  })

  it('lists only the other folded fields after moving the specification into view', async () => {
    const state = changedSpecificationAtEqualQuantity([unchangedDemandCandidate])
    const record = state.proposalRecords[0]
    record.fields = { ...(record.fields as Record<string, unknown>), sourceVersion: { before: 'A', after: 'B' } }
    record.humanColumnsPresent = { stockPreparationStatus: false }
    const root = await mountView(state)
    const toggle = control(root, 'stock-prep-fields-record')
    expect(toggle.textContent).toContain('展开')
    expect(toggle.textContent).not.toContain('组件规格')
    await click(toggle)
    const rows = q(root, 'stock-prep-refresh-change-plan-records')!
    expect(rows.querySelector('[data-label="改为"]')?.textContent?.trim()).toBe('M3')
    expect(rows.querySelectorAll('[data-label="改为"]')).toHaveLength(3)
  })

  it.each([{ deferredRow: 'selected', index: 0 }, { deferredRow: 'sibling', index: 1 }])(
    'closes an armed selected-dispatch draft after accepting deferral of the $deferredRow row',
    async ({ index }) => {
      const state = changedSpecificationAtEqualQuantity([unchangedDemandCandidate])
      state.holds[0].previouslyKept = false
      const selected = state.proposalRecords[0]
      selected.root = false
      state.holds[0].contentChanges = [{ ...selected, reason: 'plm_system_refresh' }]
      if (index === 1) {
        const sibling = planRecord(2, { inContinuation: null, fields: { totalQuantity: { before: 1, after: 3 } } })
        state.holds.push(contentHold({
          id: 'hold_syn_c2', fingerprint: '2'.repeat(64), previouslyKept: false,
          contentChanges: [{ ...sibling, reason: 'plm_system_refresh' }],
        }))
        state.proposalRecords.push(sibling)
        state.proposal!.holdIds = ['hold_syn_c1', 'hold_syn_c2']
        state.proposal!.recordCount = 2
      }
      const root = await mountView(state)
      const dispatch = control(root, 'stock-prep-selected-dispatch-open')
      await click(dispatch)
      await choose(root, 'independent')
      await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
      expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(false)

      const defer = root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-defer-record"]')[index]
      expect(defer.disabled).toBe(false)
      defer.focus()
      await click(defer)
      expect(defer.disabled).toBe(true)
      expect(defer.textContent).toContain('已暂缓')
      expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('已列入暂缓清单')
      expect(q(root, 'stock-prep-selected-dispatch')).toBeNull()
      expect(document.activeElement).not.toBe(dispatch)

      await click(dispatch)
      expect((q(root, 'stock-prep-selected-dispatch-project-no') as HTMLInputElement).value).toBe('')
      expect((q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement).value).toBe('')
      expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
      expect(posts(state, '/keep')).toHaveLength(1)
      expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
    },
  )

  it.each([
    { candidates: [{ ...unchangedDemandCandidate, selection: selection2 }] },
    { candidates: [{ ...unchangedDemandCandidate, modelTreatmentRequired: true }] },
    { candidates: [unchangedDemandCandidate, { ...unchangedDemandCandidate, basis: 6, delta: 1, effect: 'supplement' }] },
    { candidates: [unchangedDemandCandidate, { ...unchangedDemandCandidate, selection: null }] },
  ])('does not assert matched demand when the specification comparison is incomplete or ambiguous', async ({ candidates }) => {
    const root = await mountView(changedSpecificationAtEqualQuantity(candidates))
    expect(q(root, 'stock-prep-selected-specification-review')).toBeNull()
  })

  it('shows a reduction, unchanged quantity and alternate model change for review only', async () => {
    const state = serverState({ selectedDispatch: offered([
      { ...labeledCandidates[0], basis: 7, delta: -1, effect: 'review_reduction' },
      { ...labeledCandidates[1], basis: 6, delta: 0, effect: 'no_change' },
      { ...labeledCandidates[1], modelTreatmentRequired: true },
    ], ['supplement']) })
    const root = await mountView(state)
    expect(q(root, 'stock-prep-selected-no-dispatch')).toBeNull()
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const field = q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement
    expect(Array.from(field.options, item => item.disabled)).toEqual([true, true, true, true])
    expect(field.textContent).toContain('数量减少，需复核')
    expect(field.textContent).toContain('数量未变，无需补差')
    expect(field.textContent).toContain('型号变化，需复核')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    for (const value of ['supplement-0', 'supplement-1', 'supplement-2', 'independent']) {
      await choose(root, value)
      expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    }
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  it('hides unoffered modes, malformed comparison proofs and stale pilot summaries', async () => {
    const state = serverState({ selectedDispatch: offered(labeledCandidates, []) })
    const root = await mountView(state)
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    for (const selection of [{ ...boundSelection, comparisonFingerprint: 'A'.repeat(64) },
      { ...boundSelection, comparisonFingerprint: 'a'.repeat(63) }, { ...boundSelection, extra: 1 }]) {
      state.selectedDispatch = offered([{ ...labeledCandidates[1], selection }], ['supplement'])
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    }
    state.selectedDispatch = offered([labeledCandidates[0]], ['supplement'])
    await click(control(root, 'stock-prep-refresh-change-plan'))
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-0')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(false)
    state.pilot = false
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    expect(q(root, 'stock-prep-selected-dispatch-submit')).toBeNull()
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  it('withdraws a stale alternate choice and never retries it after a reordered offer', async () => {
    const state = serverState({ selectedDispatch: offered(labeledCandidates) })
    state.dispatchAnswer = () => {
      state.selectedDispatch = offered([...labeledCandidates].reverse())
      return json(409, { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' } })
    }
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-1')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain('下发依据已变化')
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect((q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement).value).toBe('')
    expect((q(root, 'stock-prep-selected-dispatch-project-no') as HTMLInputElement).value).toBe('')
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(1)
  })

  it('rejects a receipt for an amount other than the selected server offer', async () => {
    const state = serverState({ selectedDispatch: offered(labeledCandidates), dispatchAnswer: () =>
      json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [],
        receipt: { operationId: 'op', recordId: 'new', recordVersion: 1, quantity: 4, replayed: false, mode: 'supplement' } } }) })
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await choose(root, 'supplement-1')
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await click(control(root, 'stock-prep-selected-dispatch-submit'))
    expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain('没有收到可核对的下发回执')
    expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
  })

  it('keeps the legacy flow available without an offer and ignores an unmatched offer', async () => {
    const state = serverState()
    const root = await mountView(state)
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    state.selectedDispatch = { holds: [{ ...selectedDispatch.holds[0], holdId: 'hold_foreign' }] }
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
    await readyConfirm(root)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(false)
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)
  })

  it('requires a specific basis and retains a verified receipt after the final hold clears', async () => {
    const state = serverState({ selectedDispatch })
    state.dispatchAnswer = () => {
      state.holds = []
      state.status = 'ready'
      state.selectedDispatch = undefined
      return json(201, { ok: true, data: { state: 'selection_applied', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [],
        receipt: { operationId: 'dispatch-syn', recordId: 'rec-syn-new', recordVersion: 1, quantity: 1, replayed: false, mode: 'supplement' } } })
    }
    const root = await mountView(state)
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    const options = Array.from((q(root, 'stock-prep-selected-dispatch-choice') as HTMLSelectElement).options).map(item => item.textContent)
    expect(options).toEqual(['请选择', '基准数量 2 · 补差新增 4', '基准数量 5 · 补差新增 1', '独立需求 · 新增 6'])
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    const submit = control(root, 'stock-prep-selected-dispatch-submit')
    expect(submit.disabled).toBe(true)
    await click(submit)
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(0)

    await choose(root, 'supplement-1')
    expect(submit.disabled).toBe(false)
    await click(submit)
    expect(posts(state, '/change-plans/dispatch-selected').map(post => post.body)).toEqual([{
      tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdIds: ['hold_syn_c1'],
      deferredHoldIds: [], decisionVersion: 4, holdSetFingerprint: HOLD_SET, planFingerprint: PLAN_FP,
      sourceContentDigest: SOURCE_DIGEST, readReceipt: RECEIPT_ID,
      disposition: { holdId: 'hold_syn_c1', mode: 'supplement', comparisonSelection: selection5 },
    }])
    expect(holdReads(state)).toHaveLength(2)
    expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('下发回执已确认：本行已下发')
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('新增数量 1')
  })

  it.each([
    { status: 200, data: { state: 'selection_checked', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [] }, words: '没有收到可核对的下发回执' },
    { status: 201, data: { state: 'selection_applied', decisionVersion: 5, selectedHoldIds: ['hold_syn_c1'], deferredHoldIds: [] }, words: '没有收到可核对的下发回执' },
    { status: 409, error: { code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' }, words: '备料表当前写入繁忙。请稍后重新读取待确认项，再选择下发方案。' },
    { status: 409, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE' }, words: '下发依据已变化' },
    { status: 409, error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', details: { reason: 'dependent_holds' } }, words: '关联物料需一起核对' },
  ])('clears the choice and refreshes the pending list after a response without a verified receipt ($status)', async ({ status, data, error, words }) => {
    const state = serverState({ selectedDispatch, dispatchAnswer: () => json(status, { ok: status < 400, data, error }) })
    const root = await mountView(state, PROJECT, SCOPE, vi.fn())
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    await typeInto(root, 'stock-prep-selected-dispatch-project-no', PROJECT)
    await choose(root, 'independent')
    await click(control(root, 'stock-prep-selected-dispatch-submit'))

    expect(posts(state, '/change-plans/dispatch-selected')[0]?.body?.disposition).toEqual({ holdId: 'hold_syn_c1', mode: 'independent' })
    expect(holdReads(state)).toHaveLength(2)
    expect(q(root, 'stock-prep-selected-dispatch-error')?.textContent).toContain(words)
    expect(Boolean(q(root, 'stock-prep-dispatch-open-batch-history'))).toBe(status < 400)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent ?? '').not.toContain('下发回执已确认')
    if (error?.code === 'STOCK_PREP_PROJECT_WRITE_LOCKED') expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
    await click(control(root, 'stock-prep-selected-dispatch-open'))
    expect(control(root, 'stock-prep-selected-dispatch-submit').disabled).toBe(true)
    expect(posts(state, '/change-plans/dispatch-selected')).toHaveLength(1)
  })
})

describe('Material change dispositions within the governed plan', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('requires a new acknowledgement after deferral and confirms only the original combined plan', async () => {
    const state = serverState()
    const root = await mountView(state)
    await readyConfirm(root)
    const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
    expect(confirm.disabled).toBe(false)
    const readCount = holdReads(state).length
    await click(control(root, 'stock-prep-refresh-keep'))
    expect(holdReads(state)).toHaveLength(readCount)
    expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('1 项已暂缓')
    expect(confirm.disabled).toBe(true)
    expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('ack')
    expect((q(root, 'stock-prep-refresh-change-plan-typed-project-no') as HTMLInputElement).value).toBe(PROJECT)
    await tick(root, '[data-testid="stock-prep-refresh-change-plan-ack"] input')
    expect(confirm.disabled).toBe(false)
    await click(confirm)
    const body = state.requests.find(request => request.url.endsWith('/change-plans/confirm'))?.body
    expect(body?.holdIds).toEqual(['hold_syn_c1'])
    expect(body).not.toHaveProperty('previouslyKept')
    expect(q(root, 'stock-prep-refresh-deferred-summary')).toBeNull()
    expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
    expect(q(root, 'stock-prep-refresh-preview-again')?.getAttribute('data-preview-again')).toBe('plan_confirmed')
  })

  it('rereads deferred holds once if a manual plan read sees another session confirm the last change', async () => {
    const state = serverState()
    const root = await mountView(state)
    await click(control(root, 'stock-prep-refresh-keep'))
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('「变更计划」里能打开「下发本行」的其他物料可单独下发')
    const reads = holdReads(state).length
    // The second session confirmed this plan. Only its new hold set is relevant here.
    state.holds = []
    state.status = 'confirmed_pending_execution'
    state.holdSetFingerprint = '8'.repeat(64)
    state.confirmed = {
      id: 'plan_syn_c', status: 'confirmed', recordCount: 1, writeRecordCount: 1,
      planFingerprint: PLAN_FP, reviewBaselineDigest: null, absorbedChangePlanIds: [],
      confirmedAt: ISO, confirmedBySelf: false, writtenAt: null, writtenContentDigest: null,
    }
    state.proposal = { ...state.proposal!, holdIds: [], holdSetFingerprint: state.holdSetFingerprint,
      blocked: 'no_content_hold', planFingerprint: null, recordCount: 0 }
    state.proposalRecords = []
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(holdReads(state)).toHaveLength(reads + 1)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('这一项已经更新')
    expect(q(root, 'stock-prep-refresh-deferred-summary')).toBeNull()
    expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-confirmed')).not.toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')).toBeNull()
    expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
  })

  it('keeps a visible mismatch if the empty proposal and deferred queue still disagree after a reread', async () => {
    const state = serverState({ holds: [contentHold({ previouslyKept: true })] })
    state.proposal = { ...state.proposal!, holdIds: [], holdSetFingerprint: '8'.repeat(64),
      blocked: 'no_content_hold', planFingerprint: null, recordCount: 0 }
    state.proposalRecords = []
    const root = await mountView(state)
    expect(holdReads(state)).toHaveLength(1)
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')).not.toBeNull()
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(holdReads(state)).toHaveLength(2)
    expect(planReads(state)).toHaveLength(3)
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')).not.toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-empty')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-plan-confirm')).toBeNull()
  })

  it('counts only loaded deferrals and only includes the proposal’s own holds in the confirmation warning', async () => {
    const state = serverState({ holds: [
      { ...candidateHold(), previouslyKept: true },
      contentHold({ previouslyKept: true }),
    ], holdsPageSize: 1 })
    const root = await mountView(state)
    const toggle = () => control(root, 'stock-prep-refresh-deferred-toggle')
    expect(toggle().textContent).toContain('已加载 1 项')
    expect(q(root, 'stock-prep-refresh-deferred-summary')?.textContent).toContain('只统计已加载')
    expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('未核实')
    expect(holdReads(state)).toHaveLength(1)
    await click(control(root, 'stock-prep-refresh-change-plan-more-holds'))
    expect(toggle().textContent).toContain('已加载 2 项')
    expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('1 项已暂缓')
    await click(toggle())
    const listText = q(root, 'stock-prep-refresh-deferred-summary')?.textContent
    expect(listText).toContain('SYN-KEY-1')
    expect(listText).toContain('1 → 2')
    const jumps = root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-deferred-jump"]')
    await click(jumps[1])
    expect(document.activeElement).toBe(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')[1])
    expect(holdReads(state)).toHaveLength(2)
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  describe('cross-page deferrals', () => {
    const only = 'stock-prep-refresh-only-deferred'
    const all = 'stock-prep-refresh-show-all'
    const filtered = 'stock-prep-refresh-filtered'
    const more = 'stock-prep-refresh-more-deferred'
    const confirm = 'stock-prep-refresh-change-plan-confirm'
    const ack = '[data-testid="stock-prep-refresh-change-plan-ack"] input'
    const late = () => contentHold({ id: 'hold_syn_late', fingerprint: '3'.repeat(64), previouslyKept: true })

    it('opens a verified deferred-only list even when all holds fit on one page', async () => {
      const state = serverState({ holds: [contentHold(), late()] })
      const root = await mountView(state)
      expect(q(root, 'stock-prep-refresh-deferred-summary')?.textContent).toContain('其他物料可单独下发')
      expect(control(root, only).textContent).toBe('只看暂缓')
      expect(holdReads(state)).toHaveLength(1)
      await click(control(root, only))
      expect(q(root, filtered)?.textContent).toContain('1 / 1')
      expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(1)
      expect(holdReads(state)[1].url).toContain('deferredOnly=true')
      expect(holdReads(state)[1].url).toContain('holdPageIdentity=' + '6'.repeat(64))
      expect(holdReads(state)[1].url).toContain(`receipt=${RECEIPT_ID}`)
      await click(control(root, all))
      expect(q(root, filtered)).toBeNull()
      expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(2)
      expect(holdReads(state)).toHaveLength(2)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('fetches just the deferred pages and pairs, then resumes at the first ordinary cursor without duplicates', async () => {
      const state = serverState({ holdsPageSize: 1, holds: [
        contentHold(), contentHold({ id: 'hold_syn_skipped', fingerprint: '4'.repeat(64) }),
        relationshipContentHold({ previouslyKept: true }), late(),
      ] })
      const root = await mountView(state)
      const rows = () => root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')
      expect(q(root, 'stock-prep-refresh-deferred-toggle')).toBeNull()
      await click(control(root, only))
      expect(q(root, filtered)?.textContent).toContain('1 / 2')
      expect(rows()).toHaveLength(1)
      expect(holdReads(state)).toHaveLength(2)
      expect(holdReads(state)[1].url).toContain('deferredOnly=true')
      expect(holdReads(state)[1].url).toContain('holdPageIdentity=' + '6'.repeat(64))
      expect(holdReads(state)[1].url).not.toContain('cursor=')
      expect(state.served).toEqual({ hold_syn_c1: [0], hold_syn_c2: [0] })
      await click(control(root, 'stock-prep-refresh-next-pair-page'))
      expect(holdReads(state)[2].url).toContain('holdId=hold_syn_c2&pairCursor=1')
      await click(control(root, more))
      expect(holdReads(state)[3].url).toContain('cursor=hold_syn_c2')
      expect(q(root, filtered)?.textContent).toContain('2 / 2')
      expect(q(root, more)).toBeNull()
      expect(rows()).toHaveLength(2)
      expect(state.served.hold_syn_c2).toEqual([0, 1])
      expect(state.served.hold_syn_skipped).toBeUndefined()
      for (const request of holdReads(state).slice(1)) {
        expect(request.url).toContain('deferredOnly=true')
        expect(request.url).toContain(`receipt=${RECEIPT_ID}`)
      }
      await click(control(root, 'stock-prep-refresh-go-change-plan'))
      expect(q(root, filtered)).toBeNull()
      expect(rows()).toHaveLength(3)
      expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('2 项已暂缓')
      await readyConfirm(root)
      expect(control(root, confirm).disabled).toBe(true)
      expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.dataset.gap).toBe('pages_unread')
      await click(control(root, 'stock-prep-refresh-more'))
      expect(holdReads(state)[4].url).toContain('cursor=hold_syn_c1')
      expect(holdReads(state)[4].url).not.toContain('deferredOnly')
      expect(control(root, confirm).disabled).toBe(false)
      await click(control(root, 'stock-prep-refresh-more'))
      await click(control(root, 'stock-prep-refresh-more'))
      expect(rows()).toHaveLength(4)
      expect(q(root, 'stock-prep-refresh-next-pair-page')).toBeNull()
      expect(planReads(state)).toHaveLength(1)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    async function openVerifiedTrial() {
      const state = serverState({
        holds: [contentHold(), late()], holdsPageSize: 1,
        proposalRecords: [{
          recordId: 'rec_syn_1', key: 'SYN-KEY-1', present: true, dispositionCheck: 'verified',
          humanColumnsPresent: { stockPreparationStatus: false }, fields: { totalQuantity: { before: 2, after: 5 } },
        }],
      })
      const root = await mountView(state)
      await click(control(root, 'stock-prep-quantity-trial-toggle'))
      await tick(root, '[aria-label="本次为独立追加"]')
      await tick(root, '[aria-label="已核实试算条件"]')
      expect(q(root, 'quantity-trial-result')?.textContent).toContain('合计 7')
      return { state, root }
    }

    it('discards verified quantities after browsing deferred holds with the default record filter', async () => {
      const { state, root } = await openVerifiedTrial()
      await click(control(root, only))
      expect(q(root, filtered)).not.toBeNull()
      await click(control(root, all))
      expect(q(root, 'stock-prep-quantity-trial')).toBeNull()
      await click(control(root, 'stock-prep-quantity-trial-toggle'))
      expect(q(root, 'quantity-trial-result')).toBeNull()
      for (const label of ['本次为独立追加', '已核实试算条件']) {
        expect(root.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)?.checked).toBe(false)
      }
      expect(planReads(state)).toHaveLength(1)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('locks the current quantity trial while the queue reread is pending and discards it on refresh', async () => {
      const { state, root } = await openVerifiedTrial()
      const respond = router(state)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      h.apiFetch.mockImplementationOnce(async (path: string) => { await gate; return respond(path) })
      try {
        await click(control(root, 'stock-prep-refresh-holds'))
        expect(control(root, 'stock-prep-quantity-trial-toggle').disabled).toBe(true)
        const box = root.querySelector<HTMLInputElement>('[aria-label="已核实试算条件"]')!
        expect(box.matches(':disabled')).toBe(true)
        box.click()
        expect(box.checked).toBe(true)
        expect(planReads(state)).toHaveLength(1)
      } finally {
        release()
        await flush()
      }
      expect(planReads(state)).toHaveLength(2)
      expect(q(root, 'stock-prep-quantity-trial')).toBeNull()
      expect(control(root, 'stock-prep-quantity-trial-toggle').disabled).toBe(false)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it.each([true, false])('requires a fresh full-plan acknowledgement even with complete coverage (kept=%s)', async kept => {
      const state = serverState({ holds: [contentHold(), { ...late(), previouslyKept: kept }], holdsPageSize: 1, served: { hold_syn_late: [0] } })
      const root = await mountView(state)
      await readyConfirm(root)
      expect(control(root, confirm).disabled).toBe(false)
      await click(control(root, only))
      expect(q(root, filtered)?.textContent).toContain(kept ? '1 / 1' : '当前表没有暂缓项')
      expect(q(root, 'stock-prep-refresh-queue')?.dataset.refreshRendering).toBe('holds')
      expect(q(root, 'stock-prep-refresh-change-plan-section')?.style.display).toBe('none')
      expect(root.querySelector<HTMLInputElement>(ack)?.checked).toBe(false)
      expect(control(root, confirm).disabled).toBe(true)
      await click(control(root, confirm))
      expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
      await click(control(root, all))
      expect(control(root, confirm).disabled).toBe(true)
      await tick(root, ack)
      expect(control(root, confirm).disabled).toBe(false)
      await click(control(root, confirm))
      const [decision] = posts(state, '/change-plans/confirm')
      expect(decision.body?.holdIds).toEqual(['hold_syn_c1', 'hold_syn_late'])
      expect(decision.body).not.toHaveProperty('deferredOnly')
    })

    it.each(['count', 'fingerprint', 'identity', 'row', 'receipt'])('drops inconsistent filtered pages and rereads the whole queue on %s drift', async kind => {
      const state = serverState({ holds: [contentHold(), late(), contentHold({ id: 'hold_syn_tail', previouslyKept: true })], holdsPageSize: 1 })
      const root = await mountView(state)
      await click(control(root, only))
      expect(q(root, filtered)?.textContent).toContain('1 / 2')
      if (kind === 'count') state.holds.push(contentHold({ id: 'hold_syn_extra', previouslyKept: true }))
      if (kind === 'fingerprint') state.holdSetFingerprint = '7'.repeat(64)
      if (kind === 'identity') state.holdPageIdentity = '7'.repeat(64)
      if (kind === 'row') {
        state.holds[0].id = 'hold_syn_replacement'
        state.holds[2].id = 'hold_syn_c1'
        state.holds[2].fingerprint = 'other'
      }
      if (kind === 'receipt') {
        const respond = router(state)
        h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
          const response = await respond(path, init)
          if (!path.includes('deferredOnly=true')) return response
          const body = await response.json()
          body.data.readReceipt = null
          return json(200, body)
        })
      }
      await click(control(root, more))
      expect(q(root, filtered)).toBeNull()
      expect(holdReads(state)).toHaveLength(4)
      expect(holdReads(state)[3].url).not.toContain('deferredOnly')
      expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('已经更新')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it.each([400, 501, 503])('keeps the ordinary cursor and never claims zero when the filter is unavailable (%s)', async status => {
      const state = serverState({ holdsPageSize: 1, holds: [contentHold(), late()] })
      const root = await mountView(state)
      state.holdsAnswer = { status, body: { ok: false, error: { code: 'SYNTHETIC_UNAVAILABLE', message: SENTINEL } } }
      await click(control(root, only))
      expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('暂时无法核实')
      expect(q(root, filtered)).toBeNull()
      state.holdsAnswer = undefined
      await click(control(root, 'stock-prep-refresh-more'))
      expect(holdReads(state).at(-1)?.url).toContain('cursor=hold_syn_c1')
      expect(q(root, 'stock-prep-refresh-deferred-toggle')?.textContent).toContain('已加载 1 项')
    })

    it('rejects overlap with an earlier filtered page even if the repeated id is not the cursor', async () => {
      const state = serverState({ holdsPageSize: 2, holds: [
        contentHold(), late(), contentHold({ id: 'hold2', previouslyKept: true }),
        contentHold({ id: 'hold3', previouslyKept: true }),
      ] })
      const root = await mountView(state)
      await click(control(root, only))
      expect(q(root, filtered)?.textContent).toContain('2 / 3')
      state.holds[3] = late()
      await click(control(root, more))
      expect(q(root, filtered)).toBeNull()
      expect(holdReads(state)).toHaveLength(4)
      expect(holdReads(state).at(-1)?.url).not.toContain('receipt=')
    })

    it('discards a late filter response after changing workspaces with the same project number', async () => {
      const state = serverState({ holdsPageSize: 1, holds: [contentHold(), late()] })
      const scope = reactive({ ...SCOPE })
      const root = await mountView(state, PROJECT, scope)
      let release: () => void = () => {}
      const gate = new Promise<void>(resolve => { release = resolve })
      const respond = router(state)
      h.apiFetch.mockImplementationOnce(async (path: string) => {
        const response = await respond(path)
        await gate
        return response
      })
      await click(control(root, only))
      expect(control(root, only).disabled).toBe(true)
      scope.workspaceId = 'another-workspace'
      await flush()
      release()
      await flush()
      expect(q(root, filtered)).toBeNull()
      expect(q(root, 'stock-prep-refresh-deferred-badge')).toBeNull()
      expect(control(root, only).disabled).toBe(false)
      expect(holdReads(state)).toHaveLength(3)
    })

    it('withdraws the visible deferred rows if a later evidence lookup denies access', async () => {
      const state = serverState({ holdsPageSize: 1, holds: [contentHold(), late()] })
      const root = await mountView(state)
      await click(control(root, only))
      expect(q(root, filtered)).not.toBeNull()
      h.apiFetch.mockResolvedValueOnce(json(403, { ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' } }))
      await click(control(root, 'stock-prep-refresh-evidence'))
      expect(q(root, filtered)).toBeNull()
      expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
      expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
      expect(q(root, 'stock-prep-refresh-queue')?.dataset.refreshRendering).toBe('refused')
    })

    it.each([[403, 'FORBIDDEN'], [409, 'STOCK_PREP_REFRESH_DECISION_STALE'], [503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE']] as const)(
      'withdraws the open project if the active registration or authority is lost (%s)', async (status, code) => {
        const state = serverState({ holdsPageSize: 1, holds: [contentHold(), late()] })
        const root = await mountView(state)
        state.holdsAnswer = { status, body: { ok: false, error: { code, message: SENTINEL } } }
        await click(control(root, only))
        expect(q(root, filtered)).toBeNull()
        expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
        expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
        expect(root.textContent).not.toContain(SENTINEL)
        expect(q(root, 'stock-prep-refresh-error')).not.toBeNull()
      })
  })

  it('discards a later page from another comparison and rereads the first page', async () => {
    const state = serverState({ holds: [contentHold(), contentHold({ id: 'hold_syn_new', previouslyKept: true })], holdsPageSize: 1 })
    const root = await mountView(state)
    state.holdSetFingerprint = '8'.repeat(64)
    await click(control(root, 'stock-prep-refresh-more'))
    expect(holdReads(state)).toHaveLength(3)
    expect(holdReads(state)[2].url).not.toContain('cursor=')
    expect(q(root, 'stock-prep-refresh-deferred-badge')).toBeNull()
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('这一项已经更新')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
  })

  it.each(['keep', 'confirm'])('prevents a second, conflicting action during %s', async first => {
    const state = serverState()
    const root = await mountView(state)
    await readyConfirm(root)
    let resolveRequest: () => void = () => {}
    const gate = new Promise<void>(resolve => { resolveRequest = resolve })
    const respond = router(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.endsWith('/' + first)) await gate
      return respond(path, init)
    })
    const keep = control(root, 'stock-prep-refresh-keep')
    const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
    await click(first === 'keep' ? keep : confirm)
    expect(keep.disabled).toBe(true)
    expect(confirm.disabled).toBe(true)
    await click(first === 'keep' ? confirm : keep)
    resolveRequest()
    await flush()
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
    expect(state.requests.find(request => request.method === 'POST')?.url.endsWith('/' + first)).toBe(true)
  })

  async function press(root: HTMLElement, text: string) {
    const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === text)
    expect(button, text).toBeTruthy()
    await click(button!)
  }

  /** Reloads the rules and answers the question that protects unsaved edits. */
  async function pressDiscard(root: HTMLElement) {
    const consent = vi.spyOn(window, 'confirm').mockReturnValue(true)
    try {
      await press(root, '放弃本地修改并重读')
      expect(consent).toHaveBeenCalledOnce()
    } finally { consent.mockRestore() }
  }

  it('opens the selected home project’s private comparison only on demand and leaves a held change gated after a trial', async () => {
    const state = serverState({ proposalRecords: [{
      recordId: 'R', key: 'SYN-KEY-1', present: true, dispositionCheck: 'verified', humanColumnsPresent: { stockPreparationStatus: false },
      fields: { sourceVersion: { before: 'A', after: 'B' } },
    }] })
    const routeRequest = router(state)
    h.apiFetch.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.includes('/operator/projects')) return json(200, { ok: true, data: {
        tenantId: 'default', ledgerReady: true, directoryReady: true, projectCount: 1, pendingProjectCount: 1,
        projects: [{ projectNo: PROJECT, projectName: '合成装配线', archived: false, refreshBlocked: 'pending_confirmation',
          pendingDecisionCount: 1, openRefreshHoldCount: 1, pendingReviewCount: 0 }],
      } })
      if (path.includes('/project-targets')) return json(404, { ok: false, error: { code: 'DISABLED' } })
      return routeRequest(path, init)
    })
    app = createApp(StockPreparationWorkspace as Component)
    const root = container!
    app.mount(root)
    await flush()
    expect(holdReads(state)).toHaveLength(0)
    expect(state.requests.some(request => request.url.includes('change-plans') || request.url.includes('material-change-rules'))).toBe(false)
    await click(control(root, 'stock-prep-operator-home-pull-action'))
    await flush()
    expect(q(root, 'stock-prep-refresh-project')?.textContent).toBe(PROJECT)
    expect(holdReads(state)).toHaveLength(1)
    expect(q(root, 'stock-prep-refresh-go-change-plan')).not.toBeNull()
    expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('提示变化')
    expect(root.textContent).not.toContain('售后备件')
    await press(root, '更多')
    await press(root, '售后备件')
    await press(root, '应用到本项目预览')
    expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    expect(state.holds).toHaveLength(1)
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    for (const endpoint of ['/refresh/holds', '/refresh/change-plans/current', '/target/material-change-rules']) {
      expect(state.requests.some(request => request.url.includes('/projects/' + PROJECT + endpoint)), endpoint).toBe(true)
    }
  })

  it('shows totals and a single strictest suggestion per record without changing the decision or posting a trial', async () => {
    const record = { recordId: 'R', key: 'K', present: true, dispositionCheck: 'verified', humanColumnsPresent: { stockPreparationStatus: false, notes: false } }
    const version = { before: 'A', after: 'B' }
    const state = serverState({ recordPageSize: 20, proposalRecords: [
      { ...record, fields: { sourceVersion: version } },
      { ...record, recordId: 'R2', fields: { totalQuantity: { before: 2, after: 5 }, sourceVersion: version } },
      { ...record, recordId: 'R3', fields: { totalQuantity: { before: 6, after: 5 } } },
    ] })
    const root = await mountView(state)
    expect(root.textContent).toContain('总量差 +3')
    expect(root.textContent).toContain('总量差 -1')
    expect(root.textContent).not.toContain('非标设备')
    expect(q(root, 'stock-prep-project-material-change-rules-set')).toBeNull()
    const suggestions = () => [...root.querySelectorAll('[data-testid="stock-prep-material-suggestion"]')].map(el => el.textContent)
    expect(suggestions()[0]).toContain('提示变化')
    await press(root, '更多')
    await press(root, '售后备件')
    expect(suggestions()[0]).toContain('提示变化')
    await press(root, '应用到本项目预览')
    expect(suggestions()[0]).toContain('仅记录')
    expect(suggestions().slice(1)).toHaveLength(2)
    expect(root.querySelectorAll('[data-testid="stock-prep-material-suggestion"]')[1].getAttribute('rowspan')).toBe('2')
    for (const label of suggestions().slice(1)) expect(label).toContain('必须确认')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  it('opens a fresh local quantity trial per record, and discards it when the plan is reread', async () => {
    const record = { present: true, dispositionCheck: 'verified', humanColumnsPresent: { stockPreparationStatus: false, notes: false } }
    const state = serverState({ recordPageSize: 20, proposalRecords: [
      { ...record, recordId: 'A', key: 'shaft', fields: { totalQuantity: { before: 2, after: 5 } } },
      { ...record, recordId: 'B', key: 'slider', fields: {
        totalQuantity: { before: 4, after: 6 }, componentSpec: { before: 'old-spec', after: 'new-spec' },
      } },
    ] })
    const root = await mountView(state)
    const toggle = (index: number) => root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-quantity-trial-toggle"]')[index]
    const panel = () => q(root, 'stock-prep-quantity-trial')
    expect(panel()).toBeNull()
    const originalRequests = state.requests.length
    await click(toggle(0))
    expect(panel()?.textContent).toContain('shaft')
    expect(document.activeElement).toBe(panel())
    await tick(root, '[aria-label="本次为独立追加"]')
    await tick(root, '[aria-label="已核实试算条件"]')
    expect(panel()?.textContent).toContain('全部记录试算合计 7')
    expect(q(root, 'stock-prep-refresh-change-plan-records')?.textContent).toContain('总量差 +3')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    await click(toggle(1))
    expect(panel()?.textContent).toContain('slider')
    expect(q(root, 'quantity-trial-result')).toBeNull()
    expect(panel()?.querySelector<HTMLInputElement>('[aria-label="记录 1 型号"]')?.value).toBe('old-spec')
    expect(panel()?.querySelector<HTMLInputElement>('[aria-label="本次型号"]')?.value).toBe('new-spec')
    expect(state.requests).toHaveLength(originalRequests)
    await click(control(root, 'stock-prep-refresh-change-plan'))
    expect(panel()).toBeNull()
    await click(toggle(0))
    expect(q(root, 'quantity-trial-result')).toBeNull()
    panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(toggle(0))
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  it('discards verification when two distinct records have the very same quantity and specification', async () => {
    const state = serverState({ recordPageSize: 20, proposalRecords: ['shaft-a', 'shaft-b'].map(key => ({
      recordId: key, key, present: true, dispositionCheck: 'verified',
      humanColumnsPresent: { stockPreparationStatus: false, notes: false },
      fields: { totalQuantity: { before: 2, after: 5 }, componentSpec: { before: 'M6', after: 'M8' } },
    })) })
    const root = await mountView(state)
    const buttons = root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-quantity-trial-toggle"]')
    await click(buttons[0])
    await tick(root, '[aria-label="本次为独立追加"]')
    await tick(root, '[aria-label="已核实试算条件"]')
    expect(q(root, 'quantity-trial-result')?.textContent).toContain('合计 7')
    await click(buttons[1])
    expect(q(root, 'stock-prep-quantity-trial')?.textContent).toContain('shaft-b')
    expect(q(root, 'quantity-trial-result')).toBeNull()
    expect(root.querySelector<HTMLInputElement>('[aria-label="已核实试算条件"]')?.checked).toBe(false)
    expect(root.querySelector<HTMLInputElement>('[aria-label="本次为独立追加"]')?.checked).toBe(false)
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
  })

  it('withholds the trial when the authoritative hold set moved', async () => {
    const state = serverState({ holdSetFingerprint: '0'.repeat(64) })
    const root = await mountView(state)
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')).not.toBeNull()
    expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
  })

  describe('field priorities within a material', () => {
    const ackSelector = '[data-testid="stock-prep-refresh-change-plan-ack"] input'
    const fieldSelector = '[data-testid="stock-prep-field-level"]'
    const recordToggle = 'stock-prep-fields-record'
    const pageToggle = 'stock-prep-fields-toggle'
    const revision = { before: 'SYN-REV-A', after: 'SYN-REV-B' }
    const name = { before: 'SYN-NAME-A', after: 'SYN-NAME-B' }
    const richFields = {
      sourceVersion: revision,
      componentSpec: { before: 'SYN-SPEC-A', after: 'SYN-SPEC-B' },
      componentName: name,
      componentCode: { before: 'SYN-CODE-A', after: 'SYN-CODE-B' },
      material: { before: 'SYN-MAT-A', after: 'SYN-MAT-B' },
      totalQuantity: { before: 2, after: 5 },
    }

    function material(index: number, fields: Record<string, unknown> = richFields, overrides: Record<string, unknown> = {}) {
      return planRecord(index, { root: false, inContinuation: null, humanColumnsPresent: { stockPreparationStatus: false }, fields, ...overrides })
    }

    function fieldPlan(records = [material(1)], recordPageSize = 20) {
      const holds = records.map((record, index) => contentHold({
        id: `hold_syn_c${index + 1}`, fingerprint: String(index + 1).repeat(64), previouslyKept: false,
        contentChanges: [{
          recordId: record.recordId, key: record.key, recordVersion: 3, reason: 'plm_system_refresh',
          fields: record.fields, humanColumnsPresent: record.humanColumnsPresent, inContinuation: null,
        }],
      }))
      const state = serverState({ holds, proposalRecords: records, recordPageSize })
      state.proposal!.recordCount = records.length
      return state
    }

    function table(root: HTMLElement) {
      const comparison = q(root, 'stock-prep-refresh-change-plan-records')
      expect(comparison).toBeInstanceOf(HTMLTableElement)
      return comparison as HTMLTableElement
    }

    it('keeps earlier batch priorities and manual instructions when the editable order plan changes', async () => {
      const state = fieldPlan([material(1, { sourceVersion: revision }), material(2, { totalQuantity: richFields.totalQuantity })])
      state.receiptRules = { version: 2, active: { preset: 'spare', name: '备件留档', overrides: {}, manual: { purchase_reply: 'reconfirm' } } }
      state.rulesResponse = (method, body) => orderRules({
        may: { set: true }, ...(method === 'POST' ? { written: true, version: 4, rules: body?.rules } : {}),
      })
      const root = await mountView(state)
      const receipt = q(root, 'stock-prep-receipt-rules')!
      expect(receipt.textContent).toContain('备件留档')
      expect(receipt.textContent).toContain('v2')
      expect(receipt.querySelectorAll('dd')[1].textContent).toBe('重新确认')
      expect(q(table(root), 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
      await click(control(root, 'stock-prep-material-filter-log'))
      expect(table(root).tBodies[0].rows).toHaveLength(1)
      await click(control(root, 'stock-prep-material-filter-all'))
      const settings = root.querySelector<HTMLDetailsElement>('details.sp-plan__order-rules')!
      expect(settings.open).toBe(false)
      settings.querySelector('summary')!.click()
      expect(settings.open).toBe(true)
      await press(root, '非标设备')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      await press(settings, '保存')
      expect(settings.textContent).toContain('订单方案 v4')
      expect(q(table(root), 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
      expect(q(root, 'stock-prep-receipt-rules')?.textContent).toContain('备件留档')
      expect(state.requests.filter(request => request.method === 'POST')).toEqual([
        expect.objectContaining({ body: expect.objectContaining({ expectedVersion: 3, rules: expect.objectContaining({
          active: expect.objectContaining({ preset: 'custom' }),
        }) }) }),
      ])
    })

    it.each([null, { version: 4, active: { preset: 'std', name: '标准设备', overrides: {} } },
      { version: 0, active: { preset: 'custom', name: '非标设备', overrides: {} } },
      { version: 1, active: { preset: 'std', name: '标准设备', overrides: {}, manual: { owner: 'clear' } } },
    ])('does not present today’s rules as an unverifiable batch snapshot %#', async receipt => {
      const state = fieldPlan([material(1, { sourceVersion: revision })])
      state.receiptRules = receipt
      const root = await mountView(state)
      expect(q(root, 'stock-prep-receipt-rules')).toBeNull()
      expect(q(root, 'stock-prep-receipt-rules-unavailable')).not.toBeNull()
      expect(q(table(root), 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
    })

    it.each([
      ['supplement', '建议补差额 +4'], ['independent', '建议新增独立需求 +6'], ['choose', '每次人工选择'],
    ])('suggests %s only for a single verified quantity basis, without selecting it', async (action, text) => {
      const state = fieldPlan([material(1, { totalQuantity: { before: 2, after: 6 } })])
      state.receiptRules = { version: 1, active: { preset: 'std', name: '数量核对', overrides: {}, actions: { quantity_increase: action } } }
      const candidate = { basis: 2, delta: 4, modelTreatmentRequired: false, selection: {
        candidateSetFingerprint: '2'.repeat(64), snapshotBatchId: 'batch-3', snapshotLineId: 'line-3',
        snapshotVersion: 3, demandId: 'demand-2', references: [{ recordId: 'rec_syn_1', recordVersion: 1 }],
      } }
      const hold = { holdId: 'hold_syn_c1', sourceQuantity: 6, allowedModes: ['supplement', 'independent'], candidates: [candidate] }
      state.selectedDispatch = { holds: [hold] }
      const root = await mountView(state)
      expect(q(root, 'stock-prep-rule-advice')?.textContent).toContain(text)
      expect(q(root, 'stock-prep-selected-dispatch')).toBeNull()
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      state.selectedDispatch = { holds: [{ ...hold, candidates: [candidate, { ...candidate, basis: 5, delta: 1,
        selection: { ...candidate.selection, demandId: 'demand-5' } }] }] }
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-rule-advice')).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    function levelForValue(root: HTMLElement, value: string) {
      const row = [...table(root).tBodies[0].rows].find(item => item.textContent?.includes(value))
      return row?.querySelector(fieldSelector)?.getAttribute('data-level')
    }

    it.each([
      { fields: { totalQuantity: { before: 2, after: 6 } }, hint: '补足原需求还是另有独立需求' },
      { fields: { totalQuantity: { before: 6, after: 5 } }, hint: '各型号的已完成量和可减量' },
      { fields: { componentSpec: richFields.componentSpec, totalQuantity: richFields.totalQuantity }, hint: '哪些数量保留原型号、哪些使用新型号' },
      { fields: { componentName: name, sourceVersion: revision }, hint: '对照“原来”和“改为”核对字段差异' },
    ])('explains manual review without claiming a dispatch or a write: $hint', async ({ fields, hint }) => {
      const state = fieldPlan([material(1, fields)])
      const root = await mountView(state)
      const guide = q(root, 'stock-prep-manual-review-guide')?.textContent
      expect(guide).toContain(hint)
      expect(guide).toContain('未核实的行可先暂缓')
      expect(guide).toContain('确认会处理整份计划')
      expect(guide).not.toMatch(/已下发|已确认|已写入|已扣减/)
      expect(control(root, 'stock-prep-refresh-defer-record').disabled).toBe(false)
      expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('projects the selected original row without acknowledging the whole plan or updating a negative quantity', async () => {
      const state = fieldPlan([material(1, { totalQuantity: { before: 2, after: 5 } }), material(2, { totalQuantity: { before: 6, after: 3 } })])
      const root = await mountView(state)
      const preview = () => control(root, 'stock-prep-plan-sheet-preview')
      const rows = () => [...preview().querySelectorAll<HTMLTableRowElement>('tbody tr')]
      expect(root.querySelectorAll('[data-testid="stock-prep-preview-original"]')).toHaveLength(1)
      await click(control(root, 'stock-prep-preview-original'))
      expect(rows().map(row => [row.dataset.effect, row.cells[4].textContent])).toEqual([['update', '5'], ['review', '6']])
      expect(root.querySelector<HTMLInputElement>(ackSelector)?.checked).toBe(false)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(rows()[0].cells[4].textContent).toBe('2')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    const specOnlyGuide = '本计划只涉及这行的规格，数量不变。确认后请到项目备料页重新试算，试算通过后再写入和复核。'

    it('explains a verified specification-only change and keeps confirmation on the whole-plan preview path', async () => {
      const state = fieldPlan([material(1, { componentSpec: { before: 'M1', after: 'M2' } })])
      const root = await mountView(state)
      const guide = () => q(root, 'stock-prep-manual-review-guide')?.textContent?.trim()
      const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
      expect(guide()).toBe(`${specOnlyGuide} 未核实的行可先暂缓。下方的确认会处理整份计划。`)
      expect(control(root, 'stock-prep-refresh-defer-record').disabled).toBe(false)
      expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
      expect(confirm.disabled).toBe(true)
      await tick(root, ackSelector)
      expect(confirm.disabled).toBe(true)
      expect(guide()).toContain(specOnlyGuide)
      await typeInto(root, 'stock-prep-refresh-change-plan-typed-project-no', PROJECT)
      expect(confirm.disabled).toBe(false)
      expect(guide()).toContain(specOnlyGuide)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      await click(confirm)
      expect(state.requests.filter(request => request.method !== 'GET')).toEqual(posts(state, '/change-plans/confirm'))
      expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
      expect(q(root, 'stock-prep-refresh-preview-again')?.getAttribute('data-preview-again')).toBe('plan_confirmed')
    })

    it('keeps the specification comparison and deferral after a protected specification refusal', async () => {
      const state = fieldPlan([material(1, { componentSpec: { before: 'M1', after: 'M2' } })])
      const root = await mountView(state)
      expect(q(root, 'stock-prep-manual-review-guide')?.textContent).toContain(specOnlyGuide)
      await readyConfirm(root)
      const holdsBefore = holdReads(state).length
      const plansBefore = planReads(state).length
      state.postAnswer = { status: 409, body: { ok: false, error: {
        code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', message: SENTINEL,
        details: { reason: 'protected_spec_change', partial: false },
      } } }
      await click(control(root, 'stock-prep-refresh-change-plan-confirm'))

      const error = q(root, 'stock-prep-refresh-change-plan-error')?.textContent
      expect(error).toContain('有采购或仓库完成标记')
      expect(error).toContain('原规格保留在原行')
      expect(error).toContain('可继续核对规格变化或暂缓')
      expect(error).not.toMatch(/SYN-CELL-SENTINEL|重新试算|直接下发/)
      const comparison = table(root).tBodies[0].rows[0]
      expect(comparison.textContent).toContain('组件规格')
      expect(comparison.querySelector('[data-label="原来"]')?.textContent).toBe('M1')
      expect(comparison.querySelector('[data-label="改为"]')?.textContent).toContain('M2')
      expect(q(root, 'stock-prep-manual-review-guide')).toBeNull()
      expect(q(root, 'stock-prep-refresh-preview-again')).toBeNull()
      expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
      expect(holdReads(state)).toHaveLength(holdsBefore)
      expect(planReads(state)).toHaveLength(plansBefore)
      expect(state.requests.filter(request => request.method === 'POST')).toEqual(posts(state, '/change-plans/confirm'))

      const defer = control(root, 'stock-prep-refresh-defer-record')
      expect(defer.disabled).toBe(false)
      await click(defer)
      expect(posts(state, '/keep').map(request => request.body)).toEqual([{
        tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdFingerprint: '1'.repeat(64),
      }])
      expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
    })

    it.each([
      { condition: 'operator notes', before: 'M1', after: 'M2', record: { dispositionCheck: 'manual', humanColumnsPresent: { stockPreparationStatus: false, notes: true } }, hold: {} },
      { condition: 'invisible spec difference', before: 'M1', after: 'M1\u200b', record: {}, hold: {} },
      { condition: 'previously deferred', before: 'M1', after: 'M2', record: {}, hold: { previouslyKept: true } },
      { condition: 'changed after deferral', before: 'M1', after: 'M2', record: {}, hold: { reviewAfterDeferral: true } },
    ])('withholds the specification-only guide for $condition', async ({ before, after, record, hold }) => {
      const state = fieldPlan([material(1, { componentSpec: { before, after } }, record)])
      Object.assign(state.holds[0], hold)
      const root = await mountView(state)
      expect(q(root, 'stock-prep-manual-review-guide')?.textContent ?? '').not.toContain(specOnlyGuide)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('flags otherwise invisible field differences without altering either original value or the request', async () => {
      const state = fieldPlan([
        material(1, { componentName: { before: 'SYN Part', after: 'SYN  Part' } }),
        material(2, { sourceVersion: { before: 'Rev2', after: 'Rev\u200b2' } }),
        material(3, { material: { before: 'Metal', after: 'Wood' } }),
      ])
      const root = await mountView(state)
      const rows = table(root).tBodies[0].rows
      expect(q(rows[0], 'stock-prep-invisible-change')?.textContent).toContain('空白或不可见字符有变化')
      expect(rows[0].textContent).toContain('SYN  Part')
      expect(q(rows[1], 'stock-prep-invisible-change')).not.toBeNull()
      expect(rows[1].textContent).toContain('Rev\u200b2')
      expect(q(rows[2], 'stock-prep-invisible-change')).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('keeps a verified single-row offer or a blocked comparison free of the manual fallback guide', async () => {
      const state = fieldPlan([material(1, { totalQuantity: richFields.totalQuantity })])
      state.selectedDispatch = { holds: [{ holdId: 'hold_syn_c1', sourceQuantity: 5, allowedModes: ['independent'], candidates: [] }] }
      const root = await mountView(state)
      expect(q(root, 'stock-prep-selected-dispatch-open')).not.toBeNull()
      expect(q(root, 'stock-prep-manual-review-guide')).toBeNull()
      state.selectedDispatch = undefined
      state.proposal!.structureHoldOpen = true
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-selected-dispatch-open')).toBeNull()
      expect(q(root, 'stock-prep-manual-review-guide')).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('offers waiting only for a fully deferred plan and follows fresh evidence when a material changes', async () => {
      const state = fieldPlan([material(1, { sourceVersion: revision }), material(2, { componentName: name })])
      const root = await mountView(state)
      const note = () => q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent
      const defer = () => root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-refresh-defer-record"]')
      await click(defer()[0])
      expect(note()).toContain('1 项已暂缓')
      expect(note()).not.toContain('可等下次拉取')
      await click(defer()[1])
      expect(note()).toContain('2 项已暂缓')
      expect(root.querySelectorAll('[data-testid="stock-prep-plan-sheet-row"][data-effect="defer"]')).toHaveLength(2)
      expect(note()).toContain('可等下次拉取再核对')
      expect(note()).toContain('未解决的同一项仍会显示，内容改变后需重新核对')
      expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.textContent).toContain('保持未勾选即可')
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      expect(q(root, 'stock-prep-manual-review-guide')).toBeNull()

      const next = fieldPlan([material(1, { sourceVersion: revision }), material(2, { componentName: { ...name, after: 'SYN-NAME-C' } })])
      next.holds[0].previouslyKept = true
      next.holds[1].id = 'hold_syn_replacement'
      next.holds[1].fingerprint = '5'.repeat(64)
      next.holds[1].reviewAfterDeferral = true
      state.holds = next.holds
      state.holdSetFingerprint = '6'.repeat(64)
      state.proposal = { ...next.proposal!, holdIds: next.holds.map(hold => String(hold.id)), holdSetFingerprint: state.holdSetFingerprint }
      state.proposalRecords = next.proposalRecords
      await click(control(root, 'stock-prep-refresh-holds'))
      expect(note()).toContain('1 项已暂缓')
      expect(note()).not.toContain('可等下次拉取')
      expect(Array.from(defer(), button => button.disabled)).toEqual([true, false])
      expect(table(root).textContent).toContain('SYN-NAME-C')
      expect(q(table(root), 'stock-prep-refresh-review-after-deferral')?.textContent?.trim())
        .toBe('与上次暂缓相比有变化，请重新核对。')
      expect(state.requests.filter(request => request.method === 'POST').map(request => new URL(request.url, 'https://example.test').pathname.split('/').at(-1)))
        .toEqual(['keep', 'keep'])
    })

    it('explains each side of a two-field change without collapsing either one', async () => {
      const state = fieldPlan([material(1, { totalQuantity: richFields.totalQuantity, sourceVersion: revision })])
      const root = await mountView(state)
      expect(q(root, pageToggle)).toBeNull()
      expect(levelForValue(root, revision.after)).toBe('warn')
      expect(levelForValue(root, '总量差 +3')).toBe('must')
      expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(q(root, 'stock-prep-quantity-trial-manual')?.textContent).toContain('请人工核对')
      expect(root.querySelector<HTMLInputElement>(ackSelector)?.disabled).toBe(false)
    })

    it('leads with quantity, keeps technical fields visible and retains one suggestion and deferral per original record', async () => {
      const state = fieldPlan([material(1, { sourceVersion: revision }), material(2)])
      state.rulesResponse = () => orderRules({ rules: {
        active: { preset: 'std', name: 'SYN-STANDARD', overrides: { spec_changed: 'warn', material_changed: 'warn' } }, saved: [],
      } })
      const root = await mountView(state)
      const comparison = table(root)
      const rows = comparison.tBodies[0].rows
      expect(rows.length).toBe(5)
      expect(q(rows[1], 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(q(rows[1], 'stock-prep-quantity-trial-manual')?.textContent).toContain('请人工核对')
      expect(q(rows[0], 'stock-prep-field-level')).toBeNull()
      expect(comparison.textContent).not.toContain(name.after)
      expect(levelForValue(root, 'SYN-CODE-B')).toBe('must')
      expect(levelForValue(root, 'SYN-SPEC-B')).toBe('warn')
      expect(levelForValue(root, 'SYN-MAT-B')).toBe('warn')
      expect(comparison.querySelectorAll(fieldSelector)).toHaveLength(4)
      const countActions = () => {
        expect(comparison.querySelectorAll('[data-testid="stock-prep-material-suggestion"]')).toHaveLength(2)
        const defers = [...comparison.querySelectorAll('[data-testid="stock-prep-refresh-defer-record"]')]
        expect(defers).toHaveLength(2)
        expect(defers[1].closest('tr')?.textContent).toContain('SYN-KEY-2')
        expect(q(defers[1].closest('tr')!, 'stock-prep-material-suggestion')?.textContent).toContain('第 2 行')
      }
      countActions()
      const toggle = control(comparison, recordToggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      await click(toggle)
      expect(control(comparison, recordToggle).getAttribute('aria-expanded')).toBe('true')
      expect(control(root, pageToggle).getAttribute('aria-expanded')).toBe('true')
      expect(rows.length).toBe(7)
      expect(levelForValue(root, name.after)).toBe('warn')
      expect(comparison.querySelectorAll(fieldSelector + '[data-level="warn"]')).toHaveLength(4)
      countActions()
      expect(q(comparison, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(q(rows[1], 'stock-prep-quantity-trial-manual')?.textContent).toContain('请人工核对')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('blocks a partially expanded plan, discards a prior acknowledgement after folding and posts only the original plan', async () => {
      const state = fieldPlan([material(1), material(2), material(3, {
        totalQuantity: richFields.totalQuantity, componentSpec: richFields.componentSpec,
      })])
      const root = await mountView(state)
      const records = () => [...table(root).querySelectorAll<HTMLButtonElement>(`[data-testid="${recordToggle}"]`)]
      const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
      const ack = root.querySelector<HTMLInputElement>(ackSelector)!
      await typeInto(root, 'stock-prep-refresh-change-plan-typed-project-no', PROJECT)
      expect(ack.disabled).toBe(true)
      expect(confirm.disabled).toBe(true)
      expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('folded')
      await click(records()[1])
      expect(records().map(button => button.getAttribute('aria-expanded'))).toEqual(['false', 'true'])
      expect(ack.disabled).toBe(true)
      expect(control(root, pageToggle).getAttribute('aria-expanded')).toBe('false')
      await click(confirm)
      await click(control(root, pageToggle))
      expect(records().every(button => button.getAttribute('aria-expanded') === 'true')).toBe(true)
      expect(ack.disabled).toBe(false)
      await tick(root, ackSelector)
      expect(confirm.disabled).toBe(false)
      await click(control(root, pageToggle))
      expect(ack.checked).toBe(false)
      expect(ack.disabled).toBe(true)
      expect(confirm.disabled).toBe(true)
      expect(table(root).querySelectorAll('[data-testid="stock-prep-quantity-trial-manual"]')).toHaveLength(2)
      expect(table(root).querySelectorAll('[data-testid="stock-prep-quantity-trial-toggle"]')).toHaveLength(1)
      await click(control(root, 'stock-prep-quantity-trial-toggle'))
      expect(q(root, 'stock-prep-quantity-trial')?.textContent).toContain('SYN-KEY-3')
      await tick(root, '[aria-label="本次为独立追加"]')
      await tick(root, '[aria-label="已核实试算条件"]')
      expect(q(root, 'quantity-trial-result')?.textContent).toContain('7')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      await click(control(root, pageToggle))
      expect(ack.checked).toBe(false)
      expect(confirm.disabled).toBe(true)
      await tick(root, ackSelector)
      await click(confirm)
      expect(posts(state, '/change-plans/confirm').map(request => request.body)).toEqual([{
        tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdIds: ['hold_syn_c1', 'hold_syn_c2', 'hold_syn_c3'],
        holdSetFingerprint: HOLD_SET, planFingerprint: PLAN_FP, sourceContentDigest: SOURCE_DIGEST, readReceipt: RECEIPT_ID,
      }])
    })

    it('shows all fields on both pages of a paginated proposal, including after all pages have been read', async () => {
      const state = fieldPlan([material(1), material(2)], 1)
      const root = await mountView(state)
      for (const index of [1, 2]) {
        if (index === 2) await click(control(root, 'stock-prep-refresh-change-plan-next'))
        expect(table(root).textContent).toContain(`SYN-KEY-${index}`)
        expect(table(root).tBodies[0].rows.length).toBe(6)
        expect(levelForValue(root, name.after)).toBe('warn')
        expect(levelForValue(root, revision.after)).toBe('warn')
        expect(q(root, recordToggle)).toBeNull()
      }
    })

    it('keeps unknown, operator-owned and unverified rows fully visible for manual review', async () => {
      const state = fieldPlan([
        material(1, { ...richFields, ext_synthetic: { before: 'SYN-EXT-A', after: 'SYN-EXT-B' } }),
        material(2, { ...richFields, blankType: { before: 'SYN-BLANK-A', after: 'SYN-BLANK-B' } }),
        material(3, richFields, { dispositionCheck: null }),
      ])
      const root = await mountView(state)
      expect(q(root, recordToggle)).toBeNull()
      expect(table(root).tBodies[0].rows.length).toBe(20)
      expect(table(root).querySelectorAll(fieldSelector + '[data-level="manual"]')).toHaveLength(20)
      expect(levelForValue(root, 'SYN-EXT-B')).toBe('manual')
      expect(levelForValue(root, 'SYN-BLANK-B')).toBe('manual')
      expect(q(root, 'stock-prep-quantity-trial-manual')).toBeNull()
      expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('reveals names and revisions when the applied preset requires confirmation and folds them when it only logs them', async () => {
      const state = fieldPlan()
      const root = await mountView(state)
      expect(q(root, recordToggle)?.getAttribute('aria-expanded')).toBe('false')
      await press(root, '更多')
      await press(root, '非标设备')
      await press(root, '应用到本项目预览')
      expect(q(root, recordToggle)).toBeNull()
      expect(levelForValue(root, name.after)).toBe('must')
      expect(levelForValue(root, revision.after)).toBe('must')
      await press(root, '更多')
      await press(root, '售后备件')
      await press(root, '应用到本项目预览')
      expect(table(root).textContent).not.toContain(name.after)
      await click(control(root, pageToggle))
      expect(levelForValue(root, name.after)).toBe('log')
      expect(levelForValue(root, revision.after)).toBe('log')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('shows a complete 12-material comparison together and keeps filtered review read-only', async () => {
      const records = Array.from({ length: 12 }, (_, index) => material(index + 1, index < 4 ? {
        totalQuantity: { before: index + 2, after: index + 5 },
        ...(index === 0 ? { componentName: name, sourceVersion: revision } : {}),
      } : index < 8 ? { componentSpec: richFields.componentSpec } : { sourceVersion: revision }))
      const state = fieldPlan(records)
      state.rulesResponse = () => orderRules({ rules: {
        active: { preset: 'spare', name: '售后备件', overrides: { spec_changed: 'warn' } }, saved: [],
      } })
      const root = await mountView(state)
      const comparison = table(root)
      const guidance = () => q(root, 'stock-prep-material-batch-review')
      const visibleKeys = () => [...comparison.querySelectorAll('tbody .record-title > strong')].map(cell => cell.textContent)
      expect(guidance()?.textContent?.trim()).toBe('本页 12 条物料可在下表一起核对，无需逐条打开。')
      expect(visibleKeys()).toEqual(records.map(record => record.key))
      expect(comparison.tBodies[0].rows[0].querySelector('[data-label="原来"]')?.textContent).toContain('2')
      expect(comparison.tBodies[0].rows[0].querySelector('[data-label="改为"]')?.textContent).toContain('5')
      expect(holdReads(state)).toHaveLength(1)
      expect(planReads(state)).toHaveLength(1)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      expect(comparison.textContent).not.toContain(name.after)
      expect(root.querySelectorAll('[data-testid="stock-prep-fields-toggle"]')).toHaveLength(1)
      await click(control(root, pageToggle))
      expect(comparison.textContent).toContain(name.after)

      for (const [level, start] of Object.entries({ must: 0, warn: 4, log: 8 })) {
        const filter = control(root, `stock-prep-material-filter-${level}`)
        expect(filter.textContent).toContain('4')
        await click(filter)
        expect(guidance()).toBeNull()
        expect(visibleKeys()).toEqual(records.slice(start, start + 4).map(record => record.key))
        expect(q(root, 'stock-prep-material-filter-summary')?.textContent).toContain('本页显示 4 / 12 条记录')
        expect(root.querySelector<HTMLInputElement>(ackSelector)?.disabled).toBe(true)
        expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      }
      await click(control(root, 'stock-prep-material-filter-clear'))
      expect(guidance()).not.toBeNull()
      expect(visibleKeys()).toEqual(records.map(record => record.key))
      expect(holdReads(state)).toHaveLength(1)
      expect(planReads(state)).toHaveLength(1)

      const firstRow = comparison.tBodies[0].rows[0]
      const defer = control(firstRow, 'stock-prep-refresh-defer-record')
      expect(defer.disabled).toBe(false)
      await click(defer)
      expect(posts(state, '/keep')).toHaveLength(1)
      expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
      expect(q(root, 'stock-prep-refresh-deferred-plan-note')?.textContent).toContain('1 项已暂缓')
      expect(visibleKeys()).toHaveLength(12)
      expect(control(firstRow, 'stock-prep-refresh-defer-record').disabled).toBe(true)
    })

    it('reveals every field of a matching material while a level filter keeps whole-plan confirmation disabled', async () => {
      const state = fieldPlan([material(1, { sourceVersion: revision }), material(2)])
      const root = await mountView(state)
      await click(control(root, 'stock-prep-material-filter-must'))
      const comparison = table(root)
      expect(comparison.tBodies[0].rows.length).toBe(6)
      expect(comparison.textContent).not.toContain('SYN-KEY-1')
      expect(levelForValue(root, name.after)).toBe('warn')
      expect(levelForValue(root, revision.after)).toBe('warn')
      expect(q(comparison, 'stock-prep-material-suggestion')?.textContent).toContain('第 2 行')
      expect(root.querySelector<HTMLInputElement>(ackSelector)?.disabled).toBe(true)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      await click(control(root, 'stock-prep-material-filter-return'))
      expect(control(root, pageToggle).getAttribute('aria-expanded')).toBe('true')
      expect(comparison.tBodies[0].rows.length).toBe(7)
      expect(root.querySelector<HTMLInputElement>(ackSelector)?.disabled).toBe(false)
      expect(root.querySelector<HTMLInputElement>(ackSelector)?.checked).toBe(false)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })
  })

  describe('whole material record filters', () => {
    const filterId = (level: string) => 'stock-prep-material-filter-' + level
    const summaryId = filterId('summary')
    const ackSelector = '[data-testid="stock-prep-refresh-change-plan-ack"] input'

    function mixedPlan(recordPageSize = 20) {
      const revision = { before: 'SYN-REV-OLD', after: 'SYN-REV-NEW' }
      function material(index: number, fields: Record<string, unknown>, humanColumnsPresent: Record<string, boolean> = { stockPreparationStatus: false }) {
        return planRecord(index, { present: true, inContinuation: null, humanColumnsPresent, fields })
      }
      const records = [
        material(1, { sourceVersion: revision }),
        material(2, { totalQuantity: { before: 4, after: 9 }, componentSpec: { before: 'SYN-SPEC-OLD', after: 'SYN-SPEC-NEW' } }),
        material(3, { sourceVersion: revision, extension_syn: { before: SENTINEL, after: SENTINEL + '-NEW' } }),
        material(4, { sourceVersion: revision }),
        material(5, { sourceVersion: revision }, { stockPreparationStatus: false, notes: true }),
        material(6, {}),
      ]
      const state = serverState({ proposalRecords: records, recordPageSize })
      state.proposal!.recordCount = records.length
      return state
    }

    function table(root: HTMLElement) {
      const el = q(root, 'stock-prep-refresh-change-plan-records')
      expect(el).toBeInstanceOf(HTMLTableElement)
      return el as HTMLTableElement
    }

    function visibleKeys(root: HTMLElement) {
      return [...table(root).querySelectorAll('tbody tr > td:first-child > strong')].map(cell => cell.textContent)
    }

    it('counts materials once, keeps every matching field in order and retains a visible empty-field record', async () => {
      const state = mixedPlan()
      const root = await mountView(state)
      const requests = state.requests.length
      const keys = state.proposalRecords.map(record => record.key)
      expect(visibleKeys(root)).toEqual(keys)
      for (const [level, count] of Object.entries({ all: 6, must: 4, warn: 2 })) {
        expect(control(root, filterId(level)).textContent).toContain(String(count))
      }
      expect(q(root, filterId('log'))).toBeNull()
      expect(q(root, filterId('auto'))).toBeNull()
      expect(q(root, summaryId)).toBeNull()

      await click(control(root, filterId('must')))
      expect(visibleKeys(root)).toEqual([keys[1], keys[2], keys[4], keys[5]])
      const rows = [...table(root).tBodies[0].rows]
      expect(rows).toHaveLength(6)
      expect(q(rows[0], 'stock-prep-material-suggestion')?.getAttribute('rowspan')).toBe('2')
      expect(q(rows[1], 'stock-prep-material-suggestion')).toBeNull()
      expect(rows[0].textContent).toContain('总量差 +5')
      expect(rows[1].textContent).toContain('SYN-SPEC-NEW')
      expect(rows[3].textContent).toContain(SENTINEL)
      expect(rows[5].textContent).toMatch(/人工核对|必须确认/)
      expect(rows[5].textContent).toContain('字段明细缺失')
      expect(rows[5].textContent).not.toMatch(/SYN-REV|SYN-SPEC|SYN-CELL|undefined|\[object Object\]/)

      await click(control(root, filterId('warn')))
      expect(visibleKeys(root)).toEqual([keys[0], keys[3]])
      expect(table(root).textContent).not.toContain(SENTINEL)
      const summary = control(root, summaryId)
      expect(summary.textContent).toContain('4')
      expect(summary.textContent).not.toMatch(/SYN-/)
      await click(control(root, filterId('clear')))
      expect(visibleKeys(root)).toEqual(keys)
      expect(q(root, summaryId)).toBeNull()
      expect(state.requests).toHaveLength(requests)
    })

    it('opens the original numbered material’s quantity trial and closes it when the filter changes', async () => {
      const state = mixedPlan()
      const root = await mountView(state)
      const requests = state.requests.length
      await click(control(root, filterId('must')))
      expect(q(table(root), 'stock-prep-material-suggestion')?.textContent).toContain('第 2 行')
      await click(control(root, 'stock-prep-quantity-trial-toggle'))
      const trial = control(root, 'stock-prep-quantity-trial')
      expect(trial.textContent).toContain('SYN-KEY-2')
      expect(trial.querySelector<HTMLInputElement>('[aria-label="记录 1 型号"]')?.value).toBe('SYN-SPEC-OLD')
      expect(trial.querySelector<HTMLInputElement>('[aria-label="本次型号"]')?.value).toBe('SYN-SPEC-NEW')
      await click(control(root, filterId('all')))
      expect(q(root, 'stock-prep-quantity-trial')).toBeNull()
      expect(state.requests).toHaveLength(requests)
    })

    it('keeps unknown fields and incomplete human-entry evidence in must even under a lighter template', async () => {
      const state = mixedPlan()
      state.proposalRecords[0].humanColumnsPresent = { notes: false }
      state.proposalRecords[3].humanColumnsPresent = {}
      state.proposalRecords.push(planRecord(7, { humanColumnsPresent: { stockPreparationStatus: false },
        fields: { sourceVersion: { before: 'SYN-A', after: 'SYN-B' } },
      }))
      state.proposal!.recordCount = state.proposalRecords.length
      const root = await mountView(state)
      const requests = state.requests.length
      await press(root, '更多')
      await press(root, '售后备件')
      await press(root, '应用到本项目预览')
      await click(control(root, filterId('must')))
      expect(visibleKeys(root)).toEqual(state.proposalRecords.slice(0, 6).map(record => record.key))
      for (const suggestion of table(root).querySelectorAll('[data-testid="stock-prep-material-suggestion"]')) {
        expect(suggestion.textContent).toContain('必须确认')
      }
      await click(control(root, filterId('log')))
      expect(visibleKeys(root)).toEqual(['SYN-KEY-7'])
      await click(control(root, filterId('return')))
      expect(visibleKeys(root)).toHaveLength(7)
      expect(document.activeElement).toBe(table(root).parentElement)
      expect(state.requests).toHaveLength(requests)
    })

    it('keeps every material in must when the proposed decision includes a continuation candidate', async () => {
      const state = mixedPlan()
      const candidate = candidateHold()
      state.holds.push(candidate)
      state.proposal!.holdIds = ['hold_syn_c1', candidate.id]
      state.proposal!.candidates = [{ holdId: candidate.id, candidateId: candidate.pairingFingerprint, history: 'history_unknown' }]
      const root = await mountView(state)
      expect(q(root, 'stock-prep-refresh-change-plan-candidate')).not.toBeNull()
      expect(visibleKeys(root)).toEqual(state.proposalRecords.map(record => record.key))
      const suggestions = [...table(root).querySelectorAll('[data-testid="stock-prep-material-suggestion"]')]
      expect(suggestions).toHaveLength(state.proposalRecords.length)
      for (const suggestion of suggestions) expect(suggestion.textContent).toContain('必须确认')
      expect(q(root, filterId('warn'))).toBeNull()
      expect(state.holds.map(hold => hold.status)).toEqual(['open', 'open'])
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('requires a fresh whole-plan acknowledgement and submits the original proposal after clearing a filter', async () => {
      const state = mixedPlan()
      const root = await mountView(state)
      await readyConfirm(root)
      const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
      const ack = root.querySelector<HTMLInputElement>(ackSelector)!
      expect(confirm.disabled).toBe(false)
      const requests = state.requests.length
      await click(control(root, filterId('warn')))
      expect(ack.disabled).toBe(true)
      expect(ack.checked).toBe(false)
      expect(confirm.disabled).toBe(true)
      await click(confirm)
      expect(state.requests).toHaveLength(requests)
      expect(state.holds.map(hold => hold.status)).toEqual(['open'])
      await click(control(root, filterId('clear')))
      expect(ack.disabled).toBe(false)
      expect(ack.checked).toBe(false)
      expect(confirm.disabled).toBe(true)
      await tick(root, ackSelector)
      expect(confirm.disabled).toBe(false)
      await click(confirm)
      expect(posts(state, '/change-plans/confirm').map(request => request.body)).toEqual([{
        tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, holdIds: ['hold_syn_c1'],
        holdSetFingerprint: HOLD_SET, planFingerprint: PLAN_FP, sourceContentDigest: SOURCE_DIGEST, readReceipt: RECEIPT_ID,
      }])
    })

    it.each([false, true])('cannot carry an acknowledgement across a slow read with new manual entries (filtered=%s)', async filtered => {
      const state = mixedPlan()
      const root = await mountView(state)
      const ack = root.querySelector<HTMLInputElement>(ackSelector)!
      await readyConfirm(root)
      if (filtered) await click(control(root, filterId('warn')))
      const route = router(state)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      h.apiFetch.mockImplementationOnce(async (path: string) => { await gate; return route(path) })
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(ack.disabled).toBe(true)
      if (filtered) expect(control(root, filterId('clear')).disabled).toBe(true)
      // The plan fingerprint is unchanged. Human columns are read independently.
      state.proposalRecords[0].humanColumnsPresent = { stockPreparationStatus: true }
      release()
      await flush()
      expect(q(root, summaryId)).toBeNull()
      expect(ack.disabled).toBe(false)
      expect(ack.checked).toBe(false)
      expect(q(table(root), 'stock-prep-material-reason')?.textContent).toContain('已有人工填写')
      const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
      expect(confirm.disabled).toBe(true)
      await click(confirm)
      expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
    })

    it('never seeds a quantity trial for an unbound row or for a plan with unverified origin', async () => {
      const state = mixedPlan()
      state.proposalRecords[1].key = ''
      const root = await mountView(state)
      expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(table(root).textContent).toContain('原记录未核实')
      state.proposalRecords[1].key = 'SYN-RESTORED'
      state.proposal!.sourceContentDigest = null
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(q(root, filterId('warn'))).toBeNull()
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    })

    it.each(['records', 'candidates'])('rejects a malformed %s list instead of showing a partial plan', async list => {
      const state = mixedPlan()
      if (list === 'records') state.proposalRecords.push(null as unknown as Record<string, unknown>)
      else state.proposal!.candidates = [null]
      const root = await mountView(state)
      expect(q(root, 'stock-prep-refresh-change-plan-state')?.textContent).toContain('变更计划读不出来')
      expect(q(root, 'stock-prep-refresh-change-plan-records')).toBeNull()
      expect(q(root, 'stock-prep-refresh-change-plan-confirm')).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it.each(['unbound', 'archived', 'settings archived', 'settings unavailable', 'wrong sheet'])(
      'keeps verified older-server rows manual and hides the trial when the registration is %s', async mode => {
        const state = mixedPlan()
        if (mode === 'unbound') delete state.rulesBinding
        if (mode === 'archived') state.rulesBinding = { ...state.rulesBinding, status: 'archived' }
        if (mode === 'settings archived') state.rulesResponse = () => orderRules({ status: 'archived' })
        if (mode === 'settings unavailable') state.rulesResponse = () => json(503, { ok: false })
        if (mode === 'wrong sheet') state.rulesResponse = () => orderRules({ sheetId: 'replacement' })
        const root = await mountView(state)
        expect(table(root).textContent).toContain('总量差 +5')
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
        expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
        if (mode === 'archived') {
          expect(root.textContent).toContain('项目表已归档')
          expect(state.requests.some(request => request.url.includes('material-change-rules'))).toBe(false)
        }
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      },
    )

    it('stops a running trial when a history read reports archival at the same rule version', async () => {
      const state = mixedPlan()
      const root = await mountView(state)
      await click(control(root, 'stock-prep-quantity-trial-toggle'))
      expect(q(root, 'stock-prep-quantity-trial')).not.toBeNull()
      state.rulesResponse = () => orderRules({
        status: 'archived', history: [{ version: 2, active: { preset: 'std', name: 'SYN-STALE-HISTORY', overrides: {} } }],
      })
      await press(root, '更多')
      await press(root, '查看历史方案')
      expect(root.textContent).not.toContain('SYN-STALE-HISTORY')
      expect(q(root, 'stock-prep-quantity-trial')).toBeNull()
      expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('closes an open trial when the registered sheet becomes archived', async () => {
      const state = mixedPlan()
      const root = await mountView(state)
      await click(control(root, 'stock-prep-quantity-trial-toggle'))
      expect(q(root, 'stock-prep-quantity-trial')).not.toBeNull()
      state.rulesBinding = { ...state.rulesBinding, status: 'archived' }
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-quantity-trial')).toBeNull()
      expect(q(root, 'stock-prep-quantity-trial-toggle')).toBeNull()
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
    })

    it('requires every proposal page even after the hold receipt is complete and never counts a page twice', async () => {
      const state = mixedPlan(2)
      const root = await mountView(state)
      const ack = root.querySelector<HTMLInputElement>(ackSelector)!
      const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
      const progress = () => q(root, 'stock-prep-refresh-change-plan-pages')?.textContent
      expect(ack.disabled).toBe(true)
      expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.dataset.gap).toBe('plan_unread')
      await readyConfirm(root) // Synthetic events bypass disabled inputs. The body itself must be unavailable.
      await click(confirm)
      expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
      await click(control(root, 'stock-prep-refresh-change-plan-next'))
      await click(control(root, 'stock-prep-refresh-change-plan-prev'))
      expect(progress()).toContain('2 / 3')
      expect(ack.disabled).toBe(true)
      await click(control(root, 'stock-prep-refresh-change-plan-unread'))
      expect(progress()).toContain('3 / 3')
      expect(ack.disabled).toBe(false)
      expect(ack.checked).toBe(false)
      await readyConfirm(root)
      await click(confirm)
      expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
    })

    it.each(['plan', 'source', 'registration', 'size', 'candidate'])(
      'discards read pages, candidate decisions and typed number on a change of %s', async change => {
        const state = mixedPlan(3)
        const candidate = { holdId: 'hold_syn_c1', candidateId: '5'.repeat(64), history: 'history_unknown' }
        state.proposal!.candidates = [candidate]
        const root = await mountView(state)
        const history = '[data-testid="stock-prep-refresh-change-plan-candidate-history-ack"] input'
        const noteId = 'stock-prep-refresh-change-plan-candidate-note'
        const typedId = 'stock-prep-refresh-change-plan-typed-project-no'
        await tick(root, history)
        await typeInto(root, noteId, 'SYN-PRIOR-BASIS')
        await click(control(root, 'stock-prep-refresh-change-plan-next'))
        await readyConfirm(root)
        const confirm = control(root, 'stock-prep-refresh-change-plan-confirm')
        expect(confirm.disabled).toBe(false)
        if (change === 'plan') state.proposal!.planFingerprint = '8'.repeat(64)
        if (change === 'source') state.proposal!.sourceContentDigest = '9'.repeat(64)
        if (change === 'registration') state.rulesBinding = { ...state.rulesBinding, version: 4 }
        if (change === 'size') state.recordPageSize = 2
        if (change === 'candidate') candidate.candidateId = 'a'.repeat(64)
        await click(control(root, 'stock-prep-refresh-change-plan'))
        expect(q(root, 'stock-prep-refresh-change-plan-pages')?.textContent).toContain('1 / ')
        expect(root.querySelector<HTMLInputElement>(history)?.checked).toBe(false)
        for (const id of [typedId, noteId]) expect((q(root, id) as HTMLInputElement).value).toBe('')
        expect(confirm.disabled).toBe(true)
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      },
    )

    it.each(['short', 'repeated'])('refuses %s slices even if the header describes a full plan', async mode => {
      const state = mixedPlan(3)
      if (mode === 'short') state.proposalRecords.pop()
      else state.proposalRecords[5].recordId = state.proposalRecords[0].recordId
      const root = await mountView(state)
      await click(control(root, 'stock-prep-refresh-change-plan-next'))
      await readyConfirm(root)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('retains the filter while choosing a template and shows the full reclassified page when applied locally', async () => {
      const state = mixedPlan()
      const root = await mountView(state)
      const requests = state.requests.length
      await click(control(root, filterId('warn')))
      await press(root, '更多')
      await press(root, '售后备件')
      expect(visibleKeys(root)).toEqual(['SYN-KEY-1', 'SYN-KEY-4'])
      expect(q(root, filterId('log'))).toBeNull()
      await press(root, '应用到本项目预览')
      expect(visibleKeys(root)).toEqual(state.proposalRecords.map(record => record.key))
      expect(q(root, summaryId)).toBeNull()
      await click(control(root, filterId('log')))
      expect(visibleKeys(root)).toEqual(['SYN-KEY-1', 'SYN-KEY-4'])
      expect(q(table(root), 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
      expect(state.holds.map(hold => hold.status)).toEqual(['open'])
      expect(state.requests).toHaveLength(requests)
    })

    it('starts the next, previous and reread pages with all materials visible', async () => {
      const state = mixedPlan(3)
      const root = await mountView(state)
      await click(control(root, filterId('warn')))
      expect(visibleKeys(root)).toEqual(['SYN-KEY-1'])
      await click(control(root, 'stock-prep-refresh-change-plan-next'))
      expect(visibleKeys(root)).toEqual(['SYN-KEY-4', 'SYN-KEY-5', 'SYN-KEY-6'])
      await click(control(root, filterId('must')))
      await click(control(root, 'stock-prep-refresh-change-plan-prev'))
      expect(visibleKeys(root)).toEqual(['SYN-KEY-1', 'SYN-KEY-2', 'SYN-KEY-3'])
      await click(control(root, filterId('must')))
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(visibleKeys(root)).toEqual(['SYN-KEY-1', 'SYN-KEY-2', 'SYN-KEY-3'])
      expect(q(root, summaryId)).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('restores the full plan on deferral, newly read deferred holds or loss of registration', async () => {
      const state = mixedPlan()
      state.holds.push(contentHold({ id: 'hold_syn_c2', fingerprint: '2'.repeat(64), previouslyKept: true }))
      state.holdsPageSize = 1
      state.proposal!.holdIds = ['hold_syn_c1', 'hold_syn_c2']
      const root = await mountView(state)
      await click(control(root, filterId('must')))
      await click(control(root, 'stock-prep-refresh-keep'))
      expect(visibleKeys(root)).toEqual(state.proposalRecords.map(record => record.key))
      expect(q(root, summaryId)).toBeNull()
      await click(control(root, filterId('warn')))
      await click(control(root, 'stock-prep-refresh-change-plan-more-holds'))
      expect(visibleKeys(root)).toEqual(state.proposalRecords.map(record => record.key))
      expect(q(root, summaryId)).toBeNull()
      await click(control(root, filterId('warn')))
      state.rulesBinding = undefined
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(visibleKeys(root)).toEqual(state.proposalRecords.map(record => record.key))
      expect(q(root, summaryId)).toBeNull()
      expect(q(root, filterId('warn'))).toBeNull()
      expect(posts(state, '/keep')).toHaveLength(1)
      expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
    })
  })

  it('saves only the selected configuration with registration and version, never PLM cells or a confirmation', async () => {
    const state = serverState({ rulesResponse: (method, body) => orderRules({
      may: { set: true }, ...(method === 'POST' ? { version: 4, written: true, rules: body?.rules } : {}),
    }) })
    const root = await mountView(state)
    await press(root, '更多')
    await press(root, '非标设备')
    await press(root, '应用到本项目预览')
    expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    await click(control(root, 'stock-prep-project-material-change-rules-set'))
    const changes = state.requests.filter(request => request.method === 'POST')
    expect(changes).toHaveLength(1)
    expect(changes[0].url).toContain('/target/material-change-rules?tenantId=tenant-syn')
    expect(changes[0].body).toEqual({
      expectedVersion: 3, expectedTargetId: 'target-syn',
      rules: { active: { preset: 'custom', name: '非标设备', overrides: {} }, saved: [] },
    })
    expect(root.textContent).toContain('订单方案 v4')
    expect(root.textContent).toContain('已保存到本订单')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
  })

  it('blocks a stale second write and asks for an explicit reload before discarding local work', async () => {
    let reads = 0
    const state = serverState({ rulesBinding: { ...serverState().rulesBinding, version: 1 }, rulesResponse: method => method === 'GET'
      ? orderRules({ may: { set: true }, version: ++reads })
      : json(409, { ok: false, error: { message: SENTINEL } }) })
    const root = await mountView(state)
    await press(root, '更多')
    await press(root, '非标设备')
    await press(root, '应用到本项目预览')
    await click(control(root, 'stock-prep-project-material-change-rules-set'))
    const panel = q(root, 'stock-prep-project-material-change-rules-status')!
    expect(panel.textContent).toContain('未覆盖其他人的修改')
    expect(panel.textContent).not.toContain(SENTINEL)
    expect(q(root, 'stock-prep-project-material-change-rules-set')).toBeNull()
    expect(reads).toBe(1)
    await pressDiscard(panel)
    expect(panel.textContent).toContain('订单方案 v2')
    expect(panel.textContent).not.toContain('非标设备')
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it.each([undefined, { projectNo: 'another' }, { sheetId: '' }, { targetId: null }, { version: -1 }, { status: 'missing' }])(
    'uses only manual review when the private page lacks a valid registration %j', async patch => {
      const state = serverState()
      state.rulesBinding = patch && { ...state.rulesBinding, ...patch }
      const root = await mountView(state)
      expect(root.textContent).toContain('无法核实本批明细对应的项目表')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(q(root, 'stock-prep-project-material-change-rules-status')).toBeNull()
      expect(state.requests.some(request => request.url.includes('material-change-rules'))).toBe(false)
    },
  )

  it.each([{ targetId: 'replacement' }, { sheetId: 'replacement' }, { version: 2 }, { status: 'archived' }])(
    'withholds the first preview if the plan and settings reads diverged %j', async changed => {
      const state = serverState({ rulesResponse: () => orderRules({ ...changed, may: { set: true } }) })
      const root = await mountView(state)
      expect(root.textContent).toContain('项目表或注册记录已变化')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(q(root, 'stock-prep-project-material-change-rules-set')).toBeNull()
      expect(root.textContent).not.toContain('replacement')
    },
  )

  it('never attaches a replacement registration to stale records after a conflict, even for the same sheet', async () => {
    let replacement = false
    const state = serverState({ rulesResponse: method => {
      if (method === 'POST') {
        replacement = true
        return json(409, { ok: false, error: { code: 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT' } })
      }
      return orderRules({ may: { set: true }, ...(replacement ? { targetId: 'new-registration', version: 0 } : {}) })
    } })
    const root = await mountView(state)
    await press(root, '更多')
    await press(root, '非标设备')
    await press(root, '应用到本项目预览')
    await click(control(root, 'stock-prep-project-material-change-rules-set'))
    await pressDiscard(root)
    expect(root.textContent).toContain('项目表或注册记录已变化')
    expect(q(root, 'stock-prep-project-material-change-rules-set')).toBeNull()
    expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
    state.rulesBinding = { ...state.rulesBinding, targetId: 'new-registration', version: 0 }
    state.proposalRecords[0].key = 'NEW-RECORD'
    await press(root, '重读待确认项与变更计划')
    expect(holdReads(state)).toHaveLength(2)
    expect(planReads(state)).toHaveLength(2)
    expect(root.textContent).toContain('NEW-RECORD')
    expect(root.textContent).not.toContain('SYN-KEY-1')
    expect(root.textContent).toContain('订单方案 v0')
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it.each(['stock-prep-refresh-change-plan', 'stock-prep-refresh-holds'])(
    'refreshes the current rules on %s and invalidates a stale unsaved trial without discarding it', async controlId => {
      let version = 3
      const state = serverState({ rulesResponse: () => orderRules({
        version, may: { set: true }, rules: { active: { preset: 'std', name: '同期方案 ' + version, overrides: {} }, saved: [] },
      }) })
      const root = await mountView(state)
      const reread = async () => {
        state.rulesBinding = { ...state.rulesBinding, version: ++version }
        await click(control(root, controlId))
      }
      expect(root.textContent).toContain('同期方案 3')
      await reread()
      expect(root.textContent).toContain('同期方案 4')
      expect(root.textContent).not.toContain('同期方案 3')
      await press(root, '更多')
      await press(root, '售后备件')
      await press(root, '应用到本项目预览')
      await click(control(root, controlId))
      expect(root.querySelector('.current-name')?.textContent).toBe('售后备件')
      expect(control(root, 'stock-prep-project-material-change-rules-set').disabled).toBe(false)
      await reread()
      expect(root.textContent).toContain('未覆盖其他人的修改')
      expect(root.querySelector('.current-name')?.textContent).toBe('售后备件')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(q(root, 'stock-prep-project-material-change-rules-set')).toBeNull()
      await pressDiscard(root)
      expect(root.textContent).toContain('同期方案 5')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    },
  )

  describe('draft-network', () => {
    const panelId = 'stock-prep-project-material-change-rules-status'
    const saveId = 'stock-prep-project-material-change-rules-set'
    const storedCopy = '合成版本核对副本'
    const pendingName = '合成未应用改名'
    const savedPlan = { name: storedCopy, preset: 'std', overrides: { version_changed: 'must' } }

    function draftState() {
      return serverState({
        proposalRecords: [planRecord(1, { key: 'SYN-PRIVATE-ROW', humanColumnsPresent: { stockPreparationStatus: false },
          fields: { sourceVersion: { before: 'old-revision', after: 'new-revision' } },
        })],
        rulesResponse: (method, body) => orderRules({
          may: { set: true }, ...(method === 'POST' ? { version: 4, written: true, rules: body?.rules } : {}),
        }),
      })
    }

    async function editCandidate(root: HTMLElement, name: string, level: string) {
      const panel = control(root, panelId)
      if (!panel.querySelector('.choices button[aria-pressed]')) await press(panel, '更多')
      if (!panel.querySelector('select')) await press(panel, '改名或自定义字段')
      const nameInput = panel.querySelector<HTMLInputElement>('input[type="text"]')!
      nameInput.value = name
      nameInput.dispatchEvent(new Event('input'))
      const label = [...panel.querySelectorAll('label')].find(item => item.querySelector('span')?.textContent === '版本变更')
      const version = label!.querySelector('select')!
      version.value = level
      version.dispatchEvent(new Event('change'))
      await flush(2)
    }

    async function applyCopy(root: HTMLElement) {
      await editCandidate(root, storedCopy, 'must')
      await press(root, '另存为可复用方案')
      await press(root, '应用到本项目预览')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('必须确认')
      expect(control(root, saveId).disabled).toBe(false)
    }

    it('retains unsaved rule edits across deferred browsing and returns to the same editor', async () => {
      const state = draftState()
      state.holdsPageSize = 1
      state.holds.push(contentHold({ id: 'hold_syn_late', previouslyKept: true }))
      const root = await mountView(state)
      await editCandidate(root, pendingName, 'must')
      const before = control(root, panelId).querySelector<HTMLInputElement>('input[type="text"]')!
      await click(control(root, 'stock-prep-refresh-only-deferred'))
      expect(q(root, 'stock-prep-refresh-filtered')).not.toBeNull()
      await click(control(root, 'stock-prep-refresh-show-all'))
      expect(control(root, panelId).querySelector('input[type="text"]')).toBe(before)
      expect(before.value).toBe(pendingName)
      expect(planReads(state)).toHaveLength(1)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    async function failedRead(root: HTMLElement, state: ServerState, kind: 'plan' | 'holds', status: number) {
      const answer = { status, body: { ok: false, error: { code: 'SYNTHETIC_READ_FAILURE' } } }
      const isPlan = kind === 'plan'
      if (isPlan) state.planAnswer = answer
      else state.holdsAnswer = answer
      await click(control(root, isPlan ? 'stock-prep-refresh-change-plan' : 'stock-prep-refresh-holds'))
      const lost = status === 401 || status === 403
      expect(q(root, isPlan && !lost ? 'stock-prep-refresh-change-plan-error' : 'stock-prep-refresh-error')).not.toBeNull()
      if (lost) {
        expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
        expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
        expect(root.textContent).not.toContain('SYNTHETIC_READ_FAILURE')
        expect(emitted.at(-1)).toEqual({ event: 'refresh-changed', args: [null] })
      }
      expect(q(root, 'stock-prep-refresh-change-plan-records')).toBeNull()
      expect(q(root, panelId)).toBeNull()
      expect(root.textContent).not.toContain('SYN-PRIVATE-ROW')
      expect(root.textContent).not.toContain(storedCopy)
      expect(root.textContent).not.toContain(pendingName)
      state.planAnswer = null
      delete state.holdsAnswer
    }

    function warnsBeforeUnload() {
      const leaving = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(leaving)
      return leaving.defaultPrevented
    }

    it.each(['same registration', 'different registration', 'no longer writable'])(
      'protects the draft on review-only pages and verifies the returning proposal with %s', async mode => {
        const state = draftState()
        const written = reviewState()
        state.written = written.written
        state.writtenRecords = written.writtenRecords
        state.pendingReviews = 1
        state.recordPageSize = 1
        const root = await mountView(state)
        await applyCopy(root)
        // The private route omits the registration if this cursor has no proposal rows.
        const binding = state.rulesBinding
        delete state.rulesBinding
        await click(control(root, 'stock-prep-refresh-change-review-next'))
        expect(q(root, panelId)).toBeNull()
        expect(root.textContent).not.toContain(storedCopy)
        expect(warnsBeforeUnload()).toBe(true)
        const targetId = mode === 'different registration' ? 'new-registration' : 'target-syn'
        state.rulesBinding = { ...binding, targetId }
        state.rulesResponse = () => orderRules({ targetId, may: { set: mode !== 'no longer writable' } })
        await click(control(root, 'stock-prep-refresh-change-review-prev'))
        const same = mode === 'same registration'
        expect(warnsBeforeUnload()).toBe(same)
        expect(control(root, panelId).textContent?.includes(storedCopy)).toBe(same)
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain(same ? '必须确认' : '提示变化')
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      },
    )

    it('drops the editable draft when the active project sheet is archived', async () => {
      const state = draftState()
      const root = await mountView(state)
      await applyCopy(root)
      state.rulesBinding = { ...state.rulesBinding, status: 'archived' }
      state.rulesResponse = () => orderRules({ status: 'archived', may: { set: false } })
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(warnsBeforeUnload()).toBe(false)
      expect(q(root, saveId)).toBeNull()
      expect(root.textContent).not.toContain(storedCopy)
      expect(root.textContent).not.toContain('未覆盖其他人的修改')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('protects typed edits and suspended copies until cancelled or explicitly saved, not preset selection', async () => {
      const state = draftState()
      const root = await mountView(state)
      expect(warnsBeforeUnload()).toBe(false)
      await press(control(root, panelId), '更多')
      await press(control(root, panelId), '非标设备')
      expect(warnsBeforeUnload()).toBe(false)
      await editCandidate(root, pendingName, 'log')
      expect(warnsBeforeUnload()).toBe(true)
      await press(control(root, panelId), '取消试算')
      expect(warnsBeforeUnload()).toBe(false)
      await applyCopy(root)
      expect(warnsBeforeUnload()).toBe(true)
      await failedRead(root, state, 'plan', 503)
      expect(warnsBeforeUnload()).toBe(true)
      await click(control(root, 'stock-prep-refresh-change-plan'))
      await click(control(root, saveId))
      expect(warnsBeforeUnload()).toBe(false)
      expect(posts(state, '/target/material-change-rules')).toHaveLength(1)
    })

    it('does not warn for read-only trials, even after applying a preset to the preview', async () => {
      const state = draftState()
      state.rulesResponse = () => orderRules()
      const root = await mountView(state)
      await press(control(root, panelId), '更多')
      await press(control(root, panelId), '非标设备')
      await press(control(root, panelId), '应用到本项目预览')
      expect(warnsBeforeUnload()).toBe(false)
      expect(q(root, saveId)).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('keeps edits on deferral, cancelled confirmation and refused confirmation, then discards only on success', async () => {
      const state = draftState()
      const root = await mountView(state)
      const confirmId = 'stock-prep-refresh-change-plan-confirm'
      await applyCopy(root)
      const consent = vi.spyOn(window, 'confirm').mockReturnValue(false)
      try {
        await click(control(root, 'stock-prep-refresh-keep'))
        expect(consent).not.toHaveBeenCalled()
        expect(warnsBeforeUnload()).toBe(true)
        await readyConfirm(root)
        await click(control(root, confirmId))
        expect(consent).toHaveBeenCalledWith(expect.stringContaining('不会保存方案'))
        expect(posts(state, '/change-plans/confirm')).toHaveLength(0)
        expect(control(root, panelId).textContent).toContain(storedCopy)
        consent.mockReturnValue(true)
        state.postAnswer = { status: 503, body: { ok: false, error: { code: 'SYNTHETIC_POST_FAILURE' } } }
        await click(control(root, confirmId))
        expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
        expect(control(root, 'stock-prep-refresh-change-plan-error').textContent).toContain('没有保存成功')
        expect(warnsBeforeUnload()).toBe(true)
        expect(control(root, panelId).textContent).toContain(storedCopy)
        await click(control(root, confirmId))
        const confirmations = posts(state, '/change-plans/confirm')
        expect(confirmations).toHaveLength(2)
        expect(JSON.stringify(confirmations)).not.toContain(storedCopy)
        expect(posts(state, '/target/material-change-rules')).toHaveLength(0)
        expect(warnsBeforeUnload()).toBe(false)
      } finally {
        consent.mockRestore()
      }
    })

    it('protects review decisions until cleared or submitted, ignoring the typed project number', async () => {
      const root = await mountView(reviewState())
      await typeInto(root, 'stock-prep-refresh-change-review-typed-project-no', PROJECT)
      expect(warnsBeforeUnload()).toBe(false)
      await typeInto(root, 'stock-prep-refresh-change-review-notes', pendingName)
      expect(warnsBeforeUnload()).toBe(true)
      await typeInto(root, 'stock-prep-refresh-change-review-notes', '')
      expect(warnsBeforeUnload()).toBe(false)
      await readyReview(root)
      expect(warnsBeforeUnload()).toBe(true)
      await click(control(root, 'stock-prep-refresh-change-review-complete'))
      expect(warnsBeforeUnload()).toBe(false)
    })

    it.each(['rules', 'review'])('protects %s edits on the rail and router and keeps them when declined', async kind => {
      const state = kind === 'rules' ? draftState() : reviewState()
      h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
      h.apiFetch.mockImplementation(router(state))
      const spa = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: '/stock-prep', component: StockPreparationWorkspace },
          { path: '/outside', component: { render: () => vh('div') } },
        ],
      })
      await spa.push('/stock-prep')
      await spa.isReady()
      h.route.matched = spa.currentRoute.value.matched
      app = createApp(RouterView)
      app.use(spa)
      const root = container!
      app.mount(root)
      await flush(14)
      const notesId = 'stock-prep-refresh-change-review-notes'
      if (kind === 'rules') await editCandidate(root, pendingName, 'log')
      else await typeInto(root, notesId, pendingName)
      const consent = vi.spyOn(window, 'confirm').mockReturnValue(false)
      try {
        await click(control(root, 'stock-prep-tab-refresh-queue'))
        expect(consent).not.toHaveBeenCalled()
        await click(control(root, 'stock-prep-tab-home'))
        expect(consent).toHaveBeenCalledTimes(1)
        expect(control(root, 'stock-prep-tab-refresh-queue').getAttribute('aria-selected')).toBe('true')
        await spa.push('/outside')
        expect(consent).toHaveBeenCalledTimes(2)
        expect(spa.currentRoute.value.path).toBe('/stock-prep')
        const input = kind === 'rules'
          ? control(root, panelId).querySelector<HTMLInputElement>('input[type="text"]')
          : root.querySelector<HTMLInputElement>(`[data-testid="${notesId}"]`)
        expect(input?.value).toBe(pendingName)
        consent.mockReturnValue(true)
        await click(control(root, 'stock-prep-tab-home'))
        expect(consent).toHaveBeenCalledTimes(3)
        expect(q(root, kind === 'rules' ? panelId : notesId)).toBeNull()
        expect(warnsBeforeUnload()).toBe(false)
        await spa.push('/outside')
        expect(spa.currentRoute.value.path).toBe('/outside')
        expect(consent).toHaveBeenCalledTimes(3)
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      } finally {
        consent.mockRestore()
      }
    })

    it.each(['workspaceId', 'tenantId'])('stops before a retry when storage %s changed without a new token', async key => {
      const state = draftState()
      const root = await mountView(state)
      await applyCopy(root)
      await failedRead(root, state, 'plan', 503)
      const requests = state.requests.length
      localStorage.setItem(key, 'another-synthetic-scope')
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-refresh-session-expired')).not.toBeNull()
      expect(q(root, panelId)).toBeNull()
      expect(state.requests).toHaveLength(requests)
      expect(warnsBeforeUnload()).toBe(false)
    })

    it.each(['plan', 'holds'] as const)('recovers the applied fields and reusable copy after a %s 503, writing only on explicit save', async kind => {
      const state = draftState()
      const root = await mountView(state)
      await applyCopy(root)
      await failedRead(root, state, kind, 503)
      expect(root.textContent).not.toContain('没有保存成功')
      expect(root.textContent).toContain('没能读到这个项目')
      state.proposalRecords[0].key = 'SYN-NEWLY-READ-ROW'
      await click(control(root, kind === 'plan' ? 'stock-prep-refresh-change-plan' : 'stock-prep-refresh-holds'))
      expect(q(root, 'stock-prep-refresh-change-plan-records')?.textContent).toContain('SYN-NEWLY-READ-ROW')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('必须确认')
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      const save = control(root, saveId)
      expect(save.disabled).toBe(false)
      await click(save)
      const writes = state.requests.filter(request => request.method !== 'GET')
      expect(writes).toHaveLength(1)
      expect(writes[0]).toMatchObject({
        method: 'POST', url: expect.stringContaining('/target/material-change-rules'),
        body: { expectedVersion: 3, expectedTargetId: 'target-syn', rules: { active: savedPlan, saved: [savedPlan] } },
      })
    })

    it('recovers a typed candidate after a plan 503 without applying it to the rows', async () => {
      const state = draftState()
      const root = await mountView(state)
      await editCandidate(root, pendingName, 'log')
      await failedRead(root, state, 'plan', 503)
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('提示变化')
      const panel = control(root, panelId)
      if (!panel.querySelector('.choices button[aria-pressed]')) await press(panel, '更多')
      if (!panel.querySelector('select')) await press(panel, '改名或自定义字段')
      expect(panel.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe(pendingName)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      await press(panel, '应用到本项目预览')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
      await click(control(root, saveId))
      expect(state.requests.filter(request => request.method !== 'GET').map(request => request.body)).toEqual([{
        expectedVersion: 3, expectedTargetId: 'target-syn',
        rules: { active: { name: pendingName, preset: 'std', overrides: { version_changed: 'log' } }, saved: [] },
      }])
    })


    it.each([503, 403, 404, 410])('recovers edits only after a temporary rules GET failure (%i)', async status => {
      const state = draftState()
      const root = await mountView(state)
      await applyCopy(root)
      await failedRead(root, state, 'plan', 503)
      const workingRules = state.rulesResponse
      state.rulesResponse = () => json(status, { ok: false, error: { code: 'SYNTHETIC_READ_FAILURE' } })
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(q(root, saveId)).toBeNull()
      expect(root.textContent).not.toContain(storedCopy)
      state.rulesResponse = workingRules
      await press(control(root, panelId), '重新读取')
      const recoverable = status === 503
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain(recoverable ? '必须确认' : '提示变化')
      if (recoverable) {
        expect(root.textContent).toContain(storedCopy)
        expect(control(root, saveId).disabled).toBe(false)
      } else {
        await press(control(root, panelId), '更多')
        expect(control(root, panelId).textContent).not.toContain(storedCopy)
        expect(control(root, saveId).disabled).toBe(true)
      }
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it.each(['token', 'workspaceId', 'tenantId'] as const)('ignores a late rules GET after a %s switch', async change => {
      localStorage.setItem('auth_token', 'synthetic-session-A')
      const state = draftState()
      const scope = reactive({ ...SCOPE })
      const root = await mountView(state, PROJECT, scope)
      await applyCopy(root)
      await failedRead(root, state, 'plan', 503)
      let finish: (() => void) | undefined
      state.rulesResponse = () => new Promise<Response>(resolve => {
        finish = () => resolve(orderRules({ may: { set: true } }))
      })
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(finish).toBeTypeOf('function')
      state.rulesResponse = () => orderRules({
        may: { set: false }, rules: { active: { name: '新范围只读方案', preset: 'std', overrides: { version_changed: 'log' } }, saved: [] },
      })
      if (change === 'token') {
        localStorage.setItem('auth_token', 'synthetic-session-B')
      } else {
        scope[change] = 'another-synthetic-scope'
        await flush()
        expect(q(root, panelId)?.textContent).toContain('新范围只读方案')
      }
      finish!()
      await flush()
      if (change === 'token') {
        expect(q(root, 'stock-prep-refresh-session-expired')).not.toBeNull()
        expect(q(root, 'stock-prep-material-suggestion')).toBeNull()
        expect(root.textContent).not.toContain('SYN-PRIVATE-ROW')
      } else {
        expect(q(root, panelId)?.textContent).toContain('新范围只读方案')
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
      }
      expect(root.textContent).not.toContain(storedCopy)
      expect(q(root, saveId)).toBeNull()
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it('rejects v3 after comparing a save conflict with v5 and retrying an interrupted plan read', async () => {
      const state = draftState()
      const root = await mountView(state)
      await applyCopy(root)
      let version = 5
      state.rulesResponse = method => method === 'POST'
        ? json(409, { ok: false, error: { code: 'SYNTHETIC_RULES_CONFLICT' } })
        : orderRules({ version, may: { set: true } })
      await click(control(root, saveId))
      await press(control(root, panelId), '对照本单最新方案')
      expect(q(root, panelId)?.textContent).toContain('本单最新方案 v5')
      await failedRead(root, state, 'plan', 503)
      version = 3
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(q(root, panelId)?.textContent).toContain('项目表或注册记录已变化')
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(q(root, saveId)).toBeNull()
      expect(state.requests.filter(request => request.method !== 'GET')).toHaveLength(1)
    })

    it('compares an interrupted draft against a newer version and discards it before editing the new plan', async () => {
      const state = draftState()
      const root = await mountView(state)
      await applyCopy(root)
      await editCandidate(root, pendingName, 'must')
      await failedRead(root, state, 'plan', 503)
      state.rulesBinding = { ...state.rulesBinding, version: 4 }
      state.rulesResponse = () => orderRules({
        version: 4, may: { set: true },
        rules: { active: { name: '新版只记录', preset: 'std', overrides: { version_changed: 'log' } }, saved: [] },
      })
      await click(control(root, 'stock-prep-refresh-change-plan'))
      const panel = control(root, panelId)
      expect(panel.textContent).toContain(storedCopy)
      expect(panel.textContent).toContain(pendingName)
      expect(panel.textContent).toContain('本单最新方案 v4')
      const row = [...panel.querySelectorAll('tbody tr')].find(item => item.textContent?.includes('版本变更'))
      expect([...row!.querySelectorAll('td')].map(cell => cell.textContent)).toEqual(['必须确认', '仅记录'])
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
      expect(q(root, saveId)).toBeNull()
      expect(panel.textContent).not.toContain('应用到本项目预览')
      await pressDiscard(panel)
      await press(panel, '更多')
      expect(panel.textContent).toContain('新版只记录')
      expect(panel.textContent).not.toContain(storedCopy)
      expect(panel.textContent).not.toContain(pendingName)
      expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('仅记录')
      expect(control(root, saveId).disabled).toBe(true)
      expect(state.requests.every(request => request.method === 'GET')).toBe(true)
    })

    it.each(['replacement registration', 'read-only permission', 'new version', '401', '403'])(
      'keeps a recovered draft from taking effect after %s', async change => {
        const state = draftState()
        const root = await mountView(state)
        await applyCopy(root)
        await failedRead(root, state, 'plan', 503)
        const denied = change === '401' || change === '403'
        if (denied) await failedRead(root, state, 'plan', Number(change))
        const targetId = change === 'replacement registration' ? 'replacement-same-sheet' : 'target-syn'
        const version = change === 'new version' ? 4 : 3
        state.rulesBinding = { ...state.rulesBinding, targetId, version }
        state.rulesResponse = () => orderRules({ targetId, version, may: { set: change !== 'read-only permission' } })
        await click(control(root, denied ? 'stock-prep-refresh-holds' : 'stock-prep-refresh-change-plan'))
        if (denied) expect(holdReads(state).at(-1)?.url).not.toContain('receipt=')
        expect(q(root, 'stock-prep-refresh-change-plan-records')?.textContent).toContain('SYN-PRIVATE-ROW')
        const suggestion = q(root, 'stock-prep-material-suggestion')?.textContent
        expect(suggestion).toMatch(/提示变化|人工核对/)
        const save = q(root, saveId) as HTMLButtonElement | null
        expect(save === null || save.disabled).toBe(true)
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      },
    )

    describe('draft recovery boundaries', () => {
      it('drops a successful history response after a same-tab account switch', async () => {
        localStorage.setItem('auth_token', 'synthetic-session-A')
        const state = draftState()
        const root = await mountView(state)
        await editCandidate(root, pendingName, 'log')
        let finish!: () => void
        state.rulesResponse = () => new Promise<Response>(resolve => {
          finish = () => resolve(orderRules({
            history: [{ version: 2, active: { preset: 'std', name: 'SYN-OLD-HISTORY', overrides: {} } }],
          }))
        })
        await press(root, '查看历史方案')
        expect(state.requests.at(-1)?.url).toContain('history=previous')
        // Same-tab storage writes do not dispatch a storage event to this window.
        localStorage.setItem('auth_token', 'synthetic-session-B')
        finish()
        await flush()
        expect(q(root, 'stock-prep-refresh-session-expired')).not.toBeNull()
        expect(root.textContent).not.toContain('SYN-OLD-HISTORY')
        expect(root.textContent).not.toContain('SYN-PRIVATE-ROW')
        expect(q(root, panelId)).toBeNull()
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      })

      it('drops the unsaved rule copy when confirmation refuses a replaced registration', async () => {
        const state = draftState()
        const root = await mountView(state)
        await applyCopy(root)
        await readyConfirm(root)
        state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_REFRESH_DECISION_STALE' } } }
        const consent = vi.spyOn(window, 'confirm').mockReturnValue(true)
        try {
          await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
          expect(consent).toHaveBeenCalledOnce()
        } finally {
          consent.mockRestore()
        }
        expect(q(root, panelId)).toBeNull()
        expect(root.textContent).not.toContain('SYN-PRIVATE-ROW')

        await click(control(root, 'stock-prep-refresh-holds'))
        await press(control(root, panelId), '更多')
        expect(root.textContent).not.toContain(storedCopy)
        expect(control(root, saveId).disabled).toBe(true)
        expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
      })

      it('does not recapture discarded edits when the first holds read after confirmation fails', async () => {
        const state = draftState()
        const root = await mountView(state)
        await applyCopy(root)
        await readyConfirm(root)
        state.holdsAnswer = { status: 503, body: { ok: false, error: { code: 'SYNTHETIC_READ_FAILURE' } } }
        const consent = vi.spyOn(window, 'confirm').mockReturnValue(true)
        try {
          await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
          expect(consent).toHaveBeenCalledTimes(1)
        } finally {
          consent.mockRestore()
        }
        expect(state.status).toBe('confirmed_pending_execution')
        expect(q(root, 'stock-prep-refresh-error')).not.toBeNull()
        expect(state.requests.filter(request => request.method !== 'GET')).toHaveLength(1)
        // Another batch may be available by the next successful read of the same order.
        const next = draftState()
        next.holds[0].id = 'hold_syn_next'
        next.proposal!.holdIds = ['hold_syn_next']
        next.proposalRecords[0].key = 'SYN-NEXT-BATCH'
        h.apiFetch.mockImplementation(router(next))
        await click(control(root, 'stock-prep-refresh-holds'))
        expect(q(root, 'stock-prep-refresh-change-plan-records')?.textContent).toContain('SYN-NEXT-BATCH')
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('提示变化')
        await press(control(root, panelId), '更多')
        expect(root.textContent).not.toContain(storedCopy)
        expect(control(root, saveId).disabled).toBe(true)
        expect(next.requests.every(request => request.method === 'GET')).toBe(true)
      })

      it('preserves edits when a replaced hold returns a business 404 and the order is unchanged', async () => {
        const state = draftState()
        const root = await mountView(state)
        await applyCopy(root)
        state.holds[0].id = 'hold_syn_replaced'
        state.proposal!.holdIds = ['hold_syn_replaced']
        h.apiFetch.mockResolvedValueOnce(json(404, { ok: false, error: { code: 'STOCK_PREP_REFRESH_HOLD_NOT_FOUND' } }))
        await click(control(root, 'stock-prep-refresh-keep'))
        expect(q(root, 'stock-prep-refresh-error')?.textContent).toContain('STOCK_PREP_REFRESH_HOLD_NOT_FOUND')
        expect(holdReads(state)).toHaveLength(2)
        expect(planReads(state)).toHaveLength(2)
        expect(control(root, panelId).textContent).toContain(storedCopy)
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('必须确认')
        expect(control(root, saveId).disabled).toBe(false)
        expect(posts(state, '/target/material-change-rules')).toHaveLength(0)
      })

      it('recovers from the network error emitted by apiFetch after exhausting its retries', async () => {
        const { createNetworkUnavailableError } = await import('../src/utils/networkErrors')
        const state = draftState()
        const root = await mountView(state)
        await applyCopy(root)
        h.apiFetch.mockRejectedValueOnce(createNetworkUnavailableError(new TypeError('Failed to fetch')))
        await click(control(root, 'stock-prep-refresh-change-plan'))
        expect(q(root, 'stock-prep-refresh-change-plan-error')).not.toBeNull()
        expect(q(root, panelId)).toBeNull()
        expect(root.textContent).not.toContain(storedCopy)
        await click(control(root, 'stock-prep-refresh-change-plan'))
        expect(control(root, panelId).textContent).toContain(storedCopy)
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('必须确认')
        expect(control(root, saveId).disabled).toBe(false)
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      })

      it('retains the highest binding version across a failed rules read and a second plan outage', async () => {
        const state = draftState()
        const root = await mountView(state)
        await applyCopy(root)
        await failedRead(root, state, 'plan', 503)
        const originalRules = state.rulesResponse
        state.rulesBinding = { ...state.rulesBinding, version: 5 }
        state.rulesResponse = () => json(503, { ok: false, error: { code: 'SYNTHETIC_READ_FAILURE' } })
        await click(control(root, 'stock-prep-refresh-change-plan'))
        expect(control(root, panelId).textContent).toContain('本订单方案暂时不可用')
        await failedRead(root, state, 'plan', 503)
        state.rulesBinding = { ...state.rulesBinding, version: 3 }
        state.rulesResponse = originalRules
        await click(control(root, 'stock-prep-refresh-change-plan'))
        expect(control(root, panelId).textContent).toContain('项目表或注册记录已变化')
        expect(q(root, 'stock-prep-material-suggestion')?.textContent).toContain('人工核对')
        expect(q(root, saveId)).toBeNull()
        expect(root.textContent).not.toContain(storedCopy)
        expect(state.requests.every(request => request.method === 'GET')).toBe(true)
      })
    })
  })

  it('requires a fresh plan confirmation after applying changed field levels and disables other actions while saving', async () => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const state = serverState({ rulesResponse: async (method, body) => {
      if (method === 'GET') return orderRules({ may: { set: true } })
      await gate
      return orderRules({ may: { set: true }, version: 4, written: true, rules: body?.rules })
    } })
    const root = await mountView(state)
    await readyConfirm(root)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(false)
    await press(root, '更多')
    await press(root, '售后备件')
    await press(root, '应用到本项目预览')
    expect(q(root, 'stock-prep-material-rules-review-required')?.textContent).toContain('字段处置方式已变化')
    expect((q(root, 'stock-prep-refresh-change-plan-typed-project-no') as HTMLInputElement).value).toBe('')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    await click(control(root, 'stock-prep-project-material-change-rules-set'))
    for (const id of ['stock-prep-refresh-change-plan', 'stock-prep-refresh-holds', 'stock-prep-refresh-change-plan-confirm', 'stock-prep-refresh-keep']) {
      expect(control(root, id).disabled, id).toBe(true)
    }
    finish()
    await flush()
    expect(root.textContent).toContain('已保存到本订单')
    expect(control(root, 'stock-prep-refresh-holds').disabled).toBe(false)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    await readyConfirm(root)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(false)
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })
})

describe('「变更计划」 / 「变更复核」 — StockPreparationRefreshChangePlan (CP / RV)', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('CP-DORMANT: not_governed / unreadable / non-content holds read no change plan; a bad answer is one state line, never "nothing to do"', async () => {
    // (by construction: main has no section) — the dormancy tripwire on the page itself.
    for (const state of [
      serverState({ status: 'not_governed', governed: 'none', holds: [] }),
      serverState({ readable: false, status: 'unreadable', governed: 'unknown', holds: [] }),
      serverState({ holds: [candidateHold()] }),
      serverState({ status: 'complete', holds: [] }),
    ]) {
      teardown(); setup()
      const root = await mountView(state)
      expect(planReads(state), state.status).toEqual([])
      expect(q(root, 'stock-prep-refresh-change-plan-section'), state.status).toBeNull()
      expect(state.requests.some((request) => request.url.includes('/change-plans/') || request.url.includes('/change-reviews/')), state.status).toBe(false)
    }
    // A bad answer — `{}` (the RQ router's fallback), a 404 (an older backend), a 501 (receipts / store not wired), a
    // non-integer record page — renders ONE state line, no confirm and no review; the read control stays.
    const bad: Array<{ label: string; state: ServerState }> = [
      { label: '{}', state: serverState({ proposal: null }) },
      { label: '404', state: serverState({ planAnswer: { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'x' } } } }) },
      { label: '501', state: serverState({ planAnswer: { status: 501, body: { ok: false, error: { code: 'STOCK_PREP_REFRESH_RECEIPT_STORE_UNAVAILABLE', message: 'x', details: { reason: 'receipts' } } } } }) },
      { label: 'non-integer page', state: serverState({ planAnswer: { status: 200, body: { ok: true, data: { refresh: {}, proposal: { blocked: null, holdIds: ['hold_syn_c1'], candidates: [], recordPage: { index: 0.5, count: 1, next: null }, records: [] }, current: { confirmed: null, written: null }, readReceipt: null } } } }) },
    ]
    for (const entry of bad) {
      teardown(); setup()
      const root = await mountView(entry.state)
      expect(q(root, 'stock-prep-refresh-change-plan-state')?.textContent, entry.label).toContain('变更计划读不出来')
      expect(q(root, 'stock-prep-refresh-change-plan-confirm'), entry.label).toBeNull()
      expect(q(root, 'stock-prep-refresh-change-review-complete'), entry.label).toBeNull()
      expect(q(root, 'stock-prep-refresh-change-plan'), `${entry.label}: the read control stays`).not.toBeNull()
      expect(q(root, 'stock-prep-refresh-go-change-plan'), `${entry.label}: no pointer to a missing section`).toBeNull()
      expect(posts(entry.state, '/change-plans/confirm')).toEqual([])
    }
  })

  it('CP-RENDER: sections per state, the review_pending rendering, position / earlier-write / human words, field labels', async () => {
    // (a) the proposal.
    let state = serverState()
    let root = await mountView(state)
    const proposal = q(root, 'stock-prep-refresh-change-plan-proposal')!
    expect(proposal).not.toBeNull()
    expect(q(proposal, 'stock-prep-refresh-change-plan-header')?.textContent).toContain('这次有 1 项内容变化,合起来是一份变更计划(共 1 行)')
    expect(q(proposal, 'stock-prep-refresh-change-plan-scope')?.textContent).toContain('不代表采购或仓库已经处理')
    const rows = [...proposal.querySelectorAll('[data-testid="stock-prep-refresh-change-plan-row"]')].map((row) => row.textContent ?? '')
    expect(rows[0]).toContain('总用量')
    expect(rows[0]).toContain('根件(根件的单层用量按根需求量写入)')
    expect(rows[0]).toContain('采购回复(属于变更前状态)')
    expect(rows[0]).not.toContain('备注')
    expect(rows[1]).toContain('其他列')
    expect(proposal.querySelector('[data-testid="stock-prep-refresh-field-id"]')?.textContent).toBe('ext_syn_pack_column')
    expect(q(root, 'stock-prep-refresh-change-review'), 'no written plan, no review section').toBeNull()
    // The hold card points at the section, which is on the page.
    expect(q(root, 'stock-prep-refresh-content-plan-pointer')?.textContent).toContain('在下方的「变更计划」核对')
    expect(q(root, 'stock-prep-refresh-go-change-plan')).not.toBeNull()
    // The content card's field reads in words and its reason too.
    const card = root.querySelector('[data-testid="stock-prep-refresh-content-change"]')!
    expect(card.textContent).toContain('总用量')
    expect(card.textContent).toContain('PLM 里的数据变了')
    teardown(); setup()

    // (c) 0 holds + a written plan: the review_pending rendering (never 无待处理) and the review section.
    state = reviewState()
    root = await mountView(state)
    expect(root.querySelector('[data-refresh-rendering]')?.getAttribute('data-refresh-rendering')).toBe('review_pending')
    expect(q(root, 'stock-prep-refresh-state')?.textContent).toContain('等您复核')
    expect(q(root, 'stock-prep-refresh-state')?.textContent).not.toContain('无待处理')
    const review = q(root, 'stock-prep-refresh-change-review')!
    expect(q(review, 'stock-prep-refresh-change-review-intro')?.textContent).toContain('共 2 行')
    expect(q(review, 'stock-prep-refresh-change-review-absorbed')?.textContent).toContain('1 份变更')
    expect(q(review, 'stock-prep-refresh-change-review-digest')?.getAttribute('data-content-matches')).toBe('true')
    expect(review.textContent).toContain('根件(根件的单层用量按根需求量写入)')
    expect(q(root, 'stock-prep-refresh-change-plan-proposal'), 'no open content change, no proposal section').toBeNull()
    await click(control(review, 'stock-prep-refresh-change-review-next'))
    const earlier = [...root.querySelectorAll('[data-testid="stock-prep-refresh-change-review-row"][data-review-only="true"]')]
    expect(earlier.length).toBe(1)
    expect(earlier[0].textContent).toContain('此前待复核')
    teardown(); setup()

    // (b) a confirmed, unwritten plan.
    state = serverState({ holds: [], status: 'confirmed_pending_execution', proposal: { blocked: 'no_content_hold', holdIds: [], holdSetFingerprint: HOLD_SET, planFingerprint: null, sourceContentDigest: SOURCE_DIGEST, recordCount: 0, structureHoldOpen: false, runbookHoldOpen: false, candidates: [] }, proposalRecords: [], confirmed: { id: 'plan_syn_c', status: 'confirmed', recordCount: 1, writeRecordCount: 1, planFingerprint: PLAN_FP, reviewBaselineDigest: null, absorbedChangePlanIds: [], confirmedAt: ISO, confirmedBySelf: true, writtenAt: null, writtenContentDigest: null } })
    root = await mountView(state)
    const pending = q(root, 'stock-prep-refresh-change-plan-confirmed')!
    expect(pending.textContent).toContain('计划已确认，待执行')
    expect([...pending.querySelectorAll('time')].map(element => element.dateTime)).toEqual([ISO])
    await click(control(root, 'stock-prep-refresh-change-plan-go-preview'))
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['project-board', PROJECT])
  })

  const reviewOrigin = {
    kind: 'recovery', result: 'mixed', executionId: 'exec_origin',
    planFingerprint: '7'.repeat(64), confirmedRecordCount: 3,
  }
  it('offers no original confirmation for missing, untrusted or impossible recovery evidence', () => {
    const plan: StockPrepChangePlanView = {
      id: 'review_plan', status: 'written', recordCount: 4, writeRecordCount: 2,
      planFingerprint: PLAN_FP, absorbedChangePlanIds: ['prior'], confirmedAt: ISO, confirmedBySelf: false,
      writtenAt: ISO, writtenContentDigest: WRITTEN_DIGEST,
      recordPage: { index: 0, count: 1, size: 100, next: null }, records: [], reviewOrigin,
    }
    expect(reviewOriginFor(plan)).toEqual({
      kind: 'recovery', result: 'mixed', executionId: 'exec_origin', included: 2,
      expected: { planFingerprint: reviewOrigin.planFingerprint, confirmedAt: ISO, recordCount: 3 },
    })
    for (const evidence of [
      null, undefined, false, [], 'recover', { ...reviewOrigin, kind: 'apply' }, { ...reviewOrigin, extra: 'hidden' },
      { ...reviewOrigin, result: 'nothing_landed' }, { ...reviewOrigin, result: 'unknown' }, { ...reviewOrigin, result: 'landed' },
      ...['..', '.', '../other', ' ', 'a'.repeat(129), 1].map(executionId => ({ ...reviewOrigin, executionId })),
      ...[PLAN_FP, '', 1, 'a'.repeat(63)].map(planFingerprint => ({ ...reviewOrigin, planFingerprint })),
      ...[1, 2.5, 5001, '3'].map(confirmedRecordCount => ({ ...reviewOrigin, confirmedRecordCount })),
    ]) expect(reviewOriginFor({ ...plan, reviewOrigin: evidence })).toBeNull()
    for (const detail of [
      { status: 'confirmed' }, { writtenAt: null }, { confirmedAt: '2026-02-30T00:00:00.000Z' },
      { writtenAt: '2026-10-15T00:00:00.000Z' }, { writeRecordCount: 0 }, { writeRecordCount: undefined },
      { recordCount: 1 }, { planFingerprint: null }, { absorbedChangePlanIds: [] },
    ]) expect(reviewOriginFor({ ...plan, ...detail })).toBeNull()
    expect(reviewOriginFor(null)).toBeNull()
  })
  function originalResponse(overrides: Record<string, unknown> = {}) {
    return json(200, { ok: true, data: {
      executionId: 'exec_origin', planFingerprint: reviewOrigin.planFingerprint, confirmedAt: ISO,
      recordCount: 3, recordCursor: 0, nextCursor: null,
      records: [1, 2, 3].map(index => ({
        key: 'PRIVATE-ORIGINAL-' + index, fields: { totalQuantity: { before: 1, after: 2 } },
      })),
      ...overrides,
    } })
  }

  it.each([
    ['zh-CN', 'succeeded', '按原确认计划写入备料表', '执行成功'],
    ['en-US', 'succeeded', 'Write to the preparation sheet from the original plan', 'The write succeeded'],
    ['zh-CN', 'landed', '恢复核验后沿用原计划', '计划写入的行全部已写入'],
    ['en-US', 'landed', 'Original plan retained after recovery verification', 'All intended rows were verified as written'],
  ] as const)('shows the same original plan in %s for %s and keeps earlier fields in the review', async (locale, result, title, explanation) => {
    h.locale = locale
    const state = reviewState({ originalResponse: () => originalResponse({
      planFingerprint: PLAN_FP, recordCount: 2,
      records: [1, 2].map(index => ({ key: 'SYN-KEY-' + index, fields: { totalQuantity: { before: 1, after: 2 } } })),
    }) })
    state.written!.reviewOrigin = { ...reviewOrigin, kind: 'original', result, planFingerprint: PLAN_FP, confirmedRecordCount: 2 }
    const root = await mountView(state)
    const origin = q(root, 'stock-prep-review-origin')!
    expect(origin?.querySelector('strong')?.textContent).toBe(title)
    expect(origin.textContent).toContain(explanation)
    expect(origin.textContent).toContain(locale === 'zh-CN' ? '原计划确认 2 条记录，其中 2 条进入本次复核' : 'This review includes 2 of them')
    expect(origin.textContent).not.toMatch(/下发成功|已到货|materials delivered|materials dispatched/i)
    expect(state.requests.some(request => request.url.includes('/confirmed-changes'))).toBe(false)
    const receipt = JSON.stringify(state.served)
    await click(control(origin, 'stock-prep-execution-confirmation-open'))
    const fields = origin.querySelectorAll('tbody tr')
    expect(fields).toHaveLength(2)
    expect(origin.querySelector('table')?.textContent).toContain('SYN-KEY-2')
    expect(origin.querySelector('table')?.textContent).not.toContain('ext_syn_pack_column')
    expect(JSON.stringify(state.served)).toBe(receipt)
    await readyReview(root)
    const earlierField = root.querySelector('[data-review-only="true"]')
    expect(earlierField?.textContent).toContain('ext_syn_pack_column')
    expect(earlierField?.textContent).toContain(locale === 'zh-CN' ? '此前待复核' : 'Earlier review')
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(false)
    expect(state.requests.filter(request => request.url.includes('/confirmed-changes'))).toHaveLength(1)
    expect(state.requests.some(request => request.method !== 'GET')).toBe(false)
  })

  it('opens only the bound original on request, independently of review pages, receipts and submission', async () => {
    const state = reviewState({ originalResponse: () => originalResponse() })
    state.written!.reviewOrigin = reviewOrigin
    const root = await mountView(state)
    const origin = q(root, 'stock-prep-review-origin')!
    expect(origin?.textContent).toContain('恢复后登记，另建复核计划')
    expect(origin.textContent).toContain('原计划确认 3 条')
    expect(origin.textContent).toContain('其中 2 条')
    expect(origin.textContent).toContain('部分写入')
    expect(root.textContent).not.toContain('PRIVATE-ORIGINAL')
    expect(root.innerHTML).not.toContain('exec_origin')
    expect(root.innerHTML).not.toContain(reviewOrigin.planFingerprint)
    const snapshot = JSON.stringify(state.served)
    const count = state.requests.length
    expect(state.requests.some(request => request.url.includes('/confirmed-changes'))).toBe(false)
    await click(control(origin, 'stock-prep-execution-confirmation-open'))
    expect(state.requests.slice(count)).toEqual([{
      method: 'GET', body: null, url: expect.stringContaining('/executions/exec_origin/confirmed-changes'),
    }])
    expect(state.requests[count].url).not.toMatch(/receipt|planFingerprint/)
    expect(origin.textContent).toContain('PRIVATE-ORIGINAL-3')
    expect(JSON.stringify(state.served)).toBe(snapshot)
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(true)
    expect(JSON.stringify([emitted, localStorage, sessionStorage])).not.toMatch(/PRIVATE-ORIGINAL|exec_origin/)
    await click(control(root, 'stock-prep-refresh-change-review-next'))
    expect(root.textContent).not.toContain('PRIVATE-ORIGINAL')
    expect(q(root, 'stock-prep-execution-confirmation-panel')).toBeNull()
    expect(state.requests.filter(request => request.url.includes('/confirmed-changes'))).toHaveLength(1)
    expect(state.requests.some(request => request.method !== 'GET')).toBe(false)
  })

  it.each([
    ['unknown', '写入结果未核实'], ['landed', '计划写入的行全部已写入'],
  ])('separates the %s close result from present sheet values and resets choices if origin changes', async (result, text) => {
    const state = reviewState({ writtenDigests: ['0'.repeat(64)] })
    state.written!.reviewOrigin = { ...reviewOrigin, result, confirmedRecordCount: 2 }
    const root = await mountView(state)
    expect(q(root, 'stock-prep-review-origin')?.textContent).toContain(text)
    expect(q(root, 'stock-prep-refresh-change-review-digest')?.getAttribute('data-content-matches')).toBe('false')
    await typeInto(root, 'stock-prep-refresh-change-review-notes', 'TEMP-NOTE')
    state.written!.reviewOrigin = { ...reviewOrigin, confirmedRecordCount: 2 }
    await click(control(root, 'stock-prep-refresh-change-review-next'))
    expect(q(root, 'stock-prep-review-origin')?.textContent).toContain('部分写入')
    expect((q(root, 'stock-prep-refresh-change-review-notes') as HTMLInputElement).value).toBe('')
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(true)
  })

  it('rejects a different original with identical confirmation time without withdrawing an unrelated review', async () => {
    const state = reviewState({ originalResponse: () => originalResponse({ planFingerprint: PLAN_FP }) })
    state.written!.reviewOrigin = reviewOrigin
    const root = await mountView(state)
    await click(control(root, 'stock-prep-execution-confirmation-open'))
    expect(q(root, 'stock-prep-execution-confirmation-error')).toBeTruthy()
    expect(root.textContent).not.toContain('PRIVATE-ORIGINAL')
    expect(q(root, 'stock-prep-refresh-change-review-records')).toBeTruthy()
  })

  it.each([
    { ...reviewOrigin, confirmedRecordCount: 1 },
    { ...reviewOrigin, kind: 'original', result: 'succeeded', confirmedRecordCount: 2 },
    { ...reviewOrigin, kind: 'original', result: 'landed', planFingerprint: PLAN_FP, confirmedRecordCount: 3 },
  ])('keeps ordinary review accessible when historical evidence is inconsistent %#', async evidence => {
    const state = reviewState({ originalResponse: () => originalResponse() })
    state.written!.reviewOrigin = evidence
    const root = await mountView(state)
    expect(q(root, 'stock-prep-review-origin')).toBeNull()
    expect(q(root, 'stock-prep-execution-confirmation-open')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-review-records')).toBeTruthy()
    await readyReview(root)
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(false)
    expect(state.requests.some(request => request.url.includes('/confirmed-changes'))).toBe(false)
  })

  it('withdraws review fields after the shared operator scope refuses a historical read', async () => {
    const state = reviewState({ originalResponse: () => json(403, { ok: false, error: {
      code: 'OPERATOR_SCOPE_TENANT_MISMATCH', message: 'PRIVATE-ERROR',
    } }) })
    state.written!.reviewOrigin = reviewOrigin
    const root = await mountView(state)
    expect(root.textContent).toContain(SENTINEL)
    await click(control(root, 'stock-prep-execution-confirmation-open'))
    expect(q(root, 'stock-prep-refresh-change-review')).toBeNull()
    expect(root.textContent).not.toContain(SENTINEL)
    expect(root.textContent).not.toContain('PRIVATE-ERROR')
    expect(state.requests.some(request => request.method !== 'GET')).toBe(false)
  })

  it('keeps the original confirmation and review registration separate, even with an earlier review included', async () => {
    const state = reviewState()
    const registration = '2026-11-09T08:42:36.000Z'
    state.written!.writtenAt = registration
    const root = await mountView(state)
    const review = q(root, 'stock-prep-refresh-change-review')!
    const timeline = q(review, 'stock-prep-plan-timeline')!
    expect(timeline.textContent).toContain('原计划确认')
    expect(timeline.textContent).toContain('进入待复核')
    expect([...timeline.querySelectorAll('time')].map(element => element.dateTime)).toEqual([ISO, registration])
    expect(timeline.textContent).toContain(new Date(registration).toLocaleString('zh-CN'))
    expect(review.textContent).toContain('写入结果未核实')
    expect(review.textContent).not.toMatch(/已经写进备料表|下发成功|写入后/)
  })

  it.each([
    [null, undefined, '未记录'],
    ['2026-02-30T00:00:00.000Z', 'SYN-UNSAFE-TIME', '无法核实'],
    ['2026-11-07T00:00:00.000Z', ISO, '无法核实'],
  ] as const)('never guesses missing, malformed or reversed review times (%s, %s)', async (confirmedAt, writtenAt, fallback) => {
    const state = reviewState({ recordPageSize: 100 })
    Object.assign(state.written!, { confirmedAt, writtenAt })
    const root = await mountView(state)
    const timeline = q(root, 'stock-prep-plan-timeline')!
    expect(timeline.querySelectorAll('time')).toHaveLength(0)
    expect(timeline.textContent).toContain(fallback)
    expect(root.textContent).not.toContain('SYN-UNSAFE-TIME')
    await readyReview(root, { walk: false })
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(false)
  })

  it.each([
    ['executing', '正在写入'],
    ['failed_pending_recovery', '核对恢复结果'],
    ['change_pending_review', '核对项目状态'],
  ])('does not prompt another write while a confirmed plan coexists with %s', async (status, words) => {
    const state = reviewState({ status })
    state.confirmed = { ...state.written, id: 'plan_syn_next', status: 'confirmed', writtenAt: null, writtenContentDigest: null, absorbedChangePlanIds: [] }
    const root = await mountView(state)
    const pending = q(root, 'stock-prep-refresh-change-plan-confirmed')!
    expect(pending.textContent).toContain(words)
    expect(pending.textContent).not.toContain('还没写入')
    expect(q(pending, 'stock-prep-refresh-change-plan-go-preview')).toBeNull()
    expect(pending.querySelectorAll('time')).toHaveLength(1)
    expect(q(root, 'stock-prep-refresh-change-review')!.querySelectorAll('time')).toHaveLength(2)
  })

  it.each([
    { status: 'confirmed' }, { recordCount: -1 }, { writeRecordCount: 3 },
    { absorbedChangePlanIds: null }, { absorbedChangePlanIds: ['plan_syn_w'] },
    { absorbedChangePlanIds: ['plan_syn_old', 'plan_syn_old'] },
  ])('rejects an inconsistent plan in the review slot (%j)', async mismatch => {
    const state = reviewState()
    Object.assign(state.written!, mismatch)
    const root = await mountView(state)
    expect(q(root, 'stock-prep-refresh-change-review')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-review-complete')).toBeNull()
    expect(posts(state, '/change-reviews/complete')).toHaveLength(0)
  })

  it('refuses the same plan in the confirmed and review slots', async () => {
    const state = reviewState()
    state.confirmed = { ...state.written, status: 'confirmed', writtenAt: null, writtenContentDigest: null }
    const root = await mountView(state)
    expect(q(root, 'stock-prep-refresh-change-plan-confirmed')).toBeNull()
    expect(q(root, 'stock-prep-refresh-change-review')).toBeNull()
  })

  it('CP-BODY: the confirm body ⊆ the allow-list; every echo from the proposal verbatim (an unloaded-page id included); the page receipt; typed trimmed; tenantId; no workspaceId', async () => {
    expect([...STOCK_PREP_REFRESH_CHANGE_PLAN_QUERY_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_QUERY_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_CHANGE_PLAN_CONFIRM_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_CONFIRM_KEYS').sort())
    expect([...STOCK_PREP_REFRESH_CHANGE_REVIEW_KEYS].sort()).toEqual(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CHANGE_REVIEW_KEYS').sort())
    // A third content hold sits on a later holds page the page has NOT loaded; the receipt already covers it (an
    // earlier read on the same receipt). The confirm names it anyway — the set is the server's, never the loaded list.
    const unloaded = contentHold({ id: 'hold_syn_c3', fingerprint: '3'.repeat(64) })
    const state = serverState({ holds: [contentHold(), relationshipContentHold({ pairPage: { index: 0, count: 1, size: 200, next: null } }), unloaded], holdsPageSize: 2, served: { hold_syn_c3: [0] } })
    const root = await mountView(state)
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]').length).toBe(2)
    await readyConfirm(root, `  ${PROJECT}  `)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(false)
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    const [post] = posts(state, '/change-plans/confirm')
    expect(post, 'the confirm was sent').toBeDefined()
    for (const key of Object.keys(post.body!)) expect(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_CONFIRM_KEYS'), key).toContain(key)
    expect(post.body).toEqual({
      tenantId: SCOPE.tenantId,
      confirmProjectNo: PROJECT,
      holdIds: ['hold_syn_c1', 'hold_syn_c2', 'hold_syn_c3'],
      holdSetFingerprint: HOLD_SET,
      planFingerprint: PLAN_FP,
      sourceContentDigest: SOURCE_DIGEST,
      readReceipt: RECEIPT_ID,
    })
    for (const request of state.requests) {
      expect(request.url, request.url).not.toContain('workspaceId')
      expect(request.url, `${request.url}: never recordLimit`).not.toContain('recordLimit')
      expect(JSON.stringify(request.body ?? {}), request.url).not.toContain('workspaceId')
    }
  })

  it('CP-CONTRACT: the web bodies pass the plugin\'s real normalizers; the store\'s control-character rule, source-pinned, drives the web helper exhaustively; the mirrors', () => {
    // The mirrored constants.
    expect([...STOCK_PREP_CHANGE_REVIEW_CONCLUSIONS]).toEqual([...store.REVIEW_CONCLUSIONS])
    expect(STOCK_PREP_CHANGE_REVIEW_NOTES_MAX_LENGTH).toBe(store.REVIEW_NOTES_MAX_LENGTH)
    expect(STOCK_PREP_CHANGE_PLAN_BASIS_NOTE_MAX_LENGTH).toBe(store.BASIS_NOTE_MAX_LENGTH)
    expect(STOCK_PREP_CHANGE_PLAN_RECORD_PAGE_DEFAULT).toBe(decisions.RECORD_PAGE_LIMIT_DEFAULT)
    expect([...STOCK_PREP_CONTENT_CLASS_HOLD_KINDS]).toEqual([...pairing.CONTENT_CLASS_HOLD_KINDS])

    // (a) bodies built by the web pass the REAL normalizers; one echo dropped is 400 on that field.
    const receipt: StockPrepRefreshReceipt = { id: RECEIPT_ID, expiresAt: ISO, holds: { hold_syn_c1: { pageCount: 1, pagesServed: [0], complete: true }, hold_syn_cand: { pageCount: 1, pagesServed: [0], complete: true }, plan_syn_w: { pageCount: 1, pagesServed: [0], complete: true } } }
    const confirmPage = {
      refresh: { readable: true, status: 'pending_confirmation', governed: 'pilot', counts: { pendingConfirm: 2 }, pilot: true },
      proposal: { blocked: null, holdIds: ['hold_syn_c1', 'hold_syn_cand'], holdSetFingerprint: HOLD_SET, planFingerprint: PLAN_FP, sourceContentDigest: SOURCE_DIGEST, recordCount: 1, structureHoldOpen: false, runbookHoldOpen: false, candidates: [{ holdId: 'hold_syn_cand', candidateId: 'd'.repeat(64), history: 'history_unknown' }], recordPage: { index: 0, count: 1, size: 100, next: null }, records: [] },
      current: { confirmed: null, written: null },
      readReceipt: null,
    } as unknown as StockPrepChangePlanPage
    const confirmBody = buildChangePlanConfirmBody(confirmPage, receipt, { confirmProjectNo: PROJECT, typedMatches: true, acknowledged: true, candidateChoices: { hold_syn_cand: { historyAcknowledged: true, note: '同一份需求' } }, holdsPageFingerprint: HOLD_SET, pilot: true })
    expect(confirmBody).not.toBeNull()
    expect(() => decisions.__internals.normalizeChangePlanConfirmBody(confirmBody)).not.toThrow()
    for (const field of ['holdSetFingerprint', 'planFingerprint', 'sourceContentDigest', 'readReceipt', 'holdIds'] as const) {
      const dropped = { ...confirmBody } as Record<string, unknown>
      delete dropped[field]
      expect(() => decisions.__internals.normalizeChangePlanConfirmBody(dropped), field).toThrow(expect.objectContaining({ status: 400, details: expect.objectContaining({ field }) }))
    }
    const reviewPage = {
      refresh: { readable: true, status: 'change_pending_review', governed: 'pilot', counts: { pendingConfirm: 0, pendingReviews: 1 }, pilot: true },
      proposal: { blocked: 'no_content_hold', holdIds: [], holdSetFingerprint: HOLD_SET, planFingerprint: null, sourceContentDigest: SOURCE_DIGEST, recordCount: 0, structureHoldOpen: false, runbookHoldOpen: false, candidates: [], recordPage: { index: 0, count: 1, size: 100, next: null }, records: [] },
      current: { confirmed: null, written: { id: 'plan_syn_w', status: 'written', recordCount: 1, planFingerprint: PLAN_FP, absorbedChangePlanIds: [], confirmedBySelf: false, writtenContentDigest: WRITTEN_DIGEST, currentContentDigest: WRITTEN_DIGEST, contentMatchesWrite: true, recordPage: { index: 0, count: 1, size: 100, next: null }, records: [] } },
      readReceipt: null,
    } as unknown as StockPrepChangePlanPage
    for (const [conclusion, notes] of [['handled', ''], ['handled_with_notes', '已通知采购']] as const) {
      const body = buildChangeReviewBody(reviewPage, receipt, { confirmProjectNo: PROJECT, typedMatches: true, conclusion, notes, block: null })
      expect(body, conclusion).not.toBeNull()
      // The digest echoed is the CURRENT one, sent only when it matches the write — so it equals writtenContentDigest.
      expect(body!.contentDigest).toBe(WRITTEN_DIGEST)
      expect(() => decisions.__internals.normalizeReviewBody(body)).not.toThrow()
      const dropped = { ...body } as Record<string, unknown>
      delete dropped.contentDigest
      expect(() => decisions.__internals.normalizeReviewBody(dropped)).toThrow(expect.objectContaining({ status: 400, details: expect.objectContaining({ field: 'contentDigest' }) }))
    }
    // A success bit cannot override disagreeing or absent evidence.
    for (const digest of ['e'.repeat(64), null, '']) {
      const inconsistent = { ...reviewPage, current: { confirmed: null, written: { ...reviewPage.current.written!, writtenContentDigest: digest } } }
      expect(buildChangeReviewBody(inconsistent, receipt, {
        confirmProjectNo: PROJECT, typedMatches: true, conclusion: 'handled', notes: '', block: null,
      })).toBeNull()
    }

    // (b) the store's notes rule. `normalizeReviewNotes` and the pattern are NOT exported, so the declaration is
    // source-pinned (C0, DEL, C1 and the two Unicode line separators) and the WEB helper driven over every code point.
    const storeSource = readFileSync(resolve(__dirname, PLUGIN_LIB, 'stock-preparation-continuation-store.cjs'), 'utf8').replace(/\r\n/g, '\n')
    const declaration = storeSource.split('\n').find((line) => line.startsWith('const CONTROL_CHARACTER_PATTERN = '))
    expect(declaration, 'the store\'s pattern declaration').toBeDefined()
    expect(declaration).toContain('\\\\x00-\\\\x1F\\\\x7F-\\\\x9F')
    expect(declaration).toContain('0x2028')
    expect(declaration).toContain('0x2029')
    const refused = [...Array.from({ length: 0x20 }, (_, i) => i), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i), 0x2028, 0x2029]
    expect(refused.length).toBe(32 + 33 + 2)
    for (const code of refused) {
      expect(stockPrepReviewNotesProblem(`已处理${String.fromCharCode(code)}说明`, 'handled_with_notes'), `U+${code.toString(16).padStart(4, '0')}`).toBe('control_character')
    }
    for (const ok of ['已通知采购与仓库', 'Procurement informed; warehouse notified.', '数量 2 → 3 已确认']) {
      expect(stockPrepReviewNotesProblem(ok, 'handled_with_notes'), ok).toBeNull()
    }
    expect(stockPrepReviewNotesProblem('x'.repeat(store.REVIEW_NOTES_MAX_LENGTH), 'handled_with_notes')).toBeNull()
    expect(stockPrepReviewNotesProblem('x'.repeat(store.REVIEW_NOTES_MAX_LENGTH + 1), 'handled_with_notes')).toBe('too_long')
    expect(stockPrepReviewNotesProblem('   ', 'handled_with_notes')).toBe('required')
    expect(stockPrepReviewNotesProblem('', 'handled')).toBeNull()
  })

  it('CP-RECEIPT: the confirm waits for every named hold complete (pair page 2; a hold read via 更多待确认项); one receipt id rides every read; pages_missing reads in words', async () => {
    const third = contentHold({ id: 'hold_syn_c3', fingerprint: '3'.repeat(64) })
    const state = serverState({ holds: [contentHold(), relationshipContentHold(), third], holdsPageSize: 2 })
    const root = await mountView(state)
    await readyConfirm(root)
    const why = () => q(root, 'stock-prep-refresh-change-plan-confirm-why')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, 'pair page 2 unread, third hold unloaded').toBe(true)
    expect(why()?.getAttribute('data-gap')).toBe('pages_unread')
    expect(q(root, 'stock-prep-refresh-change-plan-receipt')?.textContent).toContain('已打开看完 1 项')
    // Pair page 2 of the relationship content change (the hold card's own control).
    const rcc = root.querySelector('[data-testid="stock-prep-refresh-hold"][data-hold-kind="relationship_content_change"]') as HTMLElement
    await click(control(rcc, 'stock-prep-refresh-next-pair-page'))
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, 'the third hold is still unread').toBe(true)
    // The section's own 「读下一批待确认项」 reads ONE more holds page.
    await click(control(root, 'stock-prep-refresh-change-plan-more-holds'))
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(false)
    expect(q(root, 'stock-prep-refresh-change-plan-receipt')?.textContent).toContain('已打开看完 3 项')
    // One receipt id rides every later holds read AND every plan read.
    const reads = [...holdReads(state), ...planReads(state)]
    expect(reads.length).toBeGreaterThanOrEqual(4)
    expect(holdReads(state)[0].url).not.toContain('receipt=')
    for (const request of reads.slice(1)) {
      if (request === holdReads(state)[0]) continue
      expect(request.url, request.url).toContain(`receipt=${RECEIPT_ID}`)
    }
    // A server refusal for a page the server did not see reads in words.
    state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE', message: 'x', details: { reason: 'pages_missing', holdId: 'hold_syn_c2', pagesServed: 1, pageCount: 2 } } } }
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    expect(q(root, 'stock-prep-refresh-change-plan-error')?.textContent).toContain('还有对照页没有打开过')
    expect(q(root, 'stock-prep-refresh-preview-again'), 'nothing was confirmed').toBeNull()
  })

  it('CP-ACK / CP-TYPED: the acknowledgement and the typed number are each required; the TYPED number is what is sent', async () => {
    const state = serverState()
    const root = await mountView(state)
    await typeInto(root, 'stock-prep-refresh-change-plan-typed-project-no', PROJECT)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, 'no acknowledgement').toBe(true)
    expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('ack')
    await tick(root, '[data-testid="stock-prep-refresh-change-plan-ack"] input')
    for (const typed of ['', 'SYN-PROJ-0002', `${PROJECT}X`, PROJECT.toLowerCase()]) {
      await typeInto(root, 'stock-prep-refresh-change-plan-typed-project-no', typed)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, JSON.stringify(typed)).toBe(true)
      expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap'), typed).toBe('typed')
    }
    await typeInto(root, 'stock-prep-refresh-change-plan-typed-project-no', ` ${PROJECT} `)
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    expect(posts(state, '/change-plans/confirm')[0]?.body?.confirmProjectNo).toBe(PROJECT)
  })

  it('CP-CMB: combined candidates — candidates[] with the basis; acknowledge only for history_unknown; a non-pilot project is disabled with words', async () => {
    const proposalBase = { blocked: null, holdSetFingerprint: HOLD_SET, planFingerprint: PLAN_FP, sourceContentDigest: SOURCE_DIGEST, recordCount: 1, structureHoldOpen: false, runbookHoldOpen: false }
    const holds = [contentHold(), contentHold({ id: 'hold_syn_k1', kind: 'candidate_content_differs', fingerprint: '4'.repeat(64), pairingFingerprint: '5'.repeat(64) }), contentHold({ id: 'hold_syn_k2', kind: 'candidate_content_differs', fingerprint: '6'.repeat(64), pairingFingerprint: '7'.repeat(64), history: 'relationship_snapshot' })]
    const candidates = [{ holdId: 'hold_syn_k1', candidateId: '5'.repeat(64), history: 'history_unknown' }, { holdId: 'hold_syn_k2', candidateId: '7'.repeat(64), history: 'demand_evidence_store' }]
    let state = serverState({ holds, proposal: { ...proposalBase, holdIds: ['hold_syn_c1', 'hold_syn_k1', 'hold_syn_k2'], candidates } })
    let root = await mountView(state)
    expect(root.querySelectorAll('[data-testid="stock-prep-refresh-change-plan-candidate"]').length).toBe(2)
    await readyConfirm(root)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, 'history unknown, not acknowledged').toBe(true)
    expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('history_ack')
    await tick(root, '[data-testid="stock-prep-refresh-change-plan-candidate-history-ack"] input')
    const notes = root.querySelectorAll('[data-testid="stock-prep-refresh-change-plan-candidate-note"]')
    ;(notes[1] as HTMLInputElement).value = '  同一份需求  '
    notes[1].dispatchEvent(new Event('input'))
    await flush(2)
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    const [post] = posts(state, '/change-plans/confirm')
    expect(post?.body?.candidates).toEqual([
      { holdId: 'hold_syn_k1', candidateId: '5'.repeat(64), basis: { kind: 'puller_confirmed_same_demand' }, acknowledge: { historyUnknown: true } },
      { holdId: 'hold_syn_k2', candidateId: '7'.repeat(64), basis: { kind: 'puller_confirmed_same_demand', note: '同一份需求' } },
    ])
    teardown(); setup()
    state = serverState({ holds, pilot: false, governed: 'protected', proposal: { ...proposalBase, holdIds: ['hold_syn_c1', 'hold_syn_k1', 'hold_syn_k2'], candidates } })
    root = await mountView(state)
    await readyConfirm(root)
    expect(q(root, 'stock-prep-refresh-change-plan-not-pilot')?.textContent).toContain('不是试点')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('not_pilot')
    // A proposal with NO candidate sends no `candidates` key at all (CP-BODY's exact body pins it too).
  })

  it('CP-BLOCKED: every blocked token reads in words (token on the data attribute only); the confirm is present and disabled; a null plan fingerprint is disabled', async () => {
    const decisionsSource = readFileSync(resolve(__dirname, PLUGIN_LIB, 'stock-preparation-refresh-decisions.cjs'), 'utf8').replace(/\r\n/g, '\n')
    const start = decisionsSource.indexOf('function proposalOf(')
    const body = decisionsSource.slice(start, decisionsSource.indexOf('\nfunction ', start + 1))
    const tokens = new Set<string>()
    for (const match of body.matchAll(/blocked = '([a-z_]+)'/g)) tokens.add(match[1])
    for (const match of body.matchAll(/\? '([a-z_]+)' : '([a-z_]+)'/g)) { tokens.add(match[1]); tokens.add(match[2]) }
    tokens.delete('recordsBlocked')
    expect(tokens.size).toBe(7)
    for (const token of tokens) {
      teardown(); setup()
      const state = serverState()
      state.proposal = { ...state.proposal!, blocked: token }
      const root = await mountView(state)
      const line = q(root, 'stock-prep-refresh-change-plan-blocked')
      expect(line?.getAttribute('data-blocked-token'), token).toBe(token)
      expect(line?.textContent, token).not.toContain(token)
      expect(line?.textContent, token).toContain(STOCK_PREP_REFRESH_CHANGE_PLAN_BLOCKED_PLAIN[token].zh)
      await readyConfirm(root)
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, token).toBe(true)
    }
    teardown(); setup()
    const state = serverState()
    state.proposal = { ...state.proposal!, planFingerprint: null }
    const root = await mountView(state)
    await readyConfirm(root)
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('no_fingerprint')
  })

  it('CP-XCHECK: a holds page naming another hold set than the proposal keeps the confirm disabled, with words', async () => {
    const state = serverState()
    state.proposal = { ...state.proposal!, holdSetFingerprint: '8'.repeat(64) }
    const root = await mountView(state)
    await readyConfirm(root)
    expect(q(root, 'stock-prep-refresh-change-plan-xcheck')?.textContent).toContain('待确认项在您打开页面之后变了')
    expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled).toBe(true)
    expect(q(root, 'stock-prep-refresh-change-plan-confirm-why')?.getAttribute('data-gap')).toBe('holds_moved')
  })

  it('CP-CHURN: 409 CHANGE_PLAN_STALE/hold_set_moved re-reads holds page 1 (same receipt) and the plan, and says the item was updated', async () => {
    const state = serverState()
    const root = await mountView(state)
    await readyConfirm(root)
    const holdsBefore = holdReads(state).length
    const plansBefore = planReads(state).length
    state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_STALE', message: 'x', details: { reason: 'hold_set_moved', partial: false } } } }
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    expect(holdReads(state).length).toBe(holdsBefore + 1)
    expect(holdReads(state).pop()?.url).toContain(`receipt=${RECEIPT_ID}`)
    expect(holdReads(state).pop()?.url).not.toContain('cursor=')
    expect(planReads(state).length).toBeGreaterThan(plansBefore)
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain('这一项已经更新')
    expect(q(root, 'stock-prep-refresh-change-plan-error')?.textContent).toContain('又有一次试算改变了待确认项')
    // The local choices were dropped with the re-read.
    expect((q(root, 'stock-prep-refresh-change-plan-typed-project-no') as HTMLInputElement).value).toBe('')
  })

  it.each([
    ['confirm', 401, 'OPERATOR_SCOPE_UNAUTHENTICATED', '重新登录'],
    ['confirm', 403, 'FORBIDDEN', '权限'],
    ['confirm', 403, 'OPERATOR_SCOPE_TIER_REQUIRED', '备料拉取权限'],
    ['review', 403, 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN', '当前登录账号'],
    ['review', 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', '账号归属'],
    ['review', 503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', '暂时无法核实'],
    ['confirm', 409, 'STOCK_PREP_REFRESH_DECISION_STALE', '已隐藏旧明细'],
    ['review', 409, 'STOCK_PREP_REFRESH_DECISION_STALE', '已隐藏旧明细'],
    ['confirm', 409, 'STOCK_PREPARATION_PROJECT_ABSENT', '没有自己的备料表'],
    ['review', 409, 'STOCK_PREPARATION_PROJECT_ABSENT', '没有自己的备料表'],
    ['confirm', 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', '已经归档'],
    ['review', 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', '已经归档'],
  ] as const)('withdraws the queue and starts a fresh read after %s returns %s %s', async (decision, status, code, guidance) => {
    const confirming = decision === 'confirm'
    const privateNote = 'SYN-PRIVATE-REVIEW-NOTE'
    const state = confirming ? serverState() : reviewState()
    const root = await mountView(state)
    if (confirming) await readyConfirm(root)
    else await readyReview(root, { conclusion: 'handled_with_notes', notes: privateNote })
    const buttonId = confirming ? 'stock-prep-refresh-change-plan-confirm' : 'stock-prep-refresh-change-review-complete'
    expect(control(root, buttonId).disabled).toBe(false)
    expect(root.textContent).toContain(SENTINEL)
    const reads = holdReads(state).length
    state.postAnswer = { status, body: { ok: false, error: { code, message: 'PRIVATE-ERROR', details: { reason: privateNote } } } }
    await click(control(root, buttonId))
    expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
    expect(q(root, 'stock-prep-refresh-hold')).toBeNull()
    expect(q(root, 'stock-prep-refresh-preview-again')).toBeNull()
    expect(root.textContent).not.toContain(SENTINEL)
    expect(root.textContent).not.toContain('PRIVATE-ERROR')
    expect(root.textContent).not.toContain(privateNote)
    expect(q(root, 'stock-prep-refresh-error')?.textContent).toContain(code)
    expect(q(root, 'stock-prep-refresh-error')?.textContent).toContain(guidance)
    expect(q(root, 'stock-prep-refresh-error')?.textContent).not.toContain('不在这家工厂')
    expect(q(root, 'stock-prep-refresh-notice')?.textContent).toContain(confirming ? '本次变更计划未确认' : '本次变更复核未完成')
    if (status === 503) expect(q(root, 'stock-prep-refresh-state')).toBeNull()
    expect(holdReads(state)).toHaveLength(reads)

    await click(control(root, 'stock-prep-refresh-holds'))
    expect(holdReads(state)).toHaveLength(reads + 1)
    expect(holdReads(state).at(-1)?.url).not.toContain('receipt=')
    expect(root.textContent).toContain(SENTINEL)
    expect(q(root, 'stock-prep-refresh-notice')).toBeNull()
    expect(control(root, buttonId).disabled).toBe(true)
    if (!confirming) expect((q(root, 'stock-prep-refresh-change-review-notes') as HTMLInputElement).value).toBe('')
    expect(state.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  })

  it('CP-NEXT: 201 ⇒ the preview-again block names 变更计划 and 必须重新试算 and says the review follows; 「去重新试算」 opens 项目备料', async () => {
    const state = serverState()
    const root = await mountView(state)
    await readyConfirm(root)
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    const block = q(root, 'stock-prep-refresh-preview-again')!
    expect(block.getAttribute('data-preview-again')).toBe('plan_confirmed')
    expect(block.textContent).toContain('变更计划已确认')
    expect(block.textContent).toContain('必须重新试算')
    expect(block.textContent).toContain('变更复核')
    expect(q(root, 'stock-prep-refresh-rekey-note')).not.toBeNull()
    // The section re-read: a confirmed, unwritten plan now.
    expect(q(root, 'stock-prep-refresh-change-plan-confirmed')).not.toBeNull()
    await click(control(root, 'stock-prep-refresh-go-preview'))
    expect(emitted.filter((entry) => entry.event === 'navigate-stage').pop()?.args).toEqual(['project-board', PROJECT])
  })

  it.each(['stock-prep-refresh-holds', 'stock-prep-refresh-change-plan'])(
    'withdraws a stale write prompt when another session starts executing and %s is reread', async action => {
      const state = serverState()
      const root = await mountView(state)
      await readyConfirm(root)
      await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
      expect(q(root, 'stock-prep-refresh-go-preview')).not.toBeNull()
      expect(q(root, 'stock-prep-refresh-state')?.textContent).not.toContain('无待处理')
      const reads = holdReads(state).length
      state.status = 'executing'
      await click(control(root, action))
      expect(holdReads(state)).toHaveLength(reads + 1)
      expect(q(root, 'stock-prep-refresh-state')?.textContent).toContain('正在写入')
      expect(q(root, 'stock-prep-refresh-preview-again')).toBeNull()
      expect(q(root, 'stock-prep-refresh-go-preview')).toBeNull()
      expect(q(root, 'stock-prep-refresh-change-plan-go-preview')).toBeNull()
      expect(posts(state, '/change-plans/confirm')).toHaveLength(1)
    },
  )

  it('RV-RECEIPT: withdraws the review and private inputs if the next page starts a new receipt', async () => {
    const state = reviewState()
    const root = await mountView(state)
    await readyReview(root, { walk: false, conclusion: 'handled_with_notes', notes: 'SYN-PRIOR-REGISTRATION' })
    const firstReads = holdReads(state).length
    state.receiptId = '6'.repeat(32)
    state.served = {}
    await click(control(root, 'stock-prep-refresh-change-review-next'))
    expect(q(root, 'stock-prep-refresh-change-plan-section')).toBeNull()
    expect(root.textContent).not.toContain(SENTINEL)
    expect(q(root, 'stock-prep-refresh-error')?.textContent).toContain('已隐藏旧明细')
    expect(holdReads(state)).toHaveLength(firstReads)
    await click(control(root, 'stock-prep-refresh-holds'))
    expect(holdReads(state).at(-1)?.url).not.toContain('receipt=')
    for (const field of ['notes', 'typed-project-no']) {
      expect((q(root, 'stock-prep-refresh-change-review-' + field) as HTMLInputElement).value).toBe('')
    }
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(true)
    expect(posts(state, '/change-reviews/complete')).toHaveLength(0)
  })

  it('RV-RECEIPT: the review waits for every written-plan page, walked by recordPage.next and never past it; a digest move between reads says so', async () => {
    const state = reviewState()
    const root = await mountView(state)
    await readyReview(root, { walk: false })
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled, 'page 2 of 2 unread').toBe(true)
    expect(q(root, 'stock-prep-refresh-change-review-why')?.getAttribute('data-gap')).toBe('pages_unread')
    expect(q(root, 'stock-prep-refresh-change-review-pages')?.textContent).toContain('已看 1 / 2 页')
    await click(control(root, 'stock-prep-refresh-change-review-next'))
    expect(q(root, 'stock-prep-refresh-change-review-pages')?.textContent).toContain('已看 2 / 2 页')
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(false)
    // Never past the last page: the next control is disabled there, and no read asked for a cursor past it.
    expect(control(root, 'stock-prep-refresh-change-review-next').disabled).toBe(true)
    expect(planReads(state).every((request) => !request.url.includes('recordCursor=2'))).toBe(true)
    teardown(); setup()
    // The sheet moved between two page reads: words, and the server restarts that page set.
    const moved = reviewState({ writtenDigests: [WRITTEN_DIGEST, 'e'.repeat(64)] })
    const movedRoot = await mountView(moved)
    await click(control(movedRoot, 'stock-prep-refresh-change-review-next'))
    expect(q(movedRoot, 'stock-prep-refresh-change-review-moved')?.textContent).toContain('请从第一页重新看')
    expect(q(movedRoot, 'stock-prep-refresh-change-review-digest')?.getAttribute('data-content-matches')).toBe('false')
  })

  it.each(['id', 'planFingerprint', 'currentContentDigest', 'writtenContentDigest', 'writtenAt', 'confirmedAt', 'writeRecordCount', 'absorbedChangePlanIds'])(
    'clears a written review and its private notes when %s changes on a fresh read', async field => {
      const state = reviewState({ recordPageSize: 100 })
      const root = await mountView(state)
      await readyReview(root, { walk: false, conclusion: 'handled_with_notes', notes: 'SYN-OLD-REVIEW' })
      const submit = control(root, 'stock-prep-refresh-change-review-complete')
      expect(submit.disabled).toBe(false)
      if (field === 'currentContentDigest') state.writtenDigests = ['d'.repeat(64)]
      else if (field === 'writeRecordCount') state.written![field] = 1
      else if (field === 'absorbedChangePlanIds') state.written![field] = ['plan_syn_other']
      else if (field === 'confirmedAt' || field === 'writtenAt') state.written![field] = null
      else state.written![field] = field === 'id' ? 'plan_syn_replacement' : '9'.repeat(64)
      await click(control(root, 'stock-prep-refresh-change-plan'))
      expect(submit.disabled).toBe(true)
      for (const name of ['notes', 'typed-project-no']) {
        expect((q(root, 'stock-prep-refresh-change-review-' + name) as HTMLInputElement).value).toBe('')
      }
      expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-refresh-change-review-conclusion-handled-with-notes"] input')?.checked).toBe(false)
      await click(submit)
      expect(posts(state, '/change-reviews/complete')).toHaveLength(0)
    },
  )

  it('RV-BODY: keys ⊆ the allow-list; contentDigest = current = written; the conclusion; notes only when non-blank; the typed number', async () => {
    const state = reviewState()
    const root = await mountView(state)
    await readyReview(root, { conclusion: 'handled', notes: '   ' })
    await click(control(root, 'stock-prep-refresh-change-review-complete'))
    const [post] = posts(state, '/change-reviews/complete')
    expect(post, 'the review was sent').toBeDefined()
    for (const key of Object.keys(post.body!)) expect(serverAllowList('VALID_STOCK_PREPARATION_REFRESH_CHANGE_REVIEW_KEYS'), key).toContain(key)
    expect(post.body).toEqual({ tenantId: SCOPE.tenantId, confirmProjectNo: PROJECT, changePlanId: 'plan_syn_w', contentDigest: WRITTEN_DIGEST, conclusion: 'handled', readReceipt: RECEIPT_ID })
    teardown(); setup()
    const withNotes = reviewState()
    const notesRoot = await mountView(withNotes)
    await readyReview(notesRoot, { conclusion: 'handled_with_notes', notes: '  已通知采购  ' })
    await click(control(notesRoot, 'stock-prep-refresh-change-review-complete'))
    expect(posts(withNotes, '/change-reviews/complete')[0]?.body).toMatchObject({ conclusion: 'handled_with_notes', notes: '已通知采购' })
  })

  it('RV-DIGEST: contentMatchesWrite false ⇒ disabled with words; no POST', async () => {
    const state = reviewState({ writtenDigests: ['e'.repeat(64)] })
    const root = await mountView(state)
    await readyReview(root)
    expect(q(root, 'stock-prep-refresh-change-review-digest')?.textContent).toContain('当前表值与登记值不一致或无法核实')
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(true)
    expect(q(root, 'stock-prep-refresh-change-review-why')?.getAttribute('data-gap')).toBe('content_moved')
    expect(posts(state, '/change-reviews/complete')).toEqual([])
  })

  it('RV-NOTES: handled_with_notes needs notes; a line break / control character / 2001 characters is refused client-side; a server 400 on notes reads in words', async () => {
    const state = reviewState()
    const root = await mountView(state)
    await readyReview(root, { conclusion: 'handled_with_notes' })
    const gap = () => q(root, 'stock-prep-refresh-change-review-why')?.getAttribute('data-gap')
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(true)
    expect(gap()).toBe('notes')
    expect(q(root, 'stock-prep-refresh-change-review-why')?.textContent).toContain('就要写说明')
    // (An <input type=text> strips LF / CR on its own; U+2028 is the line separator it keeps — the store refuses both.)
    for (const [notes, words] of [[`第一行${String.fromCharCode(0x2028)}第二行`, '只能是一行'],[`说明${String.fromCharCode(7)}`, '只能是一行'], ['x'.repeat(2001), '不能超过 2000 字']] as const) {
      // The input's maxlength stops typing at 2000; a value set past it (a paste in some browsers) is still refused.
      const input = q(root, 'stock-prep-refresh-change-review-notes') as HTMLInputElement
      input.removeAttribute('maxlength')
      await typeInto(root, 'stock-prep-refresh-change-review-notes', notes)
      expect(control(root, 'stock-prep-refresh-change-review-complete').disabled, JSON.stringify(notes.slice(0, 12))).toBe(true)
      expect(q(root, 'stock-prep-refresh-change-review-why')?.textContent).toContain(words)
    }
    await typeInto(root, 'stock-prep-refresh-change-review-notes', '已通知采购')
    expect(control(root, 'stock-prep-refresh-change-review-complete').disabled).toBe(false)
    state.postAnswer = { status: 400, body: { ok: false, error: { code: 'STOCK_PREP_REFRESH_INPUT_INVALID', message: 'x', details: { field: 'notes' } } } }
    await click(control(root, 'stock-prep-refresh-change-review-complete'))
    const error = q(root, 'stock-prep-refresh-change-plan-error')
    expect(error?.querySelector('code')?.textContent).toBe('STOCK_PREP_REFRESH_INPUT_INVALID')
    expect(q(root, 'stock-prep-refresh-preview-again'), 'nothing was reviewed').toBeNull()
  })

  it('RV-BLOCKED (C12): an open hold, a confirmed plan, recovery or a live write each disable the review with their reason', async () => {
    const cases: Array<{ token: string; words: string; state: ServerState }> = [
      { token: 'hold_open', words: '还有待确认项', state: reviewState({ holds: [contentHold({ id: 'hold_syn_new' })], status: 'pending_confirmation' }) },
      { token: 'change_plan_pending', words: '还有一份已确认的变更计划', state: reviewState({ confirmed: { id: 'plan_syn_c', status: 'confirmed', recordCount: 1, writeRecordCount: 1, planFingerprint: PLAN_FP, reviewBaselineDigest: null, absorbedChangePlanIds: [], confirmedAt: ISO, confirmedBySelf: true, writtenAt: null, writtenContentDigest: null } }) },
      { token: 'recovery', words: '在等恢复', state: reviewState({ status: 'failed_pending_recovery' }) },
      { token: 'executing', words: '正在写入', state: reviewState({ status: 'executing' }) },
    ]
    for (const entry of cases) {
      teardown(); setup()
      const root = await mountView(entry.state)
      await readyReview(root)
      const line = q(root, 'stock-prep-refresh-change-review-blocked')
      expect(line?.getAttribute('data-block-token'), entry.token).toBe(entry.token)
      expect(line?.textContent, entry.token).toContain(entry.words)
      expect(control(root, 'stock-prep-refresh-change-review-complete').disabled, entry.token).toBe(true)
    }
  })

  it('RV-SELF (C11): the confirmedBySelf note; after a confirm on the same mounted page, the review starts empty', async () => {
    const state = reviewState({ holds: [contentHold()], status: 'pending_confirmation', proposal: serverState().proposal, proposalRecords: serverState().proposalRecords })
    const root = await mountView(state)
    expect(q(root, 'stock-prep-refresh-change-review-self')?.textContent).toContain('这份变更计划是您确认的')
    await readyConfirm(root)
    await click(control(root, 'stock-prep-refresh-change-review-next'))
    await typeInto(root, 'stock-prep-refresh-change-review-typed-project-no', PROJECT)
    await tick(root, '[data-testid="stock-prep-refresh-change-review-conclusion-handled"] input')
    await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
    expect(posts(state, '/change-plans/confirm').length).toBe(1)
    // The review section is still there (the written plan) — and nothing of the confirm carried over to it.
    expect((q(root, 'stock-prep-refresh-change-review-typed-project-no') as HTMLInputElement).value).toBe('')
    expect((root.querySelector('[data-testid="stock-prep-refresh-change-review-conclusion-handled"] input') as HTMLInputElement).checked).toBe(false)
  })

  it('RV-PERMISSION / RV-NEXT: the permission ≠ appointment sentence; 200 ⇒ 复核不代替核对 and 「已执行待核对」 / 「核对」', async () => {
    const state = reviewState()
    const root = await mountView(state)
    expect(q(root, 'stock-prep-refresh-change-review-permission')?.textContent).toContain('以客户的指定为准')
    await readyReview(root)
    await click(control(root, 'stock-prep-refresh-change-review-complete'))
    const block = q(root, 'stock-prep-refresh-preview-again')!
    expect(block.getAttribute('data-preview-again')).toBe('reviewed')
    expect(block.textContent).toContain('复核不代替核对')
    expect(block.textContent).toContain('已执行待核对')
    expect(block.textContent).toContain('「核对」')
    expect(control(root, 'stock-prep-refresh-go-preview').textContent).toContain('去项目备料页')
  })

  it('CP-VALUES: cells, keys and notes show on the page, never in storage, an emit, the error banner, the clipboard or any console call — after a refusal, a 201 confirm and a 200 review; a project switch clears them first', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}))
    const NOTE = 'SYN-NOTE-SENTINEL'
    // Every place a value must never reach: the clipboard, every emit, every console call, both storages.
    const sweep = (leg: string): void => {
      const everywhere = [
        JSON.stringify(h.clipboard.mock.calls),
        JSON.stringify(emitted),
        JSON.stringify(spies.map((spy) => spy.mock.calls)),
      ]
      for (const storage of [window.localStorage, window.sessionStorage]) {
        for (let index = 0; index < storage.length; index += 1) everywhere.push(`${storage.key(index)}=${storage.getItem(storage.key(index) ?? '')}`)
      }
      for (const text of everywhere) {
        expect(text, leg).not.toContain(SENTINEL)
        expect(text, leg).not.toContain(NOTE)
        expect(text, leg).not.toContain('SYN-KEY-1')
      }
    }
    try {
      const state = reviewState({ holds: [contentHold()], status: 'pending_confirmation', proposal: serverState().proposal, proposalRecords: serverState().proposalRecords })
      const viewProps = reactive({ projectNo: PROJECT })
      h.apiFetch.mockImplementation(router(state))
      emitted.length = 0
      app = createApp(defineComponent({ setup: () => () => vh(StockPreparationRefreshQueueView as Component, { scope: SCOPE, projectNo: viewProps.projectNo, onRefreshChanged: (...args: unknown[]) => emitted.push({ event: 'refresh-changed', args }), onNavigateStage: (...args: unknown[]) => emitted.push({ event: 'navigate-stage', args }) }) }))
      app.mount(container!)
      await flush()
      const root = container!
      expect(root.textContent).toContain(SENTINEL)
      await typeInto(root, 'stock-prep-refresh-change-review-notes', NOTE)
      expect((q(root, 'stock-prep-refresh-change-review-notes') as HTMLInputElement).value).toBe(NOTE)
      state.postAnswer = { status: 409, body: { ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', message: SENTINEL, details: { reason: SENTINEL } } } }
      await readyConfirm(root)
      await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
      const banner = q(root, 'stock-prep-refresh-change-plan-error')!
      expect(banner).not.toBeNull()
      expect(banner.textContent).not.toContain(SENTINEL)
      await click(control(root, 'stock-prep-refresh-change-plan-error-copy'))
      expect(h.clipboard).toHaveBeenCalled()
      sweep('after the 409 refusal')
      // Review fix: the SUCCESS branches leave values behind too if anything persists them — a 201 confirm on the same
      // mounted page (the refusal kept the acknowledgement and the typed number), then the same sweep.
      state.postAnswer = null
      expect(control(root, 'stock-prep-refresh-change-plan-confirm').disabled, 'the confirm is offered again').toBe(false)
      await click(control(root, 'stock-prep-refresh-change-plan-confirm'))
      expect(posts(state, '/change-plans/confirm').length, 'a second confirm was sent').toBe(2)
      expect(q(root, 'stock-prep-refresh-preview-again')?.getAttribute('data-preview-again'), 'the 201 landed').toBe('plan_confirmed')
      sweep('after the 201 confirm')
      // A project switch drops every value of the previous one before the next is read.
      viewProps.projectNo = 'SYN-PROJ-0002'
      await nextTick()
      expect(root.textContent).not.toContain(SENTINEL)
      expect(root.textContent).not.toContain(NOTE)
      // Review fix, second leg: a 200 review WITH notes — the notes are the only free text a puller writes, and the
      // review body is their one legitimate exit. Same sweep after the 200.
      teardown(); setup()
      const review = reviewState()
      const reviewRoot = await mountView(review)
      expect(reviewRoot.textContent).toContain(SENTINEL)
      await readyReview(reviewRoot, { conclusion: 'handled_with_notes', notes: NOTE })
      await click(control(reviewRoot, 'stock-prep-refresh-change-review-complete'))
      expect(posts(review, '/change-reviews/complete').map((post) => post.body?.notes), 'the 200 review carried the notes').toEqual([NOTE])
      expect(q(reviewRoot, 'stock-prep-refresh-preview-again')?.getAttribute('data-preview-again'), 'the 200 landed').toBe('reviewed')
      sweep('after the 200 review')
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// CP-ALIGN / CP-RAIL — through the real shell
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

/** A content hold AND a written plan: every one of the three controls is offered. */
function alignState(): ServerState {
  return reviewState({ holds: [contentHold()], status: 'pending_confirmation', proposal: serverState().proposal, proposalRecords: serverState().proposalRecords })
}

describe('CP-ALIGN — the three change-plan controls render for exactly the actors the manifest grants', () => {
  beforeEach(setup)
  afterEach(teardown)

  it('CP-ALIGN: rendered change-plan control ids == visibleStockPrepControls ∩ three, both directions, every actor', async () => {
    for (const id of PLAN_CONTROLS) {
      expect(STOCK_PREP_WORKBENCH_CAPABILITIES.some((capability) => capability.control === id), id).toBe(true)
    }
    let pullerSawAll = false
    for (const actor of ALIGN_ACTORS) {
      teardown(); setup()
      h.permissions = actor.permissions
      h.roles = actor.roles
      h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
      h.apiFetch.mockImplementation(router(alignState()))
      app = createApp(StockPreparationWorkspace as Component)
      app.mount(container!)
      await flush(14)
      const rendered = PLAN_CONTROLS.filter((id) => container!.querySelector(`[data-testid="${id}"]`) !== null)
      const granted = visibleStockPrepControls({ roles: actor.roles, permissions: actor.permissions }).filter((id) => PLAN_CONTROLS.includes(id))
      expect(rendered.sort(), actor.name).toEqual(granted.sort())
      const settings = ['stock-prep-project-material-change-rules-status', 'stock-prep-project-material-change-rules-set']
      const allowed = visibleStockPrepControls({ roles: actor.roles, permissions: actor.permissions })
      expect(settings.filter(id => q(container!, id)), actor.name).toEqual(settings.filter(id => allowed.includes(id)))
      if (granted.length === PLAN_CONTROLS.length) pullerSawAll = true
    }
    // The positive control: at least one actor sees all three (the fixture offers every control).
    expect(pullerSawAll).toBe(true)
  })

  it('CP-RAIL: the rail badge counts holds + pending reviews for a puller (2 + 1 = 3); none for the floor', async () => {
    const state = reviewState({ holds: [contentHold(), contentHold({ id: 'hold_syn_c9', fingerprint: '9'.repeat(63) + '1' })], status: 'pending_confirmation', proposal: serverState().proposal, proposalRecords: serverState().proposalRecords })
    h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
    h.apiFetch.mockImplementation(router(state))
    app = createApp(StockPreparationWorkspace as Component)
    app.mount(container!)
    await flush(14)
    expect(container!.querySelector('[data-testid="stock-prep-rail-count-refresh-queue"]')?.textContent?.trim()).toBe('3')
    teardown(); setup()
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.route.query = { tab: 'refresh-queue', projectNo: PROJECT }
    h.apiFetch.mockImplementation(router(alignState()))
    app = createApp(StockPreparationWorkspace as Component)
    app.mount(container!)
    await flush(14)
    expect(container!.querySelector('[data-testid="stock-prep-rail-count-refresh-queue"]')).toBeNull()
    expect(container!.querySelector('[data-testid="stock-prep-tab-refresh-queue"]')).toBeNull()
  })
})

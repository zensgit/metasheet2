// 备料工作台 browser-verification FIXTURES — the synthetic world the real components render against.
//
// WHY A ROUTE TABLE RATHER THAN A MODULE MOCK. The whole point of this lane is that the PRODUCTION
// components, the production services and the production `apiFetch` all run unmodified; the only
// thing swapped out is the network. So every response below is shaped exactly the way the plugin's
// own routes shape theirs (`{ ok, data }` envelopes for the integration routes, a BARE object for the
// platform app-catalog route — see installPlan.ts's own note on that asymmetry), and the components
// parse them with their own parsers.
//
// VALUES-FREE, AND SYNTHETIC ON PURPOSE. Nothing here is customer data or is derived from it:
// project numbers are `SYN-PROJ-000n`, names are 「示例项目 A/B」, part-shaped strings are
// `SYN-PART-*`, the tenant is `syn-tenant`, and no host, IP, mailbox, token or credential appears in
// any payload. A spec that asserts a copied-to-clipboard string is values-free can therefore assert
// it against THIS vocabulary and mean it.
//
// AN UNMOCKED ROUTE IS A FAILURE, NOT A FALLTHROUGH. The catch-all answers 404
// `VERIFY_UNMOCKED_ROUTE` and records the path, so a component that grows a new read shows up as a
// visible refusal in the spec that owns it rather than as a silent hit against the Vite dev-server's
// `/api` proxy (which would 502/ECONNREFUSED and look like an unrelated flake).
//
// ...with one KNOWN HOLE, stated so nobody reads the tripwire as stronger than it is: a request the
// page starts and nobody awaits (the project board's fire-and-forget `GET …/handoff`, for instance)
// can still be in flight when the test body ends. Playwright tears the route table down with the
// test, so that one request reaches the dev-server proxy and prints an `ECONNREFUSED 127.0.0.1:7778`
// line in the webServer log — visible, harmless, and NOT recorded in `unmocked`. It is a race at
// teardown, not a gap in the table; the fix would be a spec that waits for a read whose result the
// product itself does not wait for, which is a worse trade.
import type { Page, Route } from '@playwright/test'

// ---------------------------------------------------------------------------
// The synthetic vocabulary. Every business-shaped string in this file is one of these.
// ---------------------------------------------------------------------------

export const SYN_TENANT_ID = 'syn-tenant'
export const SYN_PROJECT_A = 'SYN-PROJ-0001'
export const SYN_PROJECT_B = 'SYN-PROJ-0002'
export const SYN_PROJECT_A_NAME = '示例项目 A'
export const SYN_PROJECT_B_NAME = '示例项目 B'
export const SYN_DECISION_ID = 'syn-decision-0001'
/** The registered external data source ①a asks about. A NAME, never a host — see synDataSources. */
export const SYN_DATA_SOURCE_ID = 'syn-datasource-0001'
export const SYN_DATA_SOURCE_NAME = '示例数据源 A'
export const SYN_FINGERPRINT = 'synfingerprint0001'
/** R67 ④: the one background dry-run job id this world ever hands out. */
export const SYN_DRY_RUN_JOB_ID = 'syn-dry-run-job-0001'

/**
 * The five fixture worlds.
 *
 *   fresh        —— 未装完. Preflight NOT ready with exactly one `http` blocker and one `env`
 *                   blocker (the pair I-8/I-9 splits on), a provisioned project directory whose
 *                   confirmation LEDGER is missing (the `ledger_missing` dead end P0-4 closes),
 *                   and NO registered data source — so 向导①a reads 「需要别人做」 rather than ✔.
 *   ready        —— 装完. Preflight ready, two projects, one of them carrying three pending
 *                   decisions, a board with missing components, and audit rows to read back.
 *   readerOnly   —— the values-free `stock-prep:read` queue watcher's world: the directory read is
 *                   refused the way the server refuses a principal with no tenant of its own, and
 *                   `/api/data-sources` is refused the way `rbacGuard('data_sources','read')`
 *                   refuses a principal holding no such code — ①a's 「? 看不到」, not 「没登记」.
 *   defaults500  —— the manifest/defaults read 500s. Everything else answers, so the spec can tell
 *                   「这一页读不到清单」 apart from 「整页坏了」.
 *   noProjects   —— 装完, but the operator's directory is empty: the `no_projects` home empty state.
 *   governed     —— 备料分批拉取第一期 step 4 PR-7: `ready`, but project A is a GOVERNED pilot project whose pull is
 *                   suspended — the board's `refresh` stanza says pending_confirmation with two open holds, and
 *                   「拉取待确认」 lists them (one candidate over two pair pages, one relationship to re-confirm).
 *                   Every other world's board answers `not_governed` (the real server shape since PR-5).
 *   governedChangePlan —— 备料分批拉取第一期 step 5 PR-9: project A is a governed pilot with ONE open content change
 *                   (`content_change`); 「拉取待确认」's 「变更计划」 proposes it as one plan, and the confirm resolves it.
 *   governedReview —— PR-9: project A has NO hold and one WRITTEN change awaiting its review (two record pages of one
 *                   row each, confirmed by this actor); after the review the board says 已执行待核对 (the 「核对」 step).
 *   governedRecovery —— 备料分批拉取第一期 step 6a-3 (S6-3, R-91): project A is a governed pilot whose last write did
 *                   not finish (失败待恢复); 「拉取待确认」's recovery card lists ONE unfinished execution, its verify
 *                   answers `mixed` with two pending rows, and the close (echoing the verify digest) leaves the project
 *                   已执行待核对. The pull-batch switch is OFF here: no `batch` key anywhere (N-SWITCH).
 *   pullBatch    —— 批次标识 BI-3 (R-65): `ready`, with the pull-batch switch ON — project A's board carries the
 *                   `pullBatch` stanza (ready, latest 第2批（2026-11-08）, 2 batches, captured rule 按物料). Every other
 *                   world's board sends NO `pullBatch` key (the switch-off shape), so their DOM is unchanged.
 */
export type StockPrepScenario = 'fresh' | 'ready' | 'readerOnly' | 'defaults500' | 'noProjects' | 'governed' | 'governedChangePlan' | 'governedReview' | 'governedRecovery' | 'pullBatch'

export interface StockPrepRouteOptions {
  /**
   * `/api/admin/roles` is `requiresAdmin` server-side (F10), so the wizard's step ⑤ reads it and gets
   * a 403 for a `stock-prep:admin` holder. 'forbidden' is that account's world; 'ok' is a platform
   * administrator's. Separate from the scenario because it is a fact about the PRINCIPAL, not about
   * how far the deployment got.
   */
  roleCatalog?: 'ok' | 'forbidden'
  /** The source preflight's verdict when the wizard's 「检查这个源」 is pressed. */
  sourceVerdict?: 'go' | 'no-go'
}

export interface StockPrepApiCall {
  method: string
  path: string
  search: string
  url: string
}

export interface StockPrepRouteLog {
  /** Every `/api/**` request the page issued, in order. */
  calls: StockPrepApiCall[]
  /** `METHOD /path` for every request no responder claimed. Must stay empty in a passing spec. */
  unmocked: string[]
  /** How many times a path ENDING in `suffix` was requested with this method. */
  count(method: string, suffix: string): number
  /** Every full URL whose path ends in `suffix`, in order — for query-string assertions. */
  urls(suffix: string): string[]
}

// ---------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------

function envelope(data: unknown): string {
  return JSON.stringify({ ok: true, data })
}

function refusal(code: string, reason?: string): string {
  return JSON.stringify({ ok: false, error: { code, details: reason ? { reason } : undefined } })
}

/**
 * `GET /api/data-sources`'s list projection, as `DataSourceManager.listDataSources` shapes it:
 * `{ id, name, type, connected }` plus `ownerId` (management metadata a platform admin sees).
 *
 * NO `connection` subtree and no credential of any kind — not because this fixture is being careful,
 * but because the production route does not return one either (credentials are write-only across the
 * wire, A1). `type` is the only field the wizard's ①a actually reads: `dataSourceRegistry.ts`
 * projects the list down to a state and two integers before anything renders, so a NAME planted here
 * has no path to the DOM — which is exactly what the spec's values-free assertions rely on.
 */
function synDataSources(state: ScenarioState): Record<string, unknown> {
  return {
    items: state.dataSources,
    total: state.dataSources.length,
  }
}

function synDataSourceRow(): Record<string, unknown> {
  return {
    id: SYN_DATA_SOURCE_ID,
    name: SYN_DATA_SOURCE_NAME,
    // A RELATIONAL type on purpose: `STOCK_PREP_SQL_DATA_SOURCE_TYPES` counts postgres/postgresql/
    // sqlserver/mysql and skips `http`/`plm`, so an `http` row here would leave ①a reading
    // 「需要别人做」 and quietly turn every ✔ assertion into a vacuous one.
    type: 'sqlserver',
    ownerId: 'syn-owner-0001',
    connected: true,
  }
}

function synManifest(): Record<string, unknown> {
  return {
    id: 'stock-preparation',
    displayName: '备料工作台(合成夹具)',
    version: '0.0.0-synthetic',
    valueStatement: '合成验收数据 —— 不含任何真实部署或客户信息。',
    permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin'],
    permissionPolicy: {
      automaticHolders: [],
      note: '合成夹具:装好之后不会自动授予任何人。',
    },
    objects: [
      {
        id: 'syn_main',
        name: '备料主表(合成)',
        displayNames: { 'zh-CN': '备料主表(合成)', en: 'Synthetic prep main table' },
        objectIdPolicy: 'fixed',
        objectId: 'plm_stock_preparation_main',
        objectIdNamespace: 'plm_stock_preparation',
        columnCount: 7,
        ensure: {
          idempotent: true,
          method: 'POST',
          path: '/api/integration/stock-preparation/target/ensure',
          permission: 'admin',
        },
        note: '合成对象,仅供浏览器验收使用。',
      },
      {
        id: 'syn_ledger',
        name: '确认账本(合成)',
        displayNames: { 'zh-CN': '确认账本(合成)', en: 'Synthetic confirmation ledger' },
        objectIdPolicy: 'fixed',
        objectId: 'plm_stock_preparation_decisions',
        objectIdNamespace: 'plm_stock_preparation',
        columnCount: 11,
        ensure: {
          idempotent: true,
          method: 'POST',
          path: '/api/integration/stock-preparation/confirmation-decisions/ensure',
          permission: 'admin',
        },
        note: '合成对象,仅供浏览器验收使用。',
      },
    ],
    configSurfaces: [
      {
        id: 'syn_customer_pack_file',
        name: '客户列清单文件(合成)',
        kind: 'deployment-data-file',
        envVar: 'STOCK_PREPARATION_CUSTOMER_PACK_FILE',
        committed: false,
        note: '合成夹具:这类内容只放在部署机上,本页没有也不应该有输入框。',
      },
    ],
    posture: {
      mode: 'synthetic',
      installerMayModify: false,
      note: '合成夹具:四条硬边界全部关闭。',
      entries: [
        { id: 'syn_fence_write', expectedState: 'off', what: '合成边界:对外写入' },
        { id: 'syn_fence_sql', expectedState: 'off', what: '合成边界:原始 SQL 入口' },
      ],
    },
    acceptance: {
      verifiedBy: { script: 'scripts/ops/synthetic-acceptance.mjs', note: '合成脚本名,不存在于仓库。' },
      criteria: [
        { id: 'SYN-01', statement: '合成验收条目一。' },
        { id: 'SYN-02', statement: '合成验收条目二。' },
      ],
    },
  }
}

/** The `http` blocker — the one the wizard's own 「开始安装」 can supply (I-8). */
const SYN_HTTP_BLOCKER = Object.freeze({
  code: 'STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY',
  what: 'confirmation ledger object is not provisioned',
  fix: Object.freeze({
    kind: 'http' as const,
    run: 'POST /api/integration/stock-preparation/confirmation-decisions/ensure',
    method: 'POST',
    path: '/api/integration/stock-preparation/confirmation-decisions/ensure',
  }),
})

/** The `env` blocker — deployment-machine data, so NO fix button may exist for it (I-9). */
const SYN_ENV_BLOCKER = Object.freeze({
  code: 'STOCK_PREP_CUSTOMER_PACK_NOT_CONFIGURED',
  what: 'customer pack file is not configured for this deployment',
  fix: Object.freeze({
    kind: 'env' as const,
    run: 'STOCK_PREPARATION_CUSTOMER_PACK_FILE=/opt/synthetic/pack.json',
    name: 'STOCK_PREPARATION_CUSTOMER_PACK_FILE',
  }),
})

function synPreflight(ready: boolean): Record<string, unknown> {
  return {
    ready,
    blockerCount: ready ? 0 : 2,
    blockers: ready ? [] : [SYN_HTTP_BLOCKER, SYN_ENV_BLOCKER],
    posture: {
      syn_fence_write: { state: 'off' },
      syn_fence_sql: { state: 'off' },
    },
    checks: { sandboxWriteAuthorization: { droppedNonNamespaceEntries: 0 } },
  }
}

function synProjectRow(input: {
  projectNo: string
  projectName: string
  pendingDecisionCount: number
  heldLineCount: number
  readyLineCount: number
}): Record<string, unknown> {
  return {
    projectId: `syn-project-${input.projectNo.toLowerCase()}`,
    projectNo: input.projectNo,
    projectName: input.projectName,
    projectStatus: 'active',
    lastSyncRunId: 'syn-run-0001',
    snapshotBatchCount: 1,
    openExceptionCount: 0,
    heldLineCount: input.heldLineCount,
    readyLineCount: input.readyLineCount,
    pendingDecisionCount: input.pendingDecisionCount,
    sources: ['mvp'],
    lastChangedFromPlmAt: '2026-09-05T06:20:00.000Z',
    lastChangedFromPlmBounded: false,
    lastExportAt: null,
  }
}

function synDirectory(state: ScenarioState): Record<string, unknown> {
  return {
    tenantId: SYN_TENANT_ID,
    directoryReady: state.directoryReady,
    ledgerReady: state.ledgerReady,
    projectCount: state.projects.length,
    pendingProjectCount: state.projects.filter((row) => (row.pendingDecisionCount as number) > 0).length,
    projects: state.projects,
    pullTargetReady: true,
    directoryMayBeIncomplete: false,
    pullTargetScanCapped: false,
    lastExportAtMayBeIncomplete: false,
  }
}

function synDecisionRow(): Record<string, unknown> {
  return {
    decisionId: SYN_DECISION_ID,
    // The ONE conflict type the confirm endpoint can act on — anything else renders disabled.
    conflictType: 'duplicate_expanded_key',
    status: 'pending',
    resolutionAction: null,
    inputFingerprint: SYN_FINGERPRINT,
    sourceRevisionPresent: true,
    confirmedByPresent: false,
    confirmedAtPresent: false,
    notesPresent: false,
    resolvedValuePresent: false,
    resolvedAuxValuePresent: false,
  }
}

function synQueue(rows: Array<Record<string, unknown>>): Record<string, unknown> {
  const pending = rows.filter((row) => row.status === 'pending').length
  const confirmed = rows.filter((row) => row.status === 'confirmed').length
  return {
    rowCount: rows.length,
    byStatus: { pending, confirmed, superseded: 0 },
    byResolutionAction: {},
    parkedCount: 0,
    rows,
  }
}

function synBoard(projectNo: string, state: ScenarioState): Record<string, unknown> {
  const row = state.projects.find((entry) => entry.projectNo === projectNo)
  const pending = typeof row?.pendingDecisionCount === 'number' ? row.pendingDecisionCount : 0
  return {
    tenantId: SYN_TENANT_ID,
    projectId: `syn-project-${projectNo.toLowerCase()}`,
    projectNo,
    projectName: row?.projectName ?? SYN_PROJECT_A_NAME,
    projectStatus: 'active',
    lastSyncRunId: 'syn-run-0001',
    snapshotBatchCount: 1,
    openExceptionCount: 0,
    heldLineCount: typeof row?.heldLineCount === 'number' ? row.heldLineCount : 0,
    readyLineCount: typeof row?.readyLineCount === 'number' ? row.readyLineCount : 0,
    archivedSnapshotPresent: false,
    pullTargetReady: true,
    pulledRowCount: 1240,
    activePulledRowCount: 1240,
    pulledRowCountBounded: false,
    lastChangedFromPlmAt: '2026-09-05T06:20:00.000Z',
    lastChangedFromPlmBounded: false,
    pendingDecisionCount: pending,
    lastExportAt: null,
    fillTarget: { sheetId: 'syn-sheet-0001', viewId: 'syn-view-0001' },
    directoryReady: state.directoryReady,
    ledgerReady: state.ledgerReady,
    // PR-7: the real server shape since PR-5 — `readProjectRefreshState`'s own values-free object. Every world is
    // `not_governed` (the board renders exactly as before) except the governed project of the `governed` world.
    refresh: synRefreshStanza(projectNo, state),
    // 批次标识 BI-3: the board stanza exists ONLY while the switch is on (`readPullBatchBoardStanza`, status.cjs) — here
    // only in the `pullBatch` world, on its one project. Synthetic label; the rule key is S-1's.
    ...(state.pullBatchProjectNo === projectNo
      ? { pullBatch: { enabled: true, ready: true, latest: { label: '第2批（2026-11-08）', batchNo: 2 }, batchCount: 2, paused: null, firstPullBatchRule: 'material' } }
      : {}),
  }
}

/** PR-7: the board's `refresh` stanza (plugins/plugin-integration-core/lib/stock-preparation-refresh-state.cjs). */
function synRefreshStanza(projectNo: string, state: ScenarioState): Record<string, unknown> {
  const counts = (pending: number) => ({ pendingConfirm: pending, confirmable: pending, openExecutions: 0, pendingReviews: 0, continuations: 1 })
  if (state.governedProjectNo !== projectNo) {
    return { readable: true, status: 'not_governed', statusLabel: '未启用', governed: 'none', exportAllowed: true, settled: false, counts: { pendingConfirm: 0, confirmable: 0, openExecutions: 0, pendingReviews: 0, continuations: 0 } }
  }
  // S6-3: the last write did not finish; after the recovery close the project is written-not-checked.
  if (state.recoveryPending) {
    return state.recoveryClosed
      ? { readable: true, status: 'executed_pending_settlement', statusLabel: '已执行待核对', governed: 'pilot', exportAllowed: false, settled: false, counts: { pendingConfirm: 0, confirmable: 0, openExecutions: 0, pendingReviews: 0, continuations: 0 } }
      : { readable: true, status: 'failed_pending_recovery', statusLabel: '失败待恢复', governed: 'pilot', exportAllowed: false, settled: false, counts: { pendingConfirm: 0, confirmable: 0, openExecutions: 1, pendingReviews: 0, continuations: 0 } }
  }
  // PR-9: a written change awaiting its review; after the review the project is written-not-checked (复核 ≠ 核对).
  if (state.reviewPlan) {
    return state.reviewDone
      ? { readable: true, status: 'executed_pending_settlement', statusLabel: '已执行待核对', governed: 'pilot', exportAllowed: false, settled: false, counts: { pendingConfirm: 0, confirmable: 0, openExecutions: 0, pendingReviews: 0, continuations: 0 } }
      : { readable: true, status: 'change_pending_review', statusLabel: '变更待复核', governed: 'pilot', exportAllowed: false, settled: false, counts: { pendingConfirm: 0, confirmable: 0, openExecutions: 0, pendingReviews: 1, continuations: 0 } }
  }
  const open = state.refreshHolds.length
  return open > 0
    ? { readable: true, status: 'pending_confirmation', statusLabel: '待确认', governed: 'pilot', exportAllowed: false, settled: false, counts: counts(open) }
    : { readable: true, status: 'confirmed_pending_execution', statusLabel: '已确认待执行', governed: 'pilot', exportAllowed: false, settled: false, counts: counts(0) }
}

/** PR-7: synthetic hold payloads, shaped like the PR-4 route's `holdPayload` (values: SYN-PART-* only). */
function synComparison(): Record<string, unknown> {
  return {
    outcome: 'match',
    items: [{ relativePath: [], componentSourceId: 'SYN-PART-0001', root: true, fields: { componentCode: { item: 1, status: 'equal', old: 'SYN-PART-0001', new: 'SYN-PART-0001' } } }],
    parentEdgeUsage: null,
  }
}

function synCandidateHold(): Record<string, unknown> {
  return {
    id: 'syn-hold-candidate-0001',
    kind: 'continuation_candidate',
    status: 'open',
    confirmable: true,
    notConfirmableReason: null,
    shapeToken: 'moved_under_new_parent',
    runbookOnly: false,
    continuationId: null,
    fingerprint: 'a'.repeat(64),
    comparisonFingerprint: 'b'.repeat(64),
    evidenceFingerprint: 'c'.repeat(64),
    pairingFingerprint: 'd'.repeat(64),
    openedAt: '2026-10-26T00:00:00.000Z',
    lastSeenAt: '2026-10-26T00:00:00.000Z',
    history: 'history_unknown',
    candidates: [{ candidateId: 'd'.repeat(64), pairs: [{ relativePath: [], componentSourceId: 'SYN-PART-0001' }], comparison: synComparison(), history: 'history_unknown' }],
    verification: null,
    contentChanges: [],
    detail: null,
    pairPage: { index: 0, count: 2, size: 200, next: 1 },
  }
}

function synRelationshipHold(): Record<string, unknown> {
  return {
    id: 'syn-hold-relationship-0001',
    kind: 'relationship_reconfirm',
    status: 'open',
    confirmable: true,
    notConfirmableReason: null,
    shapeToken: null,
    runbookOnly: false,
    continuationId: 'syn-continuation-0001',
    fingerprint: 'e'.repeat(64),
    comparisonFingerprint: 'f'.repeat(64),
    evidenceFingerprint: '1'.repeat(64),
    pairingFingerprint: null,
    openedAt: '2026-10-26T00:00:00.000Z',
    lastSeenAt: '2026-10-26T00:00:00.000Z',
    history: 'relationship_snapshot',
    candidates: [],
    verification: { verdict: 'new_position_removed', statusReason: 'new_position_removed', steps: {}, pairs: [], comparison: synComparison(), demand: null, componentNewPositionCount: 0 },
    contentChanges: [],
    detail: null,
    pairPage: { index: 0, count: 1, size: 200, next: null },
  }
}

/** PR-9: one machine-column content change (decisions.cjs `holdPayload`'s content_change branch; values SYN-* only). */
function synContentHold(): Record<string, unknown> {
  return {
    id: 'syn-hold-content-0001',
    kind: 'content_change',
    status: 'open',
    confirmable: false,
    notConfirmableReason: 'needs_step5',
    shapeToken: null,
    runbookOnly: false,
    continuationId: null,
    fingerprint: '2'.repeat(64),
    comparisonFingerprint: null,
    evidenceFingerprint: null,
    pairingFingerprint: null,
    openedAt: '2026-11-06T00:00:00.000Z',
    lastSeenAt: '2026-11-06T00:00:00.000Z',
    history: 'history_unknown',
    candidates: [],
    verification: null,
    contentChanges: [{ recordId: 'syn-record-0001', recordVersion: 3, key: 'SYN-KEY-0001', reason: 'plm_system_refresh', fields: { totalQuantity: { before: 4, after: 6 } }, inContinuation: null, humanColumnsPresent: { procurementReply: true } }],
    detail: null,
    pairPage: { index: 0, count: 1, size: 200, next: null },
  }
}

const SYN_HOLD_SET = '9'.repeat(64)
const SYN_PLAN_FINGERPRINT = '3'.repeat(64)
const SYN_SOURCE_DIGEST = '4'.repeat(64)
const SYN_WRITTEN_DIGEST = '5'.repeat(64)
const SYN_RECEIPT_ID = '0123456789abcdef0123456789abcdef'
/** The fixture's own record page size for the written plan (two pages of one row), so page 2 must be walked. */
const SYN_REVIEW_PAGE_SIZE = 1

/** PR-9: the governed world's synthetic written plan (decisions.cjs `planView`, key for key). */
function synReviewPlanHeader(): Record<string, unknown> {
  return {
    id: 'syn-change-plan-0001',
    status: 'written',
    recordCount: 2,
    writeRecordCount: 2,
    planFingerprint: SYN_PLAN_FINGERPRINT,
    reviewBaselineDigest: null,
    absorbedChangePlanIds: [],
    confirmedAt: '2026-11-06T00:00:00.000Z',
    confirmedBySelf: true,
    writtenAt: '2026-11-06T00:10:00.000Z',
    writtenContentDigest: SYN_WRITTEN_DIGEST,
  }
}

function synReviewRecords(): Array<Record<string, unknown>> {
  return [1, 2].map((index) => ({
    recordId: `syn-record-000${index}`,
    key: `SYN-KEY-000${index}`,
    root: index === 1,
    inContinuation: null,
    present: true,
    humanColumnsPresent: { procurementReply: index === 1, notes: false },
    fields: { totalQuantity: { baseline: 4, before: 4, after: 6, reviewOnly: false, current: 6 } },
  }))
}

/** PR-9: the ONE receipt the page threads — the holds' pair pages and the written plan's record pages. */
function synReceipt(projectNo: string, state: ScenarioState): Record<string, unknown> | null {
  if (state.governedProjectNo !== projectNo) return null
  const holds: Record<string, unknown> = {}
  for (const hold of state.refreshHolds) {
    const count = (hold.pairPage as { count: number }).count
    const served = state.refreshServed[String(hold.id)] ?? []
    holds[String(hold.id)] = { pageCount: count, pagesServed: served.slice().sort(), complete: served.length >= count }
  }
  if (state.reviewPlan && !state.reviewDone) {
    const count = Math.ceil(synReviewRecords().length / SYN_REVIEW_PAGE_SIZE)
    holds['syn-change-plan-0001'] = { pageCount: count, pagesServed: state.reviewServed.slice().sort(), complete: state.reviewServed.length >= count }
  }
  return { id: SYN_RECEIPT_ID, expiresAt: '2026-11-07T00:00:00.000Z', holds }
}

function synPage<T>(list: T[], cursor: number, size: number): { slice: T[]; page: { index: number; count: number; size: number; next: number | null } } {
  const count = Math.max(1, Math.ceil(list.length / size))
  return { slice: cursor < count ? list.slice(cursor * size, cursor * size + size) : [], page: { index: cursor, count, size, next: cursor + 1 < count ? cursor + 1 : null } }
}

/**
 * PR-9: `GET …/refresh/change-plans/current` (decisions.cjs `readChangePlanCurrent`, key for key). EVERY world answers
 * it — a project the world does not govern gets the empty proposal and no receipt — so no world can leave it unmocked.
 */
function synChangePlanPage(projectNo: string, url: URL, state: ScenarioState): Record<string, unknown> {
  const governed = state.governedProjectNo === projectNo
  const stanza = synRefreshStanza(projectNo, state)
  const refresh = { readable: true, status: stanza.status, governed: stanza.governed, counts: stanza.counts, pilot: governed, holdSetFingerprint: governed ? SYN_HOLD_SET : null, decisionVersion: 1 }
  const cursor = Number(url.searchParams.get('recordCursor') ?? 0)
  const contentHolds = governed ? state.refreshHolds.filter((hold) => hold.kind === 'content_change') : []
  const proposalRecords = contentHolds.map((hold) => {
    const change = (hold.contentChanges as Array<Record<string, unknown>>)[0]
    return { recordId: change.recordId, key: change.key, root: true, inContinuation: null, fields: change.fields, present: true, humanColumnsPresent: { procurementReply: true, notes: false } }
  })
  const proposalPage = synPage(proposalRecords, cursor, 100)
  const proposal = {
    blocked: contentHolds.length > 0 ? null : 'no_content_hold',
    holdIds: contentHolds.map((hold) => String(hold.id)).sort(),
    holdSetFingerprint: governed ? SYN_HOLD_SET : null,
    planFingerprint: contentHolds.length > 0 ? SYN_PLAN_FINGERPRINT : null,
    sourceContentDigest: governed ? SYN_SOURCE_DIGEST : null,
    recordCount: proposalRecords.length,
    structureHoldOpen: false,
    runbookHoldOpen: false,
    candidates: [],
    recordPage: proposalPage.page,
    records: proposalPage.slice,
  }
  let written: Record<string, unknown> | null = null
  if (governed && state.reviewPlan && !state.reviewDone) {
    const writtenPage = synPage(synReviewRecords(), cursor, SYN_REVIEW_PAGE_SIZE)
    if (cursor < writtenPage.page.count) state.reviewServed = Array.from(new Set([...state.reviewServed, cursor]))
    written = { ...synReviewPlanHeader(), currentContentDigest: SYN_WRITTEN_DIGEST, contentMatchesWrite: true, recordPage: writtenPage.page, records: writtenPage.slice }
  }
  const confirmed = governed && state.changePlanConfirmed
    ? { ...synReviewPlanHeader(), id: 'syn-change-plan-0002', status: 'confirmed', writtenAt: null, writtenContentDigest: null, recordPage: synPage([], cursor, 100).page, records: [] }
    : null
  return { refresh, proposal, current: { confirmed, written }, readReceipt: written ? synReceipt(projectNo, state) : null }
}

/** PR-9: a body must name only the server's closed keys (http-routes.cjs `VALID_STOCK_PREPARATION_REFRESH_CHANGE_*`). */
const SYN_CHANGE_PLAN_CONFIRM_KEYS = ['tenantId', 'confirmProjectNo', 'holdIds', 'holdSetFingerprint', 'planFingerprint', 'sourceContentDigest', 'readReceipt', 'candidates']
const SYN_CHANGE_REVIEW_KEYS = ['tenantId', 'confirmProjectNo', 'changePlanId', 'contentDigest', 'conclusion', 'notes', 'readReceipt']

function synBodyProblem(body: Record<string, unknown>, allowed: string[], expected: Record<string, unknown>): string | null {
  const extra = Object.keys(body).filter((key) => !allowed.includes(key))
  if (extra.length > 0) return `unexpected key(s): ${extra.join(', ')}`
  for (const [key, value] of Object.entries(expected)) {
    if (JSON.stringify(body[key]) !== JSON.stringify(value)) return `${key} does not echo the page`
  }
  return null
}

// ── S6-3: the recovery card's three routes (execution-recovery.cjs `listExecutionsRead` / `recoveryReportOf` /
// `pendingPageOf`, the store's close answer; every value synthetic, SYN-* only) ─────────────────────────────

const SYN_EXECUTION_ID = 'syn-execution-0001'
/** The closed allow-lists (http-routes.cjs `VALID_STOCK_PREPARATION_REFRESH_RECOVER_KEYS` / `…_CLOSE_UNVERIFIED_KEYS`). */
const SYN_RECOVER_KEYS = ['tenantId', 'confirmProjectNo', 'mode', 'verifyDigest', 'pageCursor']
const SYN_CLOSE_UNVERIFIED_KEYS = ['tenantId', 'confirmProjectNo', 'mode', 'inspectDigest', 'runbookRef', 'acknowledge']

/** Each verify is a fresh in-lease recompute: a fresh digest (the close must echo the LAST one). */
function synVerifyDigest(state: ScenarioState): string {
  return String(state.recoveryVerifies % 10).repeat(64)
}

function synExecutionList(projectNo: string, state: ScenarioState): Record<string, unknown> {
  if (state.governedProjectNo !== projectNo || !state.recoveryPending) return { items: [], nextCursor: null, total: 0 }
  const item = {
    id: SYN_EXECUTION_ID,
    status: state.recoveryClosed ? 'verified_closed' : 'failed',
    verifiedResult: state.recoveryClosed ? 'mixed' : null,
    closedMode: state.recoveryClosed ? 'puller_verified' : null,
    preCloseStatus: state.recoveryClosed ? 'failed' : null,
    startedAt: '2026-11-09T00:00:00.000Z',
    finishedAt: '2026-11-09T00:01:00.000Z',
    verifiedAt: null,
    plannedCounts: { add: 3 },
    counts: { add: 1 },
    written: 1,
    attemptedWrites: 2,
    abortCode: null,
    errorCodes: ['WRITE_FAILED'],
    binding: { continuationCount: 0, changePlanBound: false },
    settlementSubject: true,
    recoverable: !state.recoveryClosed,
  }
  return { items: [item], nextCursor: null, total: 1 }
}

function synRecoveryReport(state: ScenarioState): Record<string, unknown> {
  const counts = { intended: 3, landed: 1, notLanded: 2, diverged: 0, duplicate: 0, vanished: 0, replaced: 0 }
  const zero = { intended: 0, landed: 0, notLanded: 0, diverged: 0, duplicate: 0, vanished: 0, replaced: 0 }
  return {
    executionId: SYN_EXECUTION_ID,
    preStatus: 'failed',
    result: 'mixed',
    counts,
    byKind: { add: { ...counts }, update: { ...zero }, inactive: { ...zero } },
    refusalReasons: [],
    closeAdmissible: true,
    remaining: { add: 2, update: 0, inactive: 0, manualConfirm: 0, suspended: false, holdCount: 0 },
    settlesIfClosedNow: true,
    changePlan: null,
    pending: { total: 2, pageCount: 1 },
    verifyDigest: synVerifyDigest(state),
  }
}

/** PR-7: `GET …/refresh/holds` — page 1 (every hold's pair page 0) or one hold's pair page; the receipt accumulates. */
function synHoldsPage(projectNo: string, url: URL, state: ScenarioState): Record<string, unknown> {
  const governed = state.governedProjectNo === projectNo
  const holdId = url.searchParams.get('holdId')
  const pairCursor = Number(url.searchParams.get('pairCursor') ?? 0)
  let holds = governed ? state.refreshHolds : []
  if (holdId) {
    holds = holds.filter((hold) => hold.id === holdId).map((hold) => {
      const count = (hold.pairPage as { count: number }).count
      return { ...hold, pairPage: { index: pairCursor, count, size: 200, next: pairCursor + 1 < count ? pairCursor + 1 : null } }
    })
    state.refreshServed[holdId] = Array.from(new Set([...(state.refreshServed[holdId] ?? []), pairCursor]))
  } else {
    for (const hold of holds) state.refreshServed[String(hold.id)] = Array.from(new Set([...(state.refreshServed[String(hold.id)] ?? []), 0]))
  }
  const stanza = synRefreshStanza(projectNo, state)
  return {
    refresh: { readable: true, status: stanza.status, governed: stanza.governed, counts: stanza.counts, pilot: governed },
    holdSetFingerprint: governed ? SYN_HOLD_SET : null,
    decisionVersion: 1,
    page: { holds, next: null, limit: 20, pairLimit: 200 },
    // PR-9: the same receipt id the change-plan page threads (holds + the written plan's record pages).
    readReceipt: synReceipt(projectNo, state),
  }
}

function synHandoff(projectNo: string): Record<string, unknown> {
  return {
    configured: false,
    projectNo,
    steps: [],
    stepCount: 0,
    stepIndex: null,
    currentStepKey: null,
    terminal: false,
    completed: false,
    isCurrentHandler: false,
    notifiedStepIndex: null,
    resendableStepKey: null,
    lostStepKeys: [],
    notificationsConfigured: false,
  }
}

function synSourceBinding(bound: boolean): Record<string, unknown> {
  return {
    actionId: 'plm.stock-preparation.pull-bom.v1',
    effectiveExternalSystemId: bound ? 'syn-source-0001' : null,
    effectiveSourceKind: bound ? 'sqlserver' : null,
    origin: bound ? 'persisted' : 'unconfigured',
    persistedBinding: bound
      ? {
        tenantId: SYN_TENANT_ID,
        workspaceId: null,
        actionId: 'plm.stock-preparation.pull-bom.v1',
        externalSystemId: 'syn-source-0001',
        updatedBy: null,
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-09-01T00:00:00.000Z',
      }
      : null,
    effectiveSourceProblem: null,
    takesEffectWithoutRestart: true,
    eligibleSources: [
      {
        externalSystemId: 'syn-source-0001',
        name: '合成只读源 A',
        kind: 'sqlserver',
        kindLabel: { zh: '合成只读源', en: 'Synthetic read-only source' },
        status: 'active',
        role: 'source',
      },
    ],
  }
}

function synSourcePreflight(verdict: 'go' | 'no-go'): Record<string, unknown> {
  const go = verdict === 'go'
  return {
    ok: true,
    verdict,
    externalSystemId: 'syn-source-0001',
    readPlanId: 'syn-read-plan',
    rowCap: 50000,
    checks: {
      reachability: { reachable: true, objectsProbed: 6, objectsAnswered: go ? 6 : 3, failureCode: null },
      projectData: { hasProjectNumbers: go, populatedMatchRows: go ? 12 : 0, exact: true },
      bomData: { hasBomRows: go, bomDetailRows: go ? 340 : 0, bomDetailExact: true },
      bomStore: { store: go ? 'bom-details' : 'conflicted', reason: go ? null : 'synthetic_conflict' },
      topology: {
        detectedBridge: go ? 'order-module' : 'ambiguous',
        configuredBridge: 'order-module',
        matchesConfigured: go,
        bridgeSource: 'measured',
        undecidableAtCap: false,
        rowCap: 50000,
      },
      presetMatch: {
        presetId: go ? 'syn-preset' : null,
        matchedSignatureTables: go ? 6 : 0,
        requiredSignatureTables: 6,
        reason: go ? null : 'no_signature_match',
      },
      quantityField: { dictionaryEnabledRows: 0 },
      pullDelegation: { evaluated: true, available: true, bindingShape: 'syn-shape', reason: null },
    },
    blockers: go ? [] : [{ code: 'SOURCE_TOPOLOGY_MISMATCH' }],
    warnings: [],
    probes: [
      { object: 'SynProjectTable', columns: ['SynProjectNo', 'SynProjectName'], rowCount: 12 },
      { object: 'SynBomTable', columns: ['SynPartNo', 'SynQty'], rowCount: 340 },
    ],
  }
}

function synRoleCatalog(): Record<string, unknown> {
  return {
    items: [
      {
        id: 'syn-role-operator',
        name: '合成一线角色',
        permissions: ['stock-prep:read', 'stock-prep:operate'],
        memberCount: 6,
      },
      { id: 'admin', name: '平台管理员', permissions: ['integration:admin'], memberCount: 2 },
      { id: 'syn-role-unrelated', name: '合成无关角色', permissions: ['calendar:read'], memberCount: 3 },
    ],
  }
}

function synAuditEntries(): Array<Record<string, unknown>> {
  return [
    {
      id: 'syn-audit-0003',
      createdAt: '2026-09-07T14:10:00.000Z',
      action: 'prep_line_export',
      actor: 'syn-user-self',
      subjectId: null,
      mode: 'synthetic',
      workspaceId: null,
      detail: { syntheticRowCount: 12 },
    },
    {
      id: 'syn-audit-0002',
      createdAt: '2026-09-07T13:48:00.000Z',
      action: 'exception_resolve',
      actor: 'syn-user-other',
      subjectId: null,
      mode: 'synthetic',
      workspaceId: null,
      detail: {},
    },
    {
      id: 'syn-audit-0001',
      createdAt: '2026-09-07T01:02:00.000Z',
      action: 'source_binding_set',
      actor: 'syn-user-other',
      subjectId: null,
      mode: 'synthetic',
      workspaceId: null,
      detail: {},
    },
  ]
}

// ---------------------------------------------------------------------------
// Scenario state — mutable, because a few of the acceptance items are about what happens AFTER an
// action (对账 → 队列自动重读, 就地确认 → 空态换成 nothing_pending).
// ---------------------------------------------------------------------------

interface ScenarioState {
  scenario: StockPrepScenario
  directoryReady: boolean
  ledgerReady: boolean
  preflightReady: boolean
  /** Refuse the operator directory the way the server refuses a principal with no tenant of its own. */
  directoryRefusal: string | null
  projects: Array<Record<string, unknown>>
  queueRows: Array<Record<string, unknown>>
  roleCatalog: 'ok' | 'forbidden'
  sourceVerdict: 'go' | 'no-go'
  manifestStatus: number
  /** What `GET /api/data-sources` lists — 向导①a's only evidence. */
  dataSources: Array<Record<string, unknown>>
  /** Non-null makes that route refuse, which is ①a's 「? 看不到」 third state. */
  dataSourceRefusal: string | null
  /** R67 ④: set by the first background dry-run enqueue; until then the poll finds no job. */
  dryRunJobStarted: boolean
  /** PR-7: the project whose pull is suspended (governed world only), and its open holds. */
  governedProjectNo: string | null
  refreshHolds: Array<Record<string, unknown>>
  /** PR-7: pair pages served per hold (the read receipt the holds route issues). */
  refreshServed: Record<string, number[]>
  /** PR-9: the governed project has a written change awaiting review (governedReview), and whether it was reviewed. */
  reviewPlan: boolean
  reviewDone: boolean
  /** PR-9: the written plan's record pages served (the receipt's pseudo-hold entry). */
  reviewServed: number[]
  /** PR-9: a change plan was confirmed (governedChangePlan, after the confirm). */
  changePlanConfirmed: boolean
  /** 批次标识 BI-3: the project whose board carries the pull-batch stanza (pullBatch world only; null = switch off). */
  pullBatchProjectNo: string | null
  /** S6-3: the governed project's last write did not finish (governedRecovery), whether it was closed, verify count. */
  recoveryPending: boolean
  recoveryClosed: boolean
  recoveryVerifies: number
}

function createScenarioState(scenario: StockPrepScenario, options: StockPrepRouteOptions): ScenarioState {
  const base: ScenarioState = {
    scenario,
    directoryReady: true,
    ledgerReady: true,
    preflightReady: true,
    directoryRefusal: null,
    projects: [],
    queueRows: [],
    roleCatalog: options.roleCatalog ?? 'ok',
    sourceVerdict: options.sourceVerdict ?? 'go',
    manifestStatus: 200,
    dataSources: [synDataSourceRow()],
    dataSourceRefusal: null,
    dryRunJobStarted: false,
    governedProjectNo: null,
    refreshHolds: [],
    refreshServed: {},
    reviewPlan: false,
    reviewDone: false,
    reviewServed: [],
    changePlanConfirmed: false,
    pullBatchProjectNo: null,
    recoveryPending: false,
    recoveryClosed: false,
    recoveryVerifies: 0,
  }

  if (scenario === 'fresh') {
    // 未装完:目录建好了、账本还没有 —— `ledger_missing` 的准确形状。
    return {
      ...base,
      preflightReady: false,
      ledgerReady: false,
      // 未装完 —— nothing registered under 数据工厂 · 连接管理 yet. This is the branch that makes
      // ①a a REAL assertion rather than a constant ✔ in every scenario.
      dataSources: [],
      projects: [
        synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME, pendingDecisionCount: 0, heldLineCount: 0, readyLineCount: 0 }),
        synProjectRow({ projectNo: SYN_PROJECT_B, projectName: SYN_PROJECT_B_NAME, pendingDecisionCount: 0, heldLineCount: 0, readyLineCount: 0 }),
      ],
      queueRows: [],
    }
  }

  if (scenario === 'readerOnly') {
    return {
      ...base,
      directoryRefusal: 'OPERATOR_SCOPE_TENANT_REQUIRED',
      // A `stock-prep:read` watcher holds no `data_sources:read`, so the registry route refuses
      // them exactly like the server does. ①a reads 「? 看不到」 — never 「还没登记」.
      dataSourceRefusal: 'FORBIDDEN',
      dataSources: [],
      projects: [],
      queueRows: [],
    }
  }

  if (scenario === 'defaults500') {
    return {
      ...base,
      manifestStatus: 500,
      preflightReady: false,
      projects: [
        synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME, pendingDecisionCount: 0, heldLineCount: 0, readyLineCount: 0 }),
      ],
    }
  }

  if (scenario === 'noProjects') {
    return { ...base, projects: [], queueRows: [] }
  }

  if (scenario === 'governedRecovery') {
    return {
      ...base,
      projects: [
        synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME, pendingDecisionCount: 0, heldLineCount: 0, readyLineCount: 1240 }),
      ],
      queueRows: [],
      governedProjectNo: SYN_PROJECT_A,
      recoveryPending: true,
    }
  }

  if (scenario === 'governedChangePlan' || scenario === 'governedReview') {
    return {
      ...base,
      projects: [
        synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME, pendingDecisionCount: scenario === 'governedChangePlan' ? 1 : 0, heldLineCount: 0, readyLineCount: 1240 }),
      ],
      queueRows: [],
      governedProjectNo: SYN_PROJECT_A,
      refreshHolds: scenario === 'governedChangePlan' ? [synContentHold()] : [],
      reviewPlan: scenario === 'governedReview',
    }
  }

  if (scenario === 'governed') {
    return {
      ...base,
      projects: [
        synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME, pendingDecisionCount: 2, heldLineCount: 0, readyLineCount: 1240 }),
      ],
      queueRows: [],
      governedProjectNo: SYN_PROJECT_A,
      refreshHolds: [synCandidateHold(), synRelationshipHold()],
    }
  }

  // ready (and pullBatch: the same world with the pull-batch switch on for project A)
  return {
    ...base,
    pullBatchProjectNo: scenario === 'pullBatch' ? SYN_PROJECT_A : null,
    projects: [
      synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME, pendingDecisionCount: 3, heldLineCount: 0, readyLineCount: 1240 }),
      synProjectRow({ projectNo: SYN_PROJECT_B, projectName: SYN_PROJECT_B_NAME, pendingDecisionCount: 0, heldLineCount: 7, readyLineCount: 860 }),
    ],
    queueRows: [synDecisionRow()],
  }
}

// ---------------------------------------------------------------------------
// The route table
// ---------------------------------------------------------------------------

type Responder = (input: { route: Route; url: URL; state: ScenarioState }) => Promise<void>

function json(route: Route, status: number, body: string): Promise<void> {
  return route.fulfill({ status, contentType: 'application/json', body })
}

/**
 * EXACT-MATCH, not prefix-match. `resolveResponder` compares `path === entry.path`, so ORDER IS
 * IRRELEVANT here and a prefix like `/confirmation-decisions` can never shadow
 * `/confirmation-decisions/confirm`. (An earlier note claimed the opposite — "longest-prefix-first"
 * — which would have sent anyone adding a prefix rule down a road where their rule never fires and
 * the request lands on the `VERIFY_UNMOCKED_ROUTE` 404 instead.) The two genuinely pattern-shaped
 * routes are handled below, explicitly, by `BOARD_PATTERN` / `TABLE_ACTION_PATTERN`.
 */
const ROUTES: Array<{ method: string; path: string; respond: Responder }> = [
  {
    method: 'GET',
    path: '/api/platform/apps/stock-preparation',
    respond: ({ route, state }) => (state.manifestStatus === 200
      ? json(route, 200, JSON.stringify(synManifest()))
      // The catalog is a core-backend router: a BARE payload, and a failure is a bare failure too.
      : json(route, state.manifestStatus, JSON.stringify({ error: 'SYNTHETIC_MANIFEST_FAILURE' }))),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/preflight',
    respond: ({ route, state }) => json(route, 200, envelope(synPreflight(state.preflightReady))),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/operator/projects',
    respond: ({ route, state }) => (state.directoryRefusal
      ? json(route, 403, refusal(state.directoryRefusal))
      : json(route, 200, envelope(synDirectory(state)))),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/confirmation-decisions/readiness',
    respond: ({ route, state }) => json(route, 200, envelope({ ready: state.ledgerReady })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/confirmation-decisions/value-entry',
    respond: ({ route, url }) => json(route, 200, envelope({
      decisionId: url.searchParams.get('decisionId') ?? SYN_DECISION_ID,
      conflictType: 'duplicate_expanded_key',
      status: 'pending',
      resolutionAction: null,
      inputFingerprint: SYN_FINGERPRINT,
      valueEntry: { resolvedValue: 'SYN-VALUE-01', resolvedAuxValue: 'SYN-AUX-01', notes: '合成备注' },
    })),
  },
  {
    method: 'POST',
    path: '/api/integration/stock-preparation/confirmation-decisions/confirm',
    respond: ({ route, state }) => {
      // 就地确认之后队列真的空了 —— 这正是 P1-3 要证明的那一步。
      state.queueRows = []
      for (const project of state.projects) {
        if (project.projectNo === SYN_PROJECT_A) project.pendingDecisionCount = 0
      }
      return json(route, 200, envelope({ ok: true, status: 'confirmed', resolutionAction: 'keep_multiple_rows' }))
    },
  },
  {
    method: 'POST',
    path: '/api/integration/stock-preparation/confirmation-decisions/ensure',
    respond: ({ route, state }) => {
      state.ledgerReady = true
      return json(route, 200, envelope({ ensured: true }))
    },
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/confirmation-decisions',
    respond: ({ route, state }) => json(route, 200, envelope(synQueue(state.queueRows))),
  },
  {
    method: 'POST',
    path: '/api/integration/stock-preparation/handoff/advance',
    respond: ({ route }) => json(route, 501, refusal('STOCK_PREPARATION_HANDOFF_NOT_CONFIGURED')),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/handoff',
    respond: ({ route, url }) => json(route, 200, envelope(synHandoff(url.searchParams.get('projectNo') ?? ''))),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/source-binding',
    respond: ({ route, state }) => json(route, 200, envelope(synSourceBinding(state.scenario !== 'readerOnly'))),
  },
  {
    method: 'POST',
    path: '/api/integration/stock-preparation/source-binding',
    respond: ({ route }) => json(route, 200, envelope({
      actionId: 'plm.stock-preparation.pull-bom.v1',
      binding: {
        tenantId: SYN_TENANT_ID,
        workspaceId: null,
        actionId: 'plm.stock-preparation.pull-bom.v1',
        externalSystemId: 'syn-source-0001',
        updatedBy: null,
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-09-08T00:00:00.000Z',
      },
      changed: true,
      takesEffectWithoutRestart: true,
    })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/source-preflight',
    respond: ({ route, state }) => json(route, 200, envelope(synSourcePreflight(state.sourceVerdict))),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/customer-packs/installs',
    respond: ({ route }) => json(route, 200, envelope({
      objectId: 'plm_stock_preparation_main',
      rowCount: 1,
      installs: [{
        packId: 'syn-pack',
        packVersion: '0.0.0-synthetic',
        mode: 'synthetic',
        status: 'installed',
        fieldCount: 7,
        installedFields: ['syn_field_a', 'syn_field_b'],
        warnings: [],
        lastInstallAt: '2026-09-05T00:00:00.000Z',
      }],
    })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/customer-packs',
    respond: ({ route }) => json(route, 200, envelope({
      packCount: 1,
      packs: [{
        packId: 'syn-pack',
        packVersion: '0.0.0-synthetic',
        targetObjectId: 'plm_stock_preparation_main',
        extensionFields: [{ id: 'syn_field_a', type: 'text', ownership: 'customer', preserveOnRefresh: true }],
      }],
    })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/target/readiness',
    respond: ({ route }) => json(route, 200, envelope({
      ready: true,
      mode: 'canonical',
      targetBindingAvailable: true,
      evidence: { missingFields: [], fieldCounts: { total: 7 } },
    })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/sandbox-target/readiness',
    respond: ({ route }) => json(route, 200, envelope({
      ready: true,
      mode: 'sandbox',
      targetBindingAvailable: true,
      evidence: { missingFields: [], fieldCounts: { total: 7 } },
    })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/audit',
    respond: ({ route }) => json(route, 200, envelope({ rowCount: 3, entries: synAuditEntries() })),
  },
  {
    // S2 (#6286): the board's home face lists the project sheets on first render and the pull panel probes
    // one project's sheet before a run. The acceptance deployment keeps MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
    // OFF, so the server answers the switch-off refusal with zero IO; the web client treats it as 'disabled'
    // and renders the pre-S2 surface. Mocking the real answer keeps the P0/P1 scenarios on the old flow.
    method: 'GET',
    path: '/api/integration/stock-preparation/project-targets',
    respond: ({ route }) => json(route, 404, refusal('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')),
  },
  {
    // S3 (R-37): 今天要处理's 「刷新项目总览」. Rendered only once the list above answered (switch on), so the
    // switch-off lanes never press it — answered anyway with the same switch-off refusal, so a component
    // that grows a first-render call to it stays on the old surface instead of hitting VERIFY_UNMOCKED_ROUTE.
    method: 'POST',
    path: '/api/integration/stock-preparation/project-overview/refresh',
    respond: ({ route }) => json(route, 404, refusal('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')),
  },
  {
    // S3 fix round 1 (R6): 「建立项目总览」 (PULL). Like the refresh it renders only once the list answered with
    // the switch on, so the switch-off lanes never press it — answered with the same refusal regardless.
    method: 'POST',
    path: '/api/integration/stock-preparation/project-overview/ensure',
    respond: ({ route }) => json(route, 404, refusal('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')),
  },
  {
    // S5b (R-39): the workbench-admin shell reads the members page once on first render to decide whether
    // the 「成员与权限」 rail item exists. The acceptance deployment keeps STOCK_PREP_MEMBERS_PAGE_ENABLED
    // OFF, so the server answers the switch-off refusal with zero IO and the item stays hidden.
    method: 'GET',
    path: '/api/integration/stock-preparation/members',
    respond: ({ route }) => json(route, 404, refusal('STOCK_PREP_MEMBERS_PAGE_DISABLED')),
  },
  {
    // 批次标识 BI-7 (R-65; ruling C6): 数据来源与体检's pull-batch settings panel reads its settings once on first render
    // (stock-prep:admin). The acceptance deployment keeps STOCK_PREP_PULL_BATCH_ENABLED OFF, so the server answers the
    // switch-off refusal with zero IO and the panel renders nothing. Its two POSTs never fire with the panel invisible.
    method: 'GET',
    path: '/api/integration/stock-preparation/pull-batch/settings',
    respond: ({ route }) => json(route, 404, refusal('STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED')),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/prep-lines/export',
    respond: ({ route }) => route.fulfill({
      status: 200,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      headers: {
        'Content-Disposition': 'attachment; filename="syn-export.xlsx"',
        'X-Stock-Prep-Export-Row-Count': '12',
      },
      body: 'SYNTHETIC-XLSX',
    }),
  },
  {
    // 向导①a「登记外接数据源」(2026-09-10). A CORE-BACKEND route, so the envelope is the core
    // `{ ok, data }` shape and `data.items` is what `data-sources/api.ts` `listDataSources` reads.
    // Refused rather than empty in `readerOnly`: the two are different answers to ①a, and a fixture
    // that collapsed them would let the 「看不到≠没完成」 branch rot untested.
    method: 'GET',
    path: '/api/data-sources',
    respond: ({ route, state }) => (state.dataSourceRefusal
      ? json(route, 403, refusal(state.dataSourceRefusal))
      : json(route, 200, envelope(synDataSources(state)))),
  },
  {
    method: 'GET',
    path: '/api/admin/roles',
    respond: ({ route, state }) => (state.roleCatalog === 'ok'
      ? json(route, 200, JSON.stringify({ ok: true, data: synRoleCatalog() }))
      : json(route, 403, JSON.stringify({ ok: false, error: { code: 'FORBIDDEN' } }))),
  },
]

/** `/projects/<no>/board` and the table-action run steps need a pattern rather than a literal. */
// PR B: `…/target/pilot` (GET state + readiness, POST enable) answers the same switch-off refusal; the board
// reads it lazily (only for an ADMIN, only after the sheet state said active), so the lanes never reach it.
// 人工补充行 B4 (R-68): `…/target/manual-rows` (GET the switch + the last pull's reminder, POST set) — the project sync
// panel reads it for an ADMIN as soon as it is about a project; with the acceptance deployment's switch off the server
// answers the same refusal, and the panel shows nothing (the pre-B4 surface).
const PROJECT_TARGET_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/target(?:\/(?:archive|restore|project-fields|pilot|manual-rows))?$/
/** S3 (R-37): the project-level columns — GET and PATCH (fix round 1, R9) on `…/target/project-fields`. */
const PROJECT_FIELDS_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/target\/project-fields$/
const BOARD_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/board$/
/** PR-7: the puller's six routes under `…/projects/:projectNo/refresh/…` (PR-4). */
// PR-9: plus the change plan's three (`change-plans/current`, `change-plans/confirm`, `change-reviews/complete`).
const REFRESH_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/refresh\/(holds|holds\/([^/]+)\/(evidence|keep)|change-plans\/current|change-plans\/confirm|change-reviews\/complete|continuations\/confirm|continuations\/([^/]+)(\/end)?)$/
/** S6-3: the recovery card's three routes (S6-2): the executions list, recover (verify / close), close-unverified. */
const EXECUTIONS_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/refresh\/executions(?:\/([^/]+)\/(recover|close-unverified))?$/
const TABLE_ACTION_PATTERN = /^\/api\/integration\/table-actions\/([^/]+)\/(.+)$/

function resolveResponder(method: string, path: string): Responder | null {
  for (const entry of ROUTES) {
    if (entry.method === method && path === entry.path) return entry.respond
  }
  if (((method === 'GET' || method === 'POST') && PROJECT_TARGET_PATTERN.test(path))
    || (method === 'PATCH' && PROJECT_FIELDS_PATTERN.test(path))) {
    // Switch off in the acceptance deployment: every project-sheet route answers the same refusal (S1 §8),
    // the S3 project-fields pair included (GET is lazy — only after the sheet state said active/archived —
    // so the switch-off lanes never reach it; it is answered all the same).
    return ({ route }) => json(route, 404, refusal('STOCK_PREPARATION_PROJECT_SHEETS_DISABLED'))
  }
  // S6-3: the recovery card. The list answers every world (empty outside governedRecovery — though the page reads it
  // only while 失败待恢复); a verify / close checks its body against the closed allow-list and the typed number.
  if (EXECUTIONS_PATTERN.test(path)) {
    const match = EXECUTIONS_PATTERN.exec(path)!
    const projectNo = decodeURIComponent(match[1])
    if (method === 'GET' && !match[2]) {
      return ({ route, state }) => json(route, 200, envelope(synExecutionList(projectNo, state)))
    }
    if (method === 'POST' && match[2] && match[3] === 'recover') {
      return async ({ route, state }) => {
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>
        const problem = synBodyProblem(body, SYN_RECOVER_KEYS, { confirmProjectNo: projectNo })
        if (problem || decodeURIComponent(match[2]) !== SYN_EXECUTION_ID || !state.recoveryPending || state.recoveryClosed) {
          await json(route, problem ? 400 : 404, refusal(problem ? 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' : 'STOCK_PREP_REFRESH_EXECUTION_NOT_FOUND'))
          return
        }
        if (body.mode === 'verify') {
          state.recoveryVerifies += 1
          await json(route, 200, envelope({
            operation: 'verify',
            report: synRecoveryReport(state),
            pending: {
              pageIndex: 0,
              entries: [
                { decisionIndex: 1, kind: 'add', class: 'not_landed', componentCode: 'SYN-PART-0002', componentName: 'SYN-PART-NAME-0002', sourceGone: false },
                { decisionIndex: 2, kind: 'add', class: 'not_landed', componentCode: 'SYN-PART-0003', componentName: 'SYN-PART-NAME-0003', sourceGone: true },
              ],
              nextCursor: null,
            },
          }))
          return
        }
        if (body.mode === 'close' && body.verifyDigest === synVerifyDigest(state) && state.recoveryVerifies > 0) {
          state.recoveryClosed = true
          await json(route, 200, envelope({ operation: 'close', executionId: SYN_EXECUTION_ID, closed: true, closedMode: 'puller_verified', preStatus: 'failed', result: 'mixed', transparent: false, settlementSubject: true, continuationsConsumed: 0, changePlan: null, settled: false, decisionVersion: 5, generationBumped: true, nextStep: 'preview_again' }))
          return
        }
        await json(route, 409, refusal('STOCK_PREP_REFRESH_RECOVERY_STALE'))
      }
    }
    if (method === 'POST' && match[2] && match[3] === 'close-unverified') {
      return async ({ route }) => {
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>
        const problem = synBodyProblem(body, SYN_CLOSE_UNVERIFIED_KEYS, { confirmProjectNo: projectNo })
        // The acceptance actors never reach the runbook close (ADMIN tier); answered all the same.
        await json(route, problem ? 400 : 403, refusal(problem ? 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' : 'FORBIDDEN'))
      }
    }
  }
  // PR-7: 「拉取待确认」's six routes. A project the world does not govern answers the not-governed page (no
  // receipt, no holds); every decision answers `nextStep: 'preview_again'` and resolves the hold it decided.
  if (REFRESH_PATTERN.test(path)) {
    const match = REFRESH_PATTERN.exec(path)!
    const projectNo = decodeURIComponent(match[1])
    const tail = match[2]
    if (method === 'GET' && tail === 'holds') {
      return ({ route, url, state }) => json(route, 200, envelope(synHoldsPage(projectNo, url, state)))
    }
    // PR-9: the change plan — read in every world; the confirm and the review check their bodies against the page.
    if (method === 'GET' && tail === 'change-plans/current') {
      return ({ route, url, state }) => json(route, 200, envelope(synChangePlanPage(projectNo, url, state)))
    }
    if (method === 'POST' && tail === 'change-plans/confirm') {
      return async ({ route, state }) => {
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>
        const holdIds = state.refreshHolds.filter((hold) => hold.kind === 'content_change').map((hold) => String(hold.id)).sort()
        const problem = synBodyProblem(body, SYN_CHANGE_PLAN_CONFIRM_KEYS, { confirmProjectNo: projectNo, holdIds, holdSetFingerprint: SYN_HOLD_SET, planFingerprint: SYN_PLAN_FINGERPRINT, sourceContentDigest: SYN_SOURCE_DIGEST, readReceipt: SYN_RECEIPT_ID })
        if (problem) {
          await json(route, 400, refusal('STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'))
          return
        }
        state.refreshHolds = state.refreshHolds.filter((hold) => hold.kind !== 'content_change')
        state.changePlanConfirmed = true
        await json(route, 201, envelope({ changePlanId: 'syn-change-plan-0002', recordCount: 1, holdCount: holdIds.length, continuationIds: [], decisionVersion: 2, generation: 2, state: 'confirmed_pending_execution', nextStep: 'preview_again' }))
      }
    }
    if (method === 'POST' && tail === 'change-reviews/complete') {
      return async ({ route, state }) => {
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>
        const problem = synBodyProblem(body, SYN_CHANGE_REVIEW_KEYS, { confirmProjectNo: projectNo, changePlanId: 'syn-change-plan-0001', contentDigest: SYN_WRITTEN_DIGEST, readReceipt: SYN_RECEIPT_ID })
        const pagesRead = state.reviewServed.length >= Math.ceil(synReviewRecords().length / SYN_REVIEW_PAGE_SIZE)
        if (problem || !pagesRead || !['handled', 'handled_with_notes'].includes(String(body.conclusion))) {
          await json(route, problem ? 400 : 409, refusal(problem ? 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' : 'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE', problem ? undefined : 'pages_missing'))
          return
        }
        state.reviewDone = true
        await json(route, 200, envelope({ changePlanId: 'syn-change-plan-0001', status: 'reviewed', recordCount: 2, reviewedContentDigest: SYN_WRITTEN_DIGEST, decisionVersion: 3, nextStep: 'preview_again' }))
      }
    }
    if (method === 'GET' && match[4] === 'evidence') {
      return ({ route }) => json(route, 200, envelope({ holdId: match[3], kind: 'continuation_candidate', status: 'open', current: { observations: [{ role: 'old_root', componentSourceId: 'SYN-PART-0001' }], completeness: { status: 'complete' } }, history: { status: 'history_unknown' }, next: null }))
    }
    if (method === 'POST' && match[4] === 'keep') {
      return ({ route }) => json(route, 200, envelope({ kept: true, holdId: match[3] }))
    }
    if (method === 'POST' && tail === 'continuations/confirm') {
      return async ({ route, state }) => {
        const body = JSON.parse(route.request().postData() ?? '{}') as { holdId?: string }
        state.refreshHolds = state.refreshHolds.filter((hold) => hold.id !== body.holdId)
        await json(route, 201, envelope({ continuationId: 'syn-continuation-0002', revision: 1, state: 'confirmed_pending_execution', nextStep: 'preview_again' }))
      }
    }
    if (method === 'GET' && match[5] && !match[6]) {
      return ({ route }) => json(route, 200, envelope({ continuation: { id: match[5], status: 'needs_reconfirmation', revision: 2, statusReason: 'new_position_removed' }, members: [{ recordId: 'syn-record-0001' }], holds: [] }))
    }
    if (method === 'POST' && match[5] && match[6]) {
      return async ({ route, state }) => {
        state.refreshHolds = state.refreshHolds.filter((hold) => hold.continuationId !== match[5])
        await json(route, 200, envelope({ continuationId: match[5], status: 'ended', endedOutcome: 'release_to_normal_refresh', nextStep: 'preview_again' }))
      }
    }
  }
  if (method === 'GET' && BOARD_PATTERN.test(path)) {
    return ({ route, state }) => {
      const projectNo = decodeURIComponent(BOARD_PATTERN.exec(path)![1])
      const known = state.projects.some((row) => row.projectNo === projectNo)
      if (!known) return json(route, 404, refusal('STOCK_PREPARATION_PROJECT_NOT_FOUND'))
      return json(route, 200, envelope(synBoard(projectNo, state)))
    }
  }
  // R67 ④: the background dry-run lane. The poll (GET) finds nothing until a page enqueues — so a
  // mount that only asks 「is a trial of this project still running?」 is answered 「no」 — and the
  // finished job carries exactly what the synchronous route's generic answer below always carried.
  if (method === 'GET' && TABLE_ACTION_PATTERN.test(path) && TABLE_ACTION_PATTERN.exec(path)![2] === 'dry-run-jobs') {
    return ({ route, state }) => (state.dryRunJobStarted
      ? json(route, 200, envelope({
        jobId: SYN_DRY_RUN_JOB_ID,
        status: 'succeeded',
        startedAt: '2026-10-19T00:00:00.000Z',
        finishedAt: '2026-10-19T00:00:01.000Z',
        elapsedMs: 1000,
        result: { ok: true, step: 'dry-run', synthetic: true },
      }))
      : json(route, 404, refusal('STOCK_PREPARATION_DRY_RUN_JOB_NOT_FOUND')))
  }
  if (method === 'POST' && TABLE_ACTION_PATTERN.test(path)) {
    const step = TABLE_ACTION_PATTERN.exec(path)![2]
    return ({ route, state }) => {
      if (step === 'dry-run-jobs') {
        state.dryRunJobStarted = true
        return json(route, 202, envelope({ jobId: SYN_DRY_RUN_JOB_ID, status: 'running', startedAt: '2026-10-19T00:00:00.000Z', finishedAt: null, elapsedMs: 0 }))
      }
      if (step === 'confirmation-decisions/reconcile') {
        // 对账成功之后队列必须被重新读一次 —— P0-9 就是靠这个断言的。
        return json(route, 200, envelope({ scanned: 1, pending: state.queueRows.length }))
      }
      return json(route, 200, envelope({ ok: true, step, synthetic: true }))
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Installation
// ---------------------------------------------------------------------------

/**
 * Route every `/api/**` request this page makes to the synthetic world above.
 *
 * Call it BEFORE `page.goto`. The returned log is live: it keeps filling as the page runs, so a spec
 * can assert 「这次动作之后队列又读了一遍」 by counting entries rather than by waiting on a timer.
 */
export async function installStockPrepRoutes(
  page: Page,
  scenario: StockPrepScenario,
  options: StockPrepRouteOptions = {},
): Promise<StockPrepRouteLog> {
  const state = createScenarioState(scenario, options)
  const calls: StockPrepApiCall[] = []
  const unmocked: string[] = []

  // Vite also serves source modules such as /src/multitable/api/client.ts.
  // Mock only the API root so those modules still load in the real browser.
  await page.route(url => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    calls.push({ method, path: url.pathname, search: url.search, url: request.url() })

    const responder = resolveResponder(method, url.pathname)
    if (!responder) {
      unmocked.push(`${method} ${url.pathname}`)
      await json(route, 404, refusal('VERIFY_UNMOCKED_ROUTE'))
      return
    }
    await responder({ route, url, state })
  })

  return {
    calls,
    unmocked,
    count(method: string, suffix: string): number {
      return calls.filter((call) => call.method === method && call.path.endsWith(suffix)).length
    },
    urls(suffix: string): string[] {
      return calls.filter((call) => call.path.endsWith(suffix)).map((call) => call.url)
    },
  }
}

// ---------------------------------------------------------------------------
// G1 的可证伪判据 —— 数「解析之后真的被主色填充的按钮」,不是数类名
// ---------------------------------------------------------------------------
//
// 设计稿 §1.2 写的是「任一屏截图里 --ms-color-primary 填充的按钮 ≤ 1」。jsdom 数得到 class 名,却
// 不知道 `--ms-color-primary` 解析成了什么,更看不见别处的样式表把某个 chip 刷成了主色 —— 这两个
// helper 是那一半只有真浏览器答得出来的证据。它们住在 fixtures 里给每一条需要的 lane 用例共用,而
// 不是留在某一个 spec 文件里当私有函数:P2-1 的 G1 一度只有类名证据,正是因为这段代码只在 P0 那个
// 文件里、别的 lane 够不着,而两处注释却都声称它被浏览器证过了。

/** `--ms-color-primary` as the token sheet resolves it — read from the page, never retyped here. */
export async function primaryFillRgb(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--ms-color-primary)'
    document.body.appendChild(probe)
    const value = getComputedStyle(probe).backgroundColor
    probe.remove()
    return value
  })
}

/**
 * Every rendered `<button>` inside `root` whose RESOLVED background is the primary fill.
 *
 * `stopBeforeSelector` narrows the count to the DOM段 BEFORE that element. Document order, not
 * coordinates: a viewport-relative "above the fold" test would move with the browser window, while
 * 「工作区顶部」 is a structural place on that page (everything above 从 PLM 拉取).
 *
 * Returns -1 when `rootSelector` matches nothing, so a spec cannot read a missing subtree as
 * 「零个主按钮,通过」.
 */
export async function primaryFilledButtonCount(
  page: Page,
  rootSelector: string,
  stopBeforeSelector?: string,
): Promise<number> {
  const primary = await primaryFillRgb(page)
  return page.evaluate(({ rootSelector: root, stopBeforeSelector: stop, primary: fill }) => {
    const container = document.querySelector(root)
    if (!container) return -1
    const boundary = stop ? container.querySelector(stop) : null
    let count = 0
    for (const button of Array.from(container.querySelectorAll('button'))) {
      if (boundary) {
        const precedesBoundary = Boolean(
          boundary.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_PRECEDING,
        )
        if (!precedesBoundary) continue
      }
      const style = getComputedStyle(button)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      if (style.backgroundColor === fill) count += 1
    }
    return count
  }, { rootSelector, stopBeforeSelector, primary })
}

export const STOCK_PREP_HARNESS = '/verification/stock-prep-workbench-harness.html'

export type StockPrepActor = 'reader' | 'operator' | 'stockadmin' | 'platform' | 'puller'

export interface StockPrepOpenOptions {
  actor: StockPrepActor
  scenario: StockPrepScenario
  /** `?tab=` — the shell's deep link into one rail item. Omit to land wherever D2 lands this actor. */
  tab?: string
  /** `?projectNo=` — §2.3's 首页 ⇄ 工作区 state bit. */
  projectNo?: string
  /**
   * Any FURTHER query parameters the shared link carries — P2-1's 项目查询 owns four of its own
   * (`q` / `status` / `source` / `sel`). Kept as an open bag rather than four named options because
   * the harness passes the whole query through verbatim anyway; a named option per state bit would
   * be a second place to keep that list in step.
   */
  query?: Record<string, string>
  routes?: StockPrepRouteOptions
}

/**
 * Install the fixture world, open the harness, and wait until the shell has actually painted a
 * panel. Returns the live route log.
 *
 * The wait is on the RAIL rather than on a timer: `stock-prep-tabs` renders unconditionally (the
 * D2 landing hold suspends the panel, never the rail), so it is the earliest honest "the shell is
 * up" signal, and every spec below then waits on whichever panel it is about.
 */
export async function openStockPrepHarness(
  page: Page,
  options: StockPrepOpenOptions,
): Promise<StockPrepRouteLog> {
  const log = await installStockPrepRoutes(page, options.scenario, options.routes ?? {})
  // A SECOND `openStockPrepHarness` on the same `page` (P0-01 and P1-04 both do it) is a fresh
  // document but the SAME origin, so it inherits everything the first run wrote — including
  // `metasheet.stockPrep.operatorHomeMemory.v2:<tenant>:<principal>`, which the board writes on every
  // project visit. Nothing reads it on the landing screen today, so the leak is currently harmless;
  // that is exactly the kind of "harmless today" that turns into a red on an unrelated PR later.
  // Wiped here so every `open` starts from the same state as the first one in its test.
  await page.evaluate(() => {
    try {
      localStorage.clear()
      sessionStorage.clear()
    } catch {
      // `about:blank` has no accessible storage — nothing to clear, and nothing to report.
    }
  })
  const query = new URLSearchParams({ actor: options.actor, scenario: options.scenario })
  if (options.tab) query.set('tab', options.tab)
  if (options.projectNo) query.set('projectNo', options.projectNo)
  for (const [key, value] of Object.entries(options.query ?? {})) query.set(key, value)
  await page.goto(`${STOCK_PREP_HARNESS}?${query.toString()}`)
  await page.waitForFunction(
    () => (window as unknown as { __STOCK_PREP_READY__?: boolean }).__STOCK_PREP_READY__ === true,
  )
  await page.locator('[data-testid="stock-prep-tabs"]').waitFor({ state: 'attached' })
  return log
}

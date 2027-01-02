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
import { defineComponent, h, ref, type Component } from 'vue'
import type { StockPreparationSnapshotDispatchHistory } from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'

// ---------------------------------------------------------------------------
// The synthetic vocabulary. Every business-shaped string in this file is one of these.
// ---------------------------------------------------------------------------

export const SYN_TENANT_ID = 'syn-tenant'
export const SYN_PROJECT_A = 'SYN-PROJ-0001'
export const SYN_PROJECT_B = 'SYN-PROJ-0002'
export const SYN_PROJECT_A_NAME = '示例项目 A'
export const SYN_PROJECT_B_NAME = '示例项目 B'
export const SYN_INVENTORY_REMAINING_MS = 23 * 60 * 60 * 1000
export const SYN_DECISION_ID = 'syn-decision-0001'
export const SYN_DISPATCH_RECORD_ID = 'syn-record:0003'
export const SYN_INDEPENDENT_INCREMENT_RECORD_ID = 'syn-record:0010'
export const SYN_RENEWED_INCREMENT_RECORD_ID = 'syn-record:0012'
export const SYN_HIDDEN_DISPATCH_RECORD_ID = 'syn-record:0004'
export const SYN_DISPATCH_FILL_PROGRESS_PATH =
  '/api/multitable/sheets/syn-sheet-a/stock-prep-fill-progress'
export const SYN_REGISTERED_DISPATCH_TARGET = {
  projectNo: SYN_PROJECT_A,
  sheetId: 'syn-sheet-a',
  registrationId: 'syn-registration-a',
}
export const SYN_REGISTERED_TODO_VIEW_ID = 'syn-todo-a'
/** The registered external data source ①a asks about. A NAME, never a host — see synDataSources. */
export const SYN_DATA_SOURCE_ID = 'syn-datasource-0001'
export const SYN_DATA_SOURCE_NAME = '示例数据源 A'
export const SYN_FINGERPRINT = 'synfingerprint0001'
/** R67 ④: the one background dry-run job id this world ever hands out. */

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
 *                   「物料变更确认」 lists them (one candidate over two pair pages, one relationship to re-confirm).
 *                   Every other world's board answers `not_governed` (the real server shape since PR-5).
 *   governedChangePlan —— 备料分批拉取第一期 step 5 PR-9: project A is a governed pilot with ONE open content change
 *                   (`content_change`); 「物料变更确认」's 「变更计划」 proposes it as one plan, and the confirm resolves it.
 *   governedBasisChoice —— 第三批收到 6 件，原需求 2 件与第二批独立需求 5 件仍分开比较。
 *   governedCoveredSupplement —— 上批补至 5 件，本批来源仍为 5 件，另一项继续暂缓。
 *   governedMixedReduction —— 旧型号 4 件、新型号 2 件，本批来源总量改为 5 件。
 *   governedMixedReview —— 两个独立订单收到相同的 12 条物料变化，规格规则各自保存。
 *   governedSpecOnly —— 项目只有一项需核对的规格变化，数量不变。
 *   governedReview —— PR-9: project A has NO hold and one WRITTEN change awaiting its review (two record pages of one
 *                   row each, confirmed by this actor); after the review the board says 已执行待核对 (the 「核对」 step).
 *   governedRecovery —— 备料分批拉取第一期 step 6a-3 (S6-3, R-91): project A is a governed pilot whose last write did
 *                   not finish (失败待恢复); 「物料变更确认」's recovery card lists ONE unfinished execution, its verify
 *                   answers `mixed` with two pending rows, and the close (echoing the verify digest) leaves the project
 *                   已执行待核对. The pull-batch switch is OFF here: no `batch` key anywhere (N-SWITCH).
 *   archivedReceipts —— 两份完整快照。第三批接收两行，只有第二行有下发回执。
 *   pullBatch    —— 批次标识 BI-3 (R-65): `ready`, with the pull-batch switch ON — project A's board carries the
 *                   `pullBatch` stanza (ready, latest 第2批（2026-11-08）, 2 batches, captured rule 按物料). Every other
 *                   world's board sends NO `pullBatch` key (the switch-off shape), so their DOM is unchanged.
 */
export type StockPrepScenario = 'fresh' | 'ready' | 'readerOnly' | 'defaults500' | 'noProjects' | 'governed'
  | 'governedChangePlan' | 'governedProtectedReduction' | 'governedBasisChoice' | 'governedCoveredSupplement'
  | 'governedMixedReduction' | 'governedMixedReview' | 'governedSpecOnly' | 'governedReview' | 'governedRecovery' | 'pullBatch' | 'archivedReceipts'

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
  /** An optional deterministic pause for the old batch in the archive switch test. */
  beforeReceivedLines?: (snapshotBatchId: string) => Promise<void>
  /** The newest archived batch records a protected-spec confirmation and deferral without any dispatch. */
  archivedProtectedSpecReview?: boolean
  /** The newest batch contains one specification write, with no dispatch. */
  archivedAppliedSpecChange?: boolean
  /** The newest batch contains one name write, with no dispatch. */
  archivedAppliedNameChange?: boolean
  /** Opt in to registered receipts, and control the registration read when the receipt is opened. */
  dispatchTargetStatus?: () => 'active' | 'replaced' | 'withdrawn'
  /** The host may hide the registered pending view or deny access to it independently of the project. */
  dispatchPendingViewStatus?: () => 'available' | 'missing' | 'denied'
  /** A two-receipt batch with one visible record, before or after the process role fills it. */
  dispatchFillProgressStatus?: () => 'visible' | 'completed' | 'forbidden'
  /** Keep a sibling deferred in the basis-choice world, then expose its next batch on reread. */
  deferredDispatchNextBatch?: () => boolean
  /** The first selected dispatch meets a project lock while another operator finishes the unrelated sibling. */
  selectedDispatchProjectConflict?: boolean | 'other-dispatched'
  /** The specification-only row has a purchasing completion marker and whole-plan confirmation is refused. */
  protectedSpecChange?: boolean
  /** After confirmation, the next preview finds a department completion and reopens this specification change. */
  reopenProtectedSpecOnPreview?: boolean | 'name-and-spec'
  /** Confirm two ordinary specification rows, then let the test mark an original row complete before preview. */
  completedOriginalSpecRow?: () => boolean
  /** Start from the reopened second batch and find a new specification after the operator defers it. */
  changeProtectedSpecOnNextPreview?: boolean
  /** Start after the independent sibling was dispatched and the mixed-model reduction was deferred. */
  changeMixedReductionOnNextPreview?: boolean
  /** Both models in the mixed demand are marked complete, leaving no verified reducible quantity. */
  fullyProtectedReduction?: boolean
  reductionPreflight?: boolean
  restoredQuantityReview?: boolean
  /** After the next trial only, simulate an independently verified holdless read or a newer trial. */
  holdlessRestoredQuantityReview?: () => 'verified' | 'moved'
  /** The first raw intake rolls back; a retry archives the exact same fifth batch. */
  retryHoldlessIntakeArchive?: boolean
  /** Reobserve a dispatched batch, optionally introducing a different source occurrence on a later trial. */
  repeatCoveredDispatch?: boolean | 'next-spec' | 'return-spec'
  /** Begin with the verified batch-ten increment, before a new reduction arrives. */
  startAfterIndependentIncrement?: boolean
  /** Resume the already archived eleventh batch with its reduction awaiting review. */
  resumeIndependentReduction?: boolean
  /** Reveal an archived increment whose basis is missing from the current list or lacks registration evidence. */
  dispatchBasisHistory?: 'missing-batch' | 'missing-registration'
  /** Allow one version-disposition change while reviewing the batch after an archived increment. */
  editableVersionDisposition?: boolean
  /** A name-and-source-version change is deferred, then reappears after the source version changes again. */
  deferredNameVersion?: boolean
  /** Both project cards have the same visible material and batch number, but different archive identities. */
  overlappingArchivedProjects?: boolean
  /** Start with project A archived and delay delivery of its accepted restore response. */
  beforeOverlappingProjectRestore?: () => Promise<void>
  /** Delay a private workbench count so the browser can select a different order before it lands. */
  beforeWorkbenchDeferredSummary?: (projectNo: string) => Promise<void>
  /** Pause page one after the selected-dispatch response has been accepted. */
  beforePostDispatchHolds?: () => Promise<void>
  /** Pause the current plan read after another operator has committed the offered dispatch. */
  beforePostDispatchPlan?: () => Promise<void>
  /** Re-read the same verified state after leaving the trial page. */
  latestQuantityReview?: () => 'verified' | 'empty'
  /** The next intake restores the completed line to its original model while the sibling still needs review. */
  restoreProtectedSpecOnNextPreview?: boolean | 'retry-archive'
  /** Carry a linked parent and child instead of an unrelated deferred sibling. */
  linkedDeferredHolds?: boolean
  /** Replace the deferred child with new content in the next batch. */
  changedLinkedDeferredChild?: boolean
  /** In the basis-choice world, derive the batch history from the accepted selected-dispatch request. */
  archiveSelectedDispatch?: boolean
  /** Record the selected dispatch while omitting its receipt in the decision response. */
  omitSelectedDispatchReceipt?: boolean
  /** After an accepted keep request, show the deferral on the original received line. */
  standaloneDeferralAt?: string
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
    lastSyncRunId: 'syn-run-' + paddedVersion(state.nameVersionDeferral?.version ?? 1),
    snapshotBatchCount: state.nameVersionDeferral?.version ?? 1,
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
    fillTarget: state.overlappingArchivedProjects
      ? { sheetId: synBatchReviewBinding(projectNo).sheetId, viewId: 'syn-view-' + (projectNo === SYN_PROJECT_A ? 'a' : 'b') }
      : state.holdlessRestoredQuantityReview || state.repeatCoveredDispatch || state.nameVersionDeferral
      ? { sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId, viewId: 'syn-view-a' }
      : { sheetId: 'syn-sheet-0001', viewId: 'syn-view-0001' },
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
  if (synHoldlessReviewIsCurrent(state) || (state.returnedSpecArchiveVersion === 10 && state.selectedDispatchReceipt)
    || (state.returnedSpecArchiveVersion === 12 && state.renewedIncrementReceipt)) {
    return { readable: true, status: 'executed_pending_settlement', statusLabel: '已执行待核对', governed: 'pilot', exportAllowed: false, settled: false, counts: { ...counts(0), continuations: 0 } }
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
  if (state.scenario === 'governedBasisChoice' && !open) {
    return { readable: true, status: 'complete', statusLabel: '已完成', governed: 'pilot', exportAllowed: true, settled: false, counts: { ...counts(0), continuations: 0 } }
  }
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
function synContentHold(scenario: StockPrepScenario, componentSourceId?: string): Record<string, unknown> {
  const totalQuantity = scenario === 'governedProtectedReduction' ? { before: 6, after: 4 }
    : scenario === 'governedCoveredSupplement' ? { before: 2, after: 5 }
      : scenario === 'governedMixedReduction' ? { before: 4, after: 5 }
        : { before: scenario === 'governedBasisChoice' ? 2 : 4, after: 6 }
  const key = componentSourceId
    ? JSON.stringify({ projectNo: SYN_PROJECT_A, componentSourceId, parentSourceId: null, path: [componentSourceId] })
    : 'SYN-KEY-0001'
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
    contentChanges: [{ recordId: 'syn-record-0001', recordVersion: 3, key, reason: 'plm_system_refresh',
      fields: { totalQuantity }, inContinuation: null, humanColumnsPresent: { procurementReply: true } }],
    detail: null,
    pairPage: { index: 0, count: 1, size: 200, next: null },
  }
}

function synMixedReviewHolds(projectNo: string, protectedSpecChange = false, includeNameChange = false): Record<string, unknown>[] {
  return Array.from({ length: 12 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0')
    const name = { before: 'SYN-NAME-' + number, after: 'SYN-NAME-' + number + 'A' }
    const fields = index < 4 ? { totalQuantity: { before: 2, after: 5 }, componentName: name,
      sourceVersion: { before: 'V1', after: 'V2' } }
      : index < 8 ? { componentSpec: { before: 'SYN-M1', after: 'SYN-M2' },
        ...(index === 4 && includeNameChange ? { componentName: name } : {}) }
        : index < 11 ? { componentName: name } : { ext_syn_review: { before: 'SYN-OLD', after: 'SYN-NEW' } }
    return {
      ...synContentHold('governedChangePlan'),
      id: `syn-batch-review-hold-${projectNo}-${number}`,
      fingerprint: (index + 1).toString(16).repeat(64),
      previouslyKept: false,
      contentChanges: [{ recordId: `syn-batch-review-record-${projectNo}-${number}`, recordVersion: 1,
        key: 'SYN-BATCH-REVIEW-' + number, reason: 'plm_system_refresh', fields,
        inContinuation: null, humanColumnsPresent: {
          stockPreparationStatus: false, procurementReply: false,
          ...(protectedSpecChange && index === 4 ? { procurementDone: true } : {}),
        } }],
    }
  })
}

function synNextProtectedSpecHold(hold: Record<string, unknown>): Record<string, unknown> {
  const [change] = hold.contentChanges as Record<string, unknown>[]
  return {
    ...hold, id: String(hold.id) + '-next', fingerprint: '7'.repeat(64), reviewAfterDeferral: true,
    contentChanges: [{ ...change, fields: { componentSpec: { before: 'SYN-M1', after: 'SYN-M3' } } }],
  }
}

const SYN_DISPATCH_SNAPSHOT = {
  candidateSetFingerprint: '6'.repeat(64), snapshotBatchId: 'syn-batch-0003', snapshotLineId: 'syn-line-0003', snapshotVersion: 3,
}
const SYN_SECOND_DEMAND = {
  ...SYN_DISPATCH_SNAPSHOT, demandId: 'syn-demand-0002', comparisonFingerprint: 'a'.repeat(64),
  references: [{ recordId: 'syn-record-0002', recordVersion: 1 }],
}
const SYN_DISPATCH_CANDIDATES = [
  {
    basisLabel: '原需求（第 1 批）', basis: 2, delta: 4, effect: 'supplement', modelTreatmentRequired: false,
    selection: { ...SYN_DISPATCH_SNAPSHOT, demandId: 'syn-demand-0001', references: [{ recordId: 'syn-record-0001', recordVersion: 3 }] },
  },
  {
    basisLabel: '第 2 批独立需求', basis: 5, delta: 1, effect: 'supplement', modelTreatmentRequired: false,
    selection: SYN_SECOND_DEMAND,
  },
]

const SYN_REDUCTION_REFERENCES = [{ recordId: 'syn-record-0001', recordVersion: 3 }, { recordId: 'syn-record-0003', recordVersion: 1 }]
const SYN_PREFLIGHT_REDUCTION = {
  requestedReduction: 1, protectedQuantity: 2, unknownQuantity: 0, maxReduction: 1, designUnit: '件', incomingModel: 'SYN-M2',
  models: [
    { model: 'SYN-M1', quantity: 4, protectedQuantity: 0, unknownQuantity: 0, maxReduction: 1 },
    { model: 'SYN-M2', quantity: 2, protectedQuantity: 2, unknownQuantity: 0, maxReduction: 0 },
  ],
  preflight: {
    fingerprint: 'f'.repeat(64),
    rows: [
      { ...SYN_REDUCTION_REFERENCES[0], model: 'SYN-M1', quantity: 4, maxReduction: 1 },
      { ...SYN_REDUCTION_REFERENCES[1], model: 'SYN-M2', quantity: 2, maxReduction: 0 },
    ],
  },
}

const SYN_FRESH_SPEC_DEFERRED_AT = '2026-12-20T03:02:00.000Z'
export const SYN_NAME_VERSION_DEFERRED_AT = '2026-12-20T04:50:00.000Z'

function synNameVersionHold(version: 2 | 3) {
  const hold = synContentHold('governedSpecOnly', 'SYN-PART-0001')
  const [record] = hold.contentChanges as Record<string, unknown>[]
  return {
    ...hold,
    id: 'syn-name-version-hold-000' + version,
    fingerprint: String(version + 3).repeat(64),
    previouslyKept: false,
    ...(version === 3 ? { reviewAfterDeferral: true } : {}),
    contentChanges: [{ ...record, fields: {
      componentName: { before: 'SYN-NAME-A', after: 'SYN-NAME-B' },
      sourceVersion: { before: 'SYN-V1', after: 'SYN-V' + version },
    }, humanColumnsPresent: { stockPreparationStatus: false } }],
  }
}

const SYN_INDEPENDENT_SPEC_RECORD_ID = 'syn-record-m4-independent'
type FreshSpecVersion = 7 | 8 | 9 | 10 | 11 | 12
const paddedVersion = (version: number) => String(version).padStart(4, '0')
const synFreshSpecHoldId = (version: FreshSpecVersion) => 'syn-hold-content-' + paddedVersion(version)
const SYN_FRESH_SPEC_MODELS = { 7: 'SYN-M3', 8: 'SYN-M4', 9: 'SYN-M2', 10: 'SYN-M4', 11: 'SYN-M4', 12: 'SYN-M4' }

function synFreshSpecHold(version: FreshSpecVersion, withSourceVersion = false) {
  const hold = synContentHold('governedCoveredSupplement', 'SYN-PART-0002')
  const [change] = hold.contentChanges as Record<string, unknown>[]
  return {
    ...hold,
    id: synFreshSpecHoldId(version),
    fingerprint: version.toString(16).repeat(64),
    previouslyKept: false,
    ...(version === 8 || version === 12 ? { reviewAfterDeferral: true } : {}),
    contentChanges: [{ ...change, ...(withSourceVersion ? {
      humanColumnsPresent: { procurementReply: false, stockPreparationStatus: false },
    } : {}), fields: {
      totalQuantity: { before: 4, after: version === 12 ? 9 : version === 11 ? 6 : version === 10 ? 8 : 7 },
      componentSpec: { before: 'SYN-M1', after: SYN_FRESH_SPEC_MODELS[version] },
      ...(withSourceVersion ? { sourceVersion: { before: 'SYN-V1', after: 'SYN-V2' } } : {}),
    } }],
  }
}

const SYN_DEFERRED_HOLD_ID = 'syn-hold-content-0002'
const SYN_LINKED_CHILD_HOLD_ID = 'syn-hold-content-0003'
const SYN_CHANGED_LINKED_CHILD_HOLD_ID = 'syn-hold-content-0004'
const SYN_CHANGED_LINKED_CHILD_FINGERPRINT = '7'.repeat(64)
const SYN_LINKED_HOLD_IDS = [SYN_DEFERRED_HOLD_ID, SYN_LINKED_CHILD_HOLD_ID]

function synDeferredDispatchHold(
  id = SYN_DEFERRED_HOLD_ID,
  componentSourceId = 'SYN-PART-SIBLING',
  parentSourceId: string | null = null,
  afterQuantity = 7,
): Record<string, unknown> {
  const child = id === SYN_LINKED_CHILD_HOLD_ID
  const path = parentSourceId ? [parentSourceId, componentSourceId] : [componentSourceId]
  const key = JSON.stringify({ projectNo: SYN_PROJECT_A, componentSourceId, parentSourceId, path })
  return {
    ...synContentHold('governedChangePlan'),
    id,
    fingerprint: (child ? '6' : '8').repeat(64),
    previouslyKept: true,
    contentChanges: [{ recordId: child ? 'syn-record-child' : 'syn-record-sibling', recordVersion: 2, key, reason: 'plm_system_refresh',
      fields: { totalQuantity: { before: 4, after: afterQuantity } }, inContinuation: null, humanColumnsPresent: { procurementReply: true } }],
  }
}

function synDeferredDispatchRound(state: ScenarioState): 0 | 1 | 2 {
  if (state.protectedSpecRestored || (state.nextChangedHold && state.refreshHolds.includes(state.nextChangedHold))) return 2
  if (state.selectedDispatchProjectConflict) {
    return state.refreshHolds.length === 2 ? 0 : state.refreshHolds.length === 1 ? 1 : 2
  }
  if (!state.deferredDispatchLanded) return 0
  return state.deferredDispatchNextBatch?.() ? 2 : 1
}

function advanceChangedLinkedDeferredChild(state: ScenarioState): void {
  if (!state.changedLinkedDeferredChild || synDeferredDispatchRound(state) !== 2) return
  state.refreshHolds = state.refreshHolds.map(hold => hold.id === SYN_LINKED_CHILD_HOLD_ID ? {
    ...synDeferredDispatchHold(SYN_LINKED_CHILD_HOLD_ID, 'SYN-PART-CHILD', 'SYN-PART-PARENT', 9),
    id: SYN_CHANGED_LINKED_CHILD_HOLD_ID,
    fingerprint: SYN_CHANGED_LINKED_CHILD_FINGERPRINT,
    previouslyKept: false,
    reviewAfterDeferral: true,
  } : hold)
}

function synDecisionVersion(state: ScenarioState): number {
  if (state.nameVersionDeferral) return state.nameVersionDeferral.version + Number(state.nameVersionDeferral.kept)
  if (state.deferredDispatchNextBatch || state.selectedDispatchProjectConflict || state.nextChangedHold || state.restoreProtectedSpecOnNextPreview) return 1 + synDeferredDispatchRound(state)
  return state.scenario === 'governedBasisChoice' && state.refreshHolds.length === 0 ? 2 : 1
}

const SYN_PLAN_FINGERPRINT = '3'.repeat(64)
const SYN_SOURCE_DIGEST = '4'.repeat(64)
const SYN_WRITTEN_DIGEST = '5'.repeat(64)
const SYN_HOLDLESS_REVIEW_CONTEXT = '6'.repeat(64)
const SYN_SEPARATE_DEMAND_CONTEXT = 'a'.repeat(64)
const SYN_ORIGINAL_QUANTITY_REVIEW = {
  snapshotLineId: 'syn-original-line-0001', componentCode: 'SYN-PART-0002', model: 'SYN-M1',
  receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
}

const SYN_SEPARATE_DEMAND_REVIEW = {
  ...SYN_ORIGINAL_QUANTITY_REVIEW, comparisonQuantity: 7,
  independentDemand: { snapshotVersion: 8, model: 'SYN-M4', quantity: 7 },
}

function synSeparateDemandReviewIsCurrent(state: ScenarioState): boolean {
  return state.repeatCoveredDispatch === 'return-spec'
    && state.dryRunJobResult?.restoredQuantityReviewContext === SYN_SEPARATE_DEMAND_CONTEXT
}

function synHoldlessReviewIsCurrent(state: ScenarioState): boolean {
  return state.refreshHolds.length === 0 && (synSeparateDemandReviewIsCurrent(state) || (!!state.holdlessRestoredQuantityReview
    && state.dryRunJobResult?.restoredQuantityReviewContext === SYN_HOLDLESS_REVIEW_CONTEXT)
    || (state.repeatCoveredDispatch && state.dryRunJobResult?.alreadyCoveredByDispatch === true))
}
const SYN_RECEIPT_ID = '0123456789abcdef0123456789abcdef'
const synHoldSet = (state: ScenarioState) => state.nameVersionDeferral ? String(state.nameVersionDeferral.version).repeat(64)
  : (activeFreshSpecVersion(state) === 12 ? 'c' : activeFreshSpecVersion(state) === 11 ? 'd' : activeFreshSpecVersion(state) === 10 ? 'a'
    : activeFreshSpecVersion(state) === 9 ? 'e'
      : activeFreshSpecVersion(state) === 8 ? '8' : ['9', 'b', 'c'][synDeferredDispatchRound(state)]).repeat(64)
const synHoldIdentity = (state: ScenarioState) => ['a', 'd', 'e'][synDeferredDispatchRound(state)].repeat(64)
const synReadReceiptId = (state: ScenarioState) => [SYN_RECEIPT_ID, '1'.repeat(32), '2'.repeat(32)][synDeferredDispatchRound(state)]
const synPlanFingerprint = (state: ScenarioState) => state.nameVersionDeferral ? String(state.nameVersionDeferral.version + 3).repeat(64)
  : activeFreshSpecVersion(state) === 12 ? 'c'.repeat(64)
  : activeFreshSpecVersion(state) === 11 ? 'd'.repeat(64) : activeFreshSpecVersion(state) === 10 ? 'a'.repeat(64)
  : activeFreshSpecVersion(state) === 9 ? 'f'.repeat(64)
    : activeFreshSpecVersion(state) === 8 ? 'e'.repeat(64)
      : [SYN_PLAN_FINGERPRINT, 'b'.repeat(64), 'c'.repeat(64)][synDeferredDispatchRound(state)]
const synSourceDigest = (state: ScenarioState) => state.nameVersionDeferral ? String(state.nameVersionDeferral.version + 6).repeat(32)
  : activeFreshSpecVersion(state) === 12 ? 'c'.repeat(64)
  : activeFreshSpecVersion(state) === 11 ? 'b'.repeat(64) : activeFreshSpecVersion(state) === 10 ? 'a'.repeat(64)
  : activeFreshSpecVersion(state) === 8 ? '8'.repeat(64)
    : synDeferredDispatchRound(state) === 2 ? '7'.repeat(64) : SYN_SOURCE_DIGEST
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
  return { id: synReadReceiptId(state), expiresAt: '2026-11-07T00:00:00.000Z', holds }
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
  const deferredRound = synDeferredDispatchRound(state)
  const holdless = governed && synHoldlessReviewIsCurrent(state)
  const holdSetFingerprint = governed && !holdless ? synHoldSet(state) : null
  const refresh = { readable: true, status: stanza.status, governed: stanza.governed, counts: stanza.counts, pilot: governed, holdSetFingerprint, decisionVersion: synDecisionVersion(state) }
  const cursor = Number(url.searchParams.get('recordCursor') ?? 0)
  const contentHolds = governed ? state.refreshHolds.filter((hold) => hold.kind === 'content_change') : []
  const verifiedContentScenario = state.scenario === 'governedMixedReview' || state.scenario === 'governedSpecOnly'
  const proposalRecords = contentHolds.map((hold) => {
    const change = (hold.contentChanges as Array<Record<string, unknown>>)[0]
    return { recordId: change.recordId, key: change.key, root: !verifiedContentScenario && hold.id !== SYN_LINKED_CHILD_HOLD_ID && hold.id !== SYN_CHANGED_LINKED_CHILD_HOLD_ID, inContinuation: null,
      fields: change.fields, present: true,
      humanColumnsPresent: verifiedContentScenario || state.versionDispositionRevision !== undefined
        ? change.humanColumnsPresent : { procurementReply: true, notes: false },
      ...(verifiedContentScenario || state.versionDispositionRevision !== undefined ? {
        dispositionCheck: state.protectedSpecChange || Object.prototype.hasOwnProperty.call(change.fields, 'ext_syn_review') ? 'manual' : 'verified',
      } : {}),
    }
  })
  const proposalPage = synPage(proposalRecords, cursor, 100)
  const proposal = {
    blocked: contentHolds.length > 0 ? null : 'no_content_hold',
    holdIds: contentHolds.map((hold) => String(hold.id)).sort(),
    holdSetFingerprint,
    planFingerprint: contentHolds.length > 0 ? synPlanFingerprint(state) : null,
    sourceContentDigest: holdless ? '4'.repeat(32) : governed ? synSourceDigest(state) : null,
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
  const offered = contentHolds.find(hold => hold.id === 'syn-hold-content-0001')
  const coveredOffer = offered && state.scenario === 'governedCoveredSupplement' ? { holds: [{
    holdId: offered.id, sourceQuantity: 5, allowedModes: ['supplement'], candidates: [{
      ...SYN_DISPATCH_CANDIDATES[0], basis: 5, delta: 0, effect: 'no_change',
    }],
  }] } : null
  const renewedReduction = state.scenario === 'governedMixedReduction' && state.nextChangedHold && contentHolds.includes(state.nextChangedHold)
    ? state.nextChangedHold : null
  const reductionHold = renewedReduction ?? offered
  const reductionQuantity = renewedReduction ? 2 : 1
  const protectedSecondModel = state.fullyProtectedReduction ? 2 : 0
  const reductionOffer = reductionHold && state.scenario === 'governedMixedReduction' ? { holds: [{
    holdId: reductionHold.id,
    sourceQuantity: 6 - reductionQuantity,
    allowedModes: renewedReduction || state.fullyProtectedReduction || state.reductionPreflight ? [] : ['supplement', 'independent'],
    candidates: [{
      ...SYN_DISPATCH_CANDIDATES[0], basis: 6, delta: -reductionQuantity, effect: 'review_reduction',
      reduction: state.reductionPreflight ? SYN_PREFLIGHT_REDUCTION : { requestedReduction: reductionQuantity, protectedQuantity: 4 + protectedSecondModel,
        unknownQuantity: 2 - protectedSecondModel, maxReduction: 0, designUnit: '件', incomingModel: 'SYN-M2',
        models: [
          { model: 'SYN-M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
          {
            model: 'SYN-M2', quantity: 2, protectedQuantity: protectedSecondModel, unknownQuantity: 2 - protectedSecondModel,
            maxReduction: 0, ...(state.fullyProtectedReduction ? {} : { executionSignals: ['issue_confirmed', 'arrival_recorded'] }),
          },
        ],
      },
      selection: {
        ...SYN_DISPATCH_CANDIDATES[0].selection,
        ...(renewedReduction ? { candidateSetFingerprint: '7'.repeat(64), snapshotBatchId: 'syn-batch-0004',
          snapshotLineId: 'syn-line-0004', snapshotVersion: 4 } : {}),
        references: SYN_REDUCTION_REFERENCES,
      },
    }],
  }] } : null
  const linkedHoldIds = state.linkedDeferredHolds && governed
    ? [SYN_DEFERRED_HOLD_ID, SYN_LINKED_CHILD_HOLD_ID, SYN_CHANGED_LINKED_CHILD_HOLD_ID]
      .filter(id => contentHolds.some(hold => hold.id === id))
    : []
  const freshSpecVersion = activeFreshSpecVersion(state)
  const freshSpecHold = freshSpecVersion && contentHolds.find(hold => hold.id === synFreshSpecHoldId(freshSpecVersion))
  const freshSpecOffer = freshSpecHold && freshSpecVersion ? synFreshSpecDispatchOffer(freshSpecHold, freshSpecVersion) : null
  const selectedDispatch = freshSpecOffer ?? coveredOffer ?? reductionOffer ?? (state.scenario !== 'governedBasisChoice' ? null : offered
    ? { holds: [
      { holdId: offered.id, sourceQuantity: 6, allowedModes: ['supplement', 'independent'], candidates: SYN_DISPATCH_CANDIDATES },
      ...(state.selectedDispatchProjectConflict && deferredRound === 0
        ? [{ holdId: SYN_DEFERRED_HOLD_ID, sourceQuantity: 7, allowedModes: ['independent'], candidates: [] }] : []),
    ] }
    : state.selectedDispatchProjectConflict === 'other-dispatched' && contentHolds.some(hold => hold.id === SYN_DEFERRED_HOLD_ID)
      ? { holds: [{ holdId: SYN_DEFERRED_HOLD_ID, sourceQuantity: 7, allowedModes: ['independent'], candidates: [] }] }
    : linkedHoldIds.length ? { holds: [] } : state.deferredDispatchNextBatch && deferredRound === 2 ? { holds: [{
      holdId: SYN_DEFERRED_HOLD_ID, sourceQuantity: 7, allowedModes: ['supplement', 'independent'], candidates: [{
        basisLabel: '原需求（第 1 批）', basis: 4, delta: 3, effect: 'supplement', modelTreatmentRequired: false,
        selection: { candidateSetFingerprint: '7'.repeat(64), snapshotBatchId: 'syn-batch-0004', snapshotLineId: 'syn-line-0004',
          snapshotVersion: 4, demandId: 'syn-demand-sibling', references: [{ recordId: 'syn-record-sibling', recordVersion: 2 }] },
      }],
    }] } : null)
  const registeredArchiveDispatch = Boolean(state.beforePostDispatchHolds || state.omitSelectedDispatchReceipt)
  return { refresh, proposal, current: { confirmed, written }, readReceipt: written ? synReceipt(projectNo, state) : null,
    ...((governed && (verifiedContentScenario || (freshSpecVersion ?? 0) >= 10 || registeredArchiveDispatch)) || holdless
      ? { materialRulesBinding: synBatchReviewBinding(projectNo, state.nameVersionDeferral || registeredArchiveDispatch
        ? 0 : state.versionDispositionRevision) } : {}),
    ...(holdless && synSeparateDemandReviewIsCurrent(state) && cursor === 0 ? {
      restoredQuantityReviewContext: SYN_SEPARATE_DEMAND_CONTEXT,
      restoredQuantityReviews: [SYN_SEPARATE_DEMAND_REVIEW],
    } : {}),
    ...(holdless && !state.repeatCoveredDispatch && cursor === 0 ? {
      restoredQuantityReviewContext: state.holdlessRestoredQuantityReview?.() === 'verified' ? SYN_HOLDLESS_REVIEW_CONTEXT : '8'.repeat(64),
      restoredQuantityReviews: [SYN_ORIGINAL_QUANTITY_REVIEW],
    } : {}),
    ...(selectedDispatch ? {
      selectedDispatch: {
        ...selectedDispatch,
        ...(linkedHoldIds.length ? { linkedHoldIds } : {}),
        ...(state.restoredQuantityReview && cursor === 0 ? { restoredQuantityReviews: [{
          snapshotLineId: 'syn-restored-line-0005', componentCode: 'SYN-PART-0002', model: 'SYN-M1',
          receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
        }] } : {}),
      },
    } : {}) }
}

function synFreshSpecDispatchOffer(hold: Record<string, unknown>, version: FreshSpecVersion) {
  const snapshotBatchId = 'syn-batch-' + paddedVersion(version)
  const binding = {
    candidateSetFingerprint: version.toString(16).repeat(64), snapshotBatchId,
    snapshotLineId: snapshotBatchId + '-line', snapshotVersion: version,
  }
  const originalReferences = [
    { recordId: 'syn-record-0001', recordVersion: 3 },
    { recordId: 'syn-record-prior-supplement', recordVersion: 1 },
    { recordId: SYN_DISPATCH_RECORD_ID, recordVersion: 3 },
  ]
  if (version === 11) {
    const originalReduction = {
      requestedReduction: 1, protectedQuantity: 4, unknownQuantity: 3, maxReduction: 0, designUnit: '件', incomingModel: 'SYN-M4',
      models: [
        { model: 'SYN-M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
        { model: 'SYN-M2', quantity: 3, protectedQuantity: 0, unknownQuantity: 3, maxReduction: 0 },
      ],
    }
    const independentReduction = {
      ...originalReduction, requestedReduction: 2, protectedQuantity: 0, unknownQuantity: 8,
      models: [{ model: 'SYN-M4', quantity: 8, protectedQuantity: 0, unknownQuantity: 8, maxReduction: 0 }],
    }
    return { holds: [{ holdId: hold.id, sourceQuantity: 6, allowedModes: ['supplement', 'independent'], candidates: [{
      basis: 7, delta: -1, effect: 'review_reduction', modelTreatmentRequired: false, basisLabel: '原需求（第 1 批）',
      reduction: originalReduction, selection: { ...binding, demandId: 'syn-demand-0001', references: originalReferences },
    }, {
      basis: 8, delta: -2, effect: 'review_reduction', modelTreatmentRequired: false, basisLabel: '第 8 批独立需求',
      reduction: independentReduction, selection: {
        ...binding, candidateSetFingerprint: 'c'.repeat(64), comparisonFingerprint: 'a'.repeat(64), demandId: 'syn-demand-0008',
        references: [{ recordId: SYN_INDEPENDENT_SPEC_RECORD_ID, recordVersion: 1 }, { recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, recordVersion: 3 }],
      },
    }] }] }
  }
  const increased = version === 10 || version === 12
  const independentReferences = [{ recordId: SYN_INDEPENDENT_SPEC_RECORD_ID, recordVersion: 1 },
    ...(version === 12 ? [{ recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, recordVersion: 3 }] : [])]
  const review = { basis: 7, delta: version === 12 ? 2 : increased ? 1 : 0, effect: increased ? 'supplement' : 'no_change', modelTreatmentRequired: false }
  return { holds: [{
    holdId: hold.id, sourceQuantity: version === 12 ? 9 : increased ? 8 : 7, allowedModes: ['supplement', 'independent'],
    candidates: [{
      ...review, basisLabel: '原需求（第 1 批）',
      ...(increased ? { modelTreatmentRequired: true, modelChange: { priorModel: 'SYN-M1', receivedModel: 'SYN-M4', mixedBasis: true } } : {}),
      selection: {
        ...binding, demandId: 'syn-demand-0001',
        references: originalReferences,
      },
    }, ...(version >= 9 ? [{
      ...review, ...(version === 12 ? { basis: 8, delta: 1 } : {}), basisLabel: '第 8 批独立需求', selection: {
        ...binding, candidateSetFingerprint: 'c'.repeat(64), comparisonFingerprint: (version === 12 ? 'b' : 'a').repeat(64),
        demandId: 'syn-demand-0008', references: independentReferences,
      },
    }] : [])],
  }] }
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
  const filtered = url.searchParams.get('deferredOnly') === 'true'
  if (filtered) holds = holds.filter(hold => hold.previouslyKept === true)
  const deferredCount = holds.length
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
    holdSetFingerprint: governed ? synHoldSet(state) : null,
    ...(governed && state.deferredDispatchNextBatch ? { holdPageIdentity: synHoldIdentity(state) } : {}),
    decisionVersion: synDecisionVersion(state),
    page: { holds, next: null, limit: 20, pairLimit: 200, ...(filtered ? { deferredOnly: true, deferredCount } : {}) },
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
// action (对账 → 队列自动重读, 就地确认 → 那一行变成已确认).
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
  /** R67 ④: each background dry-run enqueue creates a job; until then the poll finds no job. */
  dryRunJobCount: number
  dryRunJobResult?: Record<string, unknown>
  /** PR-7: the project whose pull is suspended (governed world only), and its open holds. */
  governedProjectNo: string | null
  refreshHolds: Array<Record<string, unknown>>
  deferredDispatchNextBatch?: () => boolean
  selectedDispatchProjectConflict?: StockPrepRouteOptions['selectedDispatchProjectConflict']
  fullyProtectedReduction?: boolean
  reductionPreflight?: boolean
  protectedSpecChange?: boolean
  protectedSpecReopenHolds?: Record<string, unknown>[]
  completedOriginalSpecRow?: () => boolean
  nextChangedHold?: Record<string, unknown>
  restoredQuantityReview?: boolean
  holdlessRestoredQuantityReview?: StockPrepRouteOptions['holdlessRestoredQuantityReview']
  retryHoldlessIntakeArchive: boolean
  repeatCoveredDispatch: NonNullable<StockPrepRouteOptions['repeatCoveredDispatch']>
  freshSpecDeferred: number[]
  returnedSpecArchiveVersion: 8 | 9 | 10 | 11 | 12
  startAfterIndependentIncrement: boolean
  versionDispositionRevision?: 0 | 1
  nameVersionDeferral?: { version: 1 | 2 | 3; kept: boolean }
  overlappingArchivedProjects?: boolean
  holdlessIntakeArchived: boolean
  latestQuantityReview?: StockPrepRouteOptions['latestQuantityReview']
  restoreProtectedSpecOnNextPreview?: boolean | 'retry-archive'
  protectedSpecRestored?: boolean
  linkedDeferredHolds?: boolean
  changedLinkedDeferredChild?: boolean
  deferredDispatchLanded: boolean
  archiveSelectedDispatch: boolean
  omitSelectedDispatchReceipt?: boolean
  beforePostDispatchHolds?: () => Promise<void>
  beforePostDispatchPlan?: () => Promise<void>
  standaloneDeferralAt?: string
  selectedDispatchReceipt: { recordId: string; mode: 'supplement' | 'independent'; quantity: number } | null
  renewedIncrementReceipt?: { recordId: string; mode: 'supplement'; quantity: number }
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

function createScenarioState(
  scenario: StockPrepScenario,
  options: StockPrepRouteOptions,
  governedProjectNo = SYN_PROJECT_A,
): ScenarioState {
  const startAfterIndependentIncrement = scenario === 'governedCoveredSupplement'
    && options.repeatCoveredDispatch === 'return-spec' && options.startAfterIndependentIncrement === true
  const resumeIndependentReduction = startAfterIndependentIncrement && options.resumeIndependentReduction === true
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
    dryRunJobCount: 0,
    governedProjectNo: null,
    refreshHolds: [],
    restoredQuantityReview: scenario === 'governedCoveredSupplement' && options.restoredQuantityReview === true,
    holdlessRestoredQuantityReview: scenario === 'governedCoveredSupplement' ? options.holdlessRestoredQuantityReview : undefined,
    retryHoldlessIntakeArchive: scenario === 'governedCoveredSupplement' && options.retryHoldlessIntakeArchive === true,
    holdlessIntakeArchived: false,
    repeatCoveredDispatch: scenario === 'governedCoveredSupplement' && (options.repeatCoveredDispatch ?? false),
    freshSpecDeferred: [],
    returnedSpecArchiveVersion: resumeIndependentReduction ? 11 : startAfterIndependentIncrement ? 10 : 8,
    startAfterIndependentIncrement,
    ...(startAfterIndependentIncrement && options.editableVersionDisposition ? { versionDispositionRevision: 0 } : {}),
    latestQuantityReview: scenario === 'governedCoveredSupplement' ? options.latestQuantityReview : undefined,
    deferredDispatchLanded: false,
    archiveSelectedDispatch: scenario === 'governedBasisChoice' && options.archiveSelectedDispatch === true,
    omitSelectedDispatchReceipt: scenario === 'governedBasisChoice' && options.archiveSelectedDispatch && options.omitSelectedDispatchReceipt,
    beforePostDispatchHolds: scenario === 'governedBasisChoice' ? options.beforePostDispatchHolds : undefined,
    beforePostDispatchPlan: scenario === 'governedBasisChoice' ? options.beforePostDispatchPlan : undefined,
    selectedDispatchReceipt: startAfterIndependentIncrement
      ? { recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, mode: 'supplement', quantity: 1 } : null,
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

  if (scenario === 'archivedReceipts') {
    const project = synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME,
      pendingDecisionCount: 1, heldLineCount: 1, readyLineCount: 1 })
    return { ...base, projects: [{ ...project, snapshotBatchCount: 2, lastSyncRunId: 'syn-run-0003' }] }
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

  if (scenario === 'governedMixedReview' || scenario === 'governedSpecOnly') {
    const singleSpec = scenario === 'governedSpecOnly'
    const changeProtectedSpecOnNextPreview = singleSpec && options.changeProtectedSpecOnNextPreview === true
    const protectedSpecChange = singleSpec && (options.protectedSpecChange === true || (changeProtectedSpecOnNextPreview && !options.completedOriginalSpecRow))
    const includeNameChange = singleSpec && options.reopenProtectedSpecOnPreview === 'name-and-spec'
    const completedOriginalSpecRow = singleSpec ? options.completedOriginalSpecRow : undefined
    const contentHolds = synMixedReviewHolds(governedProjectNo, protectedSpecChange, includeNameChange)
    const nameVersionDeferral = (singleSpec && options.deferredNameVersion) ? { version: 1 as const, kept: false } : undefined
    const workbenchSummary = !singleSpec && options.overlappingArchivedProjects && options.beforeWorkbenchDeferredSummary
    const firstOrder = governedProjectNo === SYN_PROJECT_A
    const lifecycleSibling = firstOrder && !singleSpec && options.overlappingArchivedProjects && options.beforeOverlappingProjectRestore
    const refreshHolds = lifecycleSibling ? [synDeferredDispatchHold(SYN_DEFERRED_HOLD_ID, 'SYN-PART-0001')] : workbenchSummary
      ? contentHolds.slice(0, firstOrder ? 3 : 2).map((hold, index) => ({ ...hold, previouslyKept: firstOrder && index === 1 }))
      : nameVersionDeferral ? [] : singleSpec ? contentHolds.slice(4, completedOriginalSpecRow ? 6 : 5) : contentHolds
    const projects = [[SYN_PROJECT_A, SYN_PROJECT_A_NAME], [SYN_PROJECT_B, SYN_PROJECT_B_NAME]]
    return {
      ...base,
      projects: projects.filter(([projectNo]) => !singleSpec || projectNo === governedProjectNo).map(([projectNo, projectName]) => ({
        ...synProjectRow({ projectNo, projectName, pendingDecisionCount: refreshHolds.length, heldLineCount: 0, readyLineCount: 1240 }),
        archived: false,
        refreshBlocked: 'pending_confirmation',
        openRefreshHoldCount: refreshHolds.length,
      })),
      governedProjectNo,
      refreshHolds,
      nameVersionDeferral,
      overlappingArchivedProjects: !singleSpec && options.overlappingArchivedProjects,
      protectedSpecChange,
      completedOriginalSpecRow,
      restoreProtectedSpecOnNextPreview: singleSpec && options.restoreProtectedSpecOnNextPreview,
      ...(completedOriginalSpecRow && options.archivedProtectedSpecReview ? {
        protectedSpecReopenHolds: synMixedReviewHolds(governedProjectNo, true).slice(4, 6)
          .map(hold => ({ ...hold, id: hold.id + '-reopened' })),
      } : singleSpec && options.reopenProtectedSpecOnPreview ? {
        protectedSpecReopenHolds: [synMixedReviewHolds(governedProjectNo, true, includeNameChange)[4]],
      } : {}),
      ...(changeProtectedSpecOnNextPreview ? {
        nextChangedHold: synNextProtectedSpecHold(synMixedReviewHolds(governedProjectNo, true)[4]),
      } : {}),
    }
  }

  const hasCoveredSupplement = scenario === 'governedCoveredSupplement'
  const hasChangePlan = scenario === 'governedChangePlan' || scenario === 'governedProtectedReduction'
    || scenario === 'governedBasisChoice' || scenario === 'governedMixedReduction'
    || hasCoveredSupplement
  const deferredDispatchNextBatch = scenario === 'governedBasisChoice' ? options.deferredDispatchNextBatch : undefined
  const selectedDispatchProjectConflict = scenario === 'governedBasisChoice' ? options.selectedDispatchProjectConflict : undefined
  const hasDeferredSibling = Boolean(deferredDispatchNextBatch) || (hasCoveredSupplement && !base.restoredQuantityReview && !base.holdlessRestoredQuantityReview)
    || selectedDispatchProjectConflict
  const linkedDeferredHolds = Boolean(deferredDispatchNextBatch && options.linkedDeferredHolds)
  const changedLinkedDeferredChild = linkedDeferredHolds && options.changedLinkedDeferredChild === true
  const fullyProtectedReduction = scenario === 'governedMixedReduction' && options.fullyProtectedReduction === true
  if (hasChangePlan || scenario === 'governedReview') {
    const deferredHolds = linkedDeferredHolds ? [
      synDeferredDispatchHold(SYN_DEFERRED_HOLD_ID, 'SYN-PART-PARENT'),
      synDeferredDispatchHold(SYN_LINKED_CHILD_HOLD_ID, 'SYN-PART-CHILD', 'SYN-PART-PARENT', changedLinkedDeferredChild ? 6 : 7),
    ] : hasDeferredSibling ? [{ ...synDeferredDispatchHold(), previouslyKept: selectedDispatchProjectConflict !== 'other-dispatched' }] : []
    const refreshHolds = resumeIndependentReduction ? [synFreshSpecHold(11)] : hasChangePlan && !base.repeatCoveredDispatch ? [
      synContentHold(scenario, base.archiveSelectedDispatch || linkedDeferredHolds || selectedDispatchProjectConflict || fullyProtectedReduction
        ? 'SYN-PART-0002' : undefined),
      ...deferredHolds,
    ] : []
    const changeMixedReduction = scenario === 'governedMixedReduction' && options.changeMixedReductionOnNextPreview === true
    let nextChangedHold: Record<string, unknown> | undefined
    if (changeMixedReduction) {
      // The dispatched sibling has already left the open set in this fixture. PLM next receives 4
      // rather than 5, which equals the original row quantity and leaves a specification change.
      const hold = synContentHold(scenario, 'SYN-PART-0002')
      const [change] = hold.contentChanges as Record<string, unknown>[]
      const componentSpec = { before: 'SYN-M1', after: 'SYN-M2' }
      refreshHolds[0] = { ...hold, previouslyKept: true, contentChanges: [{ ...change, fields: {
        ...(change.fields as Record<string, unknown>), componentSpec,
      } }] }
      nextChangedHold = {
        ...hold, id: String(hold.id) + '-next', fingerprint: '7'.repeat(64), previouslyKept: false, reviewAfterDeferral: true,
        contentChanges: [{ ...change, fields: { componentSpec } }],
      }
    }
    return {
      ...base,
      projects: [
        synProjectRow({ projectNo: SYN_PROJECT_A, projectName: SYN_PROJECT_A_NAME,
          pendingDecisionCount: refreshHolds.length, heldLineCount: 0, readyLineCount: 1240 }),
      ],
      queueRows: [],
      governedProjectNo: SYN_PROJECT_A,
      refreshHolds,
      nextChangedHold,
      deferredDispatchLanded: changeMixedReduction,
      standaloneDeferralAt: base.archiveSelectedDispatch ? options.standaloneDeferralAt : undefined,
      deferredDispatchNextBatch,
      selectedDispatchProjectConflict,
      fullyProtectedReduction,
      reductionPreflight: scenario === 'governedMixedReduction' && options.reductionPreflight === true,
      linkedDeferredHolds,
      changedLinkedDeferredChild,
      reviewPlan: scenario === 'governedReview',
    }
  }

  if (scenario === 'governed') {
    const projectName = governedProjectNo === SYN_PROJECT_B ? SYN_PROJECT_B_NAME : SYN_PROJECT_A_NAME
    return {
      ...base,
      projects: [
        synProjectRow({ projectNo: governedProjectNo, projectName, pendingDecisionCount: 2, heldLineCount: 0, readyLineCount: 1240 }),
      ],
      queueRows: [],
      governedProjectNo,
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
      // As the server does: a decided row stays in the queue, marked with what was chosen (P1-03).
      const { decisionId, resolutionAction } = route.request().postDataJSON() as Record<string, unknown>
      state.queueRows = state.queueRows.map((row) => (row.decisionId === decisionId ? { ...row, status: 'confirmed', resolutionAction } : row))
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
    method: 'GET',
    path: '/api/integration/stock-preparation/default-warehouse',
    respond: ({ route }) => json(route, 200, envelope({ warehouseCode: null, version: 0, updatedAt: null })),
  },
  {
    method: 'GET',
    path: '/api/integration/stock-preparation/shortage',
    respond: ({ route, url }) => json(route, 200, envelope({
      inventorySnapshot: 'syn-inventory-0001', dataAsOf: '2026-12-30T01:00:00.000Z', warehouseCode: 'SYN-W01',
      inventoryRemainingMs: SYN_INVENTORY_REMAINING_MS,
      warehouseInStock: true, projectCount: 2, excludedIssuedRowCount: 0, complete: true,
      incompleteProjectCount: 0, incompleteProjects: [], computedAt: '2026-12-30T02:00:00.000Z',
      total: 1, reviewCount: 0, projectDetailLimit: 200,
      codeMatch: { distinctCodes: 1, matchedCodes: 1, missingCodeRows: 0 },
      page: Number(url.searchParams.get('page') ?? 1), pageSize: 50,
      items: [{ componentCode: 'SYN-PART-0001', designUnit: '件', projectCount: 1,
        projects: [{ projectNo: SYN_PROJECT_A, quantity: '4.2500' }], status: 'ready',
        demand: '4.2500', netAvailable: '1.0000', shortage: '3.2500', inTransit: '2.0000' }],
    })),
  },
  {
    method: 'POST',
    path: '/api/integration/stock-preparation/inventory/refresh',
    respond: ({ route }) => json(route, 200, envelope({
      configured: true, reason: null, hasSnapshot: true, dataAsOf: '2026-12-30T02:00:00.000Z',
      finishedAt: '2026-12-30T02:01:00.000Z', expired: false, count: 1,
    })),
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
const REFRESH_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/refresh\/(holds|holds\/([^/]+)\/(evidence|keep)|change-plans\/current|change-plans\/confirm|change-plans\/dispatch-selected|change-plans\/preflight-reduction|change-reviews\/complete|continuations\/confirm|continuations\/([^/]+)(\/end)?)$/
/** S6-3: the recovery card's three routes (S6-2): the executions list, recover (verify / close), close-unverified. */
const EXECUTIONS_PATTERN = /^\/api\/integration\/stock-preparation\/projects\/([^/]+)\/refresh\/executions(?:\/([^/]+)\/(recover|close-unverified))?$/
const TABLE_ACTION_PATTERN = /^\/api\/integration\/table-actions\/([^/]+)\/(.+)$/

// Only the archive scenario serves these reads. The original rows remain present
// whether or not a line has its own dispatch receipt.
const SYN_ARCHIVED_BATCHES = [
  { snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3, snapshotStatus: 'active', syncRunId: 'syn-run-0003',
    lineCount: 2, createdAtPresent: true, incomplete: false },
  { snapshotBatchId: 'syn-batch-0002', snapshotVersion: 2, snapshotStatus: 'superseded', syncRunId: 'syn-run-0002',
    lineCount: 2, createdAtPresent: true, incomplete: false },
]

const STOCK_PREP_PROJECTS_PATH = '/api/integration/stock-preparation/projects/'

function synBatchReviewBinding(projectNo: string, revision?: number) {
  const secondOrder = projectNo === SYN_PROJECT_B
  return {
    projectNo,
    sheetId: secondOrder ? 'syn-sheet-b' : SYN_REGISTERED_DISPATCH_TARGET.sheetId,
    targetId: secondOrder ? 'syn-registration-b' : SYN_REGISTERED_DISPATCH_TARGET.registrationId,
    version: revision ?? (secondOrder ? 2 : 1),
    status: 'active',
  }
}

function resolveOverlappingArchives(path: string, withPreviousReceipt: boolean, lifecycle?: { aRestored: boolean }): Responder | null {
  const archivePath = '/api/integration/stock-preparation/snapshot-batches/'
  const boardQuery = `?tenantId=${SYN_TENANT_ID}&workspaceId=${SYN_TENANT_ID}`
  for (const [projectNo, suffix] of [[SYN_PROJECT_A, 'a'], [SYN_PROJECT_B, 'b']]) {
    const projectPath = STOCK_PREP_PROJECTS_PATH + projectNo
    const snapshotBatchId = `syn-overlap-${suffix}-batch-0002`
    const identity = { snapshotBatchId, snapshotVersion: 2 }
    const snapshotLineId = `syn-overlap-${suffix}-line-0002`
    const writtenLineId = 'syn-overlap-a-line-written'
    const isProjectA = suffix === 'a'
    const archived = isProjectA && lifecycle?.aRestored === false
    const previous = isProjectA && withPreviousReceipt ? { snapshotBatchId: 'syn-overlap-a-batch-0001', snapshotVersion: 1 } : null
    const page = { index: 0, count: 1, next: null }
    const dataByPath: Record<string, { query: string; data: Record<string, unknown> }> = {
      [projectPath + '/target']: { query: boardQuery, data: { projectNo, status: archived ? 'archived' : 'active',
        targetId: synBatchReviewBinding(projectNo).targetId,
        sheetId: synBatchReviewBinding(projectNo).sheetId, viewId: 'syn-view-' + suffix,
        todoViewId: 'syn-todo-' + suffix,
        ...(archived ? { archivedAt: '2026-12-20T06:00:00.000Z' } : {}),
        may: { create: false, archive: !!lifecycle && !archived, restore: archived },
      } },
      [projectPath + '/target/project-fields']: { query: boardQuery, data: { status: 'active', responsibleLabel: null, note: null,
        plannedCompletion: null, may: { update: false },
      } },
      [projectPath + '/snapshot-batches']: { query: '?page=0', data: { batches: previous ? [identity, previous] : [identity],
        page: { index: 0, next: null },
      } },
      [archivePath + snapshotBatchId + '/received-lines']: { query: '?page=0', data: {
        ...identity, receivedCount: isProjectA ? 2 : 1, page,
        rows: [{ snapshotLineId, componentCode: 'SYN-PART-0001', componentName: 'SYN-SHARED-NAME',
          specification: 'SYN-M1', sourceVersion: 'SYN-V2-' + suffix.toUpperCase(), receivedQuantity: isProjectA && lifecycle ? 7 : 4, designUnit: '件' },
        ...(isProjectA ? [{ snapshotLineId: writtenLineId, componentCode: 'SYN-PART-0002', componentName: 'SYN-WRITTEN-NAME',
          specification: 'SYN-M1', receivedQuantity: 3, designUnit: '件' }] : [])],
        ...(isProjectA && lifecycle ? { selectedDeferrals: [{ snapshotLineId, deferredAt: SYN_NAME_VERSION_DEFERRED_AT }] } : isProjectA ? {
          standaloneDeferrals: [{ snapshotLineId, deferredAt: SYN_NAME_VERSION_DEFERRED_AT }],
          appliedNameChanges: [{ snapshotLineId: writtenLineId, beforeName: 'SYN-PRIOR-NAME', afterName: 'SYN-WRITTEN-NAME',
            confirmedAt: '2026-12-20T04:45:00.000Z', writtenAt: '2026-12-20T04:46:00.000Z', reviewedAt: null }],
        } : {}),
      } },
    }
    if (isProjectA && lifecycle) {
      dataByPath[archivePath + snapshotBatchId + '/dispatch-history'] = { query: '', data: {
        ...identity, dispatchedCount: 1, registeredTarget: SYN_REGISTERED_DISPATCH_TARGET,
        rows: [{ snapshotLineId: writtenLineId, componentCode: 'SYN-PART-0002', designUnit: '件', receivedQuantity: 3,
          comparisonQuantity: null, dispatchedQuantity: 3, recordId: 'syn-overlap-a-record-0002', mode: 'independent' }],
      } }
    }
    if (previous) {
      const line = { snapshotLineId: 'syn-overlap-a-line-0001', componentCode: 'SYN-PART-0002', receivedQuantity: 3, designUnit: '件' }
      const root = archivePath + previous.snapshotBatchId
      dataByPath[root + '/received-lines'] = { query: '?page=0', data: { ...previous, page, receivedCount: 1,
        rows: [{ ...line, componentName: 'SYN-PRIOR-NAME', specification: 'SYN-M1' }],
      } }
      dataByPath[root + '/dispatch-history'] = { query: '', data: { ...previous, dispatchedCount: 1,
        rows: [{ ...line, mode: 'independent', dispatchedQuantity: 3, comparisonQuantity: null, recordId: 'syn-overlap-a-record-0001' }],
      } }
    }
    const response = dataByPath[path]
    if (response && archived && (path.startsWith(archivePath) || path.endsWith('/snapshot-batches'))) {
      return ({ route }) => json(route, 409, refusal('STOCK_PREPARATION_PROJECT_ABSENT'))
    }
    if (response) return ({ route, url }) => url.search === response.query
      ? json(route, 200, envelope(response.data)) : json(route, 400, refusal('VERIFY_ARCHIVE_QUERY_MISMATCH'))
  }
  return null
}

function activeFreshSpecVersion(state: ScenarioState): FreshSpecVersion | null {
  if (state.repeatCoveredDispatch === 'return-spec') {
    if (state.refreshHolds.some(hold => hold.id === synFreshSpecHoldId(12))) return 12
    if (state.refreshHolds.some(hold => hold.id === synFreshSpecHoldId(11))) return 11
    if (state.refreshHolds.some(hold => hold.id === synFreshSpecHoldId(10))) return 10
    return state.refreshHolds.some(hold => hold.id === synFreshSpecHoldId(9)) ? 9 : null
  }
  if (state.repeatCoveredDispatch !== 'next-spec') return null
  if (state.refreshHolds.some(hold => hold.id === synFreshSpecHoldId(8))) return 8
  return state.refreshHolds.some(hold => hold.id === synFreshSpecHoldId(7)) ? 7 : null
}

function latestFreshSpecArchive(state: ScenarioState): number {
  if (state.repeatCoveredDispatch === 'return-spec') return state.returnedSpecArchiveVersion
  return activeFreshSpecVersion(state) ?? 0
}

function resolveHoldlessIntakeRead(path: string, options: StockPrepRouteOptions): Responder | null {
  if (path === STOCK_PREP_PROJECTS_PATH + SYN_PROJECT_A + '/snapshot-batches') {
    return ({ route, url, state }) => {
      if (url.search !== '?page=0') return json(route, 400, refusal('VERIFY_ARCHIVE_QUERY_MISMATCH'))
      const versions = state.repeatCoveredDispatch ? [6, 5, 4, 3, 2, 1]
        : state.holdlessIntakeArchived ? [5, 4, 3, 2, 1] : [4, 3, 2, 1]
      const latest = latestFreshSpecArchive(state)
      for (let version = 7; version <= latest; version += 1) versions.unshift(version)
      const batches = versions.filter(version => !(options.dispatchBasisHistory === 'missing-batch' && version === 8))
        .map(snapshotVersion => ({ snapshotBatchId: 'syn-batch-' + paddedVersion(snapshotVersion), snapshotVersion }))
      return json(route, 200, envelope({ batches, page: { index: 0, next: null } }))
    }
  }
  const match = /^\/api\/integration\/stock-preparation\/snapshot-batches\/(syn-batch-(000[1-9]|001[0-2]))\/(diff|received-lines|dispatch-history|changes)$/.exec(path)
  if (!match) return null
  return ({ route, url, state }) => {
    const snapshotBatchId = match[1]
    const snapshotVersion = Number(match[2])
    if ((snapshotVersion > 6 && snapshotVersion > latestFreshSpecArchive(state))
      || (!state.repeatCoveredDispatch && (snapshotVersion === 6 || (snapshotVersion === 5 && !state.holdlessIntakeArchived)))) {
      return json(route, 404, refusal('VERIFY_ARCHIVE_BATCH_MISMATCH'))
    }
    const code = SYN_ORIGINAL_QUANTITY_REVIEW.componentCode
    const firstModel = SYN_ORIGINAL_QUANTITY_REVIEW.model
    const specification = snapshotVersion >= 7 ? SYN_FRESH_SPEC_MODELS[snapshotVersion as FreshSpecVersion]
      : snapshotVersion === 1 || snapshotVersion === 5 ? firstModel : 'SYN-M2'
    const receivedQuantity = [4, 6, 5, 4, 4, 7, 7, 7, 7, 8, 6, 9][snapshotVersion - 1]
    const line = { snapshotLineId: snapshotBatchId + '-line', componentCode: code, componentName: '示例导向滑块', designUnit: '件' }
    switch (match[3]) {
      case 'received-lines':
        if (url.search !== '?page=0') return json(route, 400, refusal('VERIFY_ARCHIVE_PAGE_MISMATCH'))
        return json(route, 200, envelope({
          snapshotBatchId, snapshotVersion, receivedCount: 1, page: { index: 0, count: 1, next: null },
          rows: [{ ...line, specification, receivedQuantity }],
          ...(state.freshSpecDeferred.includes(snapshotVersion)
            ? { standaloneDeferrals: [{ snapshotLineId: line.snapshotLineId, deferredAt: SYN_FRESH_SPEC_DEFERRED_AT }] }
            : {}),
        }))
      case 'dispatch-history': {
        if (url.search !== '') return json(route, 400, refusal('VERIFY_ARCHIVE_PAGE_MISMATCH'))
        const selectedIncrement = snapshotVersion === 12 ? state.renewedIncrementReceipt
          : snapshotVersion === 10 ? state.selectedDispatchReceipt : null
        const supplement = selectedIncrement?.quantity ?? (snapshotVersion === 6 ? 1 : snapshotVersion === 2 ? 2 : 0)
        const independent = snapshotVersion === 8 && state.repeatCoveredDispatch === 'return-spec'
        const rows = supplement > 0 || independent ? [{
          snapshotLineId: line.snapshotLineId, componentCode: code, designUnit: '件',
          recordId: selectedIncrement?.recordId ?? (independent ? SYN_INDEPENDENT_SPEC_RECORD_ID : SYN_DISPATCH_RECORD_ID),
          receivedQuantity, comparisonQuantity: independent ? null : receivedQuantity - supplement,
          ...(selectedIncrement ? { comparisonBasisBatchVersion: 8 } : {}),
          dispatchedQuantity: independent ? receivedQuantity : supplement, mode: independent ? 'independent' : 'supplement',
        }] : []
        const registered = (snapshotVersion === 6 || independent || selectedIncrement)
          && !(snapshotVersion === 10 && options.dispatchBasisHistory === 'missing-registration')
        return json(route, 200, envelope({ snapshotBatchId, snapshotVersion, dispatchedCount: rows.length, rows,
          ...(registered ? { registeredTarget: SYN_REGISTERED_DISPATCH_TARGET } : {}),
        }))
      }
      case 'changes': {
        if (snapshotVersion < 5 || url.search !== '?page=0') {
          return json(route, 404, refusal('VERIFY_ARCHIVE_BASE_MISMATCH'))
        }
        const increased = snapshotVersion === 6 || snapshotVersion === 10 || snapshotVersion === 12
        const decreased = snapshotVersion === 11
        const specChanged = !decreased && snapshotVersion !== 12
        const beforeSpecification = snapshotVersion === 6 ? firstModel
          : snapshotVersion >= 8 ? SYN_FRESH_SPEC_MODELS[(snapshotVersion - 1) as FreshSpecVersion] : 'SYN-M2'
        return json(route, 200, envelope({
          snapshotBatchId, snapshotVersion, baseSnapshotVersion: snapshotVersion - 1,
          counts: { added: 0, removed: 0, increased: increased ? 1 : 0, decreased: decreased ? 1 : 0, specChanged: specChanged ? 1 : 0 }, reviewCount: 0,
          page: { index: 0, count: 1, next: null },
          rows: [{ ...line, beforeQuantity: snapshotVersion === 6 ? 4 : decreased ? 8 : snapshotVersion === 12 ? 6 : snapshotVersion === 10 ? 7 : receivedQuantity,
            afterQuantity: receivedQuantity,
            beforeSpecification, afterSpecification: specification,
            changes: [...(decreased ? ['decreased'] : increased ? ['increased'] : []), ...(specChanged ? ['specChanged'] : [])] }],
        }))
      }
      default:
        return json(route, 200, envelope({
          snapshotBatchId, baseSnapshotBatchId: snapshotVersion > 1 ? 'syn-batch-' + paddedVersion(snapshotVersion - 1) : null,
          blockingExceptionCount: 0, changeCounts: { added: 0, removed: 0, quantityChanged: snapshotVersion === 6 || snapshotVersion === 10 ? 1 : 0, unitChanged: 0,
            versionChanged: 0, pathChanged: 0, missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0,
            materialChanged: 0, specChanged: snapshotVersion >= 5 ? 1 : 0 },
        }))
    }
  }
}

function resolveArchiveRead(path: string, options: StockPrepRouteOptions): Responder | null {
  const projectPath = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A
  const archiveBatches = options.archivedAppliedSpecChange || options.archivedAppliedNameChange
    ? SYN_ARCHIVED_BATCHES.map(batch => batch.snapshotVersion === 3 || options.archivedAppliedNameChange ? { ...batch, lineCount: 1 } : batch)
    : SYN_ARCHIVED_BATCHES
  const receivedBatches = (state: ScenarioState) => {
    if (state.nameVersionDeferral) {
      const latest = state.nameVersionDeferral.version
      return Array.from({ length: latest }, (_, index) => {
        const version = latest - index
        const suffix = paddedVersion(version)
        return { ...archiveBatches[0], snapshotVersion: version, snapshotBatchId: 'syn-batch-' + suffix,
          syncRunId: 'syn-run-' + suffix, lineCount: 1, snapshotStatus: version === latest ? 'active' : 'superseded' }
      })
    }
    return options.completedOriginalSpecRow && synDeferredDispatchRound(state) === 2
      && (options.restoreProtectedSpecOnNextPreview !== 'retry-archive' || state.dryRunJobCount > 2)
      ? [{ ...archiveBatches[0], snapshotVersion: 4, snapshotBatchId: 'syn-batch-0004', syncRunId: 'syn-run-0004' }, ...archiveBatches]
      : archiveBatches
  }
  if (path === projectPath + '/target') {
    return ({ route }) => json(route, 200, envelope({
      projectNo: SYN_PROJECT_A, status: 'active', sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId, viewId: 'syn-view-a',
      todoViewId: SYN_REGISTERED_TODO_VIEW_ID,
      may: { create: false, archive: false, restore: false },
    }))
  }
  if (path === projectPath + '/target/material-change-rules' && options.dispatchTargetStatus) {
    return ({ route }) => {
      const status = options.dispatchTargetStatus?.()
      if (status === 'withdrawn') return json(route, 403, refusal('FORBIDDEN'))
      const { projectNo, sheetId, registrationId } = SYN_REGISTERED_DISPATCH_TARGET
      return json(route, 200, envelope({
        projectNo, sheetId, targetId: status === 'replaced' ? 'syn-registration-replacement' : registrationId,
        status: 'active', version: 0, rules: { active: defaultPlan('std'), saved: [] }, may: { set: false },
      }))
    }
  }
  if (path === projectPath + '/target/project-fields') {
    return ({ route }) => json(route, 200, envelope({ status: 'active', responsibleLabel: null, note: null,
      plannedCompletion: null, may: { update: false } }))
  }
  if (path === projectPath + '/snapshot-batches') {
    return ({ route, url, state }) => url.search === '?page=0'
      ? json(route, 200, envelope({ batches: receivedBatches(state).map(({ snapshotBatchId, snapshotVersion }) =>
        ({ snapshotBatchId, snapshotVersion })), page: { index: 0, next: null } }))
      : json(route, 400, refusal('VERIFY_ARCHIVE_QUERY_MISMATCH'))
  }
  if (path === '/api/integration/stock-preparation/projects') {
    return ({ route, state }) => {
      const { projectId, projectStatus, lastSyncRunId, snapshotBatchCount, openExceptionCount, readyLineCount, heldLineCount } = state.projects[0]
      return json(route, 200, envelope({ projectCount: 1, statusCounts: { active: 1 },
        projects: [{ projectId, projectStatus, lastSyncRunId, snapshotBatchCount, openExceptionCount, readyLineCount, heldLineCount }] }))
    }
  }
  const match = /^\/api\/integration\/stock-preparation\/snapshot-batches(?:\/([^/]+)\/(diff|received-lines|dispatch-history|changes))?$/.exec(path)
  if (!match) return null
  return async ({ route, url, state }) => {
    const projectId = state.projects[0].projectId
    const registeredDetail = ((match[2] === 'received-lines' || match[2] === 'changes') && url.search === '?page=0')
      || (match[2] === 'dispatch-history' && url.search === '')
    if (!registeredDetail && url.searchParams.get('projectId') !== projectId) return json(route, 404, refusal('VERIFY_ARCHIVE_PROJECT_MISMATCH'))
    const batches = receivedBatches(state)
    if (!match[1]) return json(route, 200, envelope({ projectId, batchCount: batches.length, batches }))
    const batch = batches.find(row => row.snapshotBatchId === match[1])
    if (!batch) return json(route, 404, refusal('VERIFY_ARCHIVE_BATCH_MISMATCH'))
    const { snapshotBatchId, snapshotVersion } = batch
    if (state.nameVersionDeferral) {
      const identity = { snapshotBatchId, snapshotVersion }
      const snapshotLineId = snapshotBatchId + '-line-a'
      const page = { index: 0, count: 1, next: null }
      if (match[2] === 'received-lines' && url.search === '?page=0') return json(route, 200, envelope({
        ...identity, receivedCount: 1, page,
        rows: [{ snapshotLineId, componentCode: 'SYN-PART-0001', componentName: snapshotVersion === 1 ? 'SYN-NAME-A' : 'SYN-NAME-B',
          specification: 'SYN-M1', receivedQuantity: 4, designUnit: '件', sourceVersion: 'SYN-V' + snapshotVersion }],
        ...(snapshotVersion === 2 && state.nameVersionDeferral.kept
          ? { standaloneDeferrals: [{ snapshotLineId, deferredAt: SYN_NAME_VERSION_DEFERRED_AT }] } : {}),
      }))
      if (match[2] === 'changes' && url.search === '?page=0') return json(route, 200, envelope({
        ...identity, baseSnapshotVersion: snapshotVersion > 1 ? snapshotVersion - 1 : null,
        counts: { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 0 }, reviewCount: 0, page, rows: [],
      }))
      if (match[2] === 'dispatch-history' && url.search === '') return json(route, 200, envelope({
        ...identity, dispatchedCount: 0, rows: [],
      }))
      return json(route, 400, refusal('VERIFY_ARCHIVE_PAGE_MISMATCH'))
    }
    const latest = snapshotVersion === 3
    const nextSpec = snapshotVersion === 4
    const receivedModel = state.protectedSpecRestored ? 'SYN-M1' : 'SYN-M3'
    const pendingPair = latest && options.reopenProtectedSpecOnPreview === 'name-and-spec'
    const dualSpec = latest && Boolean(options.completedOriginalSpecRow)
    const protectedSpecReview = latest && options.archivedProtectedSpecReview === true && (!(pendingPair || dualSpec) || state.protectedSpecChange || state.protectedSpecRestored)
    const appliedSpecChange = latest && options.archivedAppliedSpecChange === true
    const appliedNameChange = latest && options.archivedAppliedNameChange === true
    const selectedLineId = latest && state.archiveSelectedDispatch
      ? SYN_DISPATCH_SNAPSHOT.snapshotLineId : snapshotBatchId + '-line-b'
    const uncertainSibling = latest && state.omitSelectedDispatchReceipt && state.deferredDispatchLanded
      && state.selectedDispatchReceipt?.mode === 'independent'
    const independentlyDispatched = uncertainSibling || state.selectedDispatchProjectConflict === 'other-dispatched'
    if (match[2] === 'changes') {
      if (nextSpec && url.search === '?page=0') return json(route, 200, envelope({
        snapshotBatchId, snapshotVersion, baseSnapshotVersion: 3,
        counts: { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 1 }, reviewCount: 0,
        page: { index: 0, count: 1, next: null },
        rows: [{ snapshotLineId: snapshotBatchId + '-line-a', componentCode: 'SYN-PART-0001', componentName: '示例支架',
          designUnit: '件', beforeQuantity: 5, afterQuantity: 5, beforeSpecification: 'SYN-M2', afterSpecification: receivedModel,
          changes: ['specChanged'] }],
      }))
      if (!latest || url.search !== '?page=0') return json(route, 404, refusal('VERIFY_ARCHIVE_BASE_MISMATCH'))
      return json(route, 200, envelope({
        snapshotBatchId, snapshotVersion, baseSnapshotVersion: 2,
        counts: { added: 0, removed: 0, increased: 2, decreased: 0, specChanged: 0 }, reviewCount: 0,
        page: { index: 0, count: 1, next: null },
        rows: [
          { snapshotLineId: snapshotBatchId + '-line-a', componentCode: 'SYN-PART-0001', componentName: '示例支架',
            designUnit: '件', beforeQuantity: 2, afterQuantity: 5, beforeSpecification: 'SYN-M1', afterSpecification: 'SYN-M1', changes: ['increased'] },
          { snapshotLineId: selectedLineId, componentCode: 'SYN-PART-0002', componentName: '示例垫片',
            designUnit: '片', beforeQuantity: 5, afterQuantity: 6, beforeSpecification: 'SYN-M2', afterSpecification: 'SYN-M2', changes: ['increased'] },
        ],
      }))
    }
    if (match[2] === 'diff') {
      return json(route, 200, envelope({
        snapshotBatchId, baseSnapshotBatchId: latest ? 'syn-batch-0002' : null, blockingExceptionCount: 0,
        changeCounts: { added: latest ? 0 : 2, removed: 0, quantityChanged: latest ? 2 : 0, unitChanged: 0, versionChanged: 0,
          pathChanged: 0, missingChildBom: 0, fingerprintChanged: latest ? 2 : 0, componentCodeChanged: 0, materialChanged: 0, specChanged: 0 },
      }))
    }
    if (match[2] === 'received-lines') {
      if (url.searchParams.get('page') !== '0') return json(route, 400, refusal('VERIFY_ARCHIVE_PAGE_MISMATCH'))
      await options.beforeReceivedLines?.(snapshotBatchId)
      const firstLineId = uncertainSibling ? 'syn-line-sibling' : snapshotBatchId + '-line-a'
      const componentName = uncertainSibling ? '示例关联件' : pendingPair ? 'SYN-NAME-05A' : appliedNameChange ? '示例加固支架' : '示例支架'
      const appliedTimes = {
        confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z',
        reviewedAt: appliedNameChange ? '2026-12-20T03:05:00.000Z' : null,
      }
      const deferredAt = snapshotBatchId === SYN_DISPATCH_SNAPSHOT.snapshotBatchId
        && state.refreshHolds.some(hold => hold.id === 'syn-hold-content-0001' && hold.previouslyKept === true)
        ? state.standaloneDeferralAt : undefined
      return json(route, 200, envelope({
        snapshotBatchId, snapshotVersion, receivedCount: batch.lineCount, page: { index: 0, count: 1, next: null },
        rows: [
          { snapshotLineId: firstLineId, componentCode: uncertainSibling ? 'SYN-PART-SIBLING' : 'SYN-PART-0001', componentName,
            specification: nextSpec ? receivedModel : pendingPair || dualSpec || protectedSpecReview || appliedSpecChange ? 'SYN-M2' : 'SYN-M1',
            receivedQuantity: uncertainSibling ? 7 : (latest || nextSpec) && !appliedSpecChange && !appliedNameChange ? 5 : 2, designUnit: '件' },
          ...(batch.lineCount === 1 ? [] : [{ snapshotLineId: selectedLineId, componentCode: 'SYN-PART-0002', componentName: '示例垫片',
            specification: 'SYN-M2', receivedQuantity: latest || nextSpec ? 6 : 5, designUnit: '片' }]),
        ],
        ...(protectedSpecReview ? { protectedSpecReviews: (dualSpec ? [firstLineId, selectedLineId] : [firstLineId]).map(snapshotLineId => ({
          snapshotLineId, confirmedAt: '2026-12-20T03:00:00.000Z',
          invalidatedAt: '2026-12-20T03:02:00.000Z', deferredAt: pendingPair || (dualSpec
            && (snapshotLineId !== firstLineId || state.protectedSpecReopenHolds?.[0]?.previouslyKept !== true))
            ? null : '2026-12-20T03:05:00.000Z',
          ...(dualSpec ? { planRecordCount: 2 } : {}),
        })) } : {}),
        ...(appliedSpecChange ? { appliedSpecChanges: [{
          snapshotLineId: firstLineId, beforeSpecification: 'SYN-M1', afterSpecification: 'SYN-M2',
          ...appliedTimes,
        }] } : {}),
        ...(appliedNameChange ? { appliedNameChanges: [{
          snapshotLineId: firstLineId, beforeName: '示例支架', afterName: componentName,
          ...appliedTimes,
        }] } : {}),
        ...(deferredAt ? { standaloneDeferrals: [{ snapshotLineId: selectedLineId, deferredAt }] } : {}),
        ...(uncertainSibling ? { selectedDeferrals: [{ snapshotLineId: firstLineId, deferredAt: SYN_FRESH_SPEC_DEFERRED_AT }] } : {}),
      }))
    }
    const selected = state.selectedDispatchReceipt
    const rows: StockPreparationSnapshotDispatchHistory['rows'] = []
    if (!latest && !nextSpec && !options.archivedAppliedNameChange) {
      rows.push({
        snapshotLineId: selectedLineId, componentCode: 'SYN-PART-0002', designUnit: '片', receivedQuantity: 5,
        comparisonQuantity: null, dispatchedQuantity: 5, recordId: 'syn-record-0002', mode: 'independent',
      })
    } else if (latest && !pendingPair && !dualSpec && !protectedSpecReview && !appliedSpecChange && !appliedNameChange && (!state.archiveSelectedDispatch || selected)) {
      rows.push({
        snapshotLineId: selectedLineId, componentCode: 'SYN-PART-0002', designUnit: '片', receivedQuantity: 6,
        comparisonQuantity: independentlyDispatched ? null : 5,
        ...(independentlyDispatched ? {} : { comparisonBasisBatchVersion: 2 }), dispatchedQuantity: selected?.quantity ?? 1,
        recordId: selected?.recordId ?? (options.dispatchTargetStatus ? SYN_DISPATCH_RECORD_ID : 'syn-record-0003'),
        mode: selected?.mode ?? 'supplement',
      })
    }
    if (latest && options.dispatchFillProgressStatus) rows.push({
      snapshotLineId: snapshotBatchId + '-line-a', componentCode: 'SYN-PART-0001', designUnit: '件', receivedQuantity: 5,
      comparisonQuantity: 2, comparisonBasisBatchVersion: 2, dispatchedQuantity: 3,
      recordId: SYN_HIDDEN_DISPATCH_RECORD_ID, mode: 'supplement',
    })
    const targetStatus = latest ? options.dispatchTargetStatus?.() : undefined
    if (targetStatus === 'withdrawn') return json(route, 403, refusal('FORBIDDEN'))
    return json(route, 200, envelope({
      snapshotBatchId, snapshotVersion, dispatchedCount: rows.length, rows,
      ...(targetStatus ? { registeredTarget: {
        ...SYN_REGISTERED_DISPATCH_TARGET,
        registrationId: targetStatus === 'replaced' ? 'syn-registration-replacement' : SYN_REGISTERED_DISPATCH_TARGET.registrationId,
      } } : {}),
    }))
  }
}

function dispatchPendingContext(options: StockPrepRouteOptions): Responder {
  return ({ route, url }) => {
    const { sheetId } = SYN_REGISTERED_DISPATCH_TARGET
    const viewId = SYN_REGISTERED_TODO_VIEW_ID
    if (url.searchParams.size !== 2 || url.searchParams.get('sheetId') !== sheetId || url.searchParams.get('viewId') !== viewId) {
      return json(route, 400, refusal('VERIFY_PENDING_CONTEXT_SCOPE_MISMATCH'))
    }
    const status = options.dispatchPendingViewStatus?.() ?? 'available'
    return json(route, 200, envelope({
      sheet: { id: sheetId },
      capabilities: { canRead: true },
      views: status === 'missing' ? [] : [{ id: viewId, sheetId, type: 'grid',
        config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } } }],
      viewPermissions: status === 'missing' ? {} : { [viewId]: { canAccess: status === 'available' } },
    }))
  }
}

function resolveArchiveFillProgress(
  status: NonNullable<StockPrepRouteOptions['dispatchFillProgressStatus']>,
  includeHidden = true,
  recordId = SYN_DISPATCH_RECORD_ID,
): Responder {
  return ({ route, url }) => {
    const input = route.request().postDataJSON() as { recordIds?: unknown } | null
    const ids = input?.recordIds
    const expected = includeHidden ? [recordId, SYN_HIDDEN_DISPATCH_RECORD_ID] : [recordId]
    if (url.search || !input || Object.keys(input).length !== 1 || !Array.isArray(ids) || ids.length !== expected.length
      || !expected.every(id => ids.includes(id))) {
      return json(route, 400, refusal('VERIFY_ARCHIVE_FILL_SCOPE_MISMATCH'))
    }
    const current = status()
    if (current === 'forbidden') return json(route, 403, refusal('FORBIDDEN'))
    const processFilled = current === 'completed'
    return json(route, 200, envelope({
      available: true,
      sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId,
      rows: [{ id: recordId, version: processFilled ? 5 : 4 }],
      roles: [
        { stepKey: 'process', mine: false, fieldIds: ['syn-process'], pendingIds: processFilled ? [] : [recordId] },
        { stepKey: 'planning', mine: false, fieldIds: ['syn-planning'],
          pendingIds: !processFilled && recordId === SYN_INDEPENDENT_INCREMENT_RECORD_ID ? [recordId] : [] },
      ],
    }))
  }
}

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
  // PR-7: 「物料变更确认」's six routes. A project the world does not govern answers the not-governed page (no
  // receipt, no holds); every decision answers `nextStep: 'preview_again'` and resolves the hold it decided.
  if (REFRESH_PATTERN.test(path)) {
    const match = REFRESH_PATTERN.exec(path)!
    const projectNo = decodeURIComponent(match[1])
    const tail = match[2]
    if (method === 'GET' && tail === 'holds') {
      return async ({ route, url, state }) => {
        advanceChangedLinkedDeferredChild(state)
        if (url.searchParams.get('deferredOnly') === 'true' && (!state.deferredDispatchNextBatch
          || url.searchParams.get('holdPageIdentity') !== synHoldIdentity(state)
          || url.searchParams.get('receipt') !== synReadReceiptId(state))) {
          return json(route, 409, refusal('STOCK_PREP_REFRESH_HOLD_SET_MOVED'))
        }
        if (state.selectedDispatchReceipt && projectNo === state.governedProjectNo && !url.searchParams.has('deferredOnly')
          && !url.searchParams.has('pairCursor') && !url.searchParams.has('cursor')) await state.beforePostDispatchHolds?.()
        return json(route, 200, envelope(synHoldsPage(projectNo, url, state)))
      }
    }
    // PR-9: the change plan — read in every world; the confirm and the review check their bodies against the page.
    if (method === 'GET' && tail === 'change-plans/current') {
      return async ({ route, url, state }) => {
        if (url.searchParams.has('quantityReview')) {
          const mode = url.searchParams.getAll('quantityReview')
          if (mode.length !== 1 || mode[0] !== 'latest'
            || [...url.searchParams.keys()].some(key => key !== 'quantityReview' && key !== 'tenantId')) {
            return json(route, 400, refusal('STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'))
          }
          const inScope = state.governedProjectNo === projectNo && synHoldlessReviewIsCurrent(state)
          const review = !inScope ? null : synSeparateDemandReviewIsCurrent(state) ? SYN_SEPARATE_DEMAND_REVIEW
            : state.latestQuantityReview?.() === 'verified' ? SYN_ORIGINAL_QUANTITY_REVIEW : null
          return json(route, 200, envelope(review ? {
            registeredTarget: SYN_REGISTERED_DISPATCH_TARGET, rows: [review],
          } : { rows: [] }))
        }
        advanceChangedLinkedDeferredChild(state)
        if (state.selectedDispatchProjectConflict === 'other-dispatched' && state.selectedDispatchReceipt
          && projectNo === state.governedProjectNo && (url.searchParams.get('recordCursor') ?? '0') === '0') {
          await state.beforePostDispatchPlan?.()
        }
        return json(route, 200, envelope(synChangePlanPage(projectNo, url, state)))
      }
    }
    if (method === 'POST' && tail === 'change-plans/preflight-reduction') {
      return async ({ route, state }) => {
        const holdId = String(state.refreshHolds[0]?.id)
        const comparisonSelection = { ...SYN_DISPATCH_CANDIDATES[0].selection, references: SYN_REDUCTION_REFERENCES }
        const { fingerprint } = SYN_PREFLIGHT_REDUCTION.preflight
        const allocations = [{ ...SYN_REDUCTION_REFERENCES[0], reduceBy: 1 }, { ...SYN_REDUCTION_REFERENCES[1], reduceBy: 0 }]
        const expected = {
          tenantId: SYN_TENANT_ID, confirmProjectNo: projectNo, holdIds: [holdId], deferredHoldIds: [],
          holdSetFingerprint: synHoldSet(state), planFingerprint: synPlanFingerprint(state), sourceContentDigest: synSourceDigest(state),
          decisionVersion: synDecisionVersion(state), readReceipt: synReadReceiptId(state),
          disposition: { mode: 'reduce', holdId, comparisonSelection, treatment: 'keep', fingerprint, allocations },
        }
        if (!state.reductionPreflight || projectNo !== state.governedProjectNo || !state.refreshServed[holdId]?.includes(0)
          || synBodyProblem(route.request().postDataJSON(), Object.keys(expected), expected)) {
          return json(route, 409, refusal('STOCK_PREP_CHANGE_PLAN_STALE'))
        }
        return json(route, 200, envelope({
          status: 'verified', canApply: false, holdId, demandId: comparisonSelection.demandId, fingerprint,
          requestedReduction: SYN_PREFLIGHT_REDUCTION.requestedReduction, allocations,
        }))
      }
    }
    if (method === 'POST' && tail === 'change-plans/dispatch-selected') {
      return async ({ route, state }) => {
        const incrementVersion = activeFreshSpecVersion(state)
        if (state.repeatCoveredDispatch === 'return-spec' && (incrementVersion === 10 || incrementVersion === 12)) {
          const hold = state.refreshHolds[0]
          const holdId = String(hold.id)
          const comparison = synFreshSpecDispatchOffer(hold, incrementVersion).holds[0].candidates[1].selection
          const expected = {
            tenantId: SYN_TENANT_ID, confirmProjectNo: projectNo, holdIds: [holdId], deferredHoldIds: [],
            holdSetFingerprint: synHoldSet(state), planFingerprint: synPlanFingerprint(state), sourceContentDigest: synSourceDigest(state),
            decisionVersion: synDecisionVersion(state), readReceipt: synReadReceiptId(state),
            disposition: { holdId, mode: 'supplement', comparisonSelection: comparison },
          }
          if (projectNo !== state.governedProjectNo || !state.refreshServed[holdId]?.includes(0)
            || synBodyProblem(route.request().postDataJSON(), Object.keys(expected), expected)) {
            return json(route, 409, refusal('STOCK_PREP_CHANGE_PLAN_STALE'))
          }
          state.refreshHolds = []
          state.refreshServed = {}
          const receipt = { recordId: incrementVersion === 12 ? SYN_RENEWED_INCREMENT_RECORD_ID : SYN_INDEPENDENT_INCREMENT_RECORD_ID,
            mode: 'supplement' as const, quantity: 1 }
          if (incrementVersion === 12) state.renewedIncrementReceipt = receipt
          else state.selectedDispatchReceipt = receipt
          return json(route, 200, envelope({
            state: 'selection_applied', decisionVersion: expected.decisionVersion + 1, selectedHoldIds: [holdId], deferredHoldIds: [],
            receipt: { ...receipt, operationId: 'syn-op-' + paddedVersion(incrementVersion), recordVersion: 1, replayed: false },
          }))
        }
        const holdId = 'syn-hold-content-0001'
        const deferredHoldIds = state.linkedDeferredHolds ? SYN_LINKED_HOLD_IDS
          : state.selectedDispatchProjectConflict ? state.refreshHolds.map(hold => String(hold.id)).filter(id => id !== holdId)
          : state.deferredDispatchNextBatch ? [SYN_DEFERRED_HOLD_ID] : []
        const mode = state.deferredDispatchNextBatch || state.selectedDispatchProjectConflict ? 'independent' : 'supplement'
        const disposition = mode === 'independent' ? { holdId, mode } : { holdId, mode, comparisonSelection: SYN_SECOND_DEMAND }
        const expected = {
          tenantId: SYN_TENANT_ID, confirmProjectNo: projectNo, holdIds: [holdId, ...deferredHoldIds], deferredHoldIds,
          holdSetFingerprint: synHoldSet(state), planFingerprint: synPlanFingerprint(state), sourceContentDigest: synSourceDigest(state),
          decisionVersion: synDecisionVersion(state), readReceipt: synReadReceiptId(state), disposition,
        }
        const body = route.request().postDataJSON() as Record<string, unknown>
        if (state.scenario !== 'governedBasisChoice' || projectNo !== state.governedProjectNo
          || state.refreshHolds[0]?.id !== holdId || ![holdId, ...deferredHoldIds].every(id => state.refreshServed[id]?.includes(0))
          || synBodyProblem(body, Object.keys(expected), expected)) {
          await json(route, 400, refusal('STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'))
          return
        }
        if (state.selectedDispatchProjectConflict && deferredHoldIds.includes(SYN_DEFERRED_HOLD_ID)) {
          const writtenByAnotherOperator = state.selectedDispatchProjectConflict === 'other-dispatched'
          state.refreshHolds = state.refreshHolds.filter(hold => hold.id !== (writtenByAnotherOperator ? holdId : SYN_DEFERRED_HOLD_ID))
          state.refreshServed = {}
          if (writtenByAnotherOperator) {
            state.selectedDispatchReceipt = { recordId: 'syn-record-other-dispatch', mode: 'independent', quantity: 6 }
            return json(route, 409, refusal('STOCK_PREP_CHANGE_PLAN_STALE', 'hold_set_moved'))
          }
          await json(route, 409, refusal('STOCK_PREP_PROJECT_WRITE_LOCKED'))
          return
        }
        state.refreshHolds = state.refreshHolds.filter(hold => hold.id !== holdId)
        state.deferredDispatchLanded = Boolean(state.deferredDispatchNextBatch)
        state.refreshServed = {}
        const receipt: NonNullable<ScenarioState['selectedDispatchReceipt']> = {
          recordId: state.archiveSelectedDispatch ? SYN_DISPATCH_RECORD_ID : 'syn-record-0003',
          mode,
          quantity: mode === 'independent' ? 6 : 1,
        }
        if (state.archiveSelectedDispatch) state.selectedDispatchReceipt = receipt
        await json(route, 200, envelope({
          state: 'selection_applied', decisionVersion: synDecisionVersion(state), selectedHoldIds: [holdId], deferredHoldIds,
          ...(!state.omitSelectedDispatchReceipt
            ? { receipt: { ...receipt, operationId: 'syn-op-0003', recordVersion: 1, replayed: false } } : {}),
        }))
      }
    }
    if (method === 'POST' && tail === 'change-plans/confirm') {
      return async ({ route, state }) => {
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>
        const holdIds = state.refreshHolds.filter((hold) => hold.kind === 'content_change').map((hold) => String(hold.id)).sort()
        const problem = synBodyProblem(body, SYN_CHANGE_PLAN_CONFIRM_KEYS, {
          confirmProjectNo: projectNo, holdIds, holdSetFingerprint: synHoldSet(state), planFingerprint: synPlanFingerprint(state),
          sourceContentDigest: synSourceDigest(state), readReceipt: synReadReceiptId(state),
        })
        if (problem) {
          await json(route, 400, refusal('STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID'))
          return
        }
        if (state.scenario === 'governedCoveredSupplement') {
          await json(route, 409, JSON.stringify({ ok: false, error: { code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED',
            details: { reason: 'selected_append_review_required', partial: false } } }))
          return
        }
        if (state.scenario === 'governedProtectedReduction') {
          await json(route, 409, JSON.stringify({ ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
            details: { reason: 'reduction_requires_review', partial: false } } }))
          return
        }
        if (state.protectedSpecChange) {
          await json(route, 409, JSON.stringify({ ok: false, error: { code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
            details: { reason: 'protected_spec_change', partial: false } } }))
          return
        }
        state.refreshHolds = state.refreshHolds.filter((hold) => hold.kind !== 'content_change')
        state.changePlanConfirmed = true
        await json(route, 201, envelope({ changePlanId: 'syn-change-plan-0002', recordCount: holdIds.length, holdCount: holdIds.length, continuationIds: [], decisionVersion: 2, generation: 2, state: 'confirmed_pending_execution', nextStep: 'preview_again' }))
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
      return ({ route, state }) => {
        const freshSpecVersion = activeFreshSpecVersion(state)
        if (state.changedLinkedDeferredChild || state.protectedSpecChange || state.standaloneDeferralAt
          || freshSpecVersion || state.nameVersionDeferral) {
          const hold = state.refreshHolds.find(hold => hold.id === match[3])
          const expected = { tenantId: SYN_TENANT_ID, confirmProjectNo: projectNo, holdFingerprint: hold?.fingerprint }
          if (!hold || projectNo !== state.governedProjectNo
            || (state.changedLinkedDeferredChild && hold.id !== SYN_CHANGED_LINKED_CHILD_HOLD_ID)
            || synBodyProblem(route.request().postDataJSON(), Object.keys(expected), expected)) {
            return json(route, 409, refusal('STOCK_PREP_REFRESH_HOLD_SET_MOVED'))
          }
          hold.previouslyKept = true
          delete hold.reviewAfterDeferral
          if (state.nameVersionDeferral?.version === 2) state.nameVersionDeferral.kept = true
          if (freshSpecVersion && !state.freshSpecDeferred.includes(freshSpecVersion)) {
            state.freshSpecDeferred.push(freshSpecVersion)
          }
        }
        return json(route, 200, envelope({ kept: true, holdId: match[3] }))
      }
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
      if (!known) return json(route, 404, refusal('STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND'))
      return json(route, 200, envelope(synBoard(projectNo, state)))
    }
  }
  // R67 ④: the background dry-run lane. The poll (GET) finds nothing until a page enqueues — so a
  // mount that only asks 「is a trial of this project still running?」 is answered 「no」 — and the
  // finished job carries exactly what the synchronous route's generic answer below always carried.
  if (method === 'GET' && TABLE_ACTION_PATTERN.test(path) && TABLE_ACTION_PATTERN.exec(path)![2] === 'dry-run-jobs') {
    return ({ route, state }) => {
      if (!state.dryRunJobCount) return json(route, 404, refusal('STOCK_PREPARATION_DRY_RUN_JOB_NOT_FOUND'))
      const job = {
        jobId: `syn-dry-run-job-${state.dryRunJobCount}`,
        startedAt: '2026-10-19T00:00:00.000Z',
        finishedAt: '2026-10-19T00:00:01.000Z',
        elapsedMs: 1000,
      }
      if (state.nameVersionDeferral && !state.dryRunJobResult) {
        const intake = state.nameVersionDeferral
        if (intake.version === 1 || (intake.version === 2 && intake.kept)) {
          intake.version = intake.version === 1 ? 2 : 3
          state.refreshHolds = [synNameVersionHold(intake.version)]
          state.refreshServed = {}
        }
        state.dryRunJobResult = {
          status: 'suspended', canApply: false, dryRunToken: null, receivedArchive: 'available',
          refreshHold: { held: true, holdCount: 1, confirmableCount: 0, kinds: { content_change: 1 },
            holdSetFingerprint: synHoldSet(state) },
        }
      }
      const nextSpec = state.repeatCoveredDispatch === 'next-spec' && state.dryRunJobCount >= 3
      const returnedSpec = state.repeatCoveredDispatch === 'return-spec' && state.dryRunJobCount === 2
      const restoredSpec = state.repeatCoveredDispatch === 'return-spec' && state.dryRunJobCount === 3
      const increasedSpec = state.repeatCoveredDispatch === 'return-spec' && state.dryRunJobCount >= 4
      const reducedSpec = state.startAfterIndependentIncrement
      if (restoredSpec && !state.dryRunJobResult) {
        state.refreshHolds = []
        state.refreshServed = {}
        state.dryRunJobResult = {
          status: 'suspended', canApply: false, dryRunToken: null, restoredQuantityReviewContext: SYN_SEPARATE_DEMAND_CONTEXT,
          refreshHold: { held: true, holdCount: 0, confirmableCount: 0, kinds: {}, holdSetFingerprint: null },
        }
      }
      if ((nextSpec || returnedSpec || increasedSpec || reducedSpec) && !state.dryRunJobResult) {
        const version = reducedSpec ? (state.freshSpecDeferred.includes(11) ? 12 : 11)
          : increasedSpec ? 10 : returnedSpec ? 9 : state.dryRunJobCount >= 5 && state.freshSpecDeferred.includes(7) ? 8 : 7
        if (version === 9 || version === 10 || version === 11 || version === 12) state.returnedSpecArchiveVersion = version
        if (activeFreshSpecVersion(state) !== version) {
          state.refreshHolds = [synFreshSpecHold(version, state.versionDispositionRevision !== undefined)]
        }
        state.refreshServed = {}
        state.dryRunJobResult = {
          status: 'suspended', canApply: false, dryRunToken: null, receivedArchive: 'available',
          refreshHold: { held: true, holdCount: 1, confirmableCount: 0, kinds: { content_change: 1 },
            holdSetFingerprint: synHoldSet(state) },
        }
      }
      if ((state.holdlessRestoredQuantityReview || state.repeatCoveredDispatch) && !state.dryRunJobResult) {
        state.refreshHolds = []
        state.refreshServed = {}
        if (state.retryHoldlessIntakeArchive && state.dryRunJobCount > 1) state.holdlessIntakeArchived = true
        state.dryRunJobResult = {
          ...(state.repeatCoveredDispatch ? { alreadyCoveredByDispatch: true } : {}),
          ...(state.retryHoldlessIntakeArchive ? { receivedArchive: state.holdlessIntakeArchived ? 'available' : 'unavailable' } : {}),
          status: 'suspended', canApply: false, dryRunToken: null,
          refreshHold: { held: true, holdCount: 0, confirmableCount: 0, kinds: {}, holdSetFingerprint: null },
          restoredQuantityReviewContext: state.repeatCoveredDispatch
            ? (state.dryRunJobCount % 16).toString(16).repeat(64) : SYN_HOLDLESS_REVIEW_CONTEXT,
        }
      }
      const completed = state.completedOriginalSpecRow?.()
      if (state.changePlanConfirmed && completed && !state.protectedSpecReopenHolds) {
        return json(route, 200, envelope({ ...job, status: 'failed', error: {
          httpStatus: 409, code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
          details: { reason: 'protected_spec_change', partial: false },
        } }))
      }
      const protectedHolds = !state.completedOriginalSpecRow || completed ? state.protectedSpecReopenHolds : undefined
      if (!state.dryRunJobResult && (protectedHolds || state.nextChangedHold || state.standaloneDeferralAt)) {
        const reopen = state.changePlanConfirmed ? protectedHolds : undefined
        if (reopen) {
          state.changePlanConfirmed = false
          state.refreshHolds = reopen
          state.protectedSpecChange = true
          state.refreshServed = {}
        }
        if (state.nextChangedHold && !state.refreshHolds.includes(state.nextChangedHold)
          && state.refreshHolds[0]?.previouslyKept === true) {
          state.refreshHolds = [state.nextChangedHold, ...state.refreshHolds.slice(1)]
          state.refreshServed = {}
        }
        if (state.restoreProtectedSpecOnNextPreview && !state.protectedSpecRestored
          && state.refreshHolds[0]?.previouslyKept === true) {
          state.refreshHolds = state.refreshHolds.slice(1)
          state.protectedSpecRestored = true
          state.protectedSpecChange = false
          state.refreshServed = {}
        }
        state.dryRunJobResult = {
          status: 'suspended', canApply: false, dryRunToken: null,
          ...(state.restoreProtectedSpecOnNextPreview === 'retry-archive' ? {
            receivedArchive: state.protectedSpecRestored && state.dryRunJobCount === 2 ? 'unavailable' : 'available',
          } : {}),
          refreshHold: {
            held: true, holdCount: state.refreshHolds.length, confirmableCount: 0,
            kinds: { content_change: state.refreshHolds.length }, holdSetFingerprint: synHoldSet(state),
            ...(reopen ? { reopenedReason: 'protected_spec_change' } : {}),
          },
        }
      }
      return json(route, 200, envelope({
        ...job,
        status: 'succeeded',
        result: state.dryRunJobResult ?? { ok: true, step: 'dry-run', synthetic: true },
      }))
    }
  }
  if (method === 'POST' && TABLE_ACTION_PATTERN.test(path)) {
    const step = TABLE_ACTION_PATTERN.exec(path)![2]
    return ({ route, state }) => {
      if (step === 'dry-run-jobs') {
        state.dryRunJobCount += 1
        state.dryRunJobResult = undefined
        return json(route, 202, envelope({ jobId: `syn-dry-run-job-${state.dryRunJobCount}`, status: 'running', startedAt: '2026-10-19T00:00:00.000Z', finishedAt: null, elapsedMs: 0 }))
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
  const primaryState = createScenarioState(scenario, options)
  const overlappingLifecycle = primaryState.overlappingArchivedProjects && options.beforeOverlappingProjectRestore ? { aRestored: false } : undefined
  const secondaryState = scenario === 'governedMixedReview'
    ? createScenarioState(scenario, options, SYN_PROJECT_B)
    : primaryState.changedLinkedDeferredChild ? createScenarioState('governed', options, SYN_PROJECT_B) : null
  if (primaryState.changedLinkedDeferredChild && secondaryState) {
    primaryState.projects.push(...secondaryState.projects)
    for (const project of primaryState.projects) {
      project.archived = false
      project.refreshBlocked = 'pending_confirmation'
      project.openRefreshHoldCount = project.pendingDecisionCount
    }
  }
  const calls: StockPrepApiCall[] = []
  const unmocked: string[] = []

  // Vite also serves source modules such as /src/multitable/api/client.ts.
  // Mock only the API root so those modules still load in the real browser.
  await page.route(url => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    const state = secondaryState && url.pathname.startsWith(STOCK_PREP_PROJECTS_PATH + SYN_PROJECT_B + '/')
      ? secondaryState : primaryState
    calls.push({ method, path: url.pathname, search: url.search, url: request.url() })

    const holdlessTarget = (state.holdlessRestoredQuantityReview || state.repeatCoveredDispatch)
      && /\/target(?:\/(?:project-fields|material-change-rules))?$/.test(url.pathname)
    const archive = (scenario === 'archivedReceipts' || state.archiveSelectedDispatch || options.archivedProtectedSpecReview
      || holdlessTarget || state.nameVersionDeferral)
      && method === 'GET' ? resolveArchiveRead(url.pathname, options) : null
    const pendingContext = method === 'GET' && url.pathname === '/api/multitable/context'
      && options.dispatchTargetStatus ? dispatchPendingContext(options) : null
    const fillProgress = (scenario === 'archivedReceipts' || state.repeatCoveredDispatch) && method === 'POST'
      && url.pathname === SYN_DISPATCH_FILL_PROGRESS_PATH && options.dispatchFillProgressStatus
      ? resolveArchiveFillProgress(options.dispatchFillProgressStatus, !state.repeatCoveredDispatch,
        state.repeatCoveredDispatch === 'return-spec'
          ? state.renewedIncrementReceipt?.recordId ?? state.selectedDispatchReceipt?.recordId : undefined)
      : null
    const mixedReviewProjectNo = state.governedProjectNo
    const overlappingRestore: Responder | null = overlappingLifecycle && method === 'POST'
      && url.pathname === STOCK_PREP_PROJECTS_PATH + SYN_PROJECT_A + '/target/restore'
      ? async ({ route, url }) => {
        const expected = { confirmProjectNo: SYN_PROJECT_A, expectedTargetId: SYN_REGISTERED_DISPATCH_TARGET.registrationId }
        if (url.search || overlappingLifecycle.aRestored || synBodyProblem(route.request().postDataJSON(), Object.keys(expected), expected)) {
          return json(route, 409, refusal('STOCK_PREPARATION_PROJECT_NOT_ARCHIVED'))
        }
        overlappingLifecycle.aRestored = true
        await options.beforeOverlappingProjectRestore?.()
        return json(route, 200, envelope({ projectNo: SYN_PROJECT_A, status: 'active', sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId,
          archivedAt: null, restoredAt: '2026-12-20T07:00:00.000Z', may: { create: false, archive: true, restore: false },
        }))
      } : null
    const overlappingArchives = state.overlappingArchivedProjects && method === 'GET'
      ? resolveOverlappingArchives(url.pathname, !!options.beforeWorkbenchDeferredSummary, overlappingLifecycle) : null
    const workbenchDeferred: Responder | null = state.overlappingArchivedProjects && options.beforeWorkbenchDeferredSummary
      && method === 'GET' && mixedReviewProjectNo
      && url.pathname === STOCK_PREP_PROJECTS_PATH + mixedReviewProjectNo + '/refresh/deferred-summary'
      ? async ({ route, url, state }) => {
        if (url.search !== '?tenantId=' + SYN_TENANT_ID) return json(route, 400, refusal('VERIFY_DEFERRED_SUMMARY_SCOPE_MISMATCH'))
        await options.beforeWorkbenchDeferredSummary?.(mixedReviewProjectNo)
        const open = state.refreshHolds.filter(hold => hold.status === 'open')
        return json(route, 200, envelope({ openCount: open.length, deferredCount: open.filter(hold => hold.previouslyKept === true).length }))
      } : null
    const editableVersionRules: Responder | null = state.versionDispositionRevision !== undefined
      && url.pathname === STOCK_PREP_PROJECTS_PATH + SYN_PROJECT_A + '/target/material-change-rules'
      && !url.searchParams.has('history') && (method === 'GET' || method === 'POST')
      ? async ({ route, state }) => {
        const revised = { ...defaultPlan('std'), overrides: { version_changed: 'must' } }
        if (method === 'POST') {
          const body = route.request().postDataJSON() as Record<string, unknown>
          const echo = { expectedTargetId: SYN_REGISTERED_DISPATCH_TARGET.registrationId,
            expectedVersion: 0, rules: { active: revised, saved: [] } }
          if (state.versionDispositionRevision !== 0 || synBodyProblem(body, Object.keys(echo), echo)) {
            return json(route, 409, refusal('VERIFY_MATERIAL_RULES_MISMATCH'))
          }
          state.versionDispositionRevision = 1
        }
        return json(route, 200, envelope({
          ...synBatchReviewBinding(SYN_PROJECT_A, state.versionDispositionRevision), may: { set: true },
          rules: { active: state.versionDispositionRevision === 1 ? revised : defaultPlan('std'), saved: [] },
          ...(method === 'POST' ? { written: true } : {}),
        }))
      } : null
    const mixedReviewRules: Responder | null = (scenario === 'governedMixedReview' || scenario === 'governedSpecOnly')
      && mixedReviewProjectNo && method === 'GET'
      && url.pathname === STOCK_PREP_PROJECTS_PATH + mixedReviewProjectNo + '/target/material-change-rules'
      ? ({ route }) => {
        const secondOrder = mixedReviewProjectNo === SYN_PROJECT_B
        const active = {
          ...defaultPlan('spare'),
          name: secondOrder ? '本单规格必核对' : '本单规格提示',
          overrides: { spec_changed: secondOrder ? 'must' : 'warn' },
        }
        return json(route, 200, envelope({
          ...synBatchReviewBinding(mixedReviewProjectNo), rules: { active, saved: [active] }, may: { set: false },
        }))
      } : null
    const rawIntake = method === 'GET' && (state.retryHoldlessIntakeArchive || state.repeatCoveredDispatch)
      ? resolveHoldlessIntakeRead(url.pathname, options) : null
    const responder = overlappingRestore ?? workbenchDeferred ?? overlappingArchives ?? editableVersionRules ?? rawIntake ?? archive ?? pendingContext ?? fillProgress ?? mixedReviewRules
      ?? resolveResponder(method, url.pathname)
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

/** Resolve the primary token inside the same theme scope as the workbench buttons. */
export async function primaryFillRgb(page: Page): Promise<string> {
  return page.evaluate(() => {
    const workspace = document.querySelector('.stock-prep')
    if (!workspace) throw new Error('Stock preparation workspace is missing')
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--ms-color-primary)'
    workspace.appendChild(probe)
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

// Only the selection bridge is synthetic. The checkbox, light-fill panel and HTTP client are production modules.
export function createExecutionCheckGrid(Grid: Component, LightFill: Component, client: object) {
  const fields = [
    { id: 'model', name: '型号', type: 'string' }, { id: 'quantity', name: '原总量', type: 'number' },
    { id: 'procurement', name: '采购完成', type: 'boolean' }, { id: 'warehouse', name: '仓库完成', type: 'boolean' },
  ]
  const rows = [
    { id: SYN_DISPATCH_RECORD_ID, version: 4, data: { model: 'SYN-M2', quantity: 2, procurement: false, warehouse: false } },
    { id: 'syn-other-row', version: 1, data: { model: 'SYN-M1', quantity: 4, procurement: false, warehouse: false } },
  ]
  return defineComponent({
    props: { sheetId: { type: String, default: undefined } },
    setup(props) {
      const ids = ref<string[]>([])
      return () => h('main', [
        h(LightFill, { client, sheetId: props.sheetId, isZh: true, page: {
          selected: !!ids.value.length, fields,
          rows: rows.filter(row => !ids.value.length || ids.value.includes(row.id))
            .map(({ id, version, data }) => ({ id, version, label: data.model })),
        } }),
        h(Grid, { rows, visibleFields: fields, sortRules: [], loading: false, currentPage: 1, totalPages: 1,
          startIndex: 0, canEdit: true, canDelete: false, enableMultiSelect: true, disableCollaboration: true,
          onSelectionChange: (selection: string[]) => { ids.value = selection } }),
      ])
    },
  })
}

export const STOCK_PREP_HARNESS = '/verification/stock-prep-workbench-harness.html'

export type StockPrepActor = 'reader' | 'operator' | 'filler' | 'stockadmin' | 'platform' | 'puller'

export interface StockPrepOpenOptions {
  actor: StockPrepActor
  scenario: StockPrepScenario
  /** `?tab=` — the shell's deep link into one rail item. Omit to land wherever D2 lands this actor. */
  tab?: string
  /** `?projectNo=` — §2.3's 首页 ⇄ 工作区 state bit. */
  projectNo?: string
  /**
   * Any FURTHER query parameters the shared link carries — 项目列表 owns several of its own
   * (`q` / `status` / `source` / `sel` …). Kept as an open bag rather than four named options because
   * the harness passes the whole query through verbatim anyway; a named option per state bit would
   * be a second place to keep that list in step.
   */
  query?: Record<string, string>
  routes?: StockPrepRouteOptions
}

export async function openStockPrepNavigation(page: Page): Promise<void> {
  const toggle = page.getByTestId('stock-prep-navigation-toggle')
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  await page.getByTestId('stock-prep-tabs').waitFor({ state: 'visible' })
}

export async function clickStockPrepTab(page: Page, key: string): Promise<void> {
  await openStockPrepNavigation(page)
  await page.getByTestId('stock-prep-tab-' + key).click()
}

/** Install the fixture world, then wait for the navigation to mount even during the D2 landing hold. */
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

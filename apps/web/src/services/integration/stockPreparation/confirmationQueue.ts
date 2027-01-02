// O1' / O2 — the CONFIRMATION-QUEUE service for the `/stock-prep` workbench.
//
// The O1' ruling (docs/development/takeover-beiliao-20260821/o1-ruling-20260829.md §附) narrowed
// `/stock-prep` to the confirmation-queue workbench: the operator's entry point into the human
// confirmation loop — pending queue, confirm / accept_current / manual_hold, and the value-entry
// pane Q2-A unlocked. This module is the client for exactly the four operator-facing routes of that
// loop; reconcile and ensure stay platform-admin and are not called from here.
//
// VALUES-FREE except for TWO surfaces. The queue list carries decision ids, conflict/status/action
// enums, fingerprints and PRESENCE booleans only — never a source cell value. The first content-
// bearing read is `readStockPreparationValueEntry`, the author's own readback of what they entered;
// the second is `exportStockPreparationPrepLines`, the 按项目导出物料 Excel download — both are gated
// one notch tighter (stock-prep:operate) for that reason. Nothing in this module may route value
// content into a log, an error message, or an aggregate.
import { apiFetch } from '../../../utils/api'
import { buildQuerySuffix, type IntegrationApiEnvelope, type IntegrationScope } from '../workbench'
import { StockPreparationConfirmApiError, parseStockPreparationConfirmResponse } from './confirmApi'
import { captureStockPrepSession, readHandoffPage } from './privateRead'
// TYPE-ONLY, so it is erased at compile time and cannot create a module cycle. The handle has ONE
// definition on this surface — the board's — because the board and this directory return the very
// same server-side object, and a second interface would be free to drift from it.
import type { StockPreparationFillTarget } from './projectBoard'

/** Frozen server status vocabulary (stock-preparation-confirmation-decisions.cjs STATUSES). */
export type StockPreparationDecisionStatus = 'pending' | 'confirmed' | 'superseded'

export const STOCK_PREPARATION_DECISION_STATUSES: readonly StockPreparationDecisionStatus[] = [
  'pending',
  'confirmed',
  'superseded',
]

/**
 * Frozen server action vocabulary (RESOLUTION_ACTIONS). All three are implemented as of the O1'
 * wave: keep_multiple_rows RESOLVES the duplicate group; accept_current parks it under the named
 * source_correction_required policy; manual_hold parks it under hold. Neither of the latter two ever
 * releases a group — the readback policy map, not this list, decides that server-side.
 */
export type StockPreparationResolutionAction = 'keep_multiple_rows' | 'accept_current' | 'manual_hold'

export const STOCK_PREPARATION_RESOLUTION_ACTIONS: readonly StockPreparationResolutionAction[] = [
  'keep_multiple_rows',
  'accept_current',
  'manual_hold',
]

/**
 * The ONE conflict type the server can currently act on.
 *
 * The confirm endpoint refuses any other conflict type outright — see `FIRST_CUT_CONFLICT_TYPE` in
 * `plugins/plugin-integration-core/lib/stock-preparation-confirmation-decisions.cjs`, which answers
 * 409 `CONFIRMATION_DECISION_ACTION_CONFLICT_MISMATCH` for everything else. A second, structural
 * wall sits behind it: the readback that turns a confirmed decision into a planner policy only ever
 * consumes the duplicate-group candidates, so an anonymous-family row could not release its hold
 * even if the runtime check let it through.
 *
 * WHY THE UI NEEDS THIS CONSTANT: without it the queue offered "I'll decide…" and all three actions
 * on every row. Observed 2026-09-04 against the customer's own PLM — a project whose BOM lines
 * reference parts absent from the parts library holds its rows as `missing_component`, they appear
 * in the queue as pending, and every action an operator picks fails with a message that reads like
 * "wrong option, try another one". There is no other option: the only way out is fixing the source
 * data. Naming the confirmable type here lets the queue say that instead of inviting a dead end.
 */
export const STOCK_PREPARATION_CONFIRMABLE_CONFLICT_TYPE = 'duplicate_expanded_key'

/** Whether the confirm endpoint can act on this row's conflict type at all. */
export function isConfirmableConflictType(conflictType: string | null | undefined): boolean {
  return conflictType === STOCK_PREPARATION_CONFIRMABLE_CONFLICT_TYPE
}

/**
 * The CARRY-POLICY conflict family — refused by THIS page, but NOT a source-data defect.
 *
 * Mirrors `CARRY_CONFLICT_TYPES` in
 * `plugins/plugin-integration-core/lib/stock-preparation-carry-policy.cjs:97` (whose order and
 * membership are themselves pinned by `stock-preparation-carry-policy.test.cjs:70`). Kept as a
 * separate list from the confirmable type because the two answer different questions: "can this
 * page decide it" (no, for every type but `duplicate_expanded_key`) versus "is there anything in
 * the source system a person could go fix" (no, for exactly these three).
 *
 * WHY THE UI NEEDS THIS. A carry hold means the planner found a previous-version row that this new
 * ADD row may or may not continue from — the decision is about OUR reattachment, not about a cell
 * the customer typed wrong. Its confirmation surface is the K2 carry route (`applyCarryViaConfirm`
 * + the reserved `carry_via_confirm` token — see
 * docs/development/takeover-beiliao-20260821/anonymous-hold-identity-spec-20260829.md:258), which
 * this queue does not drive. So telling an operator to "fix it in the source system and sync
 * again" sends them to look for something that is not there, and the row would still be here after
 * the sync. Naming the family lets the page refuse it WITHOUT inventing a cause.
 */
export const STOCK_PREPARATION_CARRY_CONFLICT_TYPES: readonly string[] = Object.freeze([
  'carry_ambiguous_component_source',
  'carry_reattach_requires_confirm',
  'carry_conflicting_source_content',
])

/** Whether this row is a carry-policy hold (refused here, and NOT fixable in the source system). */
export function isCarryConflictType(conflictType: string | null | undefined): boolean {
  return typeof conflictType === 'string' && STOCK_PREPARATION_CARRY_CONFLICT_TYPES.includes(conflictType)
}

/** One values-free queue row. Value/notes are PRESENCE booleans; contents never cross here. */
export interface StockPreparationDecisionRow {
  decisionId: string | null
  conflictType: string | null
  status: string | null
  resolutionAction: string | null
  inputFingerprint: string | null
  sourceRevisionPresent: boolean
  confirmedByPresent: boolean
  confirmedAtPresent: boolean
  notesPresent: boolean
  resolvedValuePresent: boolean
  resolvedAuxValuePresent: boolean
}

export interface StockPreparationDecisionQueue {
  rowCount: number
  byStatus: Record<string, number>
  byResolutionAction: Record<string, number>
  /** Human-PARKED rows (confirmed x manual_hold) — decided and standing held, not still open. */
  parkedCount: number
  rows: StockPreparationDecisionRow[]
}

export interface StockPreparationDecisionReadiness {
  ready?: boolean
  [key: string]: unknown
}

/** The ONE content-bearing shape in this module. Never log it, never aggregate it. */
export interface StockPreparationDecisionValueEntry {
  decisionId: string
  conflictType: string | null
  status: string | null
  resolutionAction: string | null
  inputFingerprint: string | null
  valueEntry: {
    resolvedValue: string | null
    resolvedAuxValue: string | null
    notes: string | null
  }
}

export interface StockPreparationConfirmResult {
  ok?: boolean
  status?: string
  resolutionAction?: string
  [key: string]: unknown
}

/**
 * 按项目导出物料 Excel — the SECOND content-bearing surface in this module (the queue/list/readiness
 * calls above stay values-free). `activeRowCount` is a COUNT, not content — it lets the caller tell a
 * populated download apart from a headers-only one without opening the file, matching the server's
 * `X-Stock-Prep-Export-Row-Count` response header.
 */
export interface StockPreparationExportResult {
  blob: Blob
  filename: string
  /** Null when the header cannot be read: not known, which is not the same as no row. */
  activeRowCount: number | null
}

/**
 * 一线看得见自己工厂的项目 — THE THIRD content-bearing shape in this module.
 *
 * One row of the operator's OWN-TENANT project directory. `projectNo` and `projectName` are customer
 * business values and cross only this route and the value-entry/export reads; every other call in
 * this module stays values-free. The server refuses this read to any principal without a tenant of
 * its own, so a values-free platform/admin surface can never receive this shape.
 */
export interface StockPreparationOperatorProject {
  /**
   * The archive row's own handle — null for a PULL-TARGET-ONLY row (设计稿 N1: a project a floor
   * operator pulled themselves, with no MVP archive row to take an id from). A `null` here is a real,
   * expected shape — never treat it as "this row is broken"; key off `projectNo` instead.
   */
  projectId: string | null
  /** 番号 — the number an operator would otherwise have to memorise. Null if the row carries none. */
  projectNo: string | null
  /** …and the name that makes memorising it unnecessary. */
  projectName: string | null
  projectStatus: string
  lastSyncRunId: string | null
  snapshotBatchCount: number
  openExceptionCount: number
  heldLineCount: number
  readyLineCount: number
  /** Pending ledger rows plus open refresh holds when the directory includes the refresh ledger. */
  pendingDecisionCount: number
  /**
   * U2 / 设计稿 N1 — PRESENT ONLY when the caller opted into `includePullTargets=1`. Which store(s)
   * answered for this row: the MVP archive (`mvp`), the bound pull-target sheet a floor operator's own
   * run writes (`pull_target`), or both. Absent (not an empty array) on every other read, including an
   * older backend that predates the flag — never coerce a missing value to a guess.
   */
  sources?: Array<'mvp' | 'pull_target'>
  /** U2 / N1 — present only under `includePullTargets=1`. See `lastChangedFromPlmBounded` for the
   *  three-state reading: a value, `null` + bounded:false ("never changed"), or `null` + bounded:true
   *  ("unknown" — the scan could not prove it either way). */
  lastChangedFromPlmAt?: string | null
  lastChangedFromPlmBounded?: boolean
  /** U2 / N6 — present only under `includePullTargets=1`. The last time this project's materials left
   *  the system via 导出物料清单, from the values-free audit trail; see the directory's own
   *  `lastExportAtMayBeIncomplete` for whether a `null` here means "never" or "unknown". */
  lastExportAt?: string | null
  /**
   * S3 (ADR adr-stock-prep-project-sheets-20261008 §5 「首页与项目查询」, register R-37) — PRESENT ONLY
   * when the server enumerated its project-sheet REGISTRY for this read (switch on, union opt-in).
   * `archived`: true / false for a registered project, `null` for a row the registry does not know (a
   * 「平台登记」-only project). The two counts are the registry's own bounded numbers — `null` until
   * the overview refresh first stamped them, which a reader must not turn into 0.
   */
  archived?: boolean | null
  pulledRowCount?: number | null
  missingComponentsCount?: number | null
  /** The registry's last pull (closed outcome and error-code shape); `null` for a project with batch refresh. */
  lastPullOutcome?: string | null
  lastPullCode?: string | null
  /**
   * Pre-pilot fix batch 8(c) (register R-91) — PRESENT ONLY on a registry row of a server whose refresh governance is
   * wired. `refreshBlocked` is the CLOSED token of the project's unfinished / unreadable refresh state (the server's
   * `refreshBlockedToken`: pending_confirmation, confirmed_pending_execution, executing, failed_pending_recovery,
   * executed_pending_settlement, change_pending_review, unreadable, unsettled, unknown), or `null` when the formal
   * export would not refuse on the state (not governed, or complete and settled). `openRefreshHoldCount` /
   * `pendingReviewCount`: the open holds and the written plans awaiting review (`null` = could not be read).
   * Absent = the server did not say (an older backend, or governance unwired) — never read as "not blocked".
   */
  refreshBlocked?: string | null
  openRefreshHoldCount?: number | null
  pendingReviewCount?: number | null
}

/**
 * The directory response. The two `*Ready` booleans are what make an honest empty state possible:
 * without them "nothing has been synced into this deployment yet", "the confirmation ledger has not
 * been created yet" and "your project is fine and has nothing pending" are the same blank screen.
 */
export interface StockPreparationOperatorDirectory {
  /** Only when the shared stock table's last write could not be verified. */
  pullProgressUnread?: boolean
  /** Requested recent projects with a committed deletion and no current local project root. */
  deletedRecentProjectNos?: string[]
  /** Echo of the tenant the server actually scoped to — a handle, never a business value. */
  tenantId: string
  /** False when the project table itself is not provisioned: nothing has ever been synced here. */
  directoryReady: boolean
  /** False when the confirmation-decision ledger is not provisioned: pending counts are all zero. */
  ledgerReady: boolean
  projectCount: number
  pendingProjectCount: number
  projects: StockPreparationOperatorProject[]
  // ---------------------------------------------------------------------------
  // U2 / 设计稿 N1 — every key below is PRESENT ONLY when the caller sent `includePullTargets=1`.
  // Absent, not `false`: a caller that did not opt in gets the pre-N1 response byte for byte (S-02a),
  // and an older backend that predates the flag never sends these either. A reader MUST distinguish
  // "absent" (unknown / not asked) from `false` (asked, and the answer is no) — coercing the two
  // together is exactly the silent-degrade bug this contract exists to prevent.
  // ---------------------------------------------------------------------------
  /** Was the operator's own pull-target store readable at all for this scan. */
  pullTargetReady?: boolean
  /** True when the union may be missing project numbers — the scan hit its page bound, broke
   *  mid-flight, or the merge hit the row cap. See `pullTargetScanCapped` for which of those it was. */
  directoryMayBeIncomplete?: boolean
  /** True ONLY when the scan reached its standing page bound with a full page still coming back — the
   *  declared 「表太大」 cap, as opposed to a broken read (which sets `directoryMayBeIncomplete` alone). */
  pullTargetScanCapped?: boolean
  /** True when the `lastExportAt` window could not be read, or came back full (so a `null` on a row
   *  may mean "never exported" or "outside the window we could see" — not "never", unconditionally). */
  lastExportAtMayBeIncomplete?: boolean
  /**
   * 「打开备料多维表」 — THE DEEP-LINK HANDLE FOR THE SHEET THE OPERATOR FILLS, or `null` when the
   * server could not prove one exists for THIS tenant. Present only under `includePullTargets=1`,
   * like every key above it, and absent (never `null`) on an older backend — `null` means 「这台系统
   * 上没有能证明属于您的备料主表」, which is a different sentence from 「没人问过」.
   *
   * IT IS THE SAME OBJECT 项目备料页 RETURNS, from the same server-side tenant gate. It is NOT a
   * permission decision: multitable enforces access when the operator lands there.
   */
  fillTarget?: StockPreparationFillTarget | null
}

const EXPORT_ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,80}$/

/** Same filename-parsing idiom as the generic Multitable export client (multitable/api/client.ts). */
function parseExportFilename(header: string | null): string {
  if (header) {
    const star = header.match(/filename\*=(?:UTF-8'')?([^;]+)/i)
    if (star?.[1]) {
      try {
        return decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, ''))
      } catch {
        // fall through to the plain form
      }
    }
    const plain = header.match(/filename="?([^";]+)"?/i)
    if (plain?.[1]) return plain[1].trim()
  }
  return 'stock-preparation-export.xlsx'
}

/** null when the page cannot read the count (another origin, a proxy): an unknown count is not an empty workbook. */
function parseExportRowCount(header: string | null): number | null {
  const parsed = header ? Number.parseInt(header, 10) : NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

/**
 * THE project-scoped materials export the warehouse/purchasing button downloads — an authenticated
 * binary GET (apiFetch attaches Authorization/x-tenant-id the same as every other call in this
 * module; a plain `<a href>`/`<a download>` to the API URL would carry none of that), so the caller
 * gets back a Blob + filename to trigger the download from, not a URL to link to.
 * GET /api/integration/stock-preparation/prep-lines/export
 */
export async function exportStockPreparationPrepLines(
  scope: IntegrationScope & { projectNo: string; layout?: 'reconciliation' },
  assertSession?: () => void,
): Promise<StockPreparationExportResult> {
  const query = buildQuerySuffix({
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    projectNo: scope.projectNo,
    layout: scope.layout,
  })
  const path = `/api/integration/stock-preparation/prep-lines/export${query}`
  const response = await (assertSession ? apiFetch(path, { assertSession }) : apiFetch(path))
  if (!response.ok) {
    let payload: IntegrationApiEnvelope<unknown> | null = null
    try {
      payload = await response.json() as IntegrationApiEnvelope<unknown>
    } catch {
      payload = null
    }
    const code = typeof payload?.error?.code === 'string' && EXPORT_ERROR_CODE_PATTERN.test(payload.error.code)
      ? payload.error.code
      // THE BODY IS NOT ALWAYS OURS. The route answers a standard envelope
      // (`{ok:false,error:{code}}`), so the branch above is the normal path — but a 404 that never
      // reached the route (a reverse proxy's own HTML 404, a stripped body, a non-JSON gateway page)
      // arrives here with nothing to read, and the generic fallback then tells a person
      // 「稍后再点一次」 about a state that retrying will never change. The 2026-09-10 field report (a)
      // has exactly that shape: the screen showed this client-side generic even though the server had
      // answered 404 PREP_LINE_EXPORT_PROJECT_NOT_FOUND, which means the body the browser read did
      // not carry the code. So a status-404 miss gets its own code, whose words cover BOTH readings
      // (nothing has been written yet / the request never reached the export route) without asserting
      // either as fact. Every other status keeps the pre-existing generic, byte for byte, and a 404
      // that DOES carry a code still forwards that code untouched.
      : response.status === 404
        ? 'STOCK_PREPARATION_EXPORT_NOT_FOUND'
        : 'STOCK_PREPARATION_EXPORT_REQUEST_FAILED'
    // PR-7 (PR-5 pg review N1): the export gate's `details.reason` (`lease_in_flight` / `state` / `not_settled`, …)
    // and `details.status` ride along CLAMPED to lower_snake tokens, so the copy can tell the three apart.
    const details = payload?.error && typeof payload.error === 'object'
      ? (payload.error as { details?: unknown }).details
      : undefined
    const detailRecord = details && typeof details === 'object' && !Array.isArray(details)
      ? details as { reason?: unknown; status?: unknown }
      : {}
    throw new StockPreparationConfirmApiError(response.status, code, null, { reason: detailRecord.reason, status: detailRecord.status })
  }
  const blob = await response.blob()
  return {
    blob,
    filename: scope.layout && !response.headers.get('Content-Disposition')
      ? 'bom-reconciliation.xlsx'
      : parseExportFilename(response.headers.get('Content-Disposition')),
    activeRowCount: parseExportRowCount(response.headers.get('X-Stock-Prep-Export-Row-Count')),
  }
}

/**
 * 一线看得见自己工厂的项目 — THE OPERATOR'S OWN-TENANT PROJECT DIRECTORY / WORKLIST.
 *
 * The whole directory comes back, not only the projects with pending work, because the front end has
 * to be able to tell "that number is not in this system" from "that project is real and has nothing
 * pending" — and only the full list can distinguish them. Filtering to pending-only is a view over
 * this response, never a narrowing of the request.
 *
 * `tenantId` is sent for shape-compatibility with every other call here and is NOT a selector: the
 * server derives the scope from the authenticated principal and refuses any value that is not the
 * caller's own tenant.
 *
 * `options.includePullTargets` is U2's opt-in query flag — strict `=== '1'` server-side, so anything
 * else (including omission) is the SAME pre-N1 response byte for byte: it runs the bound-sheet union
 * scan (设计稿 N1: `sources`/`lastChangedFromPlm*`/`lastExportAt` per row, plus the four top-level
 * honesty flags). It is not sent unless asked for — a caller that omits `options` gets exactly today's
 * request.
 * GET /api/integration/stock-preparation/operator/projects
 */
export async function readStockPreparationOperatorDirectory(
  scope: IntegrationScope,
  options?: { includePullTargets?: boolean; recentProjectNos?: string[] },
): Promise<StockPreparationOperatorDirectory> {
  const query = buildQuerySuffix({
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    ...(options?.recentProjectNos?.length ? { recentProjectNos: options.recentProjectNos.join(',') } : {}),
    ...(options?.includePullTargets ? { includePullTargets: '1' } : {}),
  })
  const response = await apiFetch(`/api/integration/stock-preparation/operator/projects${query}`, {
    assertSession: captureStockPrepSession().assertSession,
  })
  return parseStockPreparationConfirmResponse<StockPreparationOperatorDirectory>(response)
}

/**
 * Provisioning state of the ledger target. Values-free.
 * GET /api/integration/stock-preparation/confirmation-decisions/readiness
 */
export async function readStockPreparationDecisionReadiness(
  scope: IntegrationScope,
): Promise<StockPreparationDecisionReadiness> {
  const query = buildQuerySuffix({ tenantId: scope.tenantId, workspaceId: scope.workspaceId })
  const response = await apiFetch(`/api/integration/stock-preparation/confirmation-decisions/readiness${query}`)
  return parseStockPreparationConfirmResponse<StockPreparationDecisionReadiness>(response)
}

/**
 * THE authoritative values-free confirmation queue for a project number.
 * GET /api/integration/stock-preparation/confirmation-decisions
 */
export async function listStockPreparationDecisions(
  scope: IntegrationScope & { projectNo: string; status?: StockPreparationDecisionStatus | null },
): Promise<StockPreparationDecisionQueue> {
  const query = buildQuerySuffix({
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    projectNo: scope.projectNo,
    status: scope.status,
  })
  const response = await apiFetch(`/api/integration/stock-preparation/confirmation-decisions${query}`, {
    assertSession: captureStockPrepSession().assertSession,
  })
  return parseStockPreparationConfirmResponse<StockPreparationDecisionQueue>(response)
}

/**
 * The author's own value readback for ONE decision — the single surface where entered contents
 * cross. Gated on stock-prep:operate server-side, and its control is gated on the same code here.
 * GET /api/integration/stock-preparation/confirmation-decisions/value-entry
 */
export async function readStockPreparationValueEntry(
  scope: IntegrationScope & { decisionId: string },
): Promise<StockPreparationDecisionValueEntry> {
  const query = buildQuerySuffix({
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    decisionId: scope.decisionId,
  })
  const response = await apiFetch(`/api/integration/stock-preparation/confirmation-decisions/value-entry${query}`)
  return parseStockPreparationConfirmResponse<StockPreparationDecisionValueEntry>(response)
}

// ---------------------------------------------------------------------------
// 通知下一步 — the light multi-person handoff
//
// Several people each fill their own fields on a project's prep rows, in order. Whoever is done
// presses 通知下一步; the turn moves on and the group chat is told who is up next. The last step
// additionally tells 仓库/采购.
//
// THIS IS A VISIBLE TURN SIGNAL, NOT A PERMISSION MECHANISM. Nothing here decides who may write
// which column — per-column write scoping exists since #5447 and is a SEPARATE mechanism
// (`field_permissions` rows written at pack install, keyed by role and column) that never consults
// the turn, so the cursor moving grants and revokes nothing. What the server does enforce on the
// advance is that the caller is the CURRENT handler (403
// STOCK_PREPARATION_HANDOFF_NOT_CURRENT_HANDLER) and that nobody advanced the same step first (409
// STOCK_PREPARATION_HANDOFF_STEP_MISMATCH) — i.e. it protects the signal's integrity, not the data.
//
// VALUES-FREE, both directions. Step keys, 0-based indices, booleans and a handler COUNT cross here;
// no material name, no quantity, and no handler NAME — the name a person needs is in the DingTalk
// message, which the server composes.
// ---------------------------------------------------------------------------

/** One step of the chain. `handlerCount` is a COUNT — the names never cross this boundary. */
export interface StockPreparationHandoffStep {
  key: string
  order: number
  handlerCount: number
}

/** Whose turn it is on one project. `configured: false` = this deployment has no chain; feature inert. */
export interface StockPreparationHandoffStatus {
  configured: boolean
  projectNo: string
  expectedTargetId: string | null
  steps: StockPreparationHandoffStep[]
  stepCount: number
  /** 0-based index of the CURRENT step; null when `configured` is false. */
  stepIndex: number | null
  currentStepKey: string | null
  /** The current step is the last one — advancing it notifies 仓库/采购. */
  terminal: boolean
  /** The chain has been advanced past the last step. */
  completed: boolean
  /** SERVER-COMPUTED. The client never derives this from a name it holds. */
  isCurrentHandler: boolean
  /** The highest step whose completion has had a notification dispatched; null = none yet. */
  notifiedStepIndex: number | null
  /**
   * The step key whose group notice has NOT gone out yet and STILL CAN — pressing 通知下一步 again
   * sends it. Non-null only when the caller is that step's configured handler. `null` when there is
   * nothing owed, or when the owed hop is no longer this caller's to resend.
   *
   * Server-computed on purpose: it depends on the monotonic claim column and on the step's roster,
   * neither of which the client holds.
   */
  resendableStepKey: string | null
  /**
   * Earlier unclaimed steps superseded by a later advance. The server combines the current
   * cursor with the losses recorded when a later notice was claimed.
   */
  lostStepKeys: string[]
  /**
   * Does this chain notify at all? Without it the page cannot tell a hop whose notice was LOST from a
   * turn-state-only deployment, whose `notifiedStepIndex` is null forever and correctly so.
   */
  notificationsConfigured: boolean
}

/**
 * Frozen server vocabulary for what happened to the notification itself.
 *
 * `partial` exists because the TERMINAL hop fans out to two groups (仓库 and 采购) and the host keeps
 * going past a failed one. Collapsing that into `sent` told the operator the group had been told when
 * one of the two had not — on the one hop the whole feature exists for, and irreversibly, because the
 * at-most-once claim means clicking again can never re-send it.
 *
 * `no_destination` replaced `not_configured`, which conflated two different facts: "this deployment
 * has no chain" (the advance route's 501, which has its own error copy) and "this CONFIGURED chain
 * sends nothing for this hop" (a legal turn-state-only deployment, or a host that wired no notifier).
 * The second was being shown the first's words — telling an operator whose turn had just moved that
 * an admin still had to set the chain up, on a screen whose button only renders because the chain IS
 * configured.
 */
export type StockPreparationHandoffNotifyOutcome =
  | 'sent'
  | 'partial'
  | 'failed'
  | 'skipped'
  | 'no_destination'

export interface StockPreparationHandoffAdvanceResult {
  projectNo: string
  fromStepKey: string
  /** The NEW current step — null when this advance completed the chain. */
  currentStepKey: string | null
  stepIndex: number | null
  stepCount: number
  /** false = an idempotent replay of the same transition; nothing moved, nothing re-notified. */
  changed: boolean
  /** This advance completed the LAST step. */
  terminal: boolean
  notified: boolean
  notifyOutcome: StockPreparationHandoffNotifyOutcome
  /**
   * This request found the hop already moved and its notification still OWED, and took the claim.
   *
   * It exists because since the claim became a separate compare-and-set, `changed: false` no longer
   * means "nothing needed sending": a replay is exactly how an interrupted hop gets finished. The
   * notice reads `notifyOutcome` to decide what happened and this to decide how to say it.
   */
  resumed: boolean
}

/**
 * WAS THIS PRESS A PLAIN REPLAY — the ONE result for which 「没有重复通知」 is the honest sentence.
 *
 * THE DISCRIMINATOR IS `notifyOutcome` (and `resumed`), NOT `changed`. `changed` says whether the
 * TURN moved; it says nothing about the MESSAGE. A send that was attempted (sent / partial / failed),
 * or a click that took the owed claim (`resumed`), is never "nothing needed sending", whatever
 * `changed` says — and by then the at-most-once claim is spent, so no later click can resend.
 *
 * SHARED BY BOTH SURFACES THAT RENDER 通知下一步. This is the confirmation queue's own predicate,
 * moved here unchanged. 项目备料页 keyed its notice off `changed` instead, and told an operator whose
 * message had just failed either that the deployment has no notification channel (a fresh advance)
 * or that the step "had already been handed on" (an owed resend) — the one moment they needed to be
 * told to go and say it in person.
 */
export function stockPreparationHandoffAdvanceWasReplay(
  result: Pick<StockPreparationHandoffAdvanceResult, 'changed' | 'notifyOutcome' | 'resumed'>,
): boolean {
  const attempted = result.notifyOutcome === 'sent'
    || result.notifyOutcome === 'partial'
    || result.notifyOutcome === 'failed'
  return result.changed === false && !attempted && result.resumed !== true
}

/**
 * Whose turn it is on this project. Values-free, and inert rather than fatal on a deployment with no
 * handoff config — the route answers 200 with `configured: false`.
 * GET /api/integration/stock-preparation/handoff
 */
export async function readStockPreparationHandoff(
  scope: IntegrationScope & { projectNo: string },
): Promise<StockPreparationHandoffStatus | undefined> {
  const query = buildQuerySuffix({
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId,
    projectNo: scope.projectNo,
  })
  return readHandoffPage(`/api/integration/stock-preparation/handoff${query}`,
    parseStockPreparationConfirmResponse<StockPreparationHandoffStatus>)
}

/**
 * WHAT A PRESS OF 通知下一步 NEEDS TO KNOW — structural, so both surfaces that render the button
 * satisfy it: this queue holds the full `StockPreparationHandoffStatus`, 项目备料页 a deliberately
 * narrow cursor (projectBoard.ts `StockPreparationHandoffCursor`). `resendableStepKey` is optional
 * because a backend older than J1 does not send it, and absent reads as "nothing owed".
 */
export interface StockPreparationHandoffPressState {
  configured: boolean
  currentStepKey: string | null
  resendableStepKey?: string | null
}

/** The step whose notice is still owed AND still sendable by this caller. Server-computed; null = none. */
export function stockPreparationHandoffResendableStepKey(
  state: Pick<StockPreparationHandoffPressState, 'configured' | 'resendableStepKey'> | null | undefined,
): string | null {
  if (!state || !state.configured) return null
  const key = state.resendableStepKey
  return typeof key === 'string' && key ? key : null
}

/**
 * THE `fromStepKey` A PRESS SENDS — the one derivation both surfaces use, or `null` for "do not press".
 *
 * FINISH WHAT IS OWED BEFORE MOVING ON. When a hop's notice is still unsent, replaying THAT hop is
 * what sends it; advancing the current one instead would claim the next step and push the monotonic
 * max past the owed hop, losing it for good. So the owed resend step wins when both are possible.
 *
 * It lives next to `advanceStockPreparationHandoff` because the route REFUSES a body without it
 * (400 STOCK_PREPARATION_HANDOFF_REQUEST_INVALID). 项目备料页 once carried its own advance client that
 * sent no `fromStepKey`, and every press it ever made was refused — so the key is derived here, once,
 * and the only client that posts the advance requires it in its type.
 */
export function stockPreparationHandoffFromStepKey(
  state: StockPreparationHandoffPressState | null | undefined,
): string | null {
  const owed = stockPreparationHandoffResendableStepKey(state)
  if (owed) return owed
  const current = state ? state.currentStepKey : null
  return typeof current === 'string' && current ? current : null
}

/**
 * What deciding WHETHER to offer 通知下一步 reads: the press state plus who holds the step and whether
 * the chain is done. Separate from `StockPreparationHandoffPressState`, which only picks the step.
 */
export interface StockPreparationHandoffAvailabilityState extends StockPreparationHandoffPressState {
  isCurrentHandler: boolean
  completed: boolean
}

/**
 * MAY THIS CALLER PRESS 通知下一步 — the one rule both surfaces render the button by.
 *
 * Two ways in, both computed by the SERVER; the page only reads its answer:
 *   * the caller holds the current step and the chain is not finished. That includes the LAST step:
 *     `terminal` means the last step is current, and pressing it is what tells 仓库/采购;
 *   * the caller still owes the group notice for a hop they completed (`resendableStepKey`), whether
 *     or not the turn has moved on since — even past the end of the chain. The server sets that key
 *     only for a configured handler of that hop, and accepts the press as a replay that takes the
 *     unspent claim (stock-preparation-handoff.cjs `planStockPreparationHandoffAdvance`, http-routes.cjs
 *     `stockPreparationHandoffAdvance`).
 *
 * Courtesy, not enforcement: the server re-checks the roster on the POST and refuses in words of its
 * own. This was the confirmation queue's template condition; 项目备料页 disabled the button for anyone
 * not holding the current step, so an owed notice could only be sent from the queue.
 */
export function stockPreparationHandoffMayPress(
  state: StockPreparationHandoffAvailabilityState | null | undefined,
): boolean {
  if (!state || !state.configured) return false
  if (state.isCurrentHandler && !state.completed) return true
  return stockPreparationHandoffResendableStepKey(state) !== null
}

/**
 * Move the turn on one step and let the next person know. The body allowlist is CLOSED server-side —
 * an unexpected key is REFUSED 400, not ignored — so this builds only the permitted keys and
 * omits the scope ones when they are empty rather than sending a null the allowlist has to tolerate.
 * `fromStepKey` is what makes a double-press idempotent instead of a double-advance: the server
 * compares it to the step it actually holds and answers 409 when someone else moved first.
 * POST /api/integration/stock-preparation/handoff/advance
 */
export async function advanceStockPreparationHandoff(
  scope: IntegrationScope & { projectNo: string; fromStepKey: string; expectedTargetId: string | null },
): Promise<StockPreparationHandoffAdvanceResult> {
  if (!scope.expectedTargetId) {
    throw new StockPreparationConfirmApiError(409, 'STOCK_PREPARATION_PROJECT_RELOAD_REQUIRED', 'expectedTargetId')
  }
  const body: Record<string, unknown> = {
    projectNo: scope.projectNo,
    fromStepKey: scope.fromStepKey,
    expectedTargetId: scope.expectedTargetId,
  }
  if (typeof scope.tenantId === 'string' && scope.tenantId.length > 0) body.tenantId = scope.tenantId
  if (typeof scope.workspaceId === 'string' && scope.workspaceId.length > 0) body.workspaceId = scope.workspaceId
  const response = await apiFetch('/api/integration/stock-preparation/handoff/advance', {
    assertSession: captureStockPrepSession().assertSession,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseStockPreparationConfirmResponse<StockPreparationHandoffAdvanceResult>(response)
}

/**
 * Confirm one decision. The body allowlist is the server's
 * VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_CONFIRM_BODY_KEYS verbatim — no tenantId/projectId
 * (auth-derived server-side, and a steering vector on a write) and no confirmedBy/confirmedAt (the
 * server stamps the real principal, which is what keeps a customer operator's confirmations
 * attributable).
 * POST /api/integration/stock-preparation/confirmation-decisions/confirm
 */
export async function confirmStockPreparationDecision(input: {
  decisionId: string
  inputFingerprint: string
  resolutionAction: StockPreparationResolutionAction
  resolvedValue?: string
  resolvedAuxValue?: string
  notes?: string
}): Promise<StockPreparationConfirmResult> {
  const body: Record<string, unknown> = {
    decisionId: input.decisionId,
    inputFingerprint: input.inputFingerprint,
    resolutionAction: input.resolutionAction,
  }
  if (typeof input.resolvedValue === 'string' && input.resolvedValue.length > 0) body.resolvedValue = input.resolvedValue
  if (typeof input.resolvedAuxValue === 'string' && input.resolvedAuxValue.length > 0) body.resolvedAuxValue = input.resolvedAuxValue
  if (typeof input.notes === 'string' && input.notes.length > 0) body.notes = input.notes
  const response = await apiFetch('/api/integration/stock-preparation/confirmation-decisions/confirm', {
    assertSession: captureStockPrepSession().assertSession,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseStockPreparationConfirmResponse<StockPreparationConfirmResult>(response)
}

// 项目接入 — 「点一下项目号,这个项目的 BOM 就落到多维表里」.
//
// THE OWNER'S SPEC, VERBATIM:
//   「PLM系统接通后,在页面哪里可点击项目号,然后该项目号里的bom就自动导入到我们的多维表中」
//
// WHAT THIS MODULE IS. The four calls that sentence turns into, in order, with the outcome of each
// one reported separately. It is a UI over EXISTING routes and adds NO NEW WRITE AUTHORITY: every
// call below is a route that already exists with the gate it already had —
//
//   POST …/table-actions/:actionId/dry-run                          requireAccess(req, 'read')
//   POST …/table-actions/:actionId/confirmation-decisions/reconcile requireAccess(req, 'admin')
//   POST …/table-actions/:actionId/apply                            requireAccess(req, 'write')
//   POST …/table-actions/:actionId/mvp-persist                      requireAccess(req, 'admin') + flag
//
// (dry-run, apply and reconcile are each ALSO reachable via the stock-prep operator tier, for the
// pull-bom action id only, through `requireTableActionAccess` — reconcile joined in round-2 C13,
// #5460. mvp-persist alone stayed admin-only. See workbenchAccess.canRunStockPrepProjectSync.)
//
// — and this file neither widens one nor invents a fifth. The server gates are the enforcement; the
// panel's own visibility rule (workbenchAccess.canRunStockPrepProjectSync) exists so nobody is shown
// a button that would 403, which is R-11's rule, not a second gate.
//
// THE FOUR STEPS, and why they are four rather than one button and a spinner:
//
//   1. 试算 (dry-run)      — what WOULD change. Nothing is written.
//   2. 确认 (reconcile)    — the rows the system is not sure about, put in front of a person.
//   3. 写入 (apply)        — the BOM lands in the multitable sheet.
//   4. 批次存档 (mvp-persist) — this sync's snapshot batch, so 差异 can compare it with the last one.
//
// A HELD PLAN IS WORK, NOT A FAULT. When the dry run comes back `manual_confirm_required` this module
// does NOT apply. It could — the server mints a token even in that state and `acceptManualConfirmHold`
// would push the plan through with the held rows unwritten — and it deliberately does not, because
// "the import half-succeeded and nobody said so" is precisely the failure the confirmation queue
// exists to prevent. Instead it reconciles (which is what puts those rows in the 数据冲突确认 tab) and
// reports the write step as SKIP with the pending count, in the install page's SKIP-aware register:
// a skipped step is human work still outstanding, rendered as prominently as a successful one.
//
// PARTS RENAMED IN PLM ARE ASKED ABOUT IN THE PULL ITSELF. A row whose part kept its place but got another name,
// code, material or version is held like the others, and the 数据冲突确认 tab does not take it. When such rows are
// ALL the plan holds, the run asks the person before the write, with the numbers (`identityChangesOf`), and only
// their yes sends `acceptIdentityUpdates`. The rule above stands: a held plan is still never applied silently. The same
// question covers a specification that left with the PLM name, and the rows of a part with several lines that nobody can
// pair with today's lines.
//
// STEP 4 IS NEVER ALLOWED TO SINK THE IMPORT. `mvp-persist` is flag-gated
// (MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED) and is a SEPARATE consumer of the source.
// On a deployment with the flag off it answers 403 with its own code, which is a correct state and
// reports as SKIP. When it genuinely fails, the step reports FAIL — visibly, with its status — but
// `report.imported` and the verdict are computed from step 3 alone, because the BOM is already in the
// sheet by then and telling the operator otherwise would be a lie that costs them a re-run.
// Being a separate consumer, it re-resolves the source on its own — WITHOUT the workspace hint steps 1
// and 3 carry — so step 3's `sourceScopeDigest` rides along and the server refuses (409
// STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT) rather than keep another source's rows as this batch.
// It also re-READS that source, after the write: step 3's `sourceContentDigest` rides along too, and the
// server refuses (409 STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH) when the source changed since step 3
// or the sheet does not hold everything step 3 read (#6475 round 2). And a PARTIAL write is never
// archived at all: step 4 is not attempted, because the batch would hold rows the sheet does not.
//
// VALUES-FREE. A step result carries a REASON CODE from the closed vocabulary below plus a detail map
// of counts, HTTP statuses and clamped server tokens. No server message and no cell content is ever
// lifted into a result. The one business string on this whole surface is the project number the
// OPERATOR TYPED, which the panel echoes back to them and which never comes from a response.
import { apiFetch } from '../../../utils/api'
import { buildQueryString, type IntegrationApiEnvelope, type IntegrationScope } from '../workbench'
import { createMaterialRulesApi } from './materialChangeRules'
import { latestRestoredQuantityReviews, restoredQuantityReviewContextOf, type RestoredQuantityReview } from './refreshChangePlan'
import { createStockPrepRefreshQueueApi, readLatestStockPrepQuantityReview } from './refreshQueue'
import {
  parseStockPrepPullBatchOutcome,
  parseStockPrepPullBatchPreview,
  STOCK_PREP_PULL_BATCH_ERROR_PREFIX,
  type StockPrepPullBatchOutcome,
  type StockPrepPullBatchPreview,
} from './pullBatch'

/** The frozen table action this entry drives. Server-side default too; sent explicitly for clarity. */
export const STOCK_PREPARATION_PULL_BOM_ACTION_ID = 'plm.stock-preparation.pull-bom.v1'

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

export type StockPreparationProjectSyncStepId = 'dry-run' | 'confirm-queue' | 'apply' | 'archive'

/** OK / SKIP / FAIL — the install page's three, plus `pending` for a step not reached yet. */
export type StockPreparationProjectSyncStepStatus = 'pending' | 'ok' | 'skip' | 'fail'

/** The closed reason vocabulary. The panel maps these to prose; nothing else reaches the DOM. */
export type StockPreparationProjectSyncReason =
  | 'SPLIT_BATCH_REVIEW_REQUIRED'
  | 'READ_PAGE_INCOMPLETE'
  // 1. 试算
  | 'PLAN_READY'
  | 'PLAN_HELD_FOR_CONFIRMATION'
  // Held, and every held row is a part renamed in PLM: asked before the write (see the module header).
  | 'PLAN_IDENTITY_CHANGES'
  | 'PLAN_PROJECT_NOT_FOUND'
  | 'PLAN_LARGE_BOM_BOUNDED'
  | 'PLAN_NOT_APPLYABLE'
  // 客户反馈 2026-09-24 #2 — a dry-run failure used to collapse into ONE reason regardless of what the
  // server actually said, so 「数据来源的连接坏了」、「这张表被别的项目占了」 and 「服务暂时连不上」 all
  // rendered the SAME sentence, 「没能连上取数,稍后再试一次」 — which is actionable for exactly the last
  // of those three and a dead end (or a lie) for the other two. `classifyPlanReadFailureReason` below
  // sorts a failed dry run into the outcome a person can actually act on differently; `PLAN_READ_FAILED`
  // itself is KEPT, unchanged, as the transient bucket (`SOURCE_UNAVAILABLE`, a network failure, any
  // 5xx) the original sentence was written for.
  | 'PLAN_READ_FAILED_CONNECTION'
  | 'PLAN_READ_FAILED_FOREIGN_PROJECT'
  | 'PLAN_READ_UNAUTHENTICATED'
  | 'PLAN_READ_NOT_PERMITTED'
  | 'PLAN_READ_FAILED'
  | 'PLAN_READ_FAILED_UNKNOWN'
  | 'PLAN_MALFORMED_RESPONSE'
  // 一个项目一张备料表 (S2, R-36) — the project-sheet refusals a dry run can meet once the server's
  // MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED switch is on. Each has a different next step, so
  // none of them may fall through to 「稍后再试」: retrying fixes none of them.
  | 'PLAN_PROJECT_SHEET_ABSENT'
  | 'PLAN_PROJECT_SHEET_ARCHIVED'
  | 'PLAN_TARGET_NOT_OURS'
  | 'PLAN_TARGET_SCHEMA_INCOMPLETE'
  // R67 ④ — the background dry-run lane's own two outcomes. Each has a next step 「稍后再试」 alone
  // would get wrong: someone else's trial of this project is still reading PLM (wait, do not start a
  // second one), or the server restarted under a running trial (just press again).
  | 'PLAN_DRY_RUN_BUSY'
  | 'PLAN_DRY_RUN_INTERRUPTED'
  // Batch-refresh phase 0 step 1 — the project write lock. WRITE_LOCKED: another run is writing this
  // project right now (retry later); LOCK_UNAVAILABLE: the server's write-lock store cannot be reached
  // (a platform-admin matter — retrying alone does not fix it).
  | 'PLAN_PROJECT_WRITE_LOCKED'
  | 'PLAN_WRITE_LOCK_UNAVAILABLE'
  // Review round 1: lost a race for the lock with no writer holding it ("system busy", never "someone
  // else is writing").
  | 'PLAN_WRITE_LOCK_BUSY'
  // 备料分批拉取第一期 step 3 PR B (plan §5.1 / §9.4 L03): a PILOT project's BOM exceeded a small-lane cap.
  // The server refused the pull (409) instead of handing it to the large lane — a FAILURE, never a skip: the
  // large lane is refused for pilot projects, so the panel must not auto-start it, and the owner decides.
  // Its sibling: the server could not READ the pilot marker (503) — also a failure, fail closed.
  | 'PLAN_PILOT_OVER_SMALL_LANE_LIMIT'
  | 'PLAN_PILOT_STATE_UNREADABLE'
  // 备料分批拉取第一期 step 4 PR-7 (design §13, §23.8 F-19). SUSPENDED: a governed project's preview found holds only
  // a 拉取人员 decides (on 「物料变更确认」) — the plan WAS produced, so the step is OK with the counts, and the write
  // SKIPs. RECOVERY_PENDING: an earlier write did not finish ("awaiting recovery" — never the source-data sentence of
  // PLAN_NOT_APPLYABLE). STATE_MOVED: 409, a write finished / a relationship was decided during this preview
  // ("preview again", the reason shown — never 「没能连上取数」). REFRESH_STORE_UNAVAILABLE: the batch-refresh store
  // answered 503/501 (not the transient source sentence). REFRESH_SCOPE_CHANGED: the records sit on another sheet /
  // tenant / source binding (409, nothing read).
  | 'PLAN_SUSPENDED'
  | 'PLAN_RECOVERY_PENDING'
  | 'PLAN_STATE_MOVED'
  | 'PLAN_PROTECTED_SPEC_CHANGE'
  | 'PLAN_PROTECTED_SPEC_UNVERIFIED'
  | 'PLAN_REFRESH_STORE_UNAVAILABLE'
  | 'PLAN_REFRESH_SCOPE_CHANGED'
  // 备料分批拉取第一期 step 5 PR-9 (R-77 ⑦, mirroring R-62 ⑦'s `suspended`): a governed project with a WRITTEN content
  // change awaiting its review (变更复核 on 「物料变更确认」). The plan was produced — the step is OK with the count of
  // pending reviews — and the write SKIPs (the server mints no token). Human work, not a fault; never PLAN_NOT_APPLYABLE.
  | 'PLAN_REVIEW_PENDING'
  // 2. 确认
  | 'NOTHING_TO_CONFIRM'
  | 'CONFIRMATIONS_QUEUED'
  // The ledger was refreshed and nothing in it waits for an answer: the write step says why the rows still hold.
  | 'CONFIRMATIONS_NONE_WAITING'
  | 'CONFIRMATIONS_ASKED_AT_WRITE'
  | 'RECONCILE_UNAVAILABLE'
  // 一线自己拉数据: round-2 (decision C13) additionally admitted the operator tier on reconcile, so
  // an ordinary stock-prep operator now reaches steps 1, 2 and 3 and is refused only step 4
  // (mvp-persist/archive). This reason is for whoever still lands on a 401/403 here — a caller
  // holding neither the legacy admin tier nor the stock-prep operator tier, or an operator refused
  // by the tenant-scope door — for whom that refusal is a CORRECT deployment state, not a fault, so
  // it gets its own reason rather than borrowing RECONCILE_UNAVAILABLE's "try again later" — there
  // is no later in which the SAME caller's 403 becomes a 200, and telling them to retry would be a
  // lie.
  | 'RECONCILE_NOT_PERMITTED'
  // PR-7 (R-62 ⑦): a SUSPENDED pull skips the ledger reconcile — the holds are decided first, and a confirm re-keys
  // the legacy ledger (design §6.2), so asking the floor now would be asked again.
  | 'RECONCILE_DEFERRED_SUSPENDED'
  // PR-9 (R-77 ⑦): a review-pending pull skips the ledger reconcile too — nothing is written until the review is done.
  | 'RECONCILE_DEFERRED_REVIEW_PENDING'
  // 3. 写入
  | 'IMPORTED'
  | 'ALREADY_UP_TO_DATE'
  | 'WRITE_SUCCEEDED_COUNTS_UNAVAILABLE'
  | 'WRITE_HELD_FOR_CONFIRMATION'
  // Held with nothing left to answer on 「数据冲突确认」. ALREADY_DECIDED: every row there was answered, and an answer
  // still holds the project back. NO_PAGE: at least one held row is of a kind that no page can decide.
  | 'WRITE_HELD_ALREADY_DECIDED'
  | 'WRITE_HELD_NO_PAGE'
  | 'WRITE_NO_PLAN'
  | 'WRITE_PARTIAL'
  | 'WRITE_ROWS_UNCONFIRMED'
  | 'WRITE_FAILED'
  // Batch-refresh phase 0 step 1 — the write was refused or stopped by the project write lock. Each has
  // its own next step, and none of them may read 「数据没有变化,再点一次」 when that is not what happened:
  // LOCKED (a write is running, possibly an earlier copy of this one: check the sheet),
  // SUPERSEDED (a newer preview exists: preview again),
  // INTERRUPTED (this run lost its write turn part-way: some rows may have landed; preview again),
  // LOCK_UNAVAILABLE (the write-lock store is down: ask the platform admin).
  | 'WRITE_PROJECT_LOCKED'
  | 'WRITE_PLAN_SUPERSEDED'
  | 'WRITE_INTERRUPTED'
  | 'WRITE_LOCK_UNAVAILABLE'
  // Review round 1: the write-lock refusals split by what actually happened. BUSY: lost a race for the
  // lock, no writer (an earlier copy of this write may still have run). TAKEN_OVER: the run lost its turn
  // before writing anything. LOCK_FAILED_MIDWAY: the lock store failed after some rows landed (they may be
  // on the sheet; never "nothing changed").
  | 'WRITE_LOCK_BUSY'
  | 'WRITE_TAKEN_OVER'
  | 'WRITE_LOCK_FAILED_MIDWAY'
  // Review round 2: the stop did not say whether a host write was attempted — neither "nothing was
  // written" nor "rows landed" can be claimed (F1). And: the token was minted unbound (a preview by a
  // caller without write rights, or one from before the lock existed) — not "a newer preview exists" (F6).
  | 'WRITE_STOPPED_UNCONFIRMED'
  // No answer to the write (the connection dropped, or a gateway gave up first), or only the refusal of a second copy the
  // browser sent: the server may well have finished it.
  | 'WRITE_ANSWER_LOST'
  | 'WRITE_TOKEN_UNBOUND'
  // S2 (R-36, Q4): the puller looked at the preview of a freshly created sheet and chose not to write.
  // Nothing was written; the new sheet stays (empty, 「还没拉过」) — there is no 「撤销新建」.
  | 'WRITE_NOT_CONFIRMED'
  // KEPT DUPLICATES (「几条都留着」): the server refuses such a plan unless the request says a person accepted it
  // (`confirm.acceptDuplicateResolution`), so the run either shows the operator how many groups and rows that is and
  // writes on their yes, or stops without sending a write. DECLINED: they read it and said no (a SKIP). NOT_SHOWN:
  // nobody was shown it (no confirm hook, or a yes that does not name the shown numbers). UNREADABLE: the plan's
  // numbers are missing or contradict each other. REVIEW_REQUIRED: the server refused the write with
  // 409 TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED (before any host write).
  | 'WRITE_KEPT_DUPLICATES_DECLINED'
  | 'WRITE_KEPT_DUPLICATES_NOT_SHOWN'
  | 'WRITE_KEPT_DUPLICATES_UNREADABLE'
  | 'WRITE_KEPT_DUPLICATES_REVIEW_REQUIRED'
  // Parts renamed in PLM, as above: DECLINED (they read it and said no, a SKIP) and NOT_SHOWN.
  | 'WRITE_IDENTITY_CHANGES_DECLINED'
  | 'WRITE_IDENTITY_CHANGES_NOT_SHOWN'
  // PR-7 — the apply's batch-refresh refusals (plugin stock-preparation-refresh-lanes.cjs), each with its own next
  // step: PULL_SUSPENDED (a SKIP — holds to decide, nothing written by construction), BINDING_STALE / STATE_MOVED
  // (preview again), RECOVERY_PENDING (awaiting recovery), REFRESH_STORE_UNAVAILABLE (503/501; "may have landed"
  // only on details.partial === true), REFRESH_SCOPE_CHANGED (the records sit elsewhere).
  | 'WRITE_PULL_SUSPENDED'
  | 'WRITE_BINDING_STALE'
  | 'WRITE_RECOVERY_PENDING'
  | 'WRITE_STATE_MOVED'
  | 'WRITE_REFRESH_STORE_UNAVAILABLE'
  | 'WRITE_REFRESH_SCOPE_CHANGED'
  // PR-9 (R-77 ⑦): a SKIP — the preview answered `review_pending`, or the apply was refused 409
  // STOCK_PREP_REFRESH_REVIEW_PENDING before any write (`partial: false` by construction). Never applied.
  | 'WRITE_REVIEW_PENDING'
  // Batch-refresh step 5 PR-8 review fix B1 — 409 STOCK_PREP_CHANGE_PLAN_STALE at the apply, read by the TRI-STATE
  // `details.partial` exactly as WL-6 reads LEASE_LOST: ROW_CHANGED_MIDWAY (`true`: the version fence stopped the run
  // after a host write was attempted — rows may have landed; register R-63 ①, live for EVERY project), ROW_CHANGED
  // (`false` / unreported: neutral — neither "nothing written" nor "rows landed"), CHANGE_PLAN_STALE (the reason
  // tokens only a run bound to a confirmed change plan produces — the one reading that may name the 变更计划).
  | 'WRITE_ROW_CHANGED_MIDWAY'
  | 'WRITE_ROW_CHANGED'
  | 'WRITE_CHANGE_PLAN_STALE'
  | 'WRITE_REDUCTION_REVIEW_REQUIRED'
  | 'WRITE_PROTECTED_SPEC_CHANGE'
  // 4. 批次存档
  | 'BATCH_ARCHIVED'
  | 'BATCH_ALREADY_ARCHIVED'
  | 'BATCH_ARCHIVE_OUTCOME_UNKNOWN'
  | 'BATCH_ARCHIVE_DISABLED'
  | 'BATCH_ARCHIVE_NOT_ATTEMPTED'
  | 'BATCH_ARCHIVE_NOT_PERMITTED'
  | 'BATCH_ARCHIVE_FAILED'
  // #6475 — the archive's own refusals, each with its own next step (classifyArchiveFailure). Only
  // the first is a SKIP (the snapshot tables were never built — a deployment state, like the flag
  // being off). Other refusals concern the archive, independently of the current sheet’s intake receipts.
  | 'BATCH_ARCHIVE_TABLES_NOT_PROVISIONED'
  | 'BATCH_ARCHIVE_LEDGER_CONFLICT'
  | 'BATCH_ARCHIVE_PREVIOUS_INCOMPLETE'
  | 'BATCH_ARCHIVE_SCHEMA_INCOMPLETE'
  | 'BATCH_ARCHIVE_SCHEMA_UNAVAILABLE'
  | 'BATCH_ARCHIVE_SOURCE_NOT_ACTIVE'
  | 'BATCH_ARCHIVE_TENANT_REQUIRED'
  | 'BATCH_ARCHIVE_SOURCE_BINDING_SPLIT'
  | 'BATCH_ARCHIVE_SOURCE_PROJECT_NOT_FOUND'
  | 'BATCH_ARCHIVE_PLAN_NOT_READY'
  // The same refusal on a run whose plan holds kept duplicates: the snapshot keys a line by its BOM path, so it
  // cannot hold them, and syncing again would not help. The sheet itself is written.
  | 'BATCH_ARCHIVE_KEPT_DUPLICATES'
  // #6475 round 2 — the archive is not what this sync wrote: the source changed after step ③, or the
  // sheet does not hold all of it. A FAIL, like the refusals above.
  | 'BATCH_ARCHIVE_SYNC_PARITY_MISMATCH'
  // 客户反馈 2026-10-21 9b — the archive refusals that still fell through to BATCH_ARCHIVE_FAILED and
  // its re-sync promise. FAILs, like the refusals above (classifyArchiveFailure).
  | 'BATCH_ARCHIVE_LARGE_BOM_BOUNDED'
  | 'BATCH_ARCHIVE_POINTER_STALE'
  | 'BATCH_ARCHIVE_VERSION_HISTORY'
  | 'BATCH_ARCHIVE_SOURCE_SYSTEM_NOT_FOUND'
  | 'BATCH_ARCHIVE_SERVICE_UNAVAILABLE'
  // #6475 round 2 — step ③ was partial, so step ④ is NOT attempted (a SKIP: nothing was asked of the
  // archive). Its own reason because BATCH_ARCHIVE_NOT_ATTEMPTED says nothing was written, and here
  // some rows were.
  | 'BATCH_ARCHIVE_WRITE_INCOMPLETE'
  // The write's answer was lost (WRITE_ANSWER_LOST): all, some or none of the rows may be in the sheet.
  | 'BATCH_ARCHIVE_WRITE_UNCONFIRMED'

export interface StockPreparationProjectSyncStepDescriptor {
  id: StockPreparationProjectSyncStepId
  zh: string
  en: string
  /** The route template this step walks — printed in the disclosure, never composed from. */
  route: string
}

/**
 * THE PLAN. The order is the server's own: a token comes from a dry run, apply consumes it, and the
 * archive is a second read of the same source that has to happen after the write so the batch it
 * stores is the one the operator just looked at.
 *
 * `confirm-queue` sits between the plan and the write for the reason the install page's step order
 * gives: while anything is still parked, the write cannot honestly complete, and draining first is
 * the real operator sequence.
 */
export const STOCK_PREPARATION_PROJECT_SYNC_STEPS: readonly StockPreparationProjectSyncStepDescriptor[] = Object.freeze([
  Object.freeze({
    id: 'dry-run' as const,
    zh: '试算:看看会写入什么',
    en: 'Plan: see what would be written',
    route: 'POST /api/integration/table-actions/:actionId/dry-run',
  }),
  Object.freeze({
    id: 'confirm-queue' as const,
    zh: '确认:拿不准的交给人',
    en: 'Confirm: hand the uncertain rows to a person',
    route: 'POST /api/integration/table-actions/:actionId/confirmation-decisions/reconcile',
  }),
  Object.freeze({
    id: 'apply' as const,
    zh: '写入:BOM 落到多维表',
    en: 'Write: the BOM lands in the multitable',
    route: 'POST /api/integration/table-actions/:actionId/apply',
  }),
  Object.freeze({
    id: 'archive' as const,
    zh: '批次存档:留一份这次的样子',
    en: 'Archive: keep a copy of what this sync saw',
    route: 'POST /api/integration/table-actions/:actionId/mvp-persist',
  }),
])

/**
 * The dry-run status vocabulary, mirrored from `dryRunStatus()` in the plugin's
 * stock-preparation-table-actions.cjs. Clamped for the same reason installRun.ts clamps ensure modes:
 * `status` arrives as JSON and this file is the boundary, so the set that can reach a branch (and a
 * detail chip) is made finite here rather than trusted to stay closed server-side.
 */
export const STOCK_PREPARATION_DRY_RUN_STATUSES: readonly string[] = Object.freeze([
  'ready',
  'manual_confirm_required',
  'not_found',
  'large_bom_bounded',
  'failed',
  // 备料分批拉取第一期 step 4 PR-3a (server `dryRunStatus` / the preview's recovery answer) — learned by PR-7. Before,
  // both clamped to `other` and read as PLAN_NOT_APPLYABLE's source-data sentence.
  'suspended',
  'recovery_pending',
  // 备料分批拉取第一期 step 5 PR-8 (server `withReviewStatus`) — learned by PR-9. Before, it clamped to `other` and read
  // as PLAN_NOT_APPLYABLE's source-data failure. RS-DRYRUN pins this list against the plugin source.
  'review_pending',
])

/** The apply status vocabulary (`applyStatus()` in stock-preparation-apply-writer.cjs). */
export const STOCK_PREPARATION_APPLY_STATUSES: readonly string[] = Object.freeze([
  'succeeded',
  'partial',
  'failed',
  'held',
])

/** The token that stands in for anything outside a vocabulary. The raw value is never carried. */
export const STOCK_PREPARATION_UNKNOWN_TOKEN = 'other'

export function clampToken(value: unknown, vocabulary: readonly string[]): string {
  return typeof value === 'string' && vocabulary.includes(value) ? value : STOCK_PREPARATION_UNKNOWN_TOKEN
}

/**
 * A server error CODE, clamped to an identifier shape. A code is a token an operator quotes when they
 * ask for help, so it is worth carrying; the surrounding message is not, and a code that is not
 * identifier-shaped is not a code — it is prose that found its way into the field, and prose can
 * carry a value.
 */
export function clampErrorCode(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null
}

export const STOCK_PREP_READ_PAGE_INCOMPLETE_CODE = 'STOCK_PREP_READ_PAGE_INCOMPLETE'

// B2a keeps its existing batch refusal code and identifies the page failure in details.reason.
export function isIncompletePageRefusal(code: string | null, reason: unknown): boolean {
  return code === 'C6_FULL_BATCH_INCOMPLETE' && reason === 'source_read_page_incomplete'
}

// The expansion sorts global and row errors together. A row error may precede the incomplete read.
export function incompletePageErrorCode(errorTypes: unknown): string | null {
  return Array.isArray(errorTypes) && errorTypes.includes('read_page_incomplete') ? STOCK_PREP_READ_PAGE_INCOMPLETE_CODE : null
}

/**
 * #6475 review round 1 — a server error's `details.target` / `details.reason`, clamped the same way:
 * the persist layer's are closed lower_snake vocabularies (`project` / `duplicate_key`,
 * `snapshot_batch` / `content_mismatch`, `run` / `missing`, …), and the same code covers states an
 * administrator handles differently, so the pair is worth carrying to the step's technical detail.
 * Anything that is not lower_snake-shaped is dropped, never carried.
 */
export function clampErrorDetailToken(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(value) ? value : null
}

export interface StockPreparationProjectSyncStepResult {
  index: number
  id: StockPreparationProjectSyncStepId
  status: Exclude<StockPreparationProjectSyncStepStatus, 'pending'>
  reason: StockPreparationProjectSyncReason
  /** Values-free tokens: counts, HTTP statuses, clamped server status/error tokens. */
  detail: Record<string, string | number>
}

// ---------------------------------------------------------------------------
// 缺件清单 (missing components) — W3a
//
// THE ONE DELIBERATE EXCEPTION to values-free carried past `classifyPlanStep`. Everywhere else on
// this surface a step's `detail` is counts, HTTP statuses and closed tokens — never a value read back
// from a response — because `step.detail` is what the technical disclosure prints verbatim. The
// dry-run response can now carry a SEPARATE, OPT-IN key, `missingComponents`, whose entire purpose is
// to show the operator the customer's own part numbers that block the whole project from writing
// (server-side design: W3a §2–§4, `expansion.missingComponents` — a bypass array kept off the
// rowError/revision/identity/ledger/evidence paths so this feature cannot reopen the anonymous-hold
// contract). `classifyPlanStep` ITSELF IS NOT TOUCHED — this list is read out of the plan by a
// SEPARATE pure function and carried on the report as its own field, never folded into a step's
// `detail` map, so a part number can never reach the technical disclosure's `key=value` dump.
export interface StockPreparationMissingComponent {
  componentSourceId: string
  parentSourceId: string
  bomId: string
  /**
   * Human-readable, ALREADY DECODED. The server sends `path` as `JSON.stringify(pathTokens)`
   * (e.g. `["PART-A","PART-Z"]`); `formatMissingComponentPath` parses it and joins it with `' / '`
   * before this field is ever populated — nothing downstream (panel, export) parses JSON.
   */
  path: string
  depth: number
  occurrenceCount: number
  /** How many DISTINCT parents this component is missing under — >1 means "wanted in more than one place". */
  parentCount: number
}

export interface StockPreparationMissingComponentList {
  distinctCount: number
  probeCount: number
  /** True when the server's own 200-item cap cut the list short; `distinctCount` is still the real total. */
  truncated: boolean
  items: StockPreparationMissingComponent[]
}

/**
 * B1 — why the dry run's `missingComponents` came back empty even though the panel ASKED for it
 * (`includeMissingComponents: true`). Closed, values-free vocabulary; never a server message.
 *
 *   'server_unsupported' — the deployment does not know the `includeMissingComponents` request key
 *      yet (main without the server-side W3a PR merged answers 400 `TABLE_ACTION_REQUEST_INVALID`
 *      for an unrecognized body key). The panel says NOTHING for this — it is a deployment-version
 *      fact, not something an operator can act on.
 *   'scope_denied' — the request was understood, but this caller failed the opt-in's operator-scope
 *      check (403, an `OPERATOR_SCOPE_*` code): no tenant claim, or a platform-admin caller with no
 *      tenant at all. The panel DOES say something here — see `missingComponentsUnavailableReason`
 *      in the panel component — because it is actionable ("ask someone with the right account").
 *
 * Either way `createStockPreparationProjectSyncApi`'s `dryRun` retries the SAME request once without
 * the flag, so this add-on feature failing never sinks the sync itself (B1/M4).
 */
export const STOCK_PREPARATION_MISSING_COMPONENTS_UNAVAILABLE_REASONS = ['server_unsupported', 'scope_denied'] as const
export type StockPreparationMissingComponentsUnavailableReason =
  (typeof STOCK_PREPARATION_MISSING_COMPONENTS_UNAVAILABLE_REASONS)[number]

function missingComponentsUnavailableReasonOf(value: unknown): StockPreparationMissingComponentsUnavailableReason | null {
  return typeof value === 'string'
    && (STOCK_PREPARATION_MISSING_COMPONENTS_UNAVAILABLE_REASONS as readonly string[]).includes(value)
    ? (value as StockPreparationMissingComponentsUnavailableReason)
    : null
}

const MISSING_COMPONENT_FIELD_MAX_LEN = 128
const MISSING_COMPONENT_ITEMS_MAX = 200

function clampMissingComponentField(value: unknown): string {
  if (value === undefined || value === null) return ''
  const text = typeof value === 'string' ? value : String(value)
  return text.slice(0, MISSING_COMPONENT_FIELD_MAX_LEN)
}

/**
 * `path` is NOT a plain string field — the server (W3a #5500) sends it as `JSON.stringify(pathTokens)`
 * (e.g. `["PART-A","PART-Z"]`), not a pre-joined `A/B` string. Decode it into the human-readable form
 * this file hands the panel: parse, and if the result is an array, join it with `' / '`; anything that
 * fails to parse, or parses to something other than an array, falls back to the raw string unparsed
 * (never thrown — this is still the strict-clamp boundary, not a place to crash on bad JSON).
 *
 * TRUNCATION HAPPENS AFTER THE JOIN, not before. Truncating the RAW JSON string to 128 chars first (the
 * way every other field clamps) would cut valid JSON off mid-token for any BOM deep enough to produce
 * a >128-char encoded array, and `JSON.parse` on that fragment throws — silently DEMOTING a perfectly
 * good path into the "couldn't parse it" fallback branch, and displaying a chopped JSON fragment
 * (`["PART-A","PAR`) instead of a chopped human-readable path. Joining first and clamping the RESULT
 * keeps the 128-char cap meaningful regardless of how deep the BOM path is.
 */
function formatMissingComponentPath(value: unknown): string {
  if (value === undefined || value === null) return ''
  const raw = typeof value === 'string' ? value : String(value)
  let joined = raw
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      joined = parsed
        .map((token) => (token === undefined || token === null ? '' : String(token)))
        .join(' / ')
    }
  } catch {
    // Not JSON at all — keep the raw string. A bare, human-typed path (or a future server change)
    // must still show SOMETHING rather than going blank.
  }
  return joined.slice(0, MISSING_COMPONENT_FIELD_MAX_LEN)
}

/**
 * True for a value `clampMissingComponentField` can turn into a MEANINGFUL string: absent, or an
 * actual scalar. An object/array in a string field's slot is not a value to `String()`-coerce — that
 * produces `"[object Object]"`, which is not the customer's data, it is a rendering artifact this
 * boundary must not manufacture and show as though it were real.
 */
function isScalarOrAbsent(value: unknown): boolean {
  return value === undefined || value === null
    || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/** A raw item worth keeping: an object (not an array), whose four string-typed fields are scalar-or-absent. */
function isUsableRawItem(entry: unknown): entry is Record<string, unknown> {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const source = entry as Record<string, unknown>
  return isScalarOrAbsent(source.componentSourceId)
    && isScalarOrAbsent(source.parentSourceId)
    && isScalarOrAbsent(source.bomId)
    && isScalarOrAbsent(source.path)
}

/**
 * STRICT CLAMP, not best-effort coercion. `plan.missingComponents` arrives as untyped JSON from an
 * opt-in server response this file does not control; a malformed shape is reported as ABSENT
 * (`null`) rather than rendered partially, the same posture `classifyPlanStep` takes toward a
 * malformed plan. `items` is capped at 200 defensively even though the server already caps it there
 * (§3 of the design) — this boundary does not trust the server to have applied its own limit.
 */
export function missingComponentsOf(
  plan: { missingComponents?: unknown } | null | undefined,
): StockPreparationMissingComponentList | null {
  const raw = plan && typeof plan === 'object' ? (plan as { missingComponents?: unknown }).missingComponents : null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rawItems = (raw as { items?: unknown }).items
  // 非数组丢弃: a `missingComponents` whose `items` is not an array is not a partially-usable payload
  // — it is malformed, and the whole key is treated as though the server never sent it.
  if (!Array.isArray(rawItems)) return null

  const items: StockPreparationMissingComponent[] = rawItems
    // DROP, don't paper over: an entry that is not an object, or whose id/parent/bom/path field is
    // itself an object/array, is discarded outright rather than mapped into a blank/garbage row.
    .filter(isUsableRawItem)
    .slice(0, MISSING_COMPONENT_ITEMS_MAX)
    .map((source) => ({
      componentSourceId: clampMissingComponentField(source.componentSourceId),
      parentSourceId: clampMissingComponentField(source.parentSourceId),
      bomId: clampMissingComponentField(source.bomId),
      path: formatMissingComponentPath(source.path),
      depth: intOf(source.depth),
      occurrenceCount: intOf(source.occurrenceCount),
      parentCount: intOf(source.parentCount),
    }))

  return {
    distinctCount: intOf((raw as { distinctCount?: unknown }).distinctCount),
    probeCount: intOf((raw as { probeCount?: unknown }).probeCount),
    truncated: (raw as { truncated?: unknown }).truncated === true,
    items,
  }
}

/**
 * What actually happened, in the terms the panel's first sentence is written from.
 *
 * `partial` is its own verdict rather than a shade of `blocked`, and the distinction is not cosmetic:
 * a partial apply has ALREADY PUT ROWS IN THE SHEET. Folding it into `blocked` made the panel say
 * 「这次没有导入成功,数据没有变化」 over an import that had changed data — a false statement, and the
 * kind an operator acts on by re-running or by telling someone the sync did nothing.
 */
export type StockPreparationProjectSyncVerdict =
  | 'imported'
  | 'already_up_to_date'
  | 'write_counts_unavailable'
  | 'partial'
  | 'held'
  // S2: the operator declined the write after the preview. Not `blocked` — nothing refused anything.
  | 'not_written'
  // PR-7: a governed project's pull is suspended until a 拉取人员 decides its holds. Human work, not a fault.
  | 'suspended'
  // PR-7 (F-19): an earlier write of a governed project did not finish; the project waits for recovery.
  | 'awaiting_recovery'
  // PR-9 (R-77 ⑦): a written content change awaits its review by a puller. Human work, not a fault.
  | 'review_pending'
  // PR-8 review fix B1: the write STOPPED after a host write was attempted (or it is not known whether one was) —
  // rows may already be in the sheet. Never `blocked`, whose headline is 「数据没有变化」 (G-4: `blocked` is reserved
  // for runs where nothing was written).
  | 'interrupted'
  // WRITE_ANSWER_LOST: whether the write finished is not known. Not `interrupted`, which says that it stopped part-way.
  | 'write_unconfirmed'
  | 'blocked'
  | 'not_run'

export interface StockPreparationProjectSyncReport {
  steps: StockPreparationProjectSyncStepResult[]
  okCount: number
  skipCount: number
  failCount: number
  totalSteps: number
  /**
   * DID THE BOM LAND? Computed from the write step ALONE — never from the run's overall tally, so a
   * failed batch archive (step 4, a different consumer entirely) cannot make a completed import read
   * as a failure.
   */
  imported: boolean
  verdict: StockPreparationProjectSyncVerdict
  /** Rows the plan stopped on: `counts.manual_confirm` from the dry run. 0 when none of them waits on 「数据冲突确认」. */
  pendingConfirmCount: number
  /** Decisions now waiting in the 数据冲突确认 tab (reconcile's `counts.pending`). */
  queuedDecisionCount: number
  /** The plan's own numbers, for the plain sentence. Null until the dry run lands. */
  planned: { add: number; update: number; skip: number; inactive: number; manualConfirm: number } | null
  /** What the write actually did. Null unless the write ran. */
  written: { created: number; updated: number; inactive: number; skipped: number; held: number; failed: number } | null
  /**
   * 缺件清单. `null` whenever the dry run did not (or could not) hand one back — the server omits the
   * key entirely when the plan hit no `missing_component` rows, and `missingComponentsOf` also
   * returns `null` for a malformed payload. Never derived from `steps` — it comes straight off the
   * plan, alongside `planned`.
   */
  missingComponents: StockPreparationMissingComponentList | null
  /** B1: why `missingComponents` is null even though it was requested. `null` when it is not — either it was never asked for, or it landed fine (present or genuinely empty). */
  missingComponentsUnavailableReason: StockPreparationMissingComponentsUnavailableReason | null
  /** True when no step FAILed. A run of OK + SKIP passes — held is not broken. */
  pass: boolean
  failedStepId: StockPreparationProjectSyncStepId | null
  /**
   * PR-7: the batch-refresh counts this run saw (values-free integers): the preview's `refreshHold` stanza
   * (`holdCount` / `confirmableCount`) or the apply refusal's `holdCount`, and the recovery stanza's
   * `openExecutions`. `null` for every not-governed run (the server sends no stanza).
   */
  refresh: { holdCount: number | null; confirmableCount: number | null; openExecutions: number | null } | null
  /** Original intake on a suspended preview, independent of the post-write archive step. */
  receivedArchive?: 'available' | 'unavailable'
  /** Values-free binding for the separately authorized read of a zero-hold trial. */
  restoredQuantityReviewContext?: string
  /** The zero-hold trial has already been covered by a verified selected dispatch. */
  alreadyCoveredByDispatch?: true
  /** The post-write archive confirmed that the registered original intake can be opened. */
  registeredIntakeAvailable?: true
  /**
   * 批次标识 BI-3 (R-65): how this run's write was / would be recorded as a pull batch — the dry run's preview and the
   * apply's answer, both clamped (pullBatch.ts). The KEY IS ABSENT unless one of the two is there, i.e. on every run
   * while the switch is off (C6: the server sends no `pullBatch` key), so every pre-existing report is unchanged.
   */
  pullBatch?: { preview: StockPrepPullBatchPreview | null; outcome: StockPrepPullBatchOutcome | null }
}

// ---------------------------------------------------------------------------
// pure helpers (the half the unit suite drives)
// ---------------------------------------------------------------------------

function result(
  index: number,
  id: StockPreparationProjectSyncStepId,
  status: Exclude<StockPreparationProjectSyncStepStatus, 'pending'>,
  reason: StockPreparationProjectSyncReason,
  detail: Record<string, string | number> = {},
): StockPreparationProjectSyncStepResult {
  return { index, id, status, reason, detail }
}

function intOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : 0
}

function recordReportedCount(detail: StockPreparationProjectSyncStepResult['detail'], key: string, value: unknown): void {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) detail[key] = value
}

/** The five planned counts, in the server's own key names (`add`/`update`/`skip`, not insert/…). */
export function plannedCountsOf(counts: Record<string, number> | undefined | null): {
  add: number
  update: number
  skip: number
  inactive: number
  manualConfirm: number
} {
  const source = counts && typeof counts === 'object' ? counts : {}
  return {
    add: intOf(source.add),
    update: intOf(source.update),
    skip: intOf(source.skip),
    inactive: intOf(source.inactive),
    manualConfirm: intOf(source.manual_confirm),
  }
}

/** What a yes writes: the server plans the renamed parts as updates, old rows without a line as inactive, new lines as added. */
export function plannedWithIdentityUpdates(
  planned: ReturnType<typeof plannedCountsOf>, renamed: StockPreparationIdentityChanges | null,
): ReturnType<typeof plannedCountsOf> {
  return renamed ? {
    ...planned,
    add: planned.add + (renamed.replacedLineCount ?? 0),
    update: planned.update + renamed.rowCount,
    inactive: planned.inactive + (renamed.replacedRowCount ?? 0),
    manualConfirm: 0,
  } : planned
}

/** The apply counts — a DIFFERENT vocabulary from the plan's, so never share a reader. */
export function writtenCountsOf(counts: Record<string, number> | undefined | null): {
  created: number
  updated: number
  inactive: number
  skipped: number
  held: number
  failed: number
} {
  const source = counts && typeof counts === 'object' ? counts : {}
  return {
    created: intOf(source.created),
    updated: intOf(source.updated),
    inactive: intOf(source.inactive),
    skipped: intOf(source.skipped),
    held: intOf(source.held),
    failed: intOf(source.failed),
  }
}

/**
 * 客户反馈 2026-09-24 #2 (裁定见 PR #6074;后端诊断见 #6067) — WHICH SENTENCE A FAILED DRY RUN GETS.
 *
 * Before this function existed, `classifyPlanStep`'s `!plan` branch always answered
 * `PLAN_READ_FAILED`, so the panel printed the SAME 「没能连上取数,稍后再试一次」 whether the real cause
 * was a dead connection, another project already sitting in the target sheet, a permission refusal,
 * or the source genuinely being down — the last of those is the ONLY one retrying can fix, and it is
 * what that sentence promises. This function reads nothing new: `classifyPlanStep`'s caller already
 * carries a clamped, identifier-shaped error CODE (`clampErrorCode`) and an HTTP STATUS in `options`,
 * and never a server message. Sorted by CODE first, because a `CONNECTION_*` or
 * `TARGET_SHEET_FOREIGN_PROJECT` refusal is meaningful regardless of which HTTP status the load path
 * happens to answer with today (`inferHttpStatus` in http-routes.cjs falls back to 500 for the
 * connection-resolver's own error, which — read by status alone — would otherwise be
 * indistinguishable from a genuine server fault).
 *
 *   `TARGET_SHEET_FOREIGN_PROJECT` (409, stock-preparation-table-actions.cjs) — the target sheet
 *     already holds another project's active rows. Retrying never helps; an administrator has to
 *     clear the old data or point the new project at a fresh sheet.
 *   `CONNECTION_*` (connection-resolver.cjs) — the binding's own connection cannot be resolved
 *     (deleted, not authorized, or no owner bound). Retrying never helps either.
 *   `SOURCE_UNAVAILABLE`, no HTTP status at all (a raw network failure never reaches
 *     `StockPreparationProjectSyncCallError`, so `status` is 0), or ANY 5xx — the transient case the
 *     original sentence was written for. Kept as `PLAN_READ_FAILED`, unchanged.
 *   401 — this caller is not signed in at all (a stale/expired session), which is a DIFFERENT fix
 *     from a 403 (sign in again, vs. ask an administrator for a permission), so it is its own class
 *     rather than sharing 403's sentence.
 *   403 — this caller IS signed in and specifically refused. Both status checks run AFTER the two
 *     code-specific cases above, since a `CONNECTION_*` refusal can itself surface at a non-401/403
 *     status and must not be re-classified just because some OTHER caller's 401/403 looks the same on
 *     the wire.
 *   anything else — genuinely unclassified. Says so plainly instead of guessing a cause that is not
 *     there.
 */
/**
 * 一个项目一张备料表 (S2, R-36) — the project-sheet codes `classifyPlanReadFailureReason` sorts BY CODE
 * ahead of every status rule (all of them answer 4xx, so a status-only reading would send each to the
 * wrong sentence: ABSENT/ARCHIVED are 409, the wall is 409, the schema refusal is 422).
 */
export const STOCK_PREP_PROJECT_SHEET_PLAN_REFUSAL_REASONS: Readonly<Record<string, StockPreparationProjectSyncReason>> = Object.freeze({
  STOCK_PREPARATION_PROJECT_ABSENT: 'PLAN_PROJECT_SHEET_ABSENT',
  STOCK_PREPARATION_PROJECT_ARCHIVED: 'PLAN_PROJECT_SHEET_ARCHIVED',
  TABLE_ACTION_TARGET_TENANT_MISMATCH: 'PLAN_TARGET_NOT_OURS',
  TABLE_ACTION_TARGET_OWNER_UNKNOWN: 'PLAN_TARGET_NOT_OURS',
  TABLE_ACTION_TARGET_UNBOUND: 'PLAN_TARGET_NOT_OURS',
})

/**
 * S2 fix round 1 (refuter #4): `TARGET_SCHEMA_INCOMPLETE` is NOT a project-sheet code — the env
 * sheet answers it too (a deployment whose template columns were deleted). Its project-sheet
 * sentence (repair the project sheet by re-installing the customer pack) is therefore chosen ONLY
 * when the run was on a project sheet (`context.projectSheet`, set by the project-sheet flow, i.e. the
 * server's switch is on and this project resolved to its own sheet). Everywhere else it keeps the
 * reading it had before S2 — the status rules below (a 422 reads as PLAN_READ_FAILED_UNKNOWN) — so
 * the switch-off text is unchanged.
 */
export const STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS: Readonly<Record<string, StockPreparationProjectSyncReason>> = Object.freeze({
  TARGET_SCHEMA_INCOMPLETE: 'PLAN_TARGET_SCHEMA_INCOMPLETE',
})

/**
 * Batch-refresh phase 0 step 1 — the server's project write lock codes
 * (plugins/plugin-integration-core/lib/stock-preparation-project-write-lock.cjs PROJECT_WRITE_ERROR_CODES).
 */
export const STOCK_PREP_PROJECT_WRITE_LOCKED_CODE = 'STOCK_PREP_PROJECT_WRITE_LOCKED'
export const STOCK_PREP_PROJECT_PLAN_SUPERSEDED_CODE = 'STOCK_PREP_PROJECT_PLAN_SUPERSEDED'
export const STOCK_PREP_PROJECT_WRITE_LEASE_LOST_CODE = 'STOCK_PREP_PROJECT_WRITE_LEASE_LOST'
export const STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE_CODES: readonly string[] = Object.freeze([
  'STOCK_PREP_PROJECT_WRITE_LOCK_STORE_FAILED',
  'STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE',
])

/** The server's `details.reason` on a WRITE_LOCKED that lost a lock race with no writer holding it. */
export const STOCK_PREP_PROJECT_WRITE_LOCK_CONTENTION_REASON = 'contention'

/**
 * 备料分批拉取第一期 step 3 PR B — the server's pilot lane codes (plugin stock-preparation-pilot-gate.cjs
 * PILOT_ERROR_CODES). The dry run meets the first two; the large-lane refusal belongs to the large lane's
 * own copy (plainLanguage STOCK_PREP_LARGE_BOM_ERROR_PLAIN).
 */
export const STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED_CODE = 'STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED'
export const STOCK_PREP_PILOT_STATE_UNREADABLE_CODE = 'STOCK_PREP_PILOT_STATE_UNREADABLE'

/**
 * 备料分批拉取第一期 step 4 — the batch-refresh codes a pull can meet (plugin stock-preparation-refresh-lanes.cjs
 * REFRESH_LANE_ERROR_CODES, the continuation store and the governance reader). PR-7 gives each its own reason.
 */
export const STOCK_PREP_PULL_SUSPENDED_CODE = 'STOCK_PREP_PULL_SUSPENDED'
export const STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED_CODE = 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED'
export const STOCK_PREP_REFRESH_BINDING_STALE_CODE = 'STOCK_PREP_REFRESH_BINDING_STALE'
export const STOCK_PREP_REFRESH_RECOVERY_PENDING_CODE = 'STOCK_PREP_REFRESH_RECOVERY_PENDING'
export const STOCK_PREP_PULL_STATE_MOVED_CODE = 'STOCK_PREP_PULL_STATE_MOVED'
/** PR-9: the apply's refusal while a written change awaits review (plugin refresh-lanes `assertNoReviewPending`). */
export const STOCK_PREP_REFRESH_REVIEW_PENDING_CODE = 'STOCK_PREP_REFRESH_REVIEW_PENDING'
export const STOCK_PREP_REFRESH_STORE_UNAVAILABLE_CODES: readonly string[] = Object.freeze([
  'STOCK_PREP_REFRESH_STORE_FAILED',
  'STOCK_PREP_REFRESH_STORE_UNAVAILABLE',
  'STOCK_PREP_REFRESH_GOVERNANCE_UNCONSULTED',
])
export const STOCK_PREP_REFRESH_SCOPE_CHANGED_CODES: readonly string[] = Object.freeze([
  'STOCK_PREP_REFRESH_TARGET_RETARGETED',
  'STOCK_PREP_REFRESH_TENANT_MISMATCH',
  'STOCK_PREP_REFRESH_SOURCE_BINDING_SPLIT',
])

/**
 * Batch-refresh step 5 PR-8 — the version fence's / the change plan's stop code (plugin stock-preparation-apply-writer.cjs
 * CHANGE_PLAN_STALE_CODE; the lanes and the continuation store spell the same literal).
 */
export const STOCK_PREP_CHANGE_PLAN_STALE_CODE = 'STOCK_PREP_CHANGE_PLAN_STALE'
export const STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON = 'protected_spec_change'

/**
 * The `details.reason` tokens of STOCK_PREP_CHANGE_PLAN_STALE that ONLY an apply bound to a confirmed change plan can
 * meet (refresh-lanes `assertChangePlanCurrent`, the store's reconcile re-assert and its bound begin). Every other reason
 * — the writer's version-fence stops (`machine_columns_moved`, `record_missing`, `record_replaced`,
 * `duplicate_target_key`, `version_conflict_repeated`) — reaches ANY project's apply, so its copy never names the
 * 变更计划 (register R-63 ①; PR-8 review B1).
 */
export const STOCK_PREP_CHANGE_PLAN_BOUND_STALE_REASONS: readonly string[] = Object.freeze([
  'plan_replaced',
  'plan_invalidated',
  'plan_written',
  'plan_absent',
  'plan_scope',
])

/**
 * PR-7: the apply step's batch-refresh refusals; `null` for every other failure. Checked AFTER the write-lock
 * classifier (unchanged). PULL_SUSPENDED is a refusal before any write by construction (`details.partial: false`).
 *
 * PR-8 review fix B1: STOCK_PREP_CHANGE_PLAN_STALE is read by the server's TRI-STATE `details.partial` (the WL-6 rule
 * for LEASE_LOST): `true` => WRITE_ROW_CHANGED_MIDWAY (rows may have landed); otherwise a reason only a plan-bound run
 * produces => WRITE_CHANGE_PLAN_STALE, anything else => WRITE_ROW_CHANGED — both neutral, preview again.
 */
export function classifyRefreshApplyFailure(
  errorCode: string | null,
  context: { status?: number; partial?: boolean | null; detailReason?: string | null } = {},
): StockPreparationProjectSyncReason | null {
  if (context.status === 409 && context.detailReason === STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON
    && (errorCode === 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED' || errorCode === STOCK_PREP_CHANGE_PLAN_STALE_CODE)) {
    return 'WRITE_PROTECTED_SPEC_CHANGE'
  }
  if (errorCode === 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED' && context.status === 409 &&
    context.detailReason === 'reduction_requires_review' && context.partial === false) {
    return 'WRITE_REDUCTION_REVIEW_REQUIRED'
  }
  if (errorCode === STOCK_PREP_CHANGE_PLAN_STALE_CODE) {
    if (context.partial === true) return 'WRITE_ROW_CHANGED_MIDWAY'
    return context.detailReason && STOCK_PREP_CHANGE_PLAN_BOUND_STALE_REASONS.includes(context.detailReason)
      ? 'WRITE_CHANGE_PLAN_STALE'
      : 'WRITE_ROW_CHANGED'
  }
  if (errorCode === STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED_CODE) return 'SPLIT_BATCH_REVIEW_REQUIRED'
  if (errorCode === STOCK_PREP_READ_PAGE_INCOMPLETE_CODE && context.status === 409 && context.partial === false) return 'READ_PAGE_INCOMPLETE'
  if (context.status === 409 && context.partial !== true && isIncompletePageRefusal(errorCode, context.detailReason)) return 'READ_PAGE_INCOMPLETE'
  if (errorCode === STOCK_PREP_PULL_SUSPENDED_CODE) return 'WRITE_PULL_SUSPENDED'
  // PR-9 (R-77 ⑦): refused before any write by construction (`partial: false`) — a SKIP, like PULL_SUSPENDED.
  if (errorCode === STOCK_PREP_REFRESH_REVIEW_PENDING_CODE) return 'WRITE_REVIEW_PENDING'
  if (errorCode === STOCK_PREP_REFRESH_BINDING_STALE_CODE) return 'WRITE_BINDING_STALE'
  if (errorCode === STOCK_PREP_REFRESH_RECOVERY_PENDING_CODE) return 'WRITE_RECOVERY_PENDING'
  if (errorCode === STOCK_PREP_PULL_STATE_MOVED_CODE) return 'WRITE_STATE_MOVED'
  if (errorCode && STOCK_PREP_REFRESH_STORE_UNAVAILABLE_CODES.includes(errorCode)) return 'WRITE_REFRESH_STORE_UNAVAILABLE'
  if (errorCode && STOCK_PREP_REFRESH_SCOPE_CHANGED_CODES.includes(errorCode)) return 'WRITE_REFRESH_SCOPE_CHANGED'
  return null
}

/** The server's `details.reason` when a dry-run token was minted UNBOUND (review round 2, F6). */
export const STOCK_PREP_PROJECT_TOKEN_UNBOUND_REASON = 'token_unbound'
/** The lock-not-wired code: it is refused before any lock IO, so it never follows a write. */
export const STOCK_PREP_PROJECT_WRITE_LOCK_NOT_WIRED_CODE = 'STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE'

/**
 * The apply step's write-lock refusals; `null` for every other failure (it stays WRITE_FAILED).
 * `partial` is the server's TRI-STATE `details.partial` (`true` a host write was attempted, `false` none
 * was, `null` not reported), `detailReason` its `details.reason`. "Rows may have landed" only on `true`;
 * "nothing was written" only on a positive `false` (or a refusal that by construction precedes every
 * write: a lock that is not wired). A busy sheet says neither: an earlier copy of the same request may be the
 * one writing. An unreported stop gets the neutral sentence. A lost race never claims that someone else is writing.
 */
export function classifyWriteLockFailure(
  errorCode: string | null,
  context: { partial?: boolean | null; detailReason?: string | null } = {},
): StockPreparationProjectSyncReason | null {
  const partial = context.partial === true ? true : (context.partial === false ? false : null)
  if (errorCode === STOCK_PREP_PROJECT_WRITE_LOCKED_CODE) {
    return context.detailReason === STOCK_PREP_PROJECT_WRITE_LOCK_CONTENTION_REASON ? 'WRITE_LOCK_BUSY' : 'WRITE_PROJECT_LOCKED'
  }
  if (errorCode === STOCK_PREP_PROJECT_PLAN_SUPERSEDED_CODE) {
    if (partial === true) return 'WRITE_INTERRUPTED'
    if (context.detailReason === STOCK_PREP_PROJECT_TOKEN_UNBOUND_REASON) return 'WRITE_TOKEN_UNBOUND'
    return partial === false ? 'WRITE_PLAN_SUPERSEDED' : 'WRITE_STOPPED_UNCONFIRMED'
  }
  if (errorCode === STOCK_PREP_PROJECT_WRITE_LEASE_LOST_CODE) {
    if (partial === null) return 'WRITE_STOPPED_UNCONFIRMED'
    return partial ? 'WRITE_INTERRUPTED' : 'WRITE_TAKEN_OVER'
  }
  if (errorCode === STOCK_PREP_PROJECT_WRITE_LOCK_NOT_WIRED_CODE) return 'WRITE_LOCK_UNAVAILABLE'
  if (errorCode && STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE_CODES.includes(errorCode)) {
    if (partial === null) return 'WRITE_STOPPED_UNCONFIRMED'
    return partial ? 'WRITE_LOCK_FAILED_MIDWAY' : 'WRITE_LOCK_UNAVAILABLE'
  }
  return null
}

export function classifyPlanReadFailureReason(
  status: number,
  errorCode: string | null,
  context: { projectSheet?: boolean; detailReason?: string | null } = {},
): StockPreparationProjectSyncReason {
  if (errorCode && Object.prototype.hasOwnProperty.call(STOCK_PREP_PROJECT_SHEET_PLAN_REFUSAL_REASONS, errorCode)) {
    return STOCK_PREP_PROJECT_SHEET_PLAN_REFUSAL_REASONS[errorCode]
  }
  if (context.projectSheet === true && errorCode
    && Object.prototype.hasOwnProperty.call(STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS, errorCode)) {
    return STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS[errorCode]
  }
  if (errorCode === 'TARGET_SHEET_FOREIGN_PROJECT') return 'PLAN_READ_FAILED_FOREIGN_PROJECT'
  if (status === 409 && isIncompletePageRefusal(errorCode, context.detailReason)) return 'READ_PAGE_INCOMPLETE'
  if (errorCode === STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED_CODE) return 'SPLIT_BATCH_REVIEW_REQUIRED'
  // PR B: BY CODE, ahead of the status rules, and a FAILURE on both (classifyPlanStep marks every reason of a
  // refused dry run `fail`): the panel never auto-starts the large lane on a pilot project's over-cap refusal
  // (that happens only on the `large_bom_bounded` SKIP), and an unreadable marker never reads as transient.
  if (errorCode === STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED_CODE) return 'PLAN_PILOT_OVER_SMALL_LANE_LIMIT'
  if (errorCode === STOCK_PREP_PILOT_STATE_UNREADABLE_CODE) return 'PLAN_PILOT_STATE_UNREADABLE'
  // Batch-refresh phase 0 step 1: BY CODE, ahead of the status rules — the 503 store failure must not
  // read as the transient PLAN_READ_FAILED, and the 409 must not read as an unknown refusal.
  if (errorCode === STOCK_PREP_PROJECT_WRITE_LOCKED_CODE) {
    return context.detailReason === STOCK_PREP_PROJECT_WRITE_LOCK_CONTENTION_REASON ? 'PLAN_WRITE_LOCK_BUSY' : 'PLAN_PROJECT_WRITE_LOCKED'
  }
  if (errorCode && STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE_CODES.includes(errorCode)) return 'PLAN_WRITE_LOCK_UNAVAILABLE'
  // PR-7 (F-19): the batch-refresh refusals BY CODE, ahead of the status rules — a 409 STATE_MOVED is "preview
  // again" (never PLAN_READ_FAILED_UNKNOWN's 「截图发给管理员」), a 503 store failure is not the transient source
  // sentence, a retargeted record is "nothing was read".
  if (status === 409 && errorCode === 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED'
    && context.detailReason === STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON) return 'PLAN_PROTECTED_SPEC_CHANGE'
  if (status === 409 && errorCode === STOCK_PREP_CHANGE_PLAN_STALE_CODE
    && context.detailReason === 'protected_spec_unverified') return 'PLAN_PROTECTED_SPEC_UNVERIFIED'
  if (errorCode === STOCK_PREP_PULL_STATE_MOVED_CODE) return 'PLAN_STATE_MOVED'
  if (errorCode === STOCK_PREP_REFRESH_RECOVERY_PENDING_CODE) return 'PLAN_RECOVERY_PENDING'
  if (errorCode && STOCK_PREP_REFRESH_STORE_UNAVAILABLE_CODES.includes(errorCode)) return 'PLAN_REFRESH_STORE_UNAVAILABLE'
  if (errorCode && STOCK_PREP_REFRESH_SCOPE_CHANGED_CODES.includes(errorCode)) return 'PLAN_REFRESH_SCOPE_CHANGED'
  if (errorCode === STOCK_PREPARATION_DRY_RUN_JOB_IN_PROGRESS_CODE) return 'PLAN_DRY_RUN_BUSY'
  if (errorCode === STOCK_PREPARATION_DRY_RUN_JOB_INTERRUPTED_CODE) return 'PLAN_DRY_RUN_INTERRUPTED'
  if (errorCode && errorCode.startsWith('CONNECTION_')) return 'PLAN_READ_FAILED_CONNECTION'
  if (errorCode === 'SOURCE_UNAVAILABLE' || status === 0 || status >= 500) return 'PLAN_READ_FAILED'
  if (status === 401) return 'PLAN_READ_UNAUTHENTICATED'
  if (status === 403) return 'PLAN_READ_NOT_PERMITTED'
  return 'PLAN_READ_FAILED_UNKNOWN'
}

/**
 * THE PLAN CLASSIFICATION — one function, so no caller can decide `held` means something else.
 *
 * The distinction that matters: `manual_confirm_required` is NOT a failure. The server issues a
 * dry-run token in that state (a fact worth knowing, because a comment elsewhere in this codebase
 * says the opposite), and the plan is perfectly valid apart from the rows a person has to look at. It
 * is reported OK here — the plan was produced — and the WRITE step is the one that skips.
 */
export function classifyPlanStep(
  index: number,
  plan: StockPreparationProjectSyncPlan | null,
  options: { status?: number; malformed?: boolean; errorCode?: string | null; projectSheet?: boolean; detailReason?: string | null } = {},
): StockPreparationProjectSyncStepResult {
  if (options.malformed) {
    return result(index, 'dry-run', 'fail', 'PLAN_MALFORMED_RESPONSE', { status: options.status ?? 0 })
  }
  if (!plan) {
    const status = options.status ?? 0
    const detail: Record<string, string | number> = { status }
    if (options.errorCode) detail.code = options.errorCode
    // PR-7 (F-19 "show the reason"): the server's clamped `details.reason` token rides to the step detail.
    if (options.detailReason) detail.reason = options.detailReason
    const reason = classifyPlanReadFailureReason(status, options.errorCode ?? null, { projectSheet: options.projectSheet === true, detailReason: options.detailReason ?? null })
    return result(index, 'dry-run', 'fail', reason, detail)
  }
  const status = clampToken(plan.status, STOCK_PREPARATION_DRY_RUN_STATUSES)
  const planned = plannedCountsOf(plan.counts)
  const base: Record<string, string | number> = { planStatus: status }
  recordReportedCount(base, 'rowsExpanded', plan.evidence?.expansion?.rowsExpanded)
  // The not-found path returns an empty plan before reading the target sheet.
  if (status !== 'not_found' && plan.evidence?.expansion?.status !== 'not_found') {
    recordReportedCount(base, 'existingRows', plan.evidence?.plan?.existingRows)
    for (const key of ['add', 'update', 'skip', 'inactive']) recordReportedCount(base, key, plan.counts?.[key])
    recordReportedCount(base, 'manualConfirm', plan.counts?.manual_confirm)
  }

  // PR-7 (F-19): AWAITING RECOVERY — first, in the server's own precedence (the preview answers `recovery_pending`
  // over not_found / large_bom_bounded, table-actions.cjs). A FAIL, with its own sentence: not the source-data one.
  if (status === 'recovery_pending') {
    const recovery = refreshRecoveryOf(plan)
    const detail = { ...base }
    if (recovery && recovery.openExecutions !== null) detail.openExecutions = recovery.openExecutions
    return result(index, 'dry-run', 'fail', 'PLAN_RECOVERY_PENDING', detail)
  }
  // A project number the source does not know. Almost always a typo, occasionally a project that has
  // not reached PLM yet — either way it is something for a person to check, not a broken system.
  if (status === 'not_found') return result(index, 'dry-run', 'skip', 'PLAN_PROJECT_NOT_FOUND', base)
  // The BOM is too large for an interactive expansion; the background channel owns it.
  if (status === 'large_bom_bounded') return result(index, 'dry-run', 'skip', 'PLAN_LARGE_BOM_BOUNDED', base)
  // PR-7 (design §13 "step ① SUSPENDED with counts"): the plan WAS produced — the step is OK, the write SKIPs.
  if (status === 'suspended') {
    const hold = refreshHoldOf(plan)
    const detail = { ...base }
    if (hold && hold.holdCount !== null) detail.holdCount = hold.holdCount
    if (hold && hold.confirmableCount !== null) detail.confirmableCount = hold.confirmableCount
    if (plan.dryRunToken === null && hold?.reopenedReason) detail.reopenedReason = hold.reopenedReason
    return result(index, 'dry-run', 'ok', 'PLAN_SUSPENDED', detail)
  }
  // PR-9 (R-77 ⑦): a written content change awaits its review — the plan WAS produced (no token), the write SKIPs.
  // Before the `canApply` test, which would otherwise read it as PLAN_NOT_APPLYABLE's source-data failure.
  if (status === 'review_pending') {
    const review = refreshReviewOf(plan)
    const detail = { ...base }
    if (review && review.pendingReviews !== null) detail.pendingReviews = review.pendingReviews
    return result(index, 'dry-run', 'ok', 'PLAN_REVIEW_PENDING', detail)
  }
  const incompletePage = incompletePageErrorCode(plan.evidence?.expansion?.errorTypes)
  if (incompletePage) return result(index, 'dry-run', 'fail', 'READ_PAGE_INCOMPLETE', { code: incompletePage })
  if (plan.canApply !== true) return result(index, 'dry-run', 'fail', 'PLAN_NOT_APPLYABLE', base)
  if (planned.manualConfirm > 0 || status === 'manual_confirm_required') {
    return result(index, 'dry-run', 'ok', identityChangesOf(plan) ? 'PLAN_IDENTITY_CHANGES' : 'PLAN_HELD_FOR_CONFIRMATION', base)
  }
  return result(index, 'dry-run', 'ok', 'PLAN_READY', base)
}

/**
 * PR-8 review fix B1 — the apply FAILURES after which rows MAY be in the sheet (projectSync's own partial-write
 * contract: "rows may have landed" only on a positive `details.partial: true`, "nothing was written" only on a positive
 * `false`). Always: the readings that are themselves "may have landed" or "not known" (WRITE_INTERRUPTED, the lock
 * store failing mid-run, the version fence stopping mid-run, the unconfirmed stop). Also any failure whose step detail
 * carries the server's `partial: 1`. And neutral change-plan stops unless the server POSITIVELY reported
 * `partial: false`.
 */
const STOCK_PREP_WRITE_MAY_HAVE_LANDED_REASONS: readonly StockPreparationProjectSyncReason[] = Object.freeze([
  'WRITE_INTERRUPTED',
  'WRITE_LOCK_FAILED_MIDWAY',
  'WRITE_ROW_CHANGED_MIDWAY',
  'WRITE_STOPPED_UNCONFIRMED',
])
/**
 * This write's own outcome is not known. A browser sends a request again by itself when its connection drops, so the
 * run holding the lock may be the first copy of this very write.
 */
const STOCK_PREP_WRITE_UNKNOWN_REASONS: readonly StockPreparationProjectSyncReason[] = Object.freeze([
  'WRITE_ANSWER_LOST',
  'WRITE_ROWS_UNCONFIRMED',
  'WRITE_PROJECT_LOCKED',
  'WRITE_LOCK_BUSY',
])
const STOCK_PREP_WRITE_NEUTRAL_STOP_REASONS: readonly StockPreparationProjectSyncReason[] = Object.freeze([
  'WRITE_ROW_CHANGED',
  'WRITE_CHANGE_PLAN_STALE',
  'WRITE_PROTECTED_SPEC_CHANGE',
])

const STOCK_PREP_WRITE_HELD_REASONS: readonly StockPreparationProjectSyncReason[] = Object.freeze([
  'WRITE_HELD_FOR_CONFIRMATION',
  'WRITE_HELD_ALREADY_DECIDED',
  'WRITE_HELD_NO_PAGE',
])
const STOCK_PREP_WRITE_DECLINED_REASONS: readonly StockPreparationProjectSyncReason[] = Object.freeze([
  'WRITE_NOT_CONFIRMED',
  'WRITE_KEPT_DUPLICATES_DECLINED',
  'WRITE_IDENTITY_CHANGES_DECLINED',
])

/** Whether this step is a write whose own outcome is not known: neither done nor failed. */
export function applyStepUnconfirmed(step: StockPreparationProjectSyncStepResult | null | undefined): boolean {
  return step?.id === 'apply' && step.status === 'fail' && STOCK_PREP_WRITE_UNKNOWN_REASONS.includes(step.reason)
}

export function applyStepMayHaveLanded(step: StockPreparationProjectSyncStepResult | null | undefined): boolean {
  if (!step || step.id !== 'apply' || step.status !== 'fail') return false
  if (STOCK_PREP_WRITE_MAY_HAVE_LANDED_REASONS.includes(step.reason) || applyStepUnconfirmed(step)) return true
  const partial = step.detail ? step.detail.partial : undefined
  if (partial === 1) return true
  return STOCK_PREP_WRITE_NEUTRAL_STOP_REASONS.includes(step.reason) && partial !== 0
}

/** The tally + the verdict. See `imported` on the report for why step 4 is excluded from it. */
export function summarizeProjectSync(
  steps: StockPreparationProjectSyncStepResult[],
  context: {
    pendingConfirmCount: number
    queuedDecisionCount: number
    planned: StockPreparationProjectSyncReport['planned']
    written: StockPreparationProjectSyncReport['written']
    missingComponents: StockPreparationProjectSyncReport['missingComponents']
    missingComponentsUnavailableReason: StockPreparationProjectSyncReport['missingComponentsUnavailableReason']
    /** PR-7: the batch-refresh counts the run saw; absent = none (every not-governed run). */
    refresh?: StockPreparationProjectSyncReport['refresh']
    /** 批次标识 BI-3: the run's pull-batch preview / outcome; absent = none (every run while the switch is off). */
    pullBatch?: StockPreparationProjectSyncReport['pullBatch']
  },
): StockPreparationProjectSyncReport {
  const failed = steps.find((step) => step.status === 'fail') ?? null
  const write = steps.find((step) => step.id === 'apply') ?? null
  const plan = steps.find((step) => step.id === 'dry-run') ?? null
  const imported = write?.status === 'ok' && write.reason === 'IMPORTED'
  const upToDate = write?.status === 'ok' && write.reason === 'ALREADY_UP_TO_DATE'

  let verdict: StockPreparationProjectSyncVerdict = 'not_run'
  if (imported) verdict = 'imported'
  else if (upToDate) verdict = 'already_up_to_date'
  else if (write?.reason === 'WRITE_SUCCEEDED_COUNTS_UNAVAILABLE') verdict = 'write_counts_unavailable'
  // ROWS ARE IN THE SHEET. Checked before `held`/`blocked` because a partial write is the one outcome
  // where the panel must not say "nothing changed" — see the verdict type's note.
  else if (write?.reason === 'WRITE_PARTIAL') verdict = 'partial'
  else if (write && STOCK_PREP_WRITE_HELD_REASONS.includes(write.reason)) verdict = 'held'
  else if (write && STOCK_PREP_WRITE_DECLINED_REASONS.includes(write.reason)) verdict = 'not_written'
  // PR-7: a suspended pull (at the preview, or refused at the apply) is human work for a puller, not a fault;
  // an awaiting-recovery project says so instead of 「这次没有导入成功」.
  else if (plan?.reason === 'PLAN_SUSPENDED' || write?.reason === 'WRITE_PULL_SUSPENDED') verdict = 'suspended'
  // PR-9 (R-77 ⑦): a written change awaiting its review (at the preview, or refused at the apply) — human work.
  else if (plan?.reason === 'PLAN_REVIEW_PENDING' || write?.reason === 'WRITE_REVIEW_PENDING') verdict = 'review_pending'
  else if (plan?.reason === 'PLAN_RECOVERY_PENDING' || write?.reason === 'WRITE_RECOVERY_PENDING') verdict = 'awaiting_recovery'
  // PR-8 review fix B1: a write that stopped after rows may have landed never reads 「数据没有变化」.
  else if (applyStepUnconfirmed(write)) verdict = 'write_unconfirmed'
  else if (applyStepMayHaveLanded(write)) verdict = 'interrupted'
  else if (steps.length > 0) verdict = 'blocked'

  return {
    steps,
    okCount: steps.filter((step) => step.status === 'ok').length,
    skipCount: steps.filter((step) => step.status === 'skip').length,
    failCount: steps.filter((step) => step.status === 'fail').length,
    totalSteps: STOCK_PREPARATION_PROJECT_SYNC_STEPS.length,
    imported,
    verdict,
    pendingConfirmCount: context.pendingConfirmCount,
    queuedDecisionCount: context.queuedDecisionCount,
    planned: context.planned,
    written: context.written,
    missingComponents: context.missingComponents,
    missingComponentsUnavailableReason: context.missingComponentsUnavailableReason,
    pass: failed === null,
    failedStepId: failed ? failed.id : null,
    refresh: context.refresh ?? null,
    ...(context.pullBatch ? { pullBatch: context.pullBatch } : {}),
  }
}

// ---------------------------------------------------------------------------
// the API surface the run drives (injectable, so the suite never touches fetch)
// ---------------------------------------------------------------------------

export interface StockPreparationProjectSyncPlan {
  status?: string
  canApply?: boolean
  dryRunToken?: string | null
  counts?: Record<string, number>
  evidence?: {
    expansion?: { rowsExpanded?: unknown; status?: unknown; [key: string]: unknown }
    plan?: { existingRows?: unknown; [key: string]: unknown }
    [key: string]: unknown
  }
  /**
   * Present ONLY when the request asked for it (`includeMissingComponents: true`) AND the plan hit at
   * least one `missing_component` row — the server omits the key rather than sending an empty one.
   * Untyped on purpose: this is the boundary `missingComponentsOf` clamps, not a shape this file
   * trusts.
   */
  missingComponents?: unknown
  /**
   * B1 — set ONLY by `createStockPreparationProjectSyncApi`'s `dryRun` itself, after it retried the
   * request without `includeMissingComponents` because the flagged request was refused. Not a server
   * field; a caller-supplied `StockPreparationProjectSyncApi` double in a test may set it directly to
   * exercise the report's handling of it without going through the retry.
   */
  missingComponentsUnavailableReason?: StockPreparationMissingComponentsUnavailableReason
  /**
   * PR-7: the values-free hold stanza a GOVERNED preview answers beside `evidence` (server refresh-lanes.cjs
   * `refreshHoldStanza`: `{ held, holdCount, confirmableCount, kinds, holdSetFingerprint }`); absent for every
   * not-governed preview. `refreshHoldOf` keeps only the two counts and a recognized reopen reason.
   */
  refreshHold?: unknown
  receivedArchive?: unknown
  restoredQuantityReviewContext?: unknown
  alreadyCoveredByDispatch?: unknown
  /** PR-7: the recovery stanza (`{ pending, openExecutions }`) of a preview answering `recovery_pending`. */
  refreshRecovery?: unknown
  /**
   * PR-9: the values-free review stanza (`{ pending, pendingReviews, blocksMint }`, server table-actions.cjs) of a
   * governed preview whose written change awaits review; absent otherwise. Read through `refreshReviewOf`.
   */
  refreshReview?: unknown
  /**
   * 批次标识 BI-3: the values-free pull-batch preview (`{ preview, wouldStamp, reason, gapRows? }`, server
   * stock-preparation-pull-batch-lanes.cjs `previewStanzaOf`), present only while the switch is on. Untyped at the
   * boundary: read through `parseStockPrepPullBatchPreview`.
   */
  pullBatch?: unknown
}

function receivedArchiveOf(plan: StockPreparationProjectSyncPlan | null): Pick<StockPreparationProjectSyncReport, 'receivedArchive'> {
  if (plan?.status !== 'suspended' || plan.canApply !== false || plan.dryRunToken !== null) return {}
  const { receivedArchive } = plan
  return receivedArchive === 'available' || receivedArchive === 'unavailable' ? { receivedArchive } : {}
}

function zeroHoldTrialProofOf(
  plan: StockPreparationProjectSyncPlan | null,
): Pick<StockPreparationProjectSyncReport, 'restoredQuantityReviewContext' | 'alreadyCoveredByDispatch'> {
  if (plan?.status !== 'suspended' || plan.canApply !== false || plan.dryRunToken !== null
    || !plan.refreshHold || typeof plan.refreshHold !== 'object' || Array.isArray(plan.refreshHold)) return {}
  const hold = plan.refreshHold as Record<string, unknown>
  if (hold.held !== true || hold.holdCount !== 0 || hold.confirmableCount !== 0) return {}
  const context = restoredQuantityReviewContextOf(plan.restoredQuantityReviewContext)
  if (!context) return {}
  return {
    restoredQuantityReviewContext: context,
    ...(plan.alreadyCoveredByDispatch === true && hold.holdSetFingerprint === null && plan.receivedArchive === undefined
      ? { alreadyCoveredByDispatch: true as const } : {}),
  }
}

function nonNegativeIntegerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/** How many material groups a plan writes under 「几条都留着」, and how many rows they are. */
export interface StockPreparationKeptDuplicates {
  groupCount: number
  rowCount: number
}

/** The server's refusal of a plan with kept duplicates the request did not acknowledge (409, before any write). */
export const STOCK_PREP_KEPT_DUPLICATES_REVIEW_REQUIRED_CODE = 'TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED'

/**
 * The plan's kept duplicates, read from `evidence.plan.duplicateExpandedKeyResolution` (server
 * stock-preparation-conflict-planner.cjs `compactDuplicateResolutionSummary`). The server leaves the stanza out when
 * no duplicate group exists, so an absent stanza is `none`. A PRESENT stanza must add up (counts that are
 * non-negative integers, at least two rows per group, as many listed policies as groups) or it is `unreadable`: a
 * number that cannot be trusted must not be shown to someone as what they are agreeing to.
 */
export function keptDuplicatesOf(
  plan: Pick<StockPreparationProjectSyncPlan, 'evidence'> | null | undefined,
): { state: 'none' | 'unreadable' } | ({ state: 'kept' } & StockPreparationKeptDuplicates) {
  const raw = plan?.evidence?.plan?.duplicateExpandedKeyResolution
  if (raw === undefined || raw === null) return { state: 'none' }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { state: 'unreadable' }
  const stanza = raw as { resolvedGroupCount?: unknown; resolvedRowCount?: unknown; resolvedPolicies?: unknown }
  const groupCount = nonNegativeIntegerOrNull(stanza.resolvedGroupCount)
  const rowCount = nonNegativeIntegerOrNull(stanza.resolvedRowCount)
  if (groupCount === null || rowCount === null) return { state: 'unreadable' }
  if (stanza.resolvedPolicies !== undefined
    && (!Array.isArray(stanza.resolvedPolicies) || stanza.resolvedPolicies.length !== groupCount)) return { state: 'unreadable' }
  if (groupCount === 0) return { state: rowCount === 0 ? 'none' : 'unreadable' }
  return rowCount >= groupCount * 2 ? { state: 'kept', groupCount, rowCount } : { state: 'unreadable' }
}

/** The four columns PLM names a part by, and the specification that its name carried (server stock-preparation-conflict-planner.cjs `heldIdentityChangesOf`). */
const STOCK_PREP_IDENTITY_FIELD_IDS = ['componentName', 'componentCode', 'material', 'sourceVersion', 'componentSpec'] as const

/**
 * Rows whose part kept its place but changed in one of these columns, how many rows changed in each, and in how many
 * of them a yes also empties the specification (absent: none). Next to them, both absent for none: the old rows of parts
 * with several lines that nobody can pair with today's lines, and those lines. A yes makes the rows inactive and adds the
 * lines blank.
 */
export interface StockPreparationIdentityChanges {
  rowCount: number
  fields: readonly { fieldId: typeof STOCK_PREP_IDENTITY_FIELD_IDS[number]; rowCount: number }[]
  clearedSpecCount?: number
  replacedRowCount?: number
  replacedLineCount?: number
}

/**
 * The held rows this run may ask about, read from `evidence.plan.identityChanges`, or null. Null as soon as any other
 * row is held too (a yes could not write anything then), and when the numbers do not add up: those are not shown to
 * anyone as what they are agreeing to, and the run treats the plan like every other held one.
 */
export function identityChangesOf(
  plan: Pick<StockPreparationProjectSyncPlan, 'counts' | 'evidence'> | null | undefined,
): StockPreparationIdentityChanges | null {
  const raw = plan?.evidence?.plan?.identityChanges
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const stanza = raw as { rowCount?: unknown; changedFieldCounts?: unknown; clearedSpecCount?: unknown; replacedRowCount?: unknown; replacedLineCount?: unknown; onlyHolds?: unknown }
  const noneWhenAbsent = (count: unknown): number | null => (count === undefined ? 0 : nonNegativeIntegerOrNull(count))
  const rowCount = nonNegativeIntegerOrNull(stanza.rowCount)
  const replacedRowCount = noneWhenAbsent(stanza.replacedRowCount)
  const replacedLineCount = noneWhenAbsent(stanza.replacedLineCount)
  if (stanza.onlyHolds !== true || rowCount === null || replacedRowCount === null || replacedLineCount === null) return null
  const heldCount = rowCount + replacedRowCount + replacedLineCount
  if (heldCount === 0 || heldCount !== plan?.counts?.manual_confirm || (replacedRowCount === 0) !== (replacedLineCount === 0)) return null
  const clearedSpecCount = noneWhenAbsent(stanza.clearedSpecCount)
  if (clearedSpecCount === null || clearedSpecCount > rowCount) return null
  const counts = stanza.changedFieldCounts
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null
  const entries = counts as Record<string, unknown>
  const fields = STOCK_PREP_IDENTITY_FIELD_IDS.filter((fieldId) => entries[fieldId] !== undefined)
    .map((fieldId) => ({ fieldId, rowCount: nonNegativeIntegerOrNull(entries[fieldId]) ?? 0 }))
  if ((fields.length === 0) !== (rowCount === 0) || fields.length !== Object.keys(entries).length) return null
  if (!fields.every((field) => field.rowCount > 0 && field.rowCount <= rowCount)) return null
  return {
    rowCount,
    fields,
    ...(clearedSpecCount > 0 ? { clearedSpecCount } : {}),
    ...(replacedRowCount > 0 ? { replacedRowCount, replacedLineCount } : {}),
  }
}

/** All the held rows that the pull itself asks about: for a sentence on the page, never for a yes. */
export function waitingIdentityRowsOf(plan: Pick<StockPreparationProjectSyncPlan, 'counts' | 'evidence'> | null | undefined): number {
  const raw = plan?.evidence?.plan?.identityChanges as { rowCount?: unknown; replacedRowCount?: unknown; replacedLineCount?: unknown } | null | undefined
  return Math.min(intOf(raw?.rowCount) + intOf(raw?.replacedRowCount) + intOf(raw?.replacedLineCount), intOf(plan?.counts?.manual_confirm))
}

/** The preview's two hold counts and an explicit reopen reason, or null when absent. */
export function refreshHoldOf(plan: { refreshHold?: unknown } | null | undefined): {
  holdCount: number | null
  confirmableCount: number | null
  reopenedReason?: typeof STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON
} | null {
  const raw = plan?.refreshHold
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const stanza = raw as { holdCount?: unknown; confirmableCount?: unknown; reopenedReason?: unknown }
  return {
    holdCount: nonNegativeIntegerOrNull(stanza.holdCount),
    confirmableCount: nonNegativeIntegerOrNull(stanza.confirmableCount),
    ...(stanza.reopenedReason === STOCK_PREP_PROTECTED_SPEC_CHANGE_REASON ? { reopenedReason: stanza.reopenedReason } : {}),
  }
}

/** PR-9: the preview's review stanza — one integer and one boolean (never anything else), or null when absent. */
export function refreshReviewOf(plan: { refreshReview?: unknown } | null | undefined): { pendingReviews: number | null; blocksMint: boolean } | null {
  const raw = plan?.refreshReview
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const stanza = raw as { pendingReviews?: unknown; blocksMint?: unknown }
  return { pendingReviews: nonNegativeIntegerOrNull(stanza.pendingReviews), blocksMint: stanza.blocksMint === true }
}

/** PR-7: the preview's recovery stanza, as one integer, or null when absent. */
export function refreshRecoveryOf(plan: { refreshRecovery?: unknown } | null | undefined): { openExecutions: number | null } | null {
  const raw = plan?.refreshRecovery
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return { openExecutions: nonNegativeIntegerOrNull((raw as { openExecutions?: unknown }).openExecutions) }
}

export interface StockPreparationProjectSyncApplyResult {
  status?: string
  apply?: { counts?: Record<string, number>; written?: number }
  /**
   * #6475 — the values-free digest of the (tenant, action, source) this apply read
   * (http-routes.cjs `stockPreparationSourceScopeDigest`). Handed back to step ④ verbatim, which
   * refuses rather than archive a source other than this one. Untyped at the boundary: read through
   * `sourceScopeDigestOf`.
   */
  sourceScopeDigest?: unknown
  /**
   * #6475 round 2 — the values-free digest of WHAT this apply read (stock-preparation-table-actions.cjs
   * `stockPreparationSourceContentDigest`). Handed back to step ④ verbatim, which refuses rather than
   * archive content the source no longer has or the sheet does not hold. Read through
   * `sourceContentDigestOf`.
   */
  sourceContentDigest?: unknown
  /**
   * 批次标识 BI-3: how the write was recorded (`{ stamped, label, batchNo, joined, createdRowCount }` or
   * `{ stamped: false, reason, gapRows? }`), present only while the switch is on. Untyped at the boundary: read through
   * `parseStockPrepPullBatchOutcome`.
   */
  pullBatch?: unknown
}

/** The digest's one wire shape; anything else is treated as absent, never forwarded. */
export const STOCK_PREPARATION_SOURCE_SCOPE_DIGEST_PATTERN = /^[0-9a-f]{32}$/

export function sourceScopeDigestOf(value: unknown): string | null {
  return typeof value === 'string' && STOCK_PREPARATION_SOURCE_SCOPE_DIGEST_PATTERN.test(value) ? value : null
}

/** The content digest has the same one wire shape (32 lowercase hex); anything else is absent. */
export function sourceContentDigestOf(value: unknown): string | null {
  return typeof value === 'string' && STOCK_PREPARATION_SOURCE_SCOPE_DIGEST_PATTERN.test(value) ? value : null
}

/** What step ④ hands the archive call besides the project number. */
export interface StockPreparationProjectSyncArchiveOptions {
  /** Step ③'s `sourceScopeDigest`, when it answered one. */
  sourceScopeDigest?: string
  /** Step ③'s `sourceContentDigest`, when it answered one. */
  sourceContentDigest?: string
}

export interface StockPreparationProjectSyncArchiveResult {
  status?: string
  persisted?: boolean
  created?: Record<string, number>
  registeredIntakeAvailable?: unknown
}

// ---------------------------------------------------------------------------
// R67 ④ — 试算 through the background job lane
// ---------------------------------------------------------------------------
//
// WHY. A dry run for one project is ~1,400 serial PLM reads; on a slow customer PLM the synchronous
// request outlives nginx's 60 s proxy timeout, the browser gets a 504 while the server finishes the
// work anyway, the result is lost, and the operator's retry doubles the PLM load. So the default
// client ENQUEUES (`POST …/dry-run-jobs`, 202) and POLLS the caller's job for the project
// (`GET …/dry-run-jobs?projectNo=`) at the large-BOM lane's interval. What `dryRun` resolves to is
// unchanged: the server stores the synchronous route's exact payload (dry-run token included), and a
// failed job carries the synchronous route's exact status + code — so `classifyPlanStep`, the
// rendering and the apply handoff below do not know which lane answered.
//
// LEAVING DOES NOT CANCEL. `signal` only stops THIS page polling; the job runs to completion on the
// server. A press while this caller's own trial of the project is still running ATTACHES to it (the
// enqueue answers 409 `ownJob: true`) instead of starting a second PLM read.

/** The large-BOM lane's poll interval (largeBomPull.ts). */
export const STOCK_PREPARATION_DRY_RUN_JOB_POLL_INTERVAL_MS = 2000
/** 30 minutes of polls — the server keeps a finished job exactly as long as its dry-run token lives. */
export const STOCK_PREPARATION_DRY_RUN_JOB_MAX_POLLS = 900
/** Consecutive transport failures a poll tolerates before the run reports a read failure. */
export const STOCK_PREPARATION_DRY_RUN_JOB_MAX_POLL_ERRORS = 3
export const STOCK_PREPARATION_DRY_RUN_JOB_IN_PROGRESS_CODE = 'STOCK_PREPARATION_DRY_RUN_JOB_IN_PROGRESS'
export const STOCK_PREPARATION_DRY_RUN_JOB_INTERRUPTED_CODE = 'STOCK_PREPARATION_DRY_RUN_JOB_INTERRUPTED'
/** The one answer on which the client falls back to the synchronous route: no durable job store. */
export const STOCK_PREPARATION_DRY_RUN_JOB_STORE_UNAVAILABLE_CODE = 'STOCK_PREPARATION_DRY_RUN_JOB_STORE_UNAVAILABLE'
export const STOCK_PREPARATION_DRY_RUN_POLL_STOPPED_CODE = 'STOCK_PREPARATION_DRY_RUN_POLL_STOPPED'
export const STOCK_PREPARATION_DRY_RUN_POLL_BUDGET_EXCEEDED_CODE = 'STOCK_PREPARATION_DRY_RUN_POLL_BUDGET_EXCEEDED'

/** Values-free progress, fired once per poll while the job runs. */
export interface StockPreparationDryRunProgress {
  /** Server-measured time since the job started. */
  elapsedMs: number
  /** True when this call picked up a job that was already running for the project. */
  attached: boolean
}

export interface StockPreparationDryRunOptions {
  onProgress?: (progress: StockPreparationDryRunProgress) => void
  /** Stops polling (the job keeps running server-side). */
  signal?: AbortSignal
  /** Real `setTimeout` in production; an instant resolver in tests. */
  wait?: (ms: number) => Promise<void>
  pollIntervalMs?: number
  maxPolls?: number
}

/** The caller's background dry run for one project, as a re-attach probe sees it. */
export interface StockPreparationDryRunJobSnapshot {
  status: 'running' | 'succeeded' | 'failed'
  elapsedMs: number
  restoredQuantityReviewContext?: string
  alreadyCoveredByDispatch?: true
}

export interface StockPreparationProjectSyncApi {
  /** Options are R67 ④'s progress / stop-polling seam; a double may ignore them. */
  dryRun(projectNo: string, options?: StockPreparationDryRunOptions): Promise<StockPreparationProjectSyncPlan>
  /**
   * R67 ④: the caller's background dry run for this project, or null when there is none — what a
   * remounted page uses to show that a trial it started earlier is still reading PLM. Optional, so an
   * injected double need not implement it (and a mount with one makes no extra request).
   */
  dryRunJobStatus?(projectNo: string): Promise<StockPreparationDryRunJobSnapshot | null>
  /** An optional private read, performed only after the latest zero-hold trial asks for it. */
  readChangePlanForReview?(projectNo: string): Promise<unknown>
  readLatestQuantityReview?(projectNo: string, sheetId: string, current: () => boolean): Promise<RestoredQuantityReview[] | null>
  reconcile(projectNo: string): Promise<StockPreparationReconcileAnswer>
  /**
   * `options` is passed ONLY after the operator accepted the plan's kept duplicates or its renamed parts, so every
   * other apply is the two-argument call it always was.
   */
  apply(
    projectNo: string,
    dryRunToken: string,
    options?: StockPreparationWriteAcknowledgements,
  ): Promise<StockPreparationProjectSyncApplyResult>
  /**
   * `options` is passed ONLY when step ③ answered a digest, so a double written against the old
   * one-argument shape sees exactly the call it always did.
   */
  archive(projectNo: string, options?: StockPreparationProjectSyncArchiveOptions): Promise<StockPreparationProjectSyncArchiveResult>
}

/** What the operator said yes to, in the request's own names. */
export interface StockPreparationWriteAcknowledgements {
  acceptDuplicateResolution?: true
  acceptIdentityUpdates?: true
  /** Go with `acceptIdentityUpdates`: how many specifications the operator was told this empties, and how many old rows it makes inactive. Absent for none. */
  clearedSpecCount?: number
  replacedRowCount?: number
}

/** The operator's yes to the shown rows, as the server asks for it. */
export function identityUpdatesYes(
  { clearedSpecCount, replacedRowCount }: { clearedSpecCount?: number; replacedRowCount?: number },
): StockPreparationWriteAcknowledgements {
  return { acceptIdentityUpdates: true, ...(clearedSpecCount ? { clearedSpecCount } : {}), ...(replacedRowCount ? { replacedRowCount } : {}) }
}

/** The reconcile's counts, and the held rows it could not put on 「数据冲突确认」 (counts per conflict type). */
export interface StockPreparationReconcileAnswer {
  counts?: Record<string, number>
  evidence?: { outOfScopeManualConfirm?: unknown; anonymousHoldIdentity?: unknown }
}

/** HTTP status + clamped error code of a failed call. Never carries a server message. */
export class StockPreparationProjectSyncCallError extends Error {
  status: number

  /** The server's own error code, when it is identifier-shaped. Null otherwise. */
  code: string | null

  /** The server's `details.target` / `details.reason`, when lower_snake-shaped (`clampErrorDetailToken`). */
  detailTarget: string | null

  detailReason: string | null

  /**
   * The server's `details.partial`, TRI-STATE (review round 2): `true` = a host write was attempted, so
   * rows may have landed; `false` = the server positively reports that no host write was issued; `null`
   * = not reported (unknown). Only the literal booleans count; anything else is `null`.
   */
  detailPartial: boolean | null

  /**
   * PR-7: the server's `details.holdCount` on a batch-refresh refusal (STOCK_PREP_PULL_SUSPENDED) — a non-negative
   * integer, else null. Never the `kinds` map beside it.
   */
  detailHoldCount: number | null

  /** PR-9: the server's `details.pendingReviews` on 409 STOCK_PREP_REFRESH_REVIEW_PENDING — a non-negative integer, else null. */
  detailPendingReviews: number | null

  /** True when the transport succeeded and the payload was not this API's envelope. */
  malformed: boolean

  /** True when the call failed and its body was not this API's envelope (an error page, a cut-off answer). */
  unreadable: boolean

  constructor(
    status: number,
    route: string,
    options: { code?: string | null; malformed?: boolean; unreadable?: boolean; detailTarget?: string | null; detailReason?: string | null; detailPartial?: unknown; detailHoldCount?: unknown; detailPendingReviews?: unknown } = {},
  ) {
    super(`stock-preparation project sync call failed (${route} -> ${status})`)
    this.name = 'StockPreparationProjectSyncCallError'
    this.status = status
    this.code = options.code ?? null
    this.detailTarget = clampErrorDetailToken(options.detailTarget)
    this.detailReason = clampErrorDetailToken(options.detailReason)
    this.detailPartial = options.detailPartial === true ? true : (options.detailPartial === false ? false : null)
    this.detailHoldCount = typeof options.detailHoldCount === 'number' && Number.isInteger(options.detailHoldCount) && options.detailHoldCount >= 0
      ? options.detailHoldCount
      : null
    this.detailPendingReviews = typeof options.detailPendingReviews === 'number' && Number.isInteger(options.detailPendingReviews) && options.detailPendingReviews >= 0
      ? options.detailPendingReviews
      : null
    this.malformed = options.malformed === true
    this.unreadable = options.unreadable === true
  }
}

function statusOf(error: unknown): number {
  return error instanceof StockPreparationProjectSyncCallError ? error.status : 0
}

function codeOf(error: unknown): string | null {
  return error instanceof StockPreparationProjectSyncCallError ? error.code : null
}

/**
 * The write was sent and this server's own answer never came: nothing arrived, it could not be read (any 4xx but a 409
 * refused the request, readable or not), or a gateway answered in its place (502 / 503 / 504 without this server's code). An apply reads the whole BOM again, so on a slow
 * PLM the gateway can give up while the server goes on writing.
 *
 * Also a token that is already gone. When the connection drops before an answer, the browser itself sends the request
 * again; the first copy used the token and may have written, the second gets this code. `expired` is the server's word
 * that nobody had used the token, so that one is a plain refusal.
 *
 * Two more refusals such a second copy can get: a source-read authorization that is already spent (it covers one run,
 * and that run may be the first copy), and a 409 whose code did not arrive, which can be any of the above.
 */
function writeAnswerLost(error: unknown): boolean {
  const reason = error instanceof StockPreparationProjectSyncCallError ? error.detailReason : null
  if (codeOf(error) === 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID') return reason !== 'expired'
  if (codeOf(error) === 'B2A_AUTHORIZATION_INVALID') return reason === 'operation_already_consumed'
  if (codeOf(error) !== null) return false
  if (isMalformed(error) || [0, 409, 502, 503, 504].includes(statusOf(error))) return true
  return error instanceof StockPreparationProjectSyncCallError && error.unreadable && error.status >= 500
}

function isMalformed(error: unknown): boolean {
  return error instanceof StockPreparationProjectSyncCallError && error.malformed
}

/** The flag-off answer from mvp-persist. A correct deployment state, not a fault. */
export const BATCH_ARCHIVE_DISABLED_CODE = 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_DISABLED'

// These three exact names also appear in the archive log. Keep the other steps' code filter unchanged.
const ARCHIVE_SOURCE_NOT_FOUND_CODE = 'ExternalSystemNotFoundError'

function clampArchiveErrorCode(value: unknown): string | null {
  if (value === ARCHIVE_SOURCE_NOT_FOUND_CODE || value === 'ExternalSystemValidationError' || value === 'ExternalSystemConflictError') {
    return value
  }
  return clampErrorCode(value)
}

/**
 * #6475 — THE ARCHIVE'S OWN REFUSALS, BY SERVER CODE. Before this every one of them rendered as the
 * same 「存档没成功,再同步一次通常就补上了」, which is false for most of them: re-syncing builds no
 * snapshot table, adds no missing column, re-activates no source, gives an account no tenant, rewrites
 * no kept record and completes no half-written one. The server codes are unchanged except the one
 * #6475 added (SOURCE_BINDING_SPLIT); what changes is the step's status and the sentence it points at.
 *
 * ONE SKIP, AND ONLY ONE. A SKIP says "nothing is wrong, this sync just has no batch". That is true of
 * exactly one refusal here. Other failures leave the snapshot archive unconfirmed for a
 * reason somebody has to act on, so it is a FAIL — non-fatal, the import still reads as done.
 *
 *   PERSIST_TARGET_NOT_PROVISIONED (409)      the four snapshot tables were never built for this
 *       tenant (only `POST …/stock-preparation/mvp/ensure` builds them; a customer-pack install and
 *       a project-sheet create do not). SKIP — a deployment state, like the flag being off.
 *   PERSIST_IDEMPOTENCY_CONFLICT (409)        the snapshot ledger already holds rows that do not match
 *       this persist. FAIL. The code alone covers states that are NOT "a copy was kept": a project
 *       ledger with two rows for one project (`project`/`duplicate_key` — checked on EVERY persist,
 *       permanent, no repair path), and, under the opt-in creation-hour batch rule, a batch id that is
 *       already kept with DIFFERENT lines (`snapshot_batch`/`content_mismatch`): a corrected BOM that
 *       adds no newer material, or a BOM that went back to an older batch's hour while a newer batch
 *       is kept. The batch id is the newest material's CREATION hour, not the wall clock, so "the next
 *       hour" never comes. #6475 round 2: a sheet edit (备注 and the other columns people own) or a
 *       sync that only rewrote sheet cells no longer lands here — the archive recognises the batch it
 *       already kept and answers BATCH_ALREADY_ARCHIVED. Nothing was stored in either case above; the
 *       details ride to the step detail.
 *   PERSIST_EXISTING_BATCH_INCOMPLETE (409)   a copy under this batch identity was left half-written
 *       (a pre-P4 crash or an external delete). FAIL. The server never patches it on its own, and an
 *       unchanged BOM keeps the same batch id, so it repeats until an administrator runs the one-shot,
 *       owner-controlled repair (stock-preparation-sync-run-repair-once.cjs — not an HTTP route).
 *   TARGET_SCHEMA_INCOMPLETE (422)            a snapshot table lacks template columns → mvp/repair.
 *   TARGET_SCHEMA_UNAVAILABLE (503)           the column read itself failed → retry / check the host.
 *   TABLE_ACTION_SOURCE_NOT_ACTIVE (409)      the archive requires the bound source to be active (the
 *       trial and the write do not). Since #6475 round 1 the split check below runs FIRST, so this
 *       now names the source step ③ itself read — and whether to re-enable it or rebind away from it
 *       is an administrator's call, which is what the copy says.
 *   TENANT_REQUIRED (400)                     the request reached the archive with no tenant at all.
 *       The archive's tenant is the principal's `user.tenantId` (http-routes.cjs
 *       `resolveAuthUserTenantId`): the verified claim when the token carries one, and — while the
 *       tenant-claim door (MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED) is off, which is the default —
 *       the `x-tenant-id` header `apiFetch` attaches when it does not (utils/api.ts `authHeaders`: the
 *       session org, the page's stored tenant hint, or the URL's `?tenantId=`). So it is NOT "the
 *       signed-in account only, never the page": this answer means neither was present.
 *   STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT (409)  the archive would have read a different source
 *       than the one step ③ wrote from (the action is bound differently per workspace) — or would have
 *       been credited to a different tenant than ③'s write — so it read and stored nothing. FAIL →
 *       make the bindings agree; if they already do, the tenant is the administrator's to look at.
 *   STOCK_PREPARATION_MVP_SOURCE_PROJECT_NOT_FOUND (404)  the archive's re-read of the SAME source no
 *       longer finds the project. FAIL → sync again; if step ① agrees, the source no longer has it.
 *   STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY (409)  the archive's own recomputed plan still
 *       holds rows (it does not reuse the trial's confirmed decisions or stored rules — see
 *       stock-preparation-mvp-persist-duplicate-hold-gate.test.cjs). FAIL.
 *   STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH (409)  #6475 round 2: what the archive would keep is
 *       not what step ③ wrote — `source_changed_since_write` (the source changed after the write) or
 *       `sheet_not_settled` (the sheet does not hold everything step ③ read: rows ③ could not write,
 *       or a PLM cell edited by hand since). Nothing was stored. FAIL → sync again; a row ③ keeps
 *       failing is fixed first.
 *
 * 客户反馈 2026-10-21 9b — the refusals that still fell through to BATCH_ARCHIVE_FAILED, whose copy
 * promised 「再同步一次通常就补上了」 (each verified against plugin-integration-core/lib on the base):
 *   STOCK_PREPARATION_MVP_SOURCE_EXPANSION_BOUNDED (409)  stock-preparation-table-actions.cjs: the
 *       archive's own re-expansion reached the large-BOM bounds. The archive keeps only a BOM it can
 *       expand on the spot; re-syncing the same BOM meets the same bound. FAIL.
 *   PERSIST_PROJECT_POINTER_STALE (409)       stock-preparation-sync-run-persist.cjs: the project's
 *       live pointer does not cover this batch (`stale_pointer` / `pointer_unresolvable`). The persist
 *       fails closed and never moves the pointer on its own; the owner-controlled one-shot repair
 *       (stock-preparation-sync-run-repair-once.cjs) is what advances a provably stale one. FAIL.
 *   PERSIST_VERSION_NOT_MONOTONIC (422)       same file: the project's batch-version history could not
 *       be proven (`history_unprovable`) or does not increase (`not_monotonic`). Fail closed; an
 *       administrator reads the snapshot ledger. FAIL.
 * and two classified by HTTP status, AFTER the code table (a coded answer always wins):
 *   503 with no mapped code                   the server (or a host capability the archive needs, e.g.
 *       STOCK_PREPARATION_MVP_PROVISIONING_API_UNAVAILABLE) answered "unavailable". FAIL →
 *       BATCH_ARCHIVE_SERVICE_UNAVAILABLE. Review round 1: a CODE-LESS 502 or 504 (a gateway in front
 *       of the server) lands there too. A 504 may still have kept the batch server-side, which is why
 *       that copy says "not confirmed" and that the next sync reports an already-kept batch as such.
 *   404 with ExternalSystemNotFoundError or no usable code. The archive does not carry the page's
 *       workspace hint (http-routes.cjs `tableActionMvpPersist` → `loadTableActionSourceAdapter`): it
 *       uses the action's own workspace, or the binding's single matched workspace when exactly one
 *       binding applies, and otherwise the tenant-wide row only (external-systems.cjs
 *       `selectScopedRow` never widens a null workspace). So a source the trial found under the page's
 *       workspace CAN be invisible to it — the copy says "most common cause", not "the cause". FAIL →
 *       BATCH_ARCHIVE_SOURCE_SYSTEM_NOT_FOUND. A 404 WITH a code (SOURCE_PROJECT_NOT_FOUND) is not this.
 *
 * Every other refusal keeps BATCH_ARCHIVE_FAILED, whose copy no longer promises a re-sync fixes it.
 * The flag-off code and 401/403 are classified by the caller before this table is consulted, exactly
 * as before.
 */
export const STOCK_PREP_ARCHIVE_REFUSAL_OUTCOMES: Readonly<Record<string, {
  status: Exclude<StockPreparationProjectSyncStepStatus, 'pending' | 'ok'>
  reason: StockPreparationProjectSyncReason
}>> = Object.freeze({
  PERSIST_TARGET_NOT_PROVISIONED: Object.freeze({ status: 'skip' as const, reason: 'BATCH_ARCHIVE_TABLES_NOT_PROVISIONED' as const }),
  PERSIST_IDEMPOTENCY_CONFLICT: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_LEDGER_CONFLICT' as const }),
  PERSIST_EXISTING_BATCH_INCOMPLETE: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_PREVIOUS_INCOMPLETE' as const }),
  TARGET_SCHEMA_INCOMPLETE: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_SCHEMA_INCOMPLETE' as const }),
  TARGET_SCHEMA_UNAVAILABLE: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_SCHEMA_UNAVAILABLE' as const }),
  TABLE_ACTION_SOURCE_NOT_ACTIVE: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_SOURCE_NOT_ACTIVE' as const }),
  TENANT_REQUIRED: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_TENANT_REQUIRED' as const }),
  STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_SOURCE_BINDING_SPLIT' as const }),
  STOCK_PREPARATION_MVP_SOURCE_PROJECT_NOT_FOUND: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_SOURCE_PROJECT_NOT_FOUND' as const }),
  STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_PLAN_NOT_READY' as const }),
  STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_SYNC_PARITY_MISMATCH' as const }),
  STOCK_PREPARATION_MVP_SOURCE_EXPANSION_BOUNDED: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_LARGE_BOM_BOUNDED' as const }),
  PERSIST_PROJECT_POINTER_STALE: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_POINTER_STALE' as const }),
  PERSIST_VERSION_NOT_MONOTONIC: Object.freeze({ status: 'fail' as const, reason: 'BATCH_ARCHIVE_VERSION_HISTORY' as const }),
})

/**
 * Step ④'s outcome for a refused archive call. Same precedence the run always had — the flag-off code
 * first, then 401/403 — and only then the per-code table above; then (9b) a 503 the table did not
 * name, then a source-system or code-less 404; anything else is the generic FAIL.
 * Own-property lookup only, so a code that happens to name an Object.prototype key falls through.
 */
export function classifyArchiveFailure(
  status: number,
  code: string | null,
): { status: Exclude<StockPreparationProjectSyncStepStatus, 'pending' | 'ok'>; reason: StockPreparationProjectSyncReason } {
  if (code === BATCH_ARCHIVE_DISABLED_CODE) return { status: 'skip', reason: 'BATCH_ARCHIVE_DISABLED' }
  if (status === 401 || status === 403) return { status: 'skip', reason: 'BATCH_ARCHIVE_NOT_PERMITTED' }
  if (code && Object.prototype.hasOwnProperty.call(STOCK_PREP_ARCHIVE_REFUSAL_OUTCOMES, code)) {
    const outcome = STOCK_PREP_ARCHIVE_REFUSAL_OUTCOMES[code]
    return { status: outcome.status, reason: outcome.reason }
  }
  // Review round 1: a gateway answer (502 / 504) with no code is the same "not answered normally" as
  // a 503 — the plan-read classifier above already groups every 5xx as the transient bucket.
  if (status === 503 || (!code && (status === 502 || status === 504))) {
    return { status: 'fail', reason: 'BATCH_ARCHIVE_SERVICE_UNAVAILABLE' }
  }
  if (status === 404 && (!code || code === ARCHIVE_SOURCE_NOT_FOUND_CODE)) {
    return { status: 'fail', reason: 'BATCH_ARCHIVE_SOURCE_SYSTEM_NOT_FOUND' }
  }
  return { status: 'fail', reason: 'BATCH_ARCHIVE_FAILED' }
}

/** The exact 400 code `normalizeTableActionBody` answers for an unrecognized dry-run body key (http-routes.cjs:1743-1753). */
export const MISSING_COMPONENTS_UNSUPPORTED_CODE = 'TABLE_ACTION_REQUEST_INVALID'

/**
 * B1 — does this dry-run failure mean "the `includeMissingComponents` flag itself was refused",
 * as opposed to an ordinary dry-run failure (bad project number, transport error, …) that a retry
 * without the flag would not fix either? Two, and only two, cases:
 *
 *   400 `TABLE_ACTION_REQUEST_INVALID` — this deployment's `VALID_TABLE_ACTION_DRY_RUN_BODY_KEYS`
 *     does not list `includeMissingComponents` yet (the server-side W3a PR has not merged here).
 *   403 with an `OPERATOR_SCOPE_*` code — the opt-in's own operator-scope gate refused this caller
 *     (no tenant claim, or a platform-admin with none at all).
 *
 * Anything else (a 404 project-not-found, a 500, a malformed envelope, …) is a REAL dry-run failure
 * and must surface as one, not be swallowed into a silent flag-less retry.
 */
function missingComponentsFallbackReason(error: unknown): StockPreparationMissingComponentsUnavailableReason | null {
  if (!(error instanceof StockPreparationProjectSyncCallError)) return null
  if (error.status === 400 && error.code === MISSING_COMPONENTS_UNSUPPORTED_CODE) return 'server_unsupported'
  if (error.status === 403 && typeof error.code === 'string' && error.code.startsWith('OPERATOR_SCOPE_')) return 'scope_denied'
  return null
}

// ---------------------------------------------------------------------------
// the run
// ---------------------------------------------------------------------------

/** What a plan writes only on a yes that names it: rows kept apart, and rows that changed in PLM. */
export interface StockPreparationWriteNotes {
  keptDuplicates?: StockPreparationKeptDuplicates
  identityChanges?: StockPreparationIdentityChanges
}

/**
 * The operator's answer to `confirmWrite`. `true` is a yes to the ordinary preview ONLY. A plan with kept duplicates
 * or renamed parts needs the second form, a yes that names the numbers the prompt had on screen, so a prompt that
 * never said them (or said other ones) cannot be mistaken for consent.
 */
export type StockPreparationWriteAnswer = boolean | ({ confirmed: true } & StockPreparationWriteNotes)

/** Is this the same note: the same rows, changed in the same columns? */
function sameIdentityChanges(named: StockPreparationIdentityChanges | undefined, shown: StockPreparationIdentityChanges): boolean {
  return named?.rowCount === shown.rowCount && named.clearedSpecCount === shown.clearedSpecCount
    && named.replacedRowCount === shown.replacedRowCount && named.replacedLineCount === shown.replacedLineCount
    && named.fields.length === shown.fields.length
    && named.fields.every((field, index) => field.fieldId === shown.fields[index].fieldId && field.rowCount === shown.fields[index].rowCount)
}

/**
 * Ask about a plan's kept duplicates and renamed parts (`null`: the numbers of the kept ones could not be read) and
 * say why nothing may be written, or `null` when the yes names exactly the numbers shown. The large-BOM channel
 * (largeBomPull.ts) asks through it too.
 */
export async function writeNotesStop(
  notes: StockPreparationWriteNotes | null,
  ask: ((notes: StockPreparationWriteNotes) => Promise<StockPreparationWriteAnswer> | StockPreparationWriteAnswer) | undefined,
) {
  if (!notes) return 'WRITE_KEPT_DUPLICATES_UNREADABLE' as const
  const { keptDuplicates: kept, identityChanges: renamed } = notes
  if (!ask) return renamed ? 'WRITE_IDENTITY_CHANGES_NOT_SHOWN' as const : 'WRITE_KEPT_DUPLICATES_NOT_SHOWN' as const
  const answer = await ask({ ...notes })
  if (!answer) return renamed ? 'WRITE_IDENTITY_CHANGES_DECLINED' as const : 'WRITE_KEPT_DUPLICATES_DECLINED' as const
  const named = answer !== true && answer.confirmed === true ? answer : null
  if (renamed && !sameIdentityChanges(named?.identityChanges, renamed)) return 'WRITE_IDENTITY_CHANGES_NOT_SHOWN' as const
  return kept && (named?.keptDuplicates?.groupCount !== kept.groupCount || named.keptDuplicates.rowCount !== kept.rowCount)
    ? 'WRITE_KEPT_DUPLICATES_NOT_SHOWN' as const : null
}

/**
 * The held rows the reconcile could not put on 「数据冲突确认」, counted per conflict type. Renamed parts and rows that
 * nobody can pair are counted apart: the pull asks about those itself once nothing else is held.
 */
function heldWithoutPageOf(evidence: StockPreparationReconcileAnswer['evidence']) {
  const anonymous = evidence?.anonymousHoldIdentity as { deferredByFamily?: unknown } | null | undefined
  const byType = [evidence?.outOfScopeManualConfirm, anonymous?.deferredByFamily]
    .flatMap((counts) => (counts && typeof counts === 'object' ? Object.entries(counts) : []))
  const { component_identity_conflict: renamed = 0, unmatched_duplicate_row: unmatched = 0, ...withoutPage } = Object.fromEntries(byType.filter(([type, count]) => (
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(type) && intOf(count) > 0))) as Record<string, number>
  return { identityRows: renamed + unmatched, withoutPage }
}

/**
 * S2 (ADR adr-stock-prep-project-sheets-20261008 §4, R-36) — the ONE optional seam the project-sheet
 * flow needs inside the run: 「预览『将写入 N 行』→ 确认 → apply」 for a sheet that was just created.
 * Asked once, after a plan that WOULD write (not held, token in hand) and before the write. Anything
 * but `true` writes nothing: the write step SKIPs with `WRITE_NOT_CONFIRMED` and the archive is not
 * attempted. Without the hook the run is exactly what it always was — every existing caller passes none.
 */
export interface StockPreparationProjectSyncHooks {
  /**
   * 批次标识 BI-3 (planner decision P-4): the second argument carries the dry run's pull-batch preview (`null` when the
   * plan had none), so the create path's write prompt can say whether the write will be recorded as a batch.
   * The notes are present only when the plan writes 「几条都留着」 groups or renamed parts; see `StockPreparationWriteAnswer`.
   */
  confirmWrite?: (
    planned: NonNullable<StockPreparationProjectSyncReport['planned']>,
    context?: { pullBatch: StockPrepPullBatchPreview | null } & StockPreparationWriteNotes,
  ) => Promise<StockPreparationWriteAnswer> | StockPreparationWriteAnswer
  /**
   * S2 fix round 1: the run is on a PROJECT SHEET (the project-sheet flow sets it). Only then does a
   * refusal code that both sheet kinds can answer (`TARGET_SCHEMA_INCOMPLETE`) read in its
   * project-sheet wording; see `STOCK_PREP_PROJECT_SHEET_ONLY_REFUSAL_REASONS`.
   */
  projectSheet?: boolean
  /** R67 ④: forwarded to `api.dryRun` — progress and the stop-polling signal. Absent = the old call. */
  dryRun?: StockPreparationDryRunOptions
}

/**
 * Walk the four steps for ONE project number. `onStep` fires after each so the panel can render
 * progress rather than a spinner — a run that stops at the plan must still show the plan's counts.
 *
 * The project number is the operator's own input, passed straight through as the single allowlisted
 * action parameter (`parameters.projectNo`, the only key the server accepts).
 */
export async function runStockPreparationProjectSync(
  api: StockPreparationProjectSyncApi,
  projectNo: string,
  onStep?: (step: StockPreparationProjectSyncStepResult) => void,
  hooks: StockPreparationProjectSyncHooks = {},
): Promise<StockPreparationProjectSyncReport> {
  const steps: StockPreparationProjectSyncStepResult[] = []
  let pendingConfirmCount = 0
  let queuedDecisionCount = 0
  let planned: StockPreparationProjectSyncReport['planned'] = null
  let written: StockPreparationProjectSyncReport['written'] = null
  let missingComponents: StockPreparationProjectSyncReport['missingComponents'] = null
  let missingComponentsUnavailableReason: StockPreparationProjectSyncReport['missingComponentsUnavailableReason'] = null
  // PR-7: the batch-refresh counts this run saw (null for every not-governed run).
  let refresh: StockPreparationProjectSyncReport['refresh'] = null
  // 批次标识 BI-3: the plan's preview and the apply's answer (both null on every run while the switch is off).
  let pullBatchPreview: StockPrepPullBatchPreview | null = null
  let pullBatchOutcome: StockPrepPullBatchOutcome | null = null

  function record(step: StockPreparationProjectSyncStepResult): StockPreparationProjectSyncStepResult {
    steps.push(step)
    if (onStep) onStep(step)
    return step
  }

  function done(): StockPreparationProjectSyncReport {
    return summarizeProjectSync(steps, {
      pendingConfirmCount,
      queuedDecisionCount,
      planned,
      written,
      missingComponents,
      missingComponentsUnavailableReason,
      refresh,
      ...(pullBatchPreview || pullBatchOutcome ? { pullBatch: { preview: pullBatchPreview, outcome: pullBatchOutcome } } : {}),
    })
  }

  // ---- 1. 试算 -------------------------------------------------------------
  let plan: StockPreparationProjectSyncPlan | null = null
  let planStep: StockPreparationProjectSyncStepResult
  try {
    plan = await (hooks.dryRun ? api.dryRun(projectNo, hooks.dryRun) : api.dryRun(projectNo))
    const preview = classifyPlanStep(1, plan)
    // A partial list has no reliable counts, confirmation queue or missing-parts list.
    if (preview.reason === 'READ_PAGE_INCOMPLETE') {
      record(preview)
      return done()
    }
    planned = plannedCountsOf(plan?.counts)
    pendingConfirmCount = planned.manualConfirm
    // Read straight off the plan, NOT off `classifyPlanStep`'s result — see the type's doc comment.
    missingComponents = missingComponentsOf(plan)
    // B1: `dryRun`'s own retry-without-the-flag fallback marks the plan it hands back, if it had to
    // use it. `missingComponents` is `null` in that branch by construction (the retried request never
    // asked for the key), so this reason is the ONLY signal the panel has for WHY.
    missingComponentsUnavailableReason = missingComponentsUnavailableReasonOf(plan?.missingComponentsUnavailableReason)
    pullBatchPreview = parseStockPrepPullBatchPreview(plan?.pullBatch)
    const hold = refreshHoldOf(plan)
    const recovery = refreshRecoveryOf(plan)
    if (hold || recovery) {
      refresh = {
        holdCount: hold ? hold.holdCount : null,
        confirmableCount: hold ? hold.confirmableCount : null,
        openExecutions: recovery ? recovery.openExecutions : null,
      }
    }
    planStep = record(preview)
  } catch (error) {
    planStep = record(classifyPlanStep(1, null, {
      status: statusOf(error),
      malformed: isMalformed(error),
      errorCode: codeOf(error),
      projectSheet: hooks.projectSheet === true,
      detailReason: error instanceof StockPreparationProjectSyncCallError ? error.detailReason : null,
    }))
  }
  // The background pull asks about its rows itself and puts none into 「数据冲突确认」, so there is nothing to do there.
  if (planStep.reason === 'PLAN_LARGE_BOM_BOUNDED') pendingConfirmCount = 0
  if (planStep.status !== 'ok') return done()

  // PR-7 (design §13; R-62 ⑦): a SUSPENDED pull stops here. The holds are a puller's decision on 「物料变更确认」 first;
  // the ledger reconcile is deferred (a confirm re-keys it, design §6.2) and the write is NEVER attempted — not with
  // the absent token, and never with `acceptManualConfirmHold` (the module header's rule extends to holds).
  if (planStep.reason === 'PLAN_SUSPENDED') {
    const holdCount = refresh && refresh.holdCount !== null ? refresh.holdCount : 0
    record(result(2, 'confirm-queue', 'skip', 'RECONCILE_DEFERRED_SUSPENDED', { holdCount }))
    record(result(3, 'apply', 'skip', 'WRITE_PULL_SUSPENDED', { holdCount }))
    record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
    return { ...done(), ...receivedArchiveOf(plan), ...zeroHoldTrialProofOf(plan) }
  }
  // PR-9 (R-77 ⑦): the same stop for a written change awaiting its review — no token was minted; the ledger reconcile
  // is deferred and the write is NEVER attempted (never `acceptManualConfirmHold` either).
  if (planStep.reason === 'PLAN_REVIEW_PENDING') {
    const pendingReviews = typeof planStep.detail.pendingReviews === 'number' ? planStep.detail.pendingReviews : null
    const detail: Record<string, number> = pendingReviews !== null ? { pendingReviews } : {}
    record(result(2, 'confirm-queue', 'skip', 'RECONCILE_DEFERRED_REVIEW_PENDING', { ...detail }))
    record(result(3, 'apply', 'skip', 'WRITE_REVIEW_PENDING', { ...detail }))
    record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
    return done()
  }

  // ---- 2. 确认 -------------------------------------------------------------
  const held = planStep.reason === 'PLAN_HELD_FOR_CONFIRMATION'
  const identityChanges = planStep.reason === 'PLAN_IDENTITY_CHANGES' ? identityChangesOf(plan) : null
  let heldReason: StockPreparationProjectSyncReason = 'WRITE_HELD_FOR_CONFIRMATION'
  let withoutPage: Record<string, number> = {}
  let renamedBeside: Record<string, number> = {}
  if (identityChanges) {
    // Not reconciled: the ledger does not take these rows, and nothing else is held. The question comes with the write.
    pendingConfirmCount = 0
    record(result(2, 'confirm-queue', 'skip', 'CONFIRMATIONS_ASKED_AT_WRITE', { identityRows: waitingIdentityRowsOf(plan) }))
  } else if (!held) {
    record(result(2, 'confirm-queue', 'skip', 'NOTHING_TO_CONFIRM', { manualConfirm: 0 }))
  } else {
    try {
      const reconciled = await api.reconcile(projectNo)
      const counts = reconciled?.counts && typeof reconciled.counts === 'object' ? reconciled.counts : {}
      queuedDecisionCount = intOf(counts.pending)
      const elsewhere = heldWithoutPageOf(reconciled?.evidence)
      withoutPage = elsewhere.withoutPage
      const noneWaiting = counts.pending === 0
      if (noneWaiting) pendingConfirmCount = 0
      if (Object.keys(withoutPage).length > 0) heldReason = 'WRITE_HELD_NO_PAGE'
      else if (noneWaiting) heldReason = intOf(counts.confirmed) > 0 ? 'WRITE_HELD_ALREADY_DECIDED' : 'WRITE_HELD_NO_PAGE'
      const others = Object.keys(withoutPage).length > 0 || queuedDecisionCount > 0 || intOf(counts.confirmed) > 0
      if (elsewhere.identityRows > 0 && others) renamedBeside = { identityRows: elsewhere.identityRows }
      record(result(2, 'confirm-queue', 'ok', noneWaiting ? 'CONFIRMATIONS_NONE_WAITING' : 'CONFIRMATIONS_QUEUED', {
        pending: queuedDecisionCount,
        created: intOf(counts.created),
        existing: intOf(counts.existing),
      }))
    } catch (error) {
      // Reconcile is the queue's REFRESH, not its only writer: rows an earlier run already ledgered
      // are still in the queue. A refusal here (a lease held by another run, a caller holding neither
      // the platform-admin tier nor the stock-prep operator tier the route now also admits) therefore
      // costs the operator freshness, not the queue — so it is a SKIP that still points at the tab,
      // never a failure of the import.
      //
      // 一线自己拉数据 SPLITS THAT SKIP IN TWO. Round-2 (decision C13) admitted the stock-prep operator
      // tier on this route, so an ordinary operator now reaches steps 1, 2 and 3 and is refused only
      // step 4. Whoever still lands here with a 401/403 — a caller in neither tier, or an operator
      // refused by the tenant-scope door — is in a permanent and CORRECT deployment state, not a
      // transient one — so it gets a reason that says who runs this step instead of「稍后再试」, which
      // for this caller would never come true.
      const status = statusOf(error)
      const detail: Record<string, string | number> = { status }
      const code = codeOf(error)
      if (code) detail.code = code
      if (status === 409 && code === STOCK_PREP_READ_PAGE_INCOMPLETE_CODE) {
        pendingConfirmCount = 0
        record(result(2, 'confirm-queue', 'fail', 'READ_PAGE_INCOMPLETE', detail))
        return done()
      }
      const reason = status === 401 || status === 403 ? 'RECONCILE_NOT_PERMITTED' : 'RECONCILE_UNAVAILABLE'
      record(result(2, 'confirm-queue', 'skip', reason, detail))
    }
  }

  // ---- 3. 写入 -------------------------------------------------------------
  const token = typeof plan?.dryRunToken === 'string' && plan.dryRunToken.length > 0 ? plan.dryRunToken : null
  if (held) {
    // Deliberately NOT applying with acceptManualConfirmHold. See the module header.
    record(result(3, 'apply', 'skip', heldReason, {
      manualConfirm: planned?.manualConfirm ?? 0,
      pending: queuedDecisionCount,
      ...withoutPage,
      ...renamedBeside,
    }))
    record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
    return done()
  }
  if (!token) {
    record(result(3, 'apply', 'skip', 'WRITE_NO_PLAN', { planStatus: clampToken(plan?.status, STOCK_PREPARATION_DRY_RUN_STATUSES) }))
    record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
    return done()
  }
  // Kept duplicates and renamed parts are written only on a yes to their own numbers. Every other way out sends NO
  // write: without the acknowledgement the server refuses 409, and it is never sent on anyone's behalf.
  const keptPlan = keptDuplicatesOf(plan)
  const kept: StockPreparationKeptDuplicates | null = keptPlan.state === 'kept'
    ? { groupCount: keptPlan.groupCount, rowCount: keptPlan.rowCount } : null
  if (kept || identityChanges || keptPlan.state === 'unreadable') {
    const { confirmWrite } = hooks
    // The question and the report after it say the same numbers.
    const counts = plannedWithIdentityUpdates(planned ?? plannedCountsOf(undefined), identityChanges)
    planned = counts
    const stop = await writeNotesStop(
      keptPlan.state === 'unreadable' ? null : { ...(kept ? { keptDuplicates: kept } : {}), ...(identityChanges ? { identityChanges } : {}) },
      confirmWrite && ((notes) => confirmWrite(counts, { pullBatch: pullBatchPreview, ...notes })),
    )
    if (stop) {
      record(result(3, 'apply', STOCK_PREP_WRITE_DECLINED_REASONS.includes(stop) ? 'skip' : 'fail', stop, {
        ...(kept ? { keptGroups: kept.groupCount, keptRows: kept.rowCount } : {}),
        ...(identityChanges ? { identityRows: waitingIdentityRowsOf(plan) } : {}),
      }))
      record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
      return done()
    }
  } else if (hooks.confirmWrite) {
    // S2: the preview's yes/no, asked only now — the plan exists and would write. See the hook's type.
    const shown = planned ?? plannedCountsOf(undefined)
    const go = await hooks.confirmWrite(shown, { pullBatch: pullBatchPreview })
    if (go !== true) {
      record(result(3, 'apply', 'skip', 'WRITE_NOT_CONFIRMED', { add: shown.add, update: shown.update, inactive: shown.inactive }))
      record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
      return done()
    }
  }

  let writeOk = false
  // #6475 round 2: a partial write is an import, but not one the archive may keep (see step ④).
  let writePartial = false
  // #6475: which source ③ read, as the server's values-free digest — handed to ④ untouched so the
  // archive refuses rather than keep a different source's rows as this sync's batch.
  let sourceScopeDigest: string | null = null
  // #6475 round 2: and WHAT it read, likewise handed to ④ untouched.
  let sourceContentDigest: string | null = null
  try {
    const applied = await (kept || identityChanges
      ? api.apply(projectNo, token, {
        ...(kept ? { acceptDuplicateResolution: true } : {}),
        ...(identityChanges ? identityUpdatesYes(identityChanges) : {}),
      })
      : api.apply(projectNo, token))
    pullBatchOutcome = parseStockPrepPullBatchOutcome(applied?.pullBatch)
    sourceScopeDigest = sourceScopeDigestOf(applied?.sourceScopeDigest)
    sourceContentDigest = sourceContentDigestOf(applied?.sourceContentDigest)
    written = writtenCountsOf(applied?.apply?.counts)
    const applyStatus = clampToken(applied?.status, STOCK_PREPARATION_APPLY_STATUSES)
    const detail: Record<string, string | number> = { applyStatus }
    for (const key of ['created', 'updated', 'inactive', 'skipped', 'held', 'failed']) {
      recordReportedCount(detail, key, applied?.apply?.counts?.[key])
    }
    const changes = [detail.created, detail.updated, detail.inactive]
    if (applyStatus === 'succeeded' && changes.every(count => count === 0)) {
      // The manifest's second acceptance criterion, seen from the operator's side: syncing the same
      // data again writes nothing twice. That is a success, and saying "0 rows written" without
      // saying why reads as a failure.
      record(result(3, 'apply', 'ok', 'ALREADY_UP_TO_DATE', detail))
      writeOk = true
    } else if (applyStatus === 'succeeded' && changes.some(count => typeof count === 'number' && count > 0)) {
      record(result(3, 'apply', 'ok', 'IMPORTED', detail))
      writeOk = true
    } else if (applyStatus === 'succeeded') {
      record(result(3, 'apply', 'ok', 'WRITE_SUCCEEDED_COUNTS_UNAVAILABLE', detail))
      writeOk = true
    } else if (applyStatus === 'partial') {
      // Some writes were confirmed. Other rows still need checking.
      record(result(3, 'apply', 'skip', 'WRITE_PARTIAL', detail))
      writeOk = true
      writePartial = true
    } else if (applyStatus === 'failed') {
      // A row can commit before the writer receives an error.
      record(result(3, 'apply', 'fail', 'WRITE_ROWS_UNCONFIRMED', detail))
    } else {
      // An answer without a status this page knows does not say whether rows were written.
      record(result(3, 'apply', 'fail', applyStatus === STOCK_PREPARATION_UNKNOWN_TOKEN ? 'WRITE_ANSWER_LOST' : 'WRITE_FAILED', detail))
    }
  } catch (error) {
    const detail: Record<string, string | number> = { status: statusOf(error) }
    const code = codeOf(error)
    if (code) detail.code = code
    const lockReason = classifyWriteLockFailure(code, {
      partial: error instanceof StockPreparationProjectSyncCallError ? error.detailPartial : null,
      detailReason: error instanceof StockPreparationProjectSyncCallError ? error.detailReason : null,
    })
    // PR-7: the batch-refresh refusals, after the lock's (unchanged). A suspended pull is a SKIP (nothing was
    // written by construction); the rest FAIL with their own next step. The tri-state `partial` and the reason
    // token ride to the detail so "may have landed" is said only on `true`. PR-8 review fix B1: the change-plan /
    // version-fence stop is classified BY that tri-state (and its reason token), like LEASE_LOST.
    const refreshReason = lockReason ? null : classifyRefreshApplyFailure(code, {
      status: statusOf(error),
      partial: error instanceof StockPreparationProjectSyncCallError ? error.detailPartial : null,
      detailReason: error instanceof StockPreparationProjectSyncCallError ? error.detailReason : null,
    })
    // 批次标识 BI-3 (planner decision P-5): a pull-batch refusal or run stop (`STOCK_PREP_PULL_BATCH_*`, design §6.1) keeps
    // the reason WRITE_FAILED but carries the same tri-state `partial` and reason token, so a stop after rows landed
    // reads `interrupted` (never 「数据没有变化」) and `CONFLICT/settings_changed` reaches its own plain entry.
    const pullBatchStop = !lockReason && !refreshReason && typeof code === 'string' && code.startsWith(STOCK_PREP_PULL_BATCH_ERROR_PREFIX)
    if ((refreshReason || pullBatchStop) && error instanceof StockPreparationProjectSyncCallError) {
      if (error.detailReason) detail.reason = error.detailReason
      if (error.detailPartial !== null) detail.partial = error.detailPartial ? 1 : 0
    }
    if (refreshReason === 'WRITE_PULL_SUSPENDED') {
      const holdCount = error instanceof StockPreparationProjectSyncCallError ? error.detailHoldCount : null
      if (holdCount !== null) detail.holdCount = holdCount
      refresh = { holdCount, confirmableCount: null, openExecutions: refresh?.openExecutions ?? null }
      record(result(3, 'apply', 'skip', 'WRITE_PULL_SUSPENDED', detail))
    } else if (refreshReason === 'WRITE_REVIEW_PENDING') {
      // PR-9 (R-77 ⑦): a review became pending between the preview and the apply — the same skip, nothing written.
      const pendingReviews = error instanceof StockPreparationProjectSyncCallError ? error.detailPendingReviews : null
      if (pendingReviews !== null) detail.pendingReviews = pendingReviews
      record(result(3, 'apply', 'skip', 'WRITE_REVIEW_PENDING', detail))
    } else {
      const keptReason = code === STOCK_PREP_KEPT_DUPLICATES_REVIEW_REQUIRED_CODE ? 'WRITE_KEPT_DUPLICATES_REVIEW_REQUIRED' : null
      record(result(3, 'apply', 'fail', lockReason ?? refreshReason ?? keptReason ?? (writeAnswerLost(error) ? 'WRITE_ANSWER_LOST' : 'WRITE_FAILED'), detail))
    }
  }

  // ---- 4. 批次存档 ---------------------------------------------------------
  if (!writeOk) {
    // PR-8 review fix B1: after a stop that may have put rows in the sheet, NOT_ATTEMPTED's 「这次没有写入数据」 would
    // be false — the archive is skipped as an incomplete write instead (its own sentence: some rows did not land).
    const write = steps.find((step) => step.id === 'apply')
    if (applyStepMayHaveLanded(write)) {
      record(result(4, 'archive', 'skip', applyStepUnconfirmed(write) ? 'BATCH_ARCHIVE_WRITE_UNCONFIRMED' : 'BATCH_ARCHIVE_WRITE_INCOMPLETE', {}))
      return done()
    }
    record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_NOT_ATTEMPTED', {}))
    return done()
  }
  // #6475 round 2: the archive keeps the WHOLE source as this sync's batch; after a partial write the
  // sheet holds only part of it, so archiving it would preserve rows that are not in the sheet.
  // Not attempted (the server refuses it too, with the content digest). The next sync that writes the
  // rest archives as usual.
  if (writePartial) {
    record(result(4, 'archive', 'skip', 'BATCH_ARCHIVE_WRITE_INCOMPLETE', { failed: written ? written.failed : 0 }))
    return done()
  }
  const archiveOptions: StockPreparationProjectSyncArchiveOptions = {}
  if (sourceScopeDigest) archiveOptions.sourceScopeDigest = sourceScopeDigest
  if (sourceContentDigest) archiveOptions.sourceContentDigest = sourceContentDigest
  try {
    const archived = await (Object.keys(archiveOptions).length > 0 ? api.archive(projectNo, archiveOptions) : api.archive(projectNo))
    const created = archived?.created && typeof archived.created === 'object' ? archived.created : {}
    const detail: Record<string, string | number> = {
      batch: intOf(created.batch),
      lines: intOf(created.lines),
      run: intOf(created.run),
    }
    // A 2xx IS NOT AN ANSWER — and neither is a missing discriminator. `persisted` is the ONLY thing
    // that distinguishes "a new batch was stored" from "this batch was already there", and both are
    // POSITIVE CLAIMS about the customer's data. Treating an absent or non-boolean `persisted` as
    // `false` would have made the panel assert 「这一批之前已经存过了」 on a response that said no such
    // thing — a claim the client cannot possibly know. An unusable discriminator gets its own
    // outcome instead, which names what IS known (the call succeeded) and where to look.
    if (archived?.persisted === true) record(result(4, 'archive', 'ok', 'BATCH_ARCHIVED', detail))
    else if (archived?.persisted === false) record(result(4, 'archive', 'ok', 'BATCH_ALREADY_ARCHIVED', detail))
    else record(result(4, 'archive', 'ok', 'BATCH_ARCHIVE_OUTCOME_UNKNOWN', detail))

    if (archived?.registeredIntakeAvailable === true && !Array.isArray(archived) && (
      (archived.status === 'created' && archived.persisted === true) ||
      (archived.status === 'skipped_existing' && archived.persisted === false)
    )) {
      return { ...done(), registeredIntakeAvailable: true }
    }
  } catch (error) {
    const code = codeOf(error)
    const detail: Record<string, string | number> = { status: statusOf(error) }
    if (code) detail.code = code
    // The server's closed `details.target` / `details.reason` pair, when it sent one: one code covers
    // states an administrator handles differently (a duplicated project ledger row vs. a batch id
    // already kept), and the technical detail is where they read which.
    if (error instanceof StockPreparationProjectSyncCallError) {
      if (error.detailTarget) detail.target = error.detailTarget
      if (error.detailReason) detail.reason = error.detailReason
    }
    // `classifyArchiveFailure` keeps the two rules this step always had, in the same order:
    //   * the flag being off is the deployment saying "this deployment does not keep snapshot
    //     batches", which is a setting, not a fault (SKIP, BATCH_ARCHIVE_DISABLED);
    //   * 一线自己拉数据: this step stayed platform-admin, so for a stock-prep operator a 401/403 here
    //     is the deployment working as ruled — the rows they came for are already in the sheet and
    //     what is missing is a housekeeping copy somebody else keeps (SKIP, BATCH_ARCHIVE_NOT_PERMITTED).
    // and then (#6475) names the archive's own refusals by code, each with its own next step.
    // Whatever it decides is NON-FATAL: `report.imported` is already true and stays true, because the
    // rows are in the sheet. A FAIL still reports the archive error, separately from intake registration.
    const outcome = classifyArchiveFailure(statusOf(error), code)
    const reason = kept && outcome.reason === 'BATCH_ARCHIVE_PLAN_NOT_READY' ? 'BATCH_ARCHIVE_KEPT_DUPLICATES' : outcome.reason
    record(result(4, 'archive', outcome.status, reason, detail))
  }
  return done()
}

// ---------------------------------------------------------------------------
// 「核对」 — PR-7 (design §9.2, §13; R-62 ⑦)
// ---------------------------------------------------------------------------

export type StockPreparationSettlementCheckOutcome = 'settled' | 'changes_pending' | 'counts_unavailable' | 'suspended' | 'awaiting_recovery' | 'review_pending' | 'failed'

export interface StockPreparationSettlementCheckResult {
  /**
   * What the ONE preview answered. `settled` means only "the preview was clean and planned nothing to write" — the
   * server writes the settled columns itself in that preview's reconcile; the CLIENT never claims 「核对通过」 from
   * this: the authority is the board's re-read stanza (`settled`), which the panel waits for.
   */
  outcome: StockPreparationSettlementCheckOutcome
  receivedArchive?: StockPreparationProjectSyncReport['receivedArchive']
  restoredQuantityReviewContext?: string
  alreadyCoveredByDispatch?: true
  /** The plan's counts (null when the preview failed). */
  planned: NonNullable<StockPreparationProjectSyncReport['planned']> | null
  /** The step-① reason the preview classified as (the same vocabulary the panel's step list renders). */
  reason: StockPreparationProjectSyncReason
  detail: Record<string, string | number>
}

/**
 * 「核对」: ONE dry run (the same hooks, so the background lane), and NOTHING else — no reconcile, no apply, no
 * archive. Not a fifth sync step: STOCK_PREPARATION_PROJECT_SYNC_STEPS is unchanged. After an execution that wrote
 * something the project is `executed_pending_settlement`; a clean computation after it settles it (design §9.2) —
 * this is that computation, on demand.
 */
export async function runStockPreparationSettlementCheck(
  api: Pick<StockPreparationProjectSyncApi, 'dryRun'>,
  projectNo: string,
  hooks: Pick<StockPreparationProjectSyncHooks, 'dryRun' | 'projectSheet'> = {},
): Promise<StockPreparationSettlementCheckResult> {
  let plan: StockPreparationProjectSyncPlan | null = null
  try {
    plan = await (hooks.dryRun ? api.dryRun(projectNo, hooks.dryRun) : api.dryRun(projectNo))
  } catch (error) {
    const step = classifyPlanStep(1, null, {
      status: statusOf(error),
      malformed: isMalformed(error),
      errorCode: codeOf(error),
      projectSheet: hooks.projectSheet === true,
      detailReason: error instanceof StockPreparationProjectSyncCallError ? error.detailReason : null,
    })
    return { outcome: 'failed', planned: null, reason: step.reason, detail: step.detail }
  }
  const step = classifyPlanStep(1, plan)
  const planned = plannedCountsOf(plan?.counts)
  if (step.reason === 'PLAN_SUSPENDED') {
    return { outcome: 'suspended', planned, reason: step.reason, detail: step.detail,
      ...receivedArchiveOf(plan), ...zeroHoldTrialProofOf(plan) }
  }
  if (step.reason === 'PLAN_RECOVERY_PENDING') return { outcome: 'awaiting_recovery', planned, reason: step.reason, detail: step.detail }
  // PR-9 (R-77 ⑨): 核对 met a written change still awaiting its review — not a failed check; the review comes first.
  if (step.reason === 'PLAN_REVIEW_PENDING') return { outcome: 'review_pending', planned, reason: step.reason, detail: step.detail }
  if (step.reason === 'PLAN_READY') {
    if (['add', 'update', 'inactive'].some(key => step.detail[key] === undefined)) {
      return { outcome: 'counts_unavailable', planned, reason: step.reason, detail: step.detail }
    }
    const writes = planned.add + planned.update + planned.inactive
    return { outcome: writes === 0 ? 'settled' : 'changes_pending', planned, reason: step.reason, detail: step.detail }
  }
  return { outcome: 'failed', planned, reason: step.reason, detail: step.detail }
}

// ---------------------------------------------------------------------------
// the default API implementation — existing routes only, existing gates only
// ---------------------------------------------------------------------------

/**
 * A 2xx IS NOT AN ANSWER — the envelope has to be there. Same reasoning as installRun.ts: an auth
 * proxy answering 200 with an HTML sign-in page would otherwise let this module report an import
 * that never happened, and reporting rows that are not there is worse than reporting a failure.
 */
async function readEnvelope<T>(response: Response | undefined, route: string, readCode = clampErrorCode): Promise<T> {
  let payload: unknown = null
  try {
    payload = await response?.json()
  } catch {
    payload = null
  }
  const status = typeof response?.status === 'number' ? response.status : 0
  const envelope = (payload && typeof payload === 'object' && !Array.isArray(payload))
    ? payload as IntegrationApiEnvelope<T>
    : null
  if (!response?.ok || envelope?.ok === false) {
    const details = envelope?.error && typeof envelope.error === 'object'
      ? (envelope.error as { details?: unknown }).details
      : undefined
    const detailRecord = details && typeof details === 'object' && !Array.isArray(details)
      ? details as { target?: unknown; reason?: unknown; partial?: unknown; holdCount?: unknown; pendingReviews?: unknown }
      : {}
    throw new StockPreparationProjectSyncCallError(status, route, {
      code: readCode(envelope?.error?.code),
      unreadable: envelope === null,
      // Clamped to lower_snake tokens inside the constructor; anything else is dropped.
      detailTarget: typeof detailRecord.target === 'string' ? detailRecord.target : null,
      detailReason: typeof detailRecord.reason === 'string' ? detailRecord.reason : null,
      detailPartial: detailRecord.partial,
      // PR-7: an integer or nothing (clamped in the constructor).
      detailHoldCount: detailRecord.holdCount,
      // PR-9: an integer or nothing (clamped in the constructor).
      detailPendingReviews: detailRecord.pendingReviews,
    })
  }
  if (!envelope || envelope.ok !== true) {
    throw new StockPreparationProjectSyncCallError(status, route, { malformed: true })
  }
  return (envelope.data ?? {}) as T
}

/** What `GET …/dry-run-jobs` answers — untyped at the boundary, read field by field. */
interface StockPreparationDryRunJobRecord {
  jobId?: string
  status?: string
  elapsedMs?: number
  result?: unknown
  error?: { httpStatus?: unknown; code?: unknown; details?: { reason?: unknown; partial?: unknown } }
}

function defaultDryRunWait(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

export function createStockPreparationProjectSyncApi(
  scope: IntegrationScope,
  actionId: string = STOCK_PREPARATION_PULL_BOM_ACTION_ID,
): StockPreparationProjectSyncApi {
  const query = buildQueryString({ tenantId: scope.tenantId, workspaceId: scope.workspaceId })
  const suffix = query ? `?${query}` : ''
  const base = `/api/integration/table-actions/${encodeURIComponent(actionId)}`
  const json = { 'Content-Type': 'application/json' }
  const jobsRoute = `${base}/dry-run-jobs`

  /** The synchronous dry run — kept for the one deployment shape that has no durable job store. */
  async function syncDryRun(projectNo: string): Promise<StockPreparationProjectSyncPlan> {
    const route = `${base}/dry-run`
    // `includeMissingComponents` is a REQUEST FLAG, not an action parameter — it sits alongside
    // `parameters` rather than inside it (W3a §4.1/§4.2: the server's own opt-in gate reads it
    // off the body root and, only when it is `true`, does the extra operator-scope check that
    // lets the response's `missingComponents` key carry real part numbers).
    try {
      const response = await apiFetch(`${route}${suffix}`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ parameters: { projectNo }, includeMissingComponents: true }),
      })
      return await readEnvelope<StockPreparationProjectSyncPlan>(response, route)
    } catch (error) {
      // B1 — SINGLE, AUTOMATIC FALLBACK. Merging this PR before the server-side W3a PR (#5500 as
      // of writing) must not 400 every dry run on main: if the flagged request was refused for
      // exactly one of the two reasons that mean "the flag itself is the problem" (not "the plan
      // failed"), retry ONCE, plainly, without it. A genuine dry-run failure (bad project number,
      // transport error, …) is NOT one of those two reasons and re-throws unchanged below.
      const reason = missingComponentsFallbackReason(error)
      if (!reason) throw error
      const response = await apiFetch(`${route}${suffix}`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ parameters: { projectNo } }),
      })
      const plan = await readEnvelope<StockPreparationProjectSyncPlan>(response, route)
      return { ...plan, missingComponentsUnavailableReason: reason }
    }
  }

  function jobQuery(projectNo: string, includeMissingComponents: boolean): string {
    const query = buildQueryString({
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      projectNo,
      includeMissingComponents: includeMissingComponents ? 'true' : 'false',
    })
    return `${jobsRoute}?${query}`
  }

  async function readJob(projectNo: string, includeMissingComponents: boolean): Promise<StockPreparationDryRunJobRecord> {
    const response = await apiFetch(jobQuery(projectNo, includeMissingComponents))
    return readEnvelope<StockPreparationDryRunJobRecord>(response, jobsRoute)
  }

  /** POST the job. Resolves `attach` on this caller's OWN 409 (its earlier trial is still running). */
  async function enqueue(projectNo: string, includeMissingComponents: boolean): Promise<'started' | 'attach'> {
    const response = await apiFetch(`${jobsRoute}${suffix}`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(includeMissingComponents
        ? { parameters: { projectNo }, includeMissingComponents: true }
        : { parameters: { projectNo } }),
    })
    if (response?.status === 409) {
      let payload: unknown = null
      try { payload = await response.clone().json() } catch { payload = null }
      const error = (payload && typeof payload === 'object') ? (payload as { error?: { code?: unknown; details?: { ownJob?: unknown } } }).error : undefined
      if (error?.code === STOCK_PREPARATION_DRY_RUN_JOB_IN_PROGRESS_CODE && error.details?.ownJob === true) return 'attach'
    }
    await readEnvelope<StockPreparationDryRunJobRecord>(response, jobsRoute)
    return 'started'
  }

  /** Poll the caller's job for the project until it ends; the plan, or the synchronous route's error. */
  async function pollJob(
    projectNo: string,
    includeMissingComponents: boolean,
    attached: boolean,
    options: StockPreparationDryRunOptions,
  ): Promise<StockPreparationProjectSyncPlan> {
    const wait = options.wait ?? defaultDryRunWait
    const intervalMs = options.pollIntervalMs ?? STOCK_PREPARATION_DRY_RUN_JOB_POLL_INTERVAL_MS
    const maxPolls = options.maxPolls ?? STOCK_PREPARATION_DRY_RUN_JOB_MAX_POLLS
    let transportErrors = 0
    for (let poll = 0; poll < maxPolls; poll += 1) {
      if (options.signal?.aborted) {
        throw new StockPreparationProjectSyncCallError(0, jobsRoute, { code: STOCK_PREPARATION_DRY_RUN_POLL_STOPPED_CODE })
      }
      let job: StockPreparationDryRunJobRecord
      try {
        job = await readJob(projectNo, includeMissingComponents)
        transportErrors = 0
      } catch (error) {
        // A dropped poll is not a failed dry run — the job is still running server-side. Tolerate a
        // few in a row (a gateway blip); anything with an envelope code is a real answer.
        const transient = error instanceof StockPreparationProjectSyncCallError
          && error.code === null && !error.malformed && (error.status === 0 || error.status >= 502)
        transportErrors += 1
        if (!transient || transportErrors >= STOCK_PREPARATION_DRY_RUN_JOB_MAX_POLL_ERRORS) throw error
        await wait(intervalMs)
        continue
      }
      if (job.status === 'succeeded') return (job.result ?? {}) as StockPreparationProjectSyncPlan
      if (job.status === 'failed') {
        const status = typeof job.error?.httpStatus === 'number' ? job.error.httpStatus : 0
        throw new StockPreparationProjectSyncCallError(status, jobsRoute, {
          code: clampErrorCode(job.error?.code),
          detailReason: typeof job.error?.details?.reason === 'string' ? job.error.details.reason : null,
          detailPartial: job.error?.details?.partial,
        })
      }
      if (job.status !== 'running') throw new StockPreparationProjectSyncCallError(200, jobsRoute, { malformed: true })
      if (options.onProgress) options.onProgress({ elapsedMs: intOf(job.elapsedMs), attached })
      await wait(intervalMs)
    }
    throw new StockPreparationProjectSyncCallError(0, jobsRoute, { code: STOCK_PREPARATION_DRY_RUN_POLL_BUDGET_EXCEEDED_CODE })
  }

  /** One flag value: enqueue (or attach) and poll. */
  async function jobDryRun(projectNo: string, includeMissingComponents: boolean, options: StockPreparationDryRunOptions): Promise<StockPreparationProjectSyncPlan> {
    const outcome = await enqueue(projectNo, includeMissingComponents)
    if (outcome === 'started') return pollJob(projectNo, includeMissingComponents, false, options)
    // ATTACH. The running job may have been enqueued with the other flag value (they share the
    // project's one slot but are separate records); the flagged record first, as this client sends.
    try {
      return await pollJob(projectNo, true, true, options)
    } catch (error) {
      if (error instanceof StockPreparationProjectSyncCallError && (error.status === 404 || missingComponentsFallbackReason(error))) {
        return pollJob(projectNo, false, true, options)
      }
      throw error
    }
  }

  return {
    async dryRun(projectNo: string, options: StockPreparationDryRunOptions = {}) {
      // `includeMissingComponents` is a REQUEST FLAG, not an action parameter — it sits alongside
      // `parameters` rather than inside it (W3a §4.1/§4.2). B1's single, automatic fallback is kept
      // exactly as on the synchronous route: a flagged ENQUEUE refused for one of the two "the flag
      // itself is the problem" reasons is retried ONCE without it; anything else surfaces.
      try {
        try {
          return await jobDryRun(projectNo, true, options)
        } catch (error) {
          const reason = missingComponentsFallbackReason(error)
          if (!reason) throw error
          const plan = await jobDryRun(projectNo, false, options)
          return { ...plan, missingComponentsUnavailableReason: reason }
        }
      } catch (error) {
        // No durable job store on this deployment: the synchronous route, which needs none.
        if (error instanceof StockPreparationProjectSyncCallError && error.code === STOCK_PREPARATION_DRY_RUN_JOB_STORE_UNAVAILABLE_CODE) {
          return syncDryRun(projectNo)
        }
        throw error
      }
    },

    async dryRunJobStatus(projectNo: string) {
      for (const includeMissingComponents of [true, false]) {
        try {
          const job = await readJob(projectNo, includeMissingComponents)
          if (job.status === 'running' || job.status === 'succeeded' || job.status === 'failed') {
            const review = job.status === 'succeeded'
              ? zeroHoldTrialProofOf((job.result ?? null) as StockPreparationProjectSyncPlan | null) : {}
            return { status: job.status, elapsedMs: intOf(job.elapsedMs), ...review }
          }
          return null
        } catch (error) {
          // Nothing under this flag (404), or the flagged read is not this caller's to make: try the
          // values-free record. Anything else — and both misses — means "nothing to re-attach to".
          const next = error instanceof StockPreparationProjectSyncCallError
            && (error.status === 404 || missingComponentsFallbackReason(error) !== null)
          if (!next) return null
        }
      }
      return null
    },

    async readChangePlanForReview(projectNo: string) {
      return createStockPrepRefreshQueueApi(scope).readChangePlan(projectNo)
    },

    async readLatestQuantityReview(projectNo: string, sheetId: string, current: () => boolean) {
      const materialRules = createMaterialRulesApi({ tenantId: scope.tenantId }, current)
      const before = await materialRules.read(projectNo)
      if (!current() || before.status !== 'active' || before.sheetId !== sheetId) return null
      const page = await readLatestStockPrepQuantityReview(scope, projectNo, current)
      if (!current()) return null
      const rows = latestRestoredQuantityReviews(page, before)
      if (!rows) return null
      const after = await materialRules.read(projectNo)
      return current() && after.status === 'active' && after.sheetId === before.sheetId
        && after.targetId === before.targetId && after.version === before.version ? rows : null
    },

    async reconcile(projectNo: string) {
      const route = `${base}/confirmation-decisions/reconcile`
      const response = await apiFetch(`${route}${suffix}`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ parameters: { projectNo } }),
      })
      return readEnvelope<StockPreparationReconcileAnswer>(response, route)
    },

    async apply(projectNo: string, dryRunToken: string, options?: StockPreparationWriteAcknowledgements) {
      const route = `${base}/apply`
      const response = await apiFetch(`${route}${suffix}`, {
        method: 'POST',
        headers: json,
        // `acceptManualConfirmHold` is deliberately never sent (see the module header). The two acknowledgements
        // ride only on the operator's own yes.
        body: JSON.stringify({
          parameters: { projectNo },
          confirm: {
            dryRunToken,
            ...(options?.acceptDuplicateResolution === true ? { acceptDuplicateResolution: true } : {}),
            ...(options?.acceptIdentityUpdates === true ? identityUpdatesYes(options) : {}),
          },
        }),
      })
      return readEnvelope<StockPreparationProjectSyncApplyResult>(response, route)
    },

    async archive(projectNo: string, options: StockPreparationProjectSyncArchiveOptions = {}) {
      const route = `${base}/mvp-persist`
      // NO QUERY STRING. mvp-persist refuses a request carrying any query at all
      // (assertStockPreparationTableActionMvpPersistNoSteering): with auto-persist on, the route
      // gains a write side-effect, so an explicit tenant/workspace on any carrier is a steering
      // vector and is rejected fail-closed. Its tenant is the principal's (`user.tenantId` — the
      // verified claim, or on a claimless token the `x-tenant-id` header apiFetch attaches; see
      // STOCK_PREP_ARCHIVE_REFUSAL_OUTCOMES' TENANT_REQUIRED line), and it resolves the source with
      // NO workspace hint — which is why this run hands back step ③'s `sourceScopeDigest`: it names
      // the source ③ read without selecting anything, so mvp-persist can only refuse a mismatch. Same
      // for `sourceContentDigest` (#6475 round 2): it names what ③ read, and can only make ④ refuse.
      const body: Record<string, unknown> = { parameters: { projectNo } }
      const scopeDigest = sourceScopeDigestOf(options.sourceScopeDigest)
      if (scopeDigest) body.sourceScopeDigest = scopeDigest
      const contentDigest = sourceContentDigestOf(options.sourceContentDigest)
      if (contentDigest) body.sourceContentDigest = contentDigest
      const response = await apiFetch(route, {
        method: 'POST',
        headers: json,
        body: JSON.stringify(body),
      })
      return readEnvelope<StockPreparationProjectSyncArchiveResult>(response, route, clampArchiveErrorCode)
    },
  }
}

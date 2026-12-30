'use strict'

// 项目备料页 — ONE PROJECT'S BOARD. The read behind the operator's single page.
//
// ---------------------------------------------------------------------------
// WHY THIS EXISTS
// ---------------------------------------------------------------------------
//
// Every PART of the operator's flow already shipped — the directory (#5445), the pull (#5435), the
// export (#5437), the confirmation queue — and no page strung them together. A floor operator
// arriving at 07:00 with a project number in their hand had to know which tab held which half of
// their own job. This module answers the one question that page opens on:
//
//     「这个项目现在到哪一步了,我下一步该点什么?」
//
// for exactly ONE project of the caller's OWN tenant.
//
// ---------------------------------------------------------------------------
// IT IS THE FOURTH VALUE-BEARING READ, SO IT JOINS THE LIST RATHER THAN INVENTING A FOURTH WAY
// ---------------------------------------------------------------------------
//
// stock-preparation-operator-scope.cjs's header names the complete set of value-bearing stock-prep
// reads and says, in as many words: "A FOURTH value-bearing read must join this list, not invent a
// fourth way to decide tenancy." This is that fourth read — it carries `projectNo` and
// `projectName` — and it obeys the instruction literally: the ROUTE derives its tenant through
// `resolveOperatorValueScope` (never `resolveTenantId`), and this module refuses outright if it is
// handed anything else.
//
// The three gates the H0 plane-boundary lock requires of a value-bearing read (三重门,缺一不可) are
// all present, split the same way the directory route splits them:
//   1. RBAC          — the route's `requireAccess(req, STOCK_PREP_OPERATE)`.
//   2. FIELD WHITELIST — `STOCK_PREPARATION_PROJECT_BOARD_KEYS` below, built key by key. The
//      directory row is NEVER spread into the response; each field is copied by name.
//   3. AUDIT         — appended by the route BEFORE the values are sent, values-free.
//
// ---------------------------------------------------------------------------
// WHERE THE NUMBERS COME FROM: reuse, not a second pipeline
// ---------------------------------------------------------------------------
//
// The batch count, the last sync run, the archived held/ready counts and the pending-decision count
// all come from `listOperatorProjectDirectory` — the SAME function the directory route answers with,
// called with the SAME scope and NARROWED to this one project. That is deliberate and it is the
// load-bearing reuse decision in this file:
//
//   * the tenant confinement is one implementation, not two that could drift apart (the directory
//     module refuses a staging project outside the scope's tenant, and every count is computed from
//     sheets under that project);
//   * the board and the directory can never disagree about the same project, which is what would
//     happen if this file re-derived counts from the same sheets with its own filters; and
//   * a cross-tenant projectNo is not a special case here at all — it is simply not in the caller's
//     own directory, so it takes the identical "no such project" path an unknown number takes. The
//     404 is therefore the SAME 404 by construction rather than by two branches agreeing to look
//     alike, which is what stops this route being an existence oracle across tenants.
//
// THE COST IS ONE PROJECT'S, NOT THE TENANT'S. The first cut listed the whole directory and then
// `.find()`-ed in it — 3 record queries per project in the tenant, and a hard 422 above
// MAX_LIST_ROWS that would have taken the board down for EVERY project on a tenant that grew past
// the bound. The narrowing is a parameter on the shared function rather than a second module, so the
// reuse above is unchanged and the read is now a filtered project-sheet query plus that project's
// own counts.
//
// ---------------------------------------------------------------------------
// TWO FAMILIES OF NUMBERS, AND WHICH ONE ANSWERS 「拉过了吗?」
// ---------------------------------------------------------------------------
//
// The counts above describe the MVP SNAPSHOT tables (project / bom_snapshot_batch /
// exception_confirmation / stock_preparation_line). Those are written by `mvp-persist`, which is
// platform-admin and flag-gated — so on the flow this page exists to serve, where a floor operator
// runs the pull themselves, every one of them stays ZERO and `lastSyncRunId` stays null no matter how
// many rows the pull just wrote. A status bar that answered 「还没从 PLM 拉过这个项目」 immediately
// after a successful import is the one answer that cannot be right.
//
// So the board carries a SECOND family, read from the sheet the pull actually writes — the bound
// table action's own `target`, the same object the export reads through (see `readBoundSheetRows`).
// `pulledRowCount` / `activePulledRowCount` / `pullTargetReady` are the operator's facts; the
// snapshot numbers stay, clearly named as the administrator's archived snapshot, because the diff
// view is built on them and they are the right answer to a different question.
//
// ---------------------------------------------------------------------------
// THE DEEP-LINK HANDLE, AND THE CLAIM IT DOES NOT MAKE
// ---------------------------------------------------------------------------
//
// `fillTarget` is a HANDLE — `{ sheetId, viewId }` — for the 备料主表, the sheet the operator
// actually fills 采购回复 / 仓库确认 into. It is NOT a permission decision and must never be read as
// one. This plugin has no user-aware multitable ACL seam: every read here runs on the service-account
// records API with the plugin's own authority, and the multitable ACL domain is deliberately separate
// from `integration:*` / `stock-prep:*`. So the plugin CANNOT pre-check whether this operator may
// open that sheet, and does not pretend to. Multitable enforces access when the operator lands.
//
// Two things make the handle honest anyway:
//   * it is present ONLY when `findObjectSheet` says the sheet EXISTS. A `{sheetId}` composed from
//     the deterministic hash alone would be a link to nothing on a deployment that never installed
//     the table, and "the button did nothing" is worse than "the button is not there".
//   * `viewId` is the id the plugin's own default-view provisioning uses. If a deployment's table
//     carries hand-made views instead, the workbench falls back to the sheet's first view
//     (useMultitableWorkbench's `preferredViewId` fold), so the handle degrades to "open this sheet"
//     rather than breaking.
//
// ---------------------------------------------------------------------------
// WHAT THIS MODULE DOES NOT DO
// ---------------------------------------------------------------------------
//
//   * It returns NO ROW VALUES — no materials array, no prep lines, no decision payloads. Filling
//     stays in the multitable grid; this is a status bar, not a second grid. The key set is frozen
//     and asserted literally by the suite.
//   * It performs NO WRITE and holds no capability toward one.
//   * It decides nothing about the handoff cursor. The 通知下一步 contract is a parallel slice; the
//     page reads it directly from its own route and hides the control when it is not configured.

const {
  listOperatorProjectDirectory,
  StockPreparationOperatorDirectoryError,
  // The per-project last-export reader. It lives in the directory module beside its whole-tenant
  // sibling so the two normalize an audit `created_at` the one way; this file requires the directory
  // module already, and the reverse require would be a cycle.
  __internals: { lastExportAtFor },
} = require('./stock-preparation-operator-project-directory.cjs')
const { optionalString } = require('./stock-preparation-common.cjs')
const { readProjectRefreshState } = require('./stock-preparation-refresh-state.cjs')
// THE PULL-TARGET READS LIVE IN ONE MODULE, SHARED WITH THE DIRECTORY. `resolveOwnBoundSheet` (the
// tenant gate on `action.target`), `parsePlmRefreshTimestampMs` and `readPullTargetRowFacts` were
// defined in THIS file until the operator project directory needed the same three facts out of the
// same sheet. They MOVED to `stock-preparation-pull-target-scan.cjs` rather than being copied, so
// the board and the directory cannot drift on which sheet is the caller's own, on how a
// `lastPlmRefreshAt` cell is parsed, or on what a TRUNCATED scan is allowed to claim. Nothing about
// this module's behaviour changed with the move, and the three are still re-exported under
// `__internals` at the bottom of this file so the suite addresses them where it always did.
// `resolveFillTarget` and `STOCK_PREPARATION_FILL_VIEW_LOGICAL_ID` MOVED to the same module in this
// pass, for the same reason the three above did: the operator DIRECTORY now hands out the same handle
// (so 「打开备料多维表」 works before any project is open), and one tenant-gated handle builder is the
// only way the two reads cannot drift about which sheet a caller may be pointed at. Both are still
// re-exported below so this module's callers and its suite address them where they always did.
const {
  STOCK_PREPARATION_FILL_OBJECT_ID,
  STOCK_PREPARATION_FILL_VIEW_LOGICAL_ID,
  // The deep link's FALLBACK view — the host's own default-view id. Re-exported below beside the
  // preferred id so the suite can pin both halves of the "prefer the fill view, fall back to the
  // default one" decision in one place.
  STOCK_PREPARATION_FILL_VIEW_FALLBACK_LOGICAL_ID,
  parsePlmRefreshTimestampMs,
  readPullTargetRowFacts,
  resolveFillTarget,
  resolveOwnBoundSheet,
} = require('./stock-preparation-pull-target-scan.cjs')

/**
 * THE FROZEN PROJECTION. A key is added here deliberately or not at all — the response object below
 * is built key by key against this list and the suite asserts the two are set-equal, so a future
 * `...row` spread cannot quietly put a customer row value on this surface.
 */
const STOCK_PREPARATION_PROJECT_BOARD_KEYS = Object.freeze([
  'tenantId',
  'projectId',
  'projectNo',
  'projectName',
  'projectStatus',
  // ── THE ARCHIVE. Written by `mvp-persist`, which is platform-admin: on an operator's own run these
  //    are all zero/null, and `archivedSnapshotPresent` is how a reader knows that is what they mean.
  'lastSyncRunId',
  'snapshotBatchCount',
  'openExceptionCount',
  'heldLineCount',
  'readyLineCount',
  'archivedSnapshotPresent',
  // ── THE PULL. Counted in the bound table-action target — the sheet `apply` writes and the export
  //    reads. This is the operator's own evidence, and the only family that answers 「拉过了吗?」.
  'pullTargetReady',
  'pulledRowCount',
  'activePulledRowCount',
  'pulledRowCountBounded',
  // The max `lastPlmRefreshAt` seen across this project's rows in the SAME scan that produces the
  // counts above — no second read, no new write. NAMED `lastChangedFromPlmAt`, deliberately NOT
  // `lastPulledAt` / 「上次同步」: `lastPlmRefreshAt` is written ONLY by `runPatch`
  // (stock-preparation-conflict-planner.cjs), which rides along an add/update/inactive DECISION
  // (`makeAddDecision` / `makeUpdateDecision` / `makeInactiveDecision`). `makeSkipDecision` — the
  // decision an UNCHANGED row gets on every ordinary re-pull — calls no `runPatch` at all, so a run
  // that finds nothing new leaves this stamp exactly where the LAST run that changed something left
  // it. A project whose BOM has been stable for a week, pulled successfully every single day since,
  // shows a week-old timestamp here. That is why the exposed name and the frontend label both say
  // "最近变更 / last CHANGE", never "最近同步 / last SYNC" — the true "when did we last pull, even if
  // nothing changed" answer needs a dedicated audit action this PR does not add (owner decision).
  // NULL when the bound target does not bind `lastPlmRefreshAt` (an OPTIONAL column, unlike the two
  // SCOPE fields), has no rows yet, OR the scan hit `PULL_TARGET_MAX_PAGES` (see
  // `lastChangedFromPlmBounded`) — never a thrown error.
  'lastChangedFromPlmAt',
  // TRUE exactly when `lastChangedFromPlmAt` is a max over a TRUNCATED subset rather than the whole
  // project — the same `PULL_TARGET_MAX_PAGES` bound `pulledRowCountBounded` already reports for the
  // row counts. A max computed over a prefix of an UNORDERED page scan is not a floor the way a
  // truncated COUNT is: rows past the bound could easily carry a NEWER `lastPlmRefreshAt` than
  // anything seen, so reporting the partial max as `lastChangedFromPlmAt` would silently understate
  // how fresh the data is — the exact "cron ran fine, page just says it looks stale" failure this
  // field exists to prevent. So the bounded case reports `lastChangedFromPlmAt: null` INSTEAD of a
  // number that could quietly be wrong, and this flag is how a reader tells "we don't know" apart
  // from "no row has ever changed".
  'lastChangedFromPlmBounded',
  'pendingDecisionCount',
  'lastExportAt',
  'fillTarget',
  'directoryReady',
  'ledgerReady',
  // PR-5 (batch-refresh step 4, design §11 / §13): the project's derived refresh state —
  // `readProjectRefreshState`'s own values-free object (status token, zh label, governed, exportAllowed,
  // settled, counts; `unreadable: { reason, store?, operation? }` when it could not be read).
  'refresh',
])

// 批次标识 BI-1b (design §8.7; P-7; register R-65): the keys the board answers ONLY when the route hands the optional
// reader (the pull-batch switch is on). Off => exactly STOCK_PREPARATION_PROJECT_BOARD_KEYS, byte-identical.
const STOCK_PREPARATION_PROJECT_BOARD_OPTIONAL_KEYS = Object.freeze(['pullBatch'])

/**
 * PR-5: the board's `refresh` stanza. A reader that is not wired, or a project with no bound sheet to consult,
 * answers the `unreadable` state with a closed-shape reason. A reader REFUSAL (409 RETARGETED / TENANT_MISMATCH,
 * 422) is the `unreadable` state too, with the overview's token `consult_refused` (step-4 review follow-ups,
 * #6566 N4; R-60 ⑤: a read surface that cannot read says 状态读取失败) — nothing of the refusal is carried, and
 * the write lanes and the formal export still refuse on the same reader (D-3). Any OTHER throw is rethrown: the
 * board is one project, so a defect stays a loud (values-free) 500 rather than a quiet stanza.
 */
async function readRefreshStanza({ readRefreshState, projectNo, boundTarget }) {
  const sheetId = boundTarget && optionalString(boundTarget.sheetId)
  if (typeof readRefreshState !== 'function') {
    return readProjectRefreshState({ ok: false, failure: { store: 'governance', operation: 'reader_absent' } })
  }
  if (!sheetId) {
    return readProjectRefreshState({ ok: false, failure: { store: 'registry', operation: 'bound_target_absent' } })
  }
  let read
  try {
    read = await readRefreshState({ projectNo, sheetId })
  } catch (error) {
    const status = error && Number.isInteger(error.status) ? error.status : null
    if (status === 409 || status === 422) {
      return readProjectRefreshState({ ok: false, failure: { store: 'governance', operation: 'consult_refused' } })
    }
    throw error
  }
  const state = read && typeof read === 'object' && read.state && typeof read.state === 'object' ? read.state : null
  return state || readProjectRefreshState({ ok: false, failure: { store: 'governance', operation: 'reader_shape' } })
}

/**
 * The closed `mode` set for the audit row. Two values, and the miss is one of them: a board read that
 * found nothing still HAPPENED, and the trail records that it did without recording what was asked
 * for. Both are enum tokens, so neither can smuggle a business value past the store's structural gate.
 */
const STOCK_PREPARATION_PROJECT_BOARD_MODES = Object.freeze([
  'operator_project_board',
  'operator_project_board_miss',
])

const STOCK_PREPARATION_PROJECT_BOARD_AUDIT_ACTION = 'project_board_read'

class StockPreparationProjectBoardError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationProjectBoardError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/**
 * THE ONE REFUSAL THIS MODULE RAISES, and it is deliberately shapeless.
 *
 * No `details`, no projectNo echo, no hint about which of the two reasons applied. "This project
 * number is not one of yours" and "this project number is nobody's" must be the same sentence, or a
 * tenant-A operator could enumerate tenant B's project numbers by watching the refusals differ.
 */
function notFound() {
  return new StockPreparationProjectBoardError(
    404,
    'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND',
    'no such project in this tenant',
  )
}

// THE DEEP-LINK HANDLE IS `resolveFillTarget`, and it now lives in
// stock-preparation-pull-target-scan.cjs beside the tenant gate it rides on (`resolveOwnBoundSheet`),
// because the operator DIRECTORY hands out the SAME handle as of this pass. The claim it does NOT
// make, and the two things that make it honest anyway, are argued in this file's header and at the
// function itself; nothing about the board's behaviour changed with the move, and it is still
// re-exported under `__internals` at the bottom of this file.

/**
 * READ ONE PROJECT'S BOARD, or refuse with the shapeless 404.
 *
 * @param {object} params
 * @param {object} params.recordsApi        the service-account records API
 * @param {object} params.provisioning      the plugin-scoped multitable provisioning surface
 * @param {string} params.targetProjectId   the caller's OWN staging project (derived from the scope)
 * @param {object} params.scope             the resolved operator value scope — required, not optional
 * @param {string} params.projectNo         the project number asked for
 * @param {object} [params.boundTarget]     the bound table-action target (`action.target`), or null
 *                                          when nothing is bound — see `resolveFillTarget`
 * @param {object} [params.audit]           the audit store, for the values-free last-export lookup
 *
 * @returns {Promise<{ board: object, mode: string, projectCount: number }>}
 *          `mode` is the audit mode the ROUTE records; `projectCount` is the values-free size of the
 *          directory this read walked. Neither is part of the board projection.
 */
async function readOperatorProjectBoard({
  recordsApi,
  provisioning,
  targetProjectId,
  scope,
  projectNo,
  boundTarget,
  audit,
  // PR-5 (design §11 / §13, O-18): the governance reader's `readRefreshState({ projectNo, sheetId })`
  // — the route binds the tenant; the board serializes ONLY its `.state` (the consult is private).
  // Absent reader / no bound sheet: the stanza is `unreadable` by name, never a fabricated "complete".
  readRefreshState = null,
  // PR-5: the tenant's open refresh holds by project number (see listOperatorProjectDirectory).
  refreshHoldCounts = null,
  // 批次标识 BI-1b: the pull-batch stanza reader (values-free, fail-soft) — passed by the route only while the switch is
  // on. Absent => no `pullBatch` key.
  readPullBatchStanza = null,
} = {}) {
  if (!scope || !optionalString(scope.tenantId)) {
    throw new StockPreparationProjectBoardError(
      500,
      'PROJECT_BOARD_SCOPE_REQUIRED',
      'the project board requires a resolved operator value scope',
    )
  }
  const wanted = optionalString(projectNo)
  if (!wanted) {
    throw new StockPreparationProjectBoardError(
      400,
      'STOCK_PREPARATION_PROJECT_BOARD_REQUEST_INVALID',
      'projectNo is required',
      { field: 'projectNo' },
    )
  }

  // The SAME read the directory route answers with, under the SAME scope, NARROWED to the one
  // project this board is about. A project belonging to another tenant is simply absent from it,
  // which is why the two 404s below cannot differ — the narrowing filters within the caller's own
  // already-verified staging project, so it can only ever return a subset of the unnarrowed read.
  const directory = await listOperatorProjectDirectory({
    recordsApi,
    provisioning,
    targetProjectId,
    scope,
    projectNo: wanted,
    // The board projects its own frozen key set, so it may consume the pending INDEX in process; the
    // directory route, whose response shape is frozen and asserted, does not ask for it.
    includePendingIndex: true,
    refreshHoldCounts,
  })

  const match = directory.projects.find((project) => optionalString(project.projectNo) === wanted) || null

  // THE PULL TARGET, resolved through the caller's OWN-sheet gate and counted for this project.
  // Both the fill handle and these counts hang off the one gate, so they cannot disagree.
  const ownSheet = await resolveOwnBoundSheet(provisioning, targetProjectId, boundTarget)
  const pullTarget = await readPullTargetRowFacts(recordsApi, ownSheet, boundTarget, wanted)

  // ---------------------------------------------------------------------------
  // EXISTENCE: EITHER STORE — AND THE TENANT MODEL THAT MAKES THAT SOUND
  // ---------------------------------------------------------------------------
  //
  // "Is this project one of yours?" has two admissible answers, because the two stores are written
  // by two different tiers and the operator can only reach one of them:
  //
  //   * the ARCHIVE (`match`) — the MVP project ledger under the caller's own staging project,
  //     written by `mvp-persist`, which stayed platform-admin; and
  //   * the PULL TARGET (`pullTarget.rowCount > 0`) — the rows `apply` wrote, which is the ONLY
  //     store an operator's own four-step run touches.
  //
  // Without the second, a project a floor operator pulled themselves was NOT FOUND forever: the page
  // built for them could not show them the work they had just done.
  //
  // ---------------------------------------------------------------------------
  // THE TENANT MODEL, STATED PLAINLY — because an earlier version of this comment overclaimed
  // ---------------------------------------------------------------------------
  //
  // THE FACTS, none of which this PR invented:
  //   * `action.target` is DEPLOY-TIME configuration. There is one list, shared by every tenant on
  //     the deployment; the sheet it names is not derived from anybody's tenant.
  //   * `plm_stock_preparation_main` has NO tenant column. The only row-level scope inside it is
  //     `projectNo`.
  // The export route has said exactly this in its own header since it shipped; this comment now says
  // it too, in the same words, instead of implying a stronger boundary than the data model has.
  //
  // WHAT THAT MAKES TRUE, AND IT IS ENOUGH:
  //   * the bound sheet is owned by exactly ONE project, and `resolveOwnBoundSheet` proves the
  //     caller's own staging project is that one — by the provisioning registry, or by the
  //     deterministic id. A caller who is NOT the owner never reads that sheet at all, so for them
  //     the pull-target disjunct cannot fire and every projectNo answers the identical, detail-free
  //     404 an unknown number gets. That much is a real boundary and B-02 pins it.
  //   * for the ONE tenant who DOES own the sheet, every projectNo in it is theirs BY DEFINITION.
  //     There is no "another tenant's projectNo" inside a single-tenant sheet — the sheet has one
  //     owner, and rows only arrive in it through an `apply` that owner ran.
  //
  // WHAT THIS DOES NOT CLAIM. It does not claim that a deployment which points several tenants at one
  // shared target keeps their rows apart: it cannot, because the table has no tenant column, and the
  // export route has the same property for the same reason. On such a deployment the owning tenant
  // reads the whole sheet — which is what "owning" means here. Making the target per-tenant is a
  // change to the table-action model that both routes need, and it is not this PR.
  //
  // The suite pins BOTH halves: two projectNos in the owner's own bound sheet are both readable, and
  // a non-owning tenant gets the identical 404 for a projectNo even when rows for it exist in that
  // sheet (B-13).
  if (!match && pullTarget.rowCount === 0) {
    // Reported so the ROUTE can audit that a miss happened, then rethrown. The refusal itself stays
    // shapeless — the caller learns nothing beyond "not one of yours".
    const error = notFound()
    error.auditMode = STOCK_PREPARATION_PROJECT_BOARD_MODES[1]
    error.projectCount = directory.projectCount
    error.pullTargetReady = pullTarget.ready
    throw error
  }

  const fillTarget = await resolveFillTarget(provisioning, ownSheet, targetProjectId)
  const lastExportAt = await lastExportAtFor(audit, {
    tenantId: scope.tenantId,
    projectNo: wanted,
  })

  // BUILT KEY BY KEY. `match` is never spread — see STOCK_PREPARATION_PROJECT_BOARD_KEYS.
  //
  // When there is no archive row, the archive fields are null/zero and `archivedSnapshotPresent` is
  // false — NOT because "nothing was pulled", but because nobody has archived it. Those are different
  // facts and the projection keeps them apart; conflating them is precisely what made a successful
  // import read as 「还没拉过」. `projectNo` is the caller's own input echoed back (it is theirs), and
  // `projectName` stays null rather than inventing one from a sheet that does not carry it.
  const board = {
    tenantId: scope.tenantId,
    projectId: match ? match.projectId : null,
    projectNo: match ? match.projectNo : wanted,
    projectName: match ? match.projectName : null,
    // NULL, not a placeholder enum: there is no archive row, so this project HAS no stored status.
    // ('unknown' would also be a literal outside the seeded stock_preparation_project_status_v1
    // vocabulary — the option-catalog guard is right that such a value has no fate on a real
    // deployment, and inventing one here would be exactly the placeholder the directory module
    // refuses to emit for projectNo/projectName.)
    projectStatus: match ? match.projectStatus : null,
    lastSyncRunId: match ? match.lastSyncRunId : null,
    snapshotBatchCount: match ? match.snapshotBatchCount : 0,
    openExceptionCount: match ? match.openExceptionCount : 0,
    heldLineCount: match ? match.heldLineCount : 0,
    readyLineCount: match ? match.readyLineCount : 0,
    archivedSnapshotPresent: match !== null,
    pullTargetReady: pullTarget.ready,
    pulledRowCount: pullTarget.rowCount,
    activePulledRowCount: pullTarget.activeRowCount,
    pulledRowCountBounded: pullTarget.bounded,
    lastChangedFromPlmAt: pullTarget.lastChangedFromPlmAt,
    lastChangedFromPlmBounded: pullTarget.lastChangedFromPlmBounded === true,
    // KEYED BY THE BUSINESS NUMBER, so it survives an absent archive row. Reading this off the
    // archive row made the board answer 「没有要您拿主意的事」 for precisely the flow this page
    // exists for — an operator's own pull, which queues decisions but writes no MVP project row —
    // while `ledgerReady: true` asserted the ledger had been consulted and was healthy. The map is
    // keyed by projectNo, which the ledger itself is keyed by, so it needs no archive at all.
    pendingDecisionCount: (directory.pendingByProjectNo instanceof Map
      ? directory.pendingByProjectNo.get(wanted)
      : undefined) ?? 0,
    lastExportAt,
    fillTarget,
    directoryReady: directory.directoryReady,
    ledgerReady: directory.ledgerReady,
    // PR-5: the project's refresh state — a values-free stanza (tokens, counts, booleans), the ONE
    // derived state every formal surface keys on. `unreadable` carries its own reason when the sheet is
    // not bound or the reader is not wired; three distinct answers, never zero (design D8 / §9.5).
    refresh: await readRefreshStanza({ readRefreshState, projectNo: wanted, boundTarget }),
  }
  // 批次标识 BI-1b (G10): fail-soft — the board never fails for the stanza.
  if (typeof readPullBatchStanza === 'function') {
    board.pullBatch = await readPullBatchStanzaSoftly(readPullBatchStanza, {
      projectNo: wanted,
      boundTarget: ownSheet ? boundTarget : null,
    })
  }

  return {
    board,
    mode: STOCK_PREPARATION_PROJECT_BOARD_MODES[0],
    projectCount: directory.projectCount,
  }
}

async function readPullBatchStanzaSoftly(reader, input) {
  try {
    const stanza = await reader(input)
    if (stanza && typeof stanza === 'object') return stanza
  } catch {
    // fall through to the fail-soft answer
  }
  return Object.freeze({ enabled: true, ready: false, latest: null, batchCount: null, paused: 'ledger_unreadable' })
}

module.exports = {
  STOCK_PREPARATION_FILL_OBJECT_ID,
  STOCK_PREPARATION_FILL_VIEW_LOGICAL_ID,
  STOCK_PREPARATION_FILL_VIEW_FALLBACK_LOGICAL_ID,
  STOCK_PREPARATION_PROJECT_BOARD_AUDIT_ACTION,
  STOCK_PREPARATION_PROJECT_BOARD_KEYS,
  STOCK_PREPARATION_PROJECT_BOARD_MODES,
  STOCK_PREPARATION_PROJECT_BOARD_OPTIONAL_KEYS,
  StockPreparationOperatorDirectoryError,
  StockPreparationProjectBoardError,
  readOperatorProjectBoard,
  __internals: {
    lastExportAtFor,
    notFound,
    parsePlmRefreshTimestampMs,
    readPullTargetRowFacts,
    resolveFillTarget,
    resolveOwnBoundSheet,
  },
}

'use strict'

// O2 / R-11 — the `/stock-prep` CONFIRMATION-QUEUE WORKBENCH access vocabulary.
//
// WHY THIS MODULE EXISTS
//
// R-11 (docs/development/takeover-beiliao-20260821/decision-register.md) approves the vocabulary
// `stock-prep:read` / `stock-prep:operate` / `stock-prep:admin` and attaches two constraints:
//
//   (a) 映射零自动 — the mapping is ZERO-AUTOMATIC. No pre-existing scope silently becomes a
//       stock-prep scope: the new codes start with zero holders and are granted per role,
//       explicitly. In particular `integration:write` does NOT become a stock-prep operator.
//   (b) 「write→admin」被否 — the earlier proposal to route the operator tier through the platform
//       admin gate was REJECTED, because the admin tier also opens provisioning and customer-pack
//       installation, which is the opposite of a scoped column/queue permission.
//
// and the O1' ruling (o1-ruling-20260829.md §附) narrows `/stock-prep` to the confirmation-queue
// workbench, holding it admin-scoped until the page's capabilities and the route vocabulary agree.
// This module IS that agreement: one frozen capability manifest, one pure decision function, shared
// by the HTTP gate (`http-routes.cjs`) and by the web guard/control tests that import it live.
//
// THE R-11 ALIGNMENT PRINCIPLE, stated as code
//
//   what is visible must be actionable, and what is not permitted must not be visible.
//
// A manifest entry binds, in ONE place, the permission code, the HTTP route the code gates, and the
// front-end control id that may render only when the code is held. Both directions of the alignment
// assertion (nothing visible-but-403, nothing permitted-but-hidden) are therefore decidable from
// this file alone, for any permission subset — see the matrix suites.
//
// THE LADDER (and the one place it is deliberately a CONJUNCTION, not an implication)
//
//   platform admin (`role:admin` | `integration:admin`)  -> satisfies every code below
//   `stock-prep:admin`                                   -> satisfies read, operate and pull
//   `stock-prep:read`                                    -> satisfies read
//   `stock-prep:operate` AND `stock-prep:read`           -> satisfies operate
//   `stock-prep:pull` AND `operate` AND `read`           -> satisfies pull
//
// `operate` requires `read` alongside it rather than implying it. That is not pedantry, it is the
// alignment principle made unbreakable: the page is reachable exactly on `read`, so an
// operate-WITHOUT-read grant would be a principal who may call confirm but can never see the queue
// — permitted-but-hidden, the exact failure R-11 forbids. Requiring the conjunction makes that grant
// confer nothing at all on either side, so no permission subset can produce a misaligned actor.
// Note the direction: the conjunction is STRICTER than an implication would be, so it can only
// refuse callers an implication would have admitted. It is never a widening.
//
// `pull` (S0 of the 2026-10-08 ADR, owner ruling of the same day) takes the same shape one rung up:
// the pull panel lives on the project board, and the board is OPERATE, so a pull-WITHOUT-operate
// grant would be a principal the server admits to the pull routes who can never reach the panel
// that drives them. The three-way conjunction makes that grant confer nothing, for the same reason.
//
// FAIL-CLOSED: an unknown code in this namespace is refused for EVERYONE, platform admin included.
// A typo in a route's gate token therefore 403s loudly instead of silently falling through to the
// legacy `integration:write` default — and `stockPrepGateTokensInSource` lets a suite prove that no
// such typo exists in the route table.

const PLATFORM_ADMIN_PERMISSIONS = Object.freeze(['role:admin', 'integration:admin'])

const STOCK_PREP_PERMISSION_NAMESPACE = 'stock-prep'

/** READ — the values-free confirmation queue: pending decisions, counts, hold reasons, status enums. */
const STOCK_PREP_READ = 'stock-prep:read'
/** OPERATE — confirm a decision (the frozen action vocabulary) and the O1'-A value-entry surface. */
const STOCK_PREP_OPERATE = 'stock-prep:operate'
/**
 * ADMIN — the workbench-scoped ceiling. Deliberately BELOW platform admin: it opens nothing outside
 * this manifest EXCEPT the 安装/体检 page's 「把系统表的英文表头改成中文」 relabel
 * (POST /api/integration/stock-preparation/managed-tables/relabel-zh), which is gated on this code
 * directly and manifest-exempt with its reason in the permission-matrix suite (M-07/M-08).
 *
 * THAT IS A WRITE SCOPE, stated plainly: a holder may RENAME the customer's managed tables — still-
 * English columns and sheet names of the main table, the confirmation ledger and configured
 * sandboxes — to their template Chinese names. Bounded three ways: compare-and-set (only a name that
 * is still exactly the English template label moves; nothing comes from the request), bound to a
 * preview (`planDigest`), and DEFAULT OFF behind the operator switch
 * MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED (exactly 'true'). It provisions nothing and installs
 * nothing. The RBAC description below says the same, and a migration carries it to existing rows.
 */
const STOCK_PREP_ADMIN = 'stock-prep:admin'
/**
 * PULL — 「拉取人员」. The owner ruled on 2026-10-08 (ADR adr-stock-prep-project-sheets-20261008,
 * addendum A) that a floor operator must NOT pull from PLM: only a holder of this code may run the
 * pull (dry-run / apply / the large-BOM background channel / reconcile), and — in the slices that
 * follow S0 — create a project's sheet and archive / restore it. This REVERSES the earlier
 * 「一线可以自助拉取」 ruling that the operator-pull block below used to encode; see that block.
 *
 * It is a CONJUNCTION with operate and read (`satisfiesStockPrepAccess`): the pull panel is on the
 * project board, which is OPERATE, so a pull-without-operate grant would be permitted-but-hidden.
 * `stock-prep:admin` and the platform admins satisfy it through the ladder, unchanged.
 */
const STOCK_PREP_PULL = 'stock-prep:pull'

const STOCK_PREP_PERMISSION_CODES = Object.freeze([STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_ADMIN, STOCK_PREP_PULL])

// Human-readable rows for the RBAC seed migration; kept next to the codes so the two cannot drift.
const STOCK_PREP_PERMISSION_DESCRIPTORS = Object.freeze([
  Object.freeze({ code: STOCK_PREP_READ, name: 'Stock Prep Read', description: 'Read the values-free stock-preparation confirmation queue' }),
  Object.freeze({ code: STOCK_PREP_OPERATE, name: 'Stock Prep Operate', description: 'Confirm stock-preparation queue decisions and read back own value entry' }),
  // The ADMIN description gained the relabel write (客户反馈 2026-09-24 #4a). The seed migration used
  // ON CONFLICT DO NOTHING, so the new text reaches existing rows through its own compare-and-set
  // migration (zzzz20260927120000_update_stock_prep_admin_permission_description). S1 (R-35) then
  // dropped the words "no provisioning": the ladder short-circuits ADMIN into the PULL tier, and a
  // puller may now create ONE per-project sheet from the frozen template (the named R-11 exception),
  // so a role editor reading "no provisioning" would be reading a lie. The second compare-and-set
  // (zzzz20261009120000_update_stock_prep_admin_permission_description_project_sheets) carries THIS
  // text to existing rows; the permission-matrix suite pins the whole chain byte-equal.
  Object.freeze({ code: STOCK_PREP_ADMIN, name: 'Stock Prep Admin', description: 'Workbench-scoped stock-preparation administration (no pack install; may relabel still-English managed-table headers to their Chinese template names when the operator switch is on; includes the puller tier, which may create one per-project stock-preparation sheet from the frozen template when the project-sheets switch is on)' }),
  // Seeded by its own migration (zzzz20261008120000_add_stock_prep_pull_permission), which the
  // permission-matrix suite pins byte-equal to this row.
  Object.freeze({ code: STOCK_PREP_PULL, name: 'Stock Prep Pull', description: 'Pull from PLM into the stock-preparation sheet (dry-run, apply, large-BOM background channel, reconcile); in later slices also create project sheets and archive/restore them. The holder must also hold stock-prep:operate and stock-prep:read' }),
])

/**
 * The PLATFORM admin tier gates inventory status and manual source reads as well as reconcile and ensure.
 *
 *  - reconcile re-runs the readonly table-action plan, which is a SOURCE READ off the customer's
 *    system and, on a B2a-armed deployment, consumes an operation claim. Letting a customer operator
 *    trigger source reads is an owner-level decision, not a technical-lead one, so it stays where it
 *    is and this PR does not move it.
 *  - ensure PROVISIONS the managed ledger table — schema authoring. R-11(b) names provisioning as
 *    precisely what the operator tier must not open.
 */
const PLATFORM_ADMIN_GATE = 'admin'

/**
 * The workbench capability manifest. One row = one operator-facing capability, binding:
 *   capability : stable id, used by both suites and by the front-end control registry
 *   code       : the permission code that gates it (a stock-prep code, or PLATFORM_ADMIN_GATE)
 *   method/path: the HTTP route, verbatim as registered in http-routes.cjs
 *   control    : the front-end control's data-testid; null when the capability has no control
 *
 * Frozen: a new operator-facing route MUST be added here, or the manifest-vs-route-table assertion
 * in the plugin matrix suite fails.
 */
const STOCK_PREP_WORKBENCH_CAPABILITIES = Object.freeze([
  Object.freeze({
    capability: 'confirmationQueue.readiness',
    code: STOCK_PREP_READ,
    method: 'GET',
    path: '/api/integration/stock-preparation/confirmation-decisions/readiness',
    control: 'stock-prep-confirmation-readiness',
  }),
  Object.freeze({
    capability: 'confirmationQueue.list',
    code: STOCK_PREP_READ,
    method: 'GET',
    path: '/api/integration/stock-preparation/confirmation-decisions',
    control: 'stock-prep-confirmation-queue-refresh',
  }),
  Object.freeze({
    capability: 'confirmationQueue.valueEntry',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/confirmation-decisions/value-entry',
    control: 'stock-prep-confirmation-value-entry',
  }),
  Object.freeze({
    capability: 'confirmationQueue.confirm',
    code: STOCK_PREP_OPERATE,
    method: 'POST',
    path: '/api/integration/stock-preparation/confirmation-decisions/confirm',
    control: 'stock-prep-confirmation-confirm',
  }),
  Object.freeze({
    // 按项目导出物料 Excel — 仓库/采购's project materials export. VALUE-BEARING (material names,
    // quantities), so it rides the SAME notch-tighter OPERATE tier as valueEntry above, not the broad
    // READ queue-watcher tier. See stock-preparation-prep-line-export.cjs and the export route's own
    // comment in http-routes.cjs for the full gate-choice justification.
    capability: 'confirmationQueue.export',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/prep-lines/export',
    control: 'stock-prep-confirmation-export',
  }),
  Object.freeze({
    // 一线看得见自己工厂的项目 — the operator's OWN-TENANT project directory / worklist. VALUE-BEARING
    // (project numbers and names), so it rides OPERATE for the same reason valueEntry and export do.
    // It is a SIBLING of the values-free GET /stock-preparation/projects, which keeps its
    // `integration:read` gate and its values-free projection untouched and is deliberately NOT a
    // member of this manifest — that route belongs to the platform/admin workspace, not this
    // workbench. See stock-preparation-operator-project-directory.cjs for the whole posture.
    capability: 'confirmationQueue.projectDirectory',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/operator/projects',
    control: 'stock-prep-operator-project-directory',
  }),
  Object.freeze({
    // 通知下一步 — whose turn it is on this project. VALUES-FREE (step keys from the closed handoff
    // vocabulary, indices, booleans and handler COUNTS — never a material name, quantity or handler
    // identity), so it rides the broad READ queue-watcher tier along with the rest of the values-free
    // stock-prep read surface.
    //
    // `control: null` is deliberate and is NOT an oversight. Every other control in this manifest is
    // presence-equivalent to its permission, which is exactly what lets the F-04 matrix assert
    // rendered === granted in BOTH directions. These two are additionally gated on RUNTIME TURN STATE
    // (the caller must be the current handler), so a fully permitted principal who is simply not
    // whose-turn-it-is legitimately sees no control — presence would not equal grant, and F-04 would
    // red for a correct UI. Their visibility is covered by its own suite
    // (apps/web/tests/StockPreparationHandoff.spec.ts) instead of by the matrix.
    capability: 'handoff.read',
    code: STOCK_PREP_READ,
    method: 'GET',
    path: '/api/integration/stock-preparation/handoff',
    control: null,
  }),
  Object.freeze({
    // 通知下一步 — the advance itself. Rides the OPERATE write tier, the same notch as
    // confirmationQueue.confirm above and for the same reason: it mutates durable state and has an
    // outside-the-system effect (a DingTalk message). See the `control: null` note above.
    capability: 'handoff.advance',
    code: STOCK_PREP_OPERATE,
    method: 'POST',
    path: '/api/integration/stock-preparation/handoff/advance',
    control: null,
  }),
  Object.freeze({
    // 项目备料页 — ONE PROJECT'S BOARD, the operator's landing view. VALUE-BEARING (this project's
    // number and name), so it rides OPERATE for the same reason valueEntry, export and the project
    // directory do. It belongs in this manifest because it is gated on a stock-prep code and has a
    // control of its own — the reverse assertion in the matrix suite (every OPERATE-gated
    // stock-prep route is a member) is what now makes that non-optional.
    capability: 'confirmationQueue.projectBoard',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/board',
    control: 'stock-prep-operator-project-board',
  }),
  // 一个项目一张备料表 (ADR adr-stock-prep-project-sheets-20261008 §4; S1 routes R-35, S2 controls
  // R-36). The three project-sheet routes joined this manifest in S2, which is when their controls
  // shipped; S1 had them on a named, expiring M-07 exemption. All three answer 404
  // STOCK_PREPARATION_PROJECT_SHEETS_DISABLED while the default-OFF switch is off — that is a
  // refusal by CONFIG, after the permission gate, exactly like the unconfigured handoff answering
  // 501 — so "visible == actionable" is decided by the gate below and the controls render only
  // once the server has answered (switch on). None of the three controls lives on the
  // confirmation-queue view; the web matrix suite lists them as such and names the suite that
  // asserts their alignment on the surface they do live on (StockPreparationProjectTarget.spec.ts).
  Object.freeze({
    // The project's sheet state (absent / active / archived), its deep-link handles and bounded row
    // counts — values-free. OPERATE, the board's tier: a floor operator sees whether their project
    // has a sheet and opens it (「直接打开」), but `may.*` is computed on the PULL tier.
    capability: 'projectTarget.read',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target',
    control: 'stock-prep-project-target-status',
  }),
  Object.freeze({
    // First pull checks PLM before provisioning the frozen template. Same pull permission.
    capability: 'projectTarget.create',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target',
    control: 'stock-prep-project-sync-run',
  }),
  Object.freeze({
    capability: 'projectTarget.sharedRecreationStatus',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/shared-recreation',
    control: 'stock-prep-shared-recreation-status',
  }),
  Object.freeze({
    capability: 'projectTarget.sharedRecreate',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/shared-recreation',
    control: 'stock-prep-shared-recreate',
  }),
  Object.freeze({
    // The tenant's registry rows (handles, enums, counts). OPERATE. Its control is the home page's
    // 「每个项目一张备料表」 line, which renders only when this list answered.
    capability: 'projectTarget.list',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/project-targets',
    control: 'stock-prep-project-target-list',
  }),
  // S4 (ADR §6, register R-38) — 归档代替删除 (Q2): the two lifecycle routes, PULL tier like the
  // create (S0; `stock-prep:admin` and the platform admin pass through the ladder). Both change the
  // registry row only — never the sheet, its rows or its grants — and both answer 404 DISABLED while
  // the default-OFF switch is off, after the gate. Their controls live on 项目备料页's sheet-state
  // line and render only for the PULL tier, on the state the server says the action fits
  // (`may.archive` / `may.restore`); StockPreparationProjectArchive.spec.ts asserts the alignment.
  Object.freeze({
    capability: 'projectTarget.archive',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/archive',
    control: 'stock-prep-project-target-archive',
  }),
  Object.freeze({
    capability: 'projectTarget.restore',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/restore',
    control: 'stock-prep-project-target-restore',
  }),
  // S3 (ADR §5, register R-37) — the project overview (Q5) and the O2(a) project-level columns. All
  // three are OPERATE, as the ADR writes them (project-fields: 「门 OPERATE」; refresh: 「OPERATE 档」):
  // a floor operator may read / set 负责人 / 备注 / 计划完成 on a project they work and rebuild the
  // read-only overview; the overview SHEET itself is host-level read-only for every person, admins
  // included. All three answer 404 DISABLED while the default-OFF switch is off, after the gate. The
  // fields form lives on 项目备料页's sheet-state line, the refresh button on the home page;
  // StockPreparationProjectOverview.spec.ts asserts the alignment where they live. The project-level
  // texts travel ONLY through these two routes' bodies and the overview cells — never an audit row.
  Object.freeze({
    capability: 'projectFields.read',
    code: STOCK_PREP_OPERATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/project-fields',
    control: 'stock-prep-project-fields',
  }),
  Object.freeze({
    capability: 'projectFields.update',
    code: STOCK_PREP_OPERATE,
    method: 'PATCH',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/project-fields',
    control: 'stock-prep-project-fields-save',
  }),
  Object.freeze({
    capability: 'projectOverview.refresh',
    code: STOCK_PREP_OPERATE,
    method: 'POST',
    path: '/api/integration/stock-preparation/project-overview/refresh',
    control: 'stock-prep-project-overview-refresh',
  }),
  // S3 fix round 1 (R6): only the 拉取人员 tier CREATES the read-only overview (the project-target create
  // route does it too, best-effort); the OPERATE refresh projects into an existing one.
  Object.freeze({
    capability: 'projectOverview.ensure',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/project-overview/ensure',
    control: 'stock-prep-project-overview-ensure',
  }),
  // 备料分批拉取第一期 step 3 PR B (plan §5.1 / §7 G5, G7; register R-53, R-54) — THE PILOT MARKER of a
  // project sheet. Both ADMIN (R-53 owner default ②: enabling a pilot is an administrator's act; the
  // readiness answer names infrastructure facts, so the read is ADMIN too). The read is the pilot
  // status line on 项目备料页's sheet-state line, the enable its typed-confirmation button; both 404
  // DISABLED while the project-sheets switch is off, after the gate. There is NO unset capability.
  Object.freeze({
    capability: 'projectTarget.pilotRead',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/pilot',
    control: 'stock-prep-project-pilot-status',
  }),
  Object.freeze({
    capability: 'projectTarget.pilotEnable',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/pilot',
    control: 'stock-prep-project-pilot-enable',
  }),
  // 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4 / §8 「B4」; OQ4, OQ6; register R-68) — THE PER-SHEET
  // SWITCH 「允许人工补充行」 and the last pull's reminder. The READ is the PULL tier (OQ4: the reminder is on the project
  // sync panel for the people who pull, ADR §8 「B4」 6), the SET is ADMIN (OQ6: the 备料主管理员 flips it). Their
  // controls live on the project sync panel (StockPreparationProjectTargetManualRows.vue, mounted in
  // StockPreparationProjectSyncPanel.vue): the switch-state line (with the reminder), read only for a holder and rendered
  // once the server answered for a registered sheet, and the typed-confirmation switch button, rendered only for an
  // ADMIN while the server says `may.set`. Both 404 DISABLED while the project-sheets switch is off, after the gate. The
  // web suite StockPreparationProjectTargetManualRows.spec.ts (MR-ALIGN) asserts their alignment where they live.
  Object.freeze({
    capability: 'projectTarget.manualRowsRead',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows',
    control: 'stock-prep-project-manual-rows-status',
  }),
  Object.freeze({
    capability: 'projectTarget.manualRowsSet',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows',
    control: 'stock-prep-project-manual-rows-set',
  }),
  // Only the administrator can change a registered project's preview settings.
  Object.freeze({
    capability: 'projectTarget.materialChangeRulesRead',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules',
    control: 'stock-prep-project-material-change-rules-status',
  }),
  Object.freeze({
    capability: 'projectTarget.materialChangeRulesSet',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules',
    control: 'stock-prep-project-material-change-rules-set',
  }),
  // The list of sheets and the plan each one uses: the same readers as one project's settings.
  Object.freeze({
    capability: 'projectTarget.materialChangeRulesUsage',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/material-change-rules/usage',
    control: 'stock-prep-material-change-rules-usage',
  }),
  // The tenant's shared rule plans. Those who read a project's settings read them. Changing one, or copying one into
  // a sheet, stays with those who may change a sheet's settings.
  Object.freeze({
    capability: 'projectTarget.materialRulePlansRead',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/material-change-rules/plans',
    control: 'stock-prep-material-rule-plans',
  }),
  Object.freeze({
    capability: 'projectTarget.materialRulePlansSave',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/material-change-rules/plans',
    control: 'stock-prep-material-rule-plan-save',
  }),
  Object.freeze({
    capability: 'projectTarget.materialRulePlanApply',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules/apply-plan',
    control: 'stock-prep-material-rule-plan-apply',
  }),
  Object.freeze({
    capability: 'defaultWarehouse.read',
    code: STOCK_PREP_READ,
    method: 'GET',
    path: '/api/integration/stock-preparation/default-warehouse',
    control: 'stock-prep-default-warehouse-panel',
  }),
  Object.freeze({
    capability: 'defaultWarehouse.set',
    code: STOCK_PREP_ADMIN,
    method: 'PUT',
    path: '/api/integration/stock-preparation/default-warehouse',
    control: 'stock-prep-default-warehouse-save',
  }),
  Object.freeze({
    // 批次标识 BI-1b (design §8.7; register R-65): the pull-batch STATUS read of one project sheet — whether its two batch
    // columns are present / locked / visible, its ledger state and its values-free row classes. ADMIN (the install it
    // reports on is an owner-gated production write). `control: null` is deliberate: no web control renders this read yet
    // (BI-3 / BI-7 give it one — the handoff precedent above), so presence cannot equal grant for F-04.
    capability: 'projectTarget.pullBatchRead',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/pull-batch',
    control: null,
  }),
  // 批次标识 BI-7 (design §5.5 / §11; register R-65; rulings C2 / C6 / C8) — THE PULL-BATCH SETTINGS of 数据来源与体检:
  // the read (tenant default, fixed facts, every registered sheet's captured values and locks), the tenant-default
  // write and one captured sheet's rule / format write (typed confirmation). All ADMIN. Their controls live on the
  // settings panel of 数据来源与体检 (StockPreparationPullBatchSettingsPanel.vue) and render only after the read answered
  // 200; all three routes are 404 while either the pull-batch or the project-sheets switch is off, so the panel is
  // invisible then (C6). The web suite asserts the alignment in PBS-ALIGN.
  Object.freeze({
    capability: 'pullBatch.settingsRead',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/pull-batch/settings',
    control: 'stock-prep-pull-batch-settings-status',
  }),
  Object.freeze({
    capability: 'pullBatch.settingsSet',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/pull-batch/settings',
    control: 'stock-prep-pull-batch-settings-set',
  }),
  Object.freeze({
    capability: 'projectTarget.pullBatchSettingsSet',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/pull-batch/settings',
    control: 'stock-prep-project-pull-batch-settings-set',
  }),
  Object.freeze({
    // 批次标识 BI-2 (design §8.1; register R-65) — THE PER-SHEET INSTALL (dry_run / install / abort). ADMIN: an install is an
    // owner-gated production write (gate ② per sheet). `control: null` is deliberate: there is no web install control
    // (design §7.2) — installs run through this route or the ops script, whose default is a dry-run.
    capability: 'projectTarget.pullBatchInstall',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/pull-batch',
    control: null,
  }),
  // 备料分批拉取第一期 step 6d-2a (S6-6; step-6 design §6.6; register R-91) — THE DOUBLED-SHEET REPAIR of one project sheet:
  // the preview / execute route (retire a superseded root subtree, restore a retire run), the values-free fills report
  // and the run list. All ADMIN: a real run is an owner-gated production write (gate ② per sheet — the repair switch, the
  // typed project, the echoed preview digest, an approvalRef and a one-shot claim). All three answer 404 with zero IO
  // while MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED or the project-sheets switch is off. `control: null` is
  // deliberate: there is no web control for a repair — it runs through these routes under the owner's runbook.
  Object.freeze({
    capability: 'projectTarget.sheetRepair',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/sheet-repair',
    control: null,
  }),
  Object.freeze({
    capability: 'projectTarget.sheetRepairFillsReport',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/sheet-repair/fills-report',
    control: null,
  }),
  Object.freeze({
    capability: 'projectTarget.sheetRepairRuns',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/sheet-repair/runs',
    control: null,
  }),
  // 备料分批拉取第一期 step 4 PR-4 (design §13; register R-59) — THE PULLER'S CONFIRMATION SURFACE over a
  // governed project: the private hold page, the evidence behind a hold, a relationship's detail, and the
  // three decisions (confirm / 「暂不处理」 / end). All six are the PULL tier (D-14: the puller confirms;
  // `stock-prep:admin` and the platform admin through the ladder, a TENANTLESS platform admin refused by the
  // host-vouched scope). VALUE-BEARING (keys, quantities, before/after cells), every read audited.
  //
  // PR-7 (register R-62) assigned their control ids: they live on the 「物料变更确认」 tab of the 「工作」 group
  // (the web's StockPreparationRefreshQueueView.vue), never on the confirmation-queue view; the web's
  // StockPreparationRefreshQueue.spec.ts (RQ-ALIGN) asserts presence = grant where they live, and the browser
  // mirror stays byte-equal (F-01).
  Object.freeze({
    capability: 'refresh.holds',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/holds',
    control: 'stock-prep-refresh-holds',
  }),
  // A separate on-demand count on the home page. No private hold or review receipt.
  Object.freeze({
    capability: 'refresh.deferredSummary',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/deferred-summary',
    control: 'stock-prep-home-deferred-summary',
  }),
  Object.freeze({
    capability: 'refresh.evidence',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/evidence',
    control: 'stock-prep-refresh-evidence',
  }),
  Object.freeze({
    capability: 'refresh.keep',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/keep',
    control: 'stock-prep-refresh-keep',
  }),
  Object.freeze({
    capability: 'refresh.confirm',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/continuations/confirm',
    control: 'stock-prep-refresh-confirm',
  }),
  Object.freeze({
    capability: 'refresh.continuation',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/continuations/:id',
    control: 'stock-prep-refresh-continuation',
  }),
  Object.freeze({
    capability: 'refresh.end',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/continuations/:id/end',
    control: 'stock-prep-refresh-end',
  }),
  // 备料分批拉取第一期 step 5 PR-8 (design §10.3, §13; register R-63) — THE CHANGE PLAN: the private page (the proposal
  // the open content holds make + the pending plan, a written plan's current diff), the confirm and the review. PULL
  // tier like the six above (D-14: the puller confirms AND reviews — two separate operations, C11). The controls are
  // PR-9's (R-77 ⑩): the 「变更计划」 / 「变更复核」 sections of 「物料变更确认」.
  Object.freeze({
    capability: 'refresh.changePlan',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/current',
    control: 'stock-prep-refresh-change-plan',
  }),
  Object.freeze({
    capability: 'refresh.changePlanConfirm',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/confirm',
    control: 'stock-prep-refresh-change-plan-confirm',
  }),
  Object.freeze({
    capability: 'refresh.changePlanSelectionCheck',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/selection-check',
    control: null,
  }),
  Object.freeze({
    capability: 'refresh.changePlanPreflightReduction',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/preflight-reduction',
    control: 'stock-prep-selected-reduction-preflight',
  }),
  Object.freeze({
    capability: 'refresh.reductionHistory',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/reductions',
    control: 'stock-prep-reduction-history-load',
  }),
  Object.freeze({
    capability: 'refresh.changePlanRecoverMyReductions',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/recover-my-reductions',
    control: 'stock-prep-reduction-recover-mine',
  }),
  Object.freeze({
    capability: 'refresh.changePlanRecoverReduction',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/recover-reduction',
    control: 'stock-prep-reduction-recover',
  }),
  Object.freeze({
    capability: 'refresh.changePlanApplyReduction',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/apply-reduction',
    control: 'stock-prep-selected-reduction-apply',
  }),
  Object.freeze({
    capability: 'refresh.changePlanDispatchSelected',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/dispatch-selected',
    control: 'stock-prep-selected-dispatch-submit',
  }),
  Object.freeze({
    capability: 'refresh.projectSnapshotBatches',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/snapshot-batches',
    control: 'stock-prep-project-batches-open',
  }),
  Object.freeze({
    capability: 'refresh.snapshotChanges',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/changes',
    control: 'stock-prep-batch-changes-load',
  }),
  Object.freeze({
    capability: 'refresh.snapshotDispatchHistory',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/dispatch-history',
    control: 'stock-prep-dispatch-history-load',
  }),
  Object.freeze({
    capability: 'refresh.snapshotReceivedLines',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/received-lines',
    control: 'stock-prep-received-lines-load',
  }),
  Object.freeze({
    capability: 'refresh.reviewComplete',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/change-reviews/complete',
    control: 'stock-prep-refresh-change-review-complete',
  }),
  // 备料分批拉取第一期 step 6a-2 (S6-2; step-6 design §3.5, §3.8, §5.1; register R-91) — THE RECOVERY of an unfinished
  // execution: the values-free executions list and the verify-and-close (PULL tier: the puller recovers with their own
  // account, G1), and the runbook escape close-unverified (ADMIN tier, owner runbook). Step 6a-3 (S6-3) assigned the
  // control ids: they live on 「物料变更确认」's recovery card (StockPreparationRefreshRecoveryCard.vue).
  Object.freeze({
    capability: 'refresh.executions',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/executions',
    control: 'stock-prep-refresh-executions',
  }),
  // Execution history opens business values through a separate audited request.
  Object.freeze({
    capability: 'refresh.executionConfirmation',
    code: STOCK_PREP_PULL,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/confirmed-changes',
    control: 'stock-prep-execution-confirmation-open',
  }),
  Object.freeze({
    capability: 'refresh.recover',
    code: STOCK_PREP_PULL,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/recover',
    control: 'stock-prep-refresh-recover',
  }),
  Object.freeze({
    capability: 'refresh.closeUnverified',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/close-unverified',
    control: 'stock-prep-refresh-close-unverified',
  }),
  // 备料分批拉取第一期 step 6d-1b (S6-5; step-6 design §6.5; register R-91) — THE DOUBLED-SHEET CENSUS and THE REMNANT
  // ACKNOWLEDGEMENT, all ADMIN: the census answers objectId and (the project form) the PRIVATE component handles, and an
  // acknowledgement exempts a remnant from readiness v5 — recorded on site only on the customer's Q1 answer relayed by
  // the owner. `control: null` is deliberate: S6-5 ships no web page (the runbook drives these routes).
  Object.freeze({
    capability: 'projectTarget.census',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/project-targets/census',
    control: null,
  }),
  Object.freeze({
    capability: 'projectTarget.censusRead',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/census',
    control: null,
  }),
  Object.freeze({
    capability: 'projectTarget.remnantAcknowledge',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/remnant-acknowledgements',
    control: null,
  }),
  Object.freeze({
    capability: 'projectTarget.remnantRevoke',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/projects/:projectNo/target/remnant-acknowledgements/:acknowledgementId/revoke',
    control: null,
  }),
  Object.freeze({
    capability: 'shortage.read',
    code: STOCK_PREP_READ,
    method: 'GET',
    path: '/api/integration/stock-preparation/shortage',
    control: 'stock-prep-shortage',
  }),
  Object.freeze({
    capability: 'inventory.status',
    code: PLATFORM_ADMIN_GATE,
    method: 'GET',
    path: '/api/integration/stock-preparation/inventory/status',
    control: null,
  }),
  Object.freeze({
    capability: 'inventory.refresh',
    code: PLATFORM_ADMIN_GATE,
    method: 'POST',
    path: '/api/integration/stock-preparation/inventory/refresh',
    control: 'stock-prep-shortage-refresh-inventory',
  }),
  Object.freeze({
    capability: 'confirmationQueue.ensure',
    code: PLATFORM_ADMIN_GATE,
    method: 'POST',
    path: '/api/integration/stock-preparation/confirmation-decisions/ensure',
    control: 'stock-prep-confirmation-ensure',
  }),
  Object.freeze({
    capability: 'confirmationQueue.reconcile',
    code: PLATFORM_ADMIN_GATE,
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/confirmation-decisions/reconcile',
    control: 'stock-prep-confirmation-reconcile',
  }),
  // S5b (ADR §11.4–11.6, register R-39) — 「成员与权限」, the app's own roles and members. All four ride
  // the WORKBENCH_ADMIN tier (`stock-prep:admin`; platform admins through the ladder) at the plugin gate,
  // and the host's narrow members port then admits only a platform admin or the ADMITTED `stock-prep`
  // delegated admin (role `stock-prep_admin`) with a stock-prep scope — so the plugin gate is necessary,
  // never sufficient. All four answer 404 STOCK_PREP_MEMBERS_PAGE_DISABLED while the default-OFF
  // STOCK_PREP_MEMBERS_PAGE_ENABLED is off, after the gate and before any IO. Their controls live on the
  // members page (`StockPreparationMembersView.vue`), which renders only once the read answered;
  // StockPreparationMembers.spec.ts asserts the alignment there. Appoint / revoke / admission are NOT
  // here: the page calls the existing `/api/admin/role-delegation/...` routes for those.
  Object.freeze({
    capability: 'members.read',
    code: STOCK_PREP_ADMIN,
    method: 'GET',
    path: '/api/integration/stock-preparation/members',
    control: 'stock-prep-members-page',
  }),
  Object.freeze({
    capability: 'members.customRoleCreate',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/members/custom-roles',
    control: 'stock-prep-members-custom-role-create',
  }),
  Object.freeze({
    capability: 'members.customRoleUpdate',
    code: STOCK_PREP_ADMIN,
    method: 'PATCH',
    path: '/api/integration/stock-preparation/members/custom-roles/:roleId',
    control: 'stock-prep-members-custom-role-save',
  }),
  Object.freeze({
    capability: 'members.customRoleProjectTargets',
    code: STOCK_PREP_ADMIN,
    method: 'POST',
    path: '/api/integration/stock-preparation/members/custom-roles/:roleId/project-targets',
    control: 'stock-prep-members-custom-role-add-tables',
  }),
])

/** The route meta gate for `/stock-prep`: reachability is exactly the queue READ code. */
const STOCK_PREP_ROUTE_PERMISSION = STOCK_PREP_READ

// ---------------------------------------------------------------------------
// 拉取人员拉数据 — THE PULL GATE SPLIT (was 一线自己拉数据; reversed 2026-10-08)
// ---------------------------------------------------------------------------
//
// THE RULING, AND ITS REVERSAL. The owner first ruled that a floor operator may self-serve the PLM
// pull, and this block encoded that: the split admitted the OPERATE tier (operate ∧ read). On
// 2026-10-08 the owner REVERSED it (ADR adr-stock-prep-project-sheets-20261008, addendum A; decision
// register R-33): a floor operator fills the sheet and decides held rows, but does NOT pull. Pulling
// — and, in later slices, creating a project's sheet and archiving / restoring it — belongs to the
// 「拉取人员」, a holder of `stock-prep:pull` (which must ride on operate and read). So the tier this
// split admits is now PULL, decided by `operatorMayRunStockPrepPull` below, and nothing else about
// the split changed. Two things about the split still have to be encoded rather than remembered:
//
// FIRST: THE ROUTES IT TOUCHES ARE GENERIC. `/api/integration/table-actions/:actionId/dry-run` and
// `.../apply` serve EVERY table action on the deployment, present and future. So the split is not
// "the pull tier now satisfies the dry-run gate" — that would hand a stock-prep puller every other
// connector's plan and write. It is scoped to ONE frozen action id, compared for EQUALITY (no
// prefix, no namespace, no wildcard), and that comparison is the whole rule.
//
// SECOND: IT IS ADDITIVE, NEVER A REPLACEMENT. The legacy `integration:read` / `integration:write`
// gates on those two routes are untouched and still admit exactly whom they admitted. The pull tier
// is checked only AFTER the legacy gate has already refused, so no legacy caller's outcome can
// change — the split can add an admission, never remove one, and never re-route an existing one.
// (The reversal itself DOES remove an admission — the operate-only tier's — and that is the ruling,
// not a side effect. It takes effect on upgrade, with no switch: see R-33 and the ADR's runbook
// note that the 「备料拉取人员」 role must exist BEFORE the upgrade.)
//
// WHAT DID NOT MOVE, and why it is named here rather than left implicit:
//   * mvp-persist — writes the snapshot batch; still platform-admin and still flag-gated. Its
//     absence costs a puller nothing on their own run: the rows they came for are already in the
//     sheet, and what is missing is a housekeeping copy the diff view uses.
//   * confirm, value read-back, export, handoff advance, the project board and the project
//     directory — all still OPERATE. The owner kept those for the floor: a held row that nobody
//     decides is never written, and the floor is who decides it.
// RECONCILE DID MOVE (with the pull, in round-2 C13), and the reasoning is with its manifest row
// below: it is the step that puts held rows into the confirmation queue, so leaving it behind left
// the puller pointed at a queue that could never contain their work.
// The web orchestration degrades over mvp-persist (skip with a reason, never an error), which is
// what makes a puller's four-step run finish honestly rather than reddening on a 403.
//
// These rows are NOT members of STOCK_PREP_WORKBENCH_CAPABILITIES, deliberately and for the same
// reason `canRunStockPrepInstall` is not: that manifest is the confirmation-queue CONTROL set,
// asserted control-for-control against the queue view's DOM by the matrix suites on both sides.
// These are dual-gated routes whose controls live in a different component; adding them there would
// make the alignment assertion measure the wrong DOM and would break its "visible == actionable"
// equality for every legacy `integration:*` holder, who reaches them without holding any stock-prep
// code at all. They get their own suite instead (stock-preparation-operator-pull-gate.test.cjs).

/** The ONE table action the pull tier may self-serve. Compared for equality — never a prefix. */
const STOCK_PREP_OPERATOR_PULL_ACTION_ID = 'plm.stock-preparation.pull-bom.v1'

/**
 * The sub-routes that ride the split (the PULL tier since 2026-10-08; the operator tier before),
 * each naming the legacy gate it also still keeps. `legacyGate` is the token the route passes to
 * `hasPermission` first; the pull tier is only consulted when that has already said no.
 */
const STOCK_PREP_OPERATOR_PULL_STEPS = Object.freeze([
  Object.freeze({
    step: 'dry-run',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/dry-run',
    legacyGate: 'read',
  }),
  // R67 ④ — THE SAME DRY-RUN, ENQUEUED AND POLLED. The enqueue runs the dry-run handler itself (same
  // gate, same lines), so it takes the dry-run's tier and legacy gate; the poll reads back only the
  // caller's own job, at the same tier. Leaving them out of the split would admit a puller to the
  // synchronous dry-run and refuse the one the page actually calls.
  Object.freeze({
    step: 'dry-run-job-start',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/dry-run-jobs',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'dry-run-job-get',
    method: 'GET',
    path: '/api/integration/table-actions/:actionId/dry-run-jobs',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'apply',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/apply',
    legacyGate: 'write',
  }),
  // ── THE BOUNDED BACKGROUND CHANNEL — THE SAME PULL, JUST TOO BIG TO DO IN ONE REQUEST ──────────
  //
  // A first cut of this split moved dry-run and apply only. That left the operator tier admitted to
  // the pull right up to the point where the pull is HARD: the moment a BOM is too large to expand
  // inline, the panel switches to these eight routes automatically and every one of them 403'd — and
  // it did so directly underneath copy that promised 「不用重新点同步,也不用联系我们」. A large BOM
  // is not a different act from a small one, and it is the case where "ask a platform administrator"
  // costs the most: the projects that need the background channel are precisely the big ones.
  //
  // These are the SAME pull under the same frozen action id, so they take the SAME rule — equality
  // on `plm.stock-preparation.pull-bom.v1`, the legacy gate checked first, the tenant verified
  // through `resolveOperatorValueScope`. The apply-side members reach the SAME
  // `assertStockPrepApplyAllowed` sandbox/production gate and the same plan-bound check the small
  // apply route rides, so an operator gains no write the admin path did not already fence.
  //
  // `cancel` is in the list deliberately: it stops a job THIS caller started, and a channel you can
  // start but not stop is worse than one you cannot start at all.
  Object.freeze({
    step: 'large-bom-expansion-start',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'large-bom-expansion-get',
    method: 'GET',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'large-bom-expansion-run',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'large-bom-expansion-plan',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'large-bom-apply-start',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs',
    legacyGate: 'write',
  }),
  Object.freeze({
    step: 'large-bom-apply-get',
    method: 'GET',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId',
    legacyGate: 'read',
  }),
  Object.freeze({
    step: 'large-bom-apply-run',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run',
    legacyGate: 'write',
  }),
  Object.freeze({
    step: 'large-bom-expansion-cancel',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/cancel',
    legacyGate: 'write',
  }),
  // ── RECONCILE — the step that closes the loop for a plan with human-confirm rows ───────────────
  //
  // IT STAYED PLATFORM-ADMIN, AND THAT PUT THE OPERATOR IN A CLOSED LOOP. A plan whose rows the
  // system is unsure about does not write them; it holds them for a person, and the queue they are
  // held in is filled BY THIS ROUTE. With reconcile refused, the operator's run went: 试算 says
  // "some rows need a person", reconcile is skipped, 写入 is skipped for want of a token — and the
  // page then pointed them at a confirmation queue that would never contain those rows, because the
  // only thing that puts them there is the step that was refused. Every door in the room was
  // painted on.
  //
  // WHY IT IS SAFE TO MOVE, stated precisely, because R-11(b) named this route as owner-level:
  //   * it is a SOURCE READ plus a write to the plugin's OWN confirmation-decision ledger. It
  //     writes no customer row and touches no external system's data.
  //   * the source read now runs under the SERVER-HELD BINDING OWNER for this one action id (see
  //     resolveTableActionReadPrincipal), so admitting an operator does not hand them a connection
  //     they do not own — it is the same delegated read the dry-run already performs.
  //   * the B2a operation claim it consumes when armed is consumed under that same delegated
  //     identity and the same purpose the dry-run uses, so the fence sees one actor, not a new one.
  // mvp-persist does NOT move: it writes the snapshot archive, its absence costs an operator
  // nothing on their own run, and the page says so in words.
  Object.freeze({
    step: 'reconcile',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/confirmation-decisions/reconcile',
    legacyGate: PLATFORM_ADMIN_GATE,
  }),
])

/** The sub-routes that STAYED platform-admin. Listed so a suite can prove the split did not drift. */
const STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS = Object.freeze([
  Object.freeze({
    step: 'mvp-persist',
    method: 'POST',
    path: '/api/integration/table-actions/:actionId/mvp-persist',
    legacyGate: PLATFORM_ADMIN_GATE,
  }),
])

function isStockPrepPermissionCode(code) {
  return typeof code === 'string' && code.startsWith(`${STOCK_PREP_PERMISSION_NAMESPACE}:`)
}

function holdsPlatformAdmin(permissions) {
  const held = Array.isArray(permissions) ? permissions : []
  return PLATFORM_ADMIN_PERMISSIONS.some((permission) => held.includes(permission))
}

/**
 * The pure decision. `permissions` is the caller's flattened permission list (the plugin's
 * `listUserPermissions` shape: real codes plus synthesized `role:<x>` pseudo-codes).
 *
 * Returns false for any code outside the frozen set — including for a platform admin — so a
 * mistyped gate token cannot fall through to a looser default.
 */
function satisfiesStockPrepAccess(permissions, code) {
  if (!STOCK_PREP_PERMISSION_CODES.includes(code)) return false
  const held = Array.isArray(permissions) ? permissions : []
  if (holdsPlatformAdmin(held)) return true
  if (held.includes(STOCK_PREP_ADMIN)) return true
  if (code === STOCK_PREP_ADMIN) return false
  if (code === STOCK_PREP_READ) return held.includes(STOCK_PREP_READ)
  // See the header: a CONJUNCTION, never an implication.
  const operate = held.includes(STOCK_PREP_OPERATE) && held.includes(STOCK_PREP_READ)
  if (code === STOCK_PREP_OPERATE) return operate
  // PULL — one rung up, the same shape: pull AND the whole operate conjunction (R-33, 2026-10-08).
  return operate && held.includes(STOCK_PREP_PULL)
}

/**
 * The capabilities a permission list may exercise — the single set both the front end (what it
 * renders) and the back end (what it answers) are asserted against.
 */
function grantedStockPrepCapabilities(permissions) {
  const held = Array.isArray(permissions) ? permissions : []
  return STOCK_PREP_WORKBENCH_CAPABILITIES
    .filter((entry) => (entry.code === PLATFORM_ADMIN_GATE
      ? holdsPlatformAdmin(held)
      : satisfiesStockPrepAccess(held, entry.code)))
    .map((entry) => entry.capability)
}

/**
 * MAY THIS PRINCIPAL SELF-SERVE THIS TABLE ACTION'S PULL? The whole pull rule, as one pure function
 * of `(permissions, actionId)` so the route, the suite and the web mirror all read the SAME decision
 * instead of three restatements of it. (The name keeps its historical `operator` prefix so the one
 * call site in http-routes.cjs and the suites stay greppable; the tier it decides is PULL.)
 *
 * Both halves are load-bearing:
 *   * the action id must EQUAL the one frozen id — a different action, a prefix of it, an empty
 *     string or a null all answer false, so the split can never leak across the table-action
 *     namespace; and
 *   * the permission side delegates to `satisfiesStockPrepAccess` at the PULL tier (R-33,
 *     2026-10-08; it was OPERATE before), so the pull-AND-operate-AND-read conjunction and the
 *     platform-admin / `stock-prep:admin` short-circuits stay defined in exactly one place.
 *
 * It GRANTS nothing on its own: the routes call it only after their legacy gate has refused, and a
 * false answer there is the same refusal the caller already had.
 */
function operatorMayRunStockPrepPull(permissions, actionId) {
  if (typeof actionId !== 'string' || actionId !== STOCK_PREP_OPERATOR_PULL_ACTION_ID) return false
  return satisfiesStockPrepAccess(permissions, STOCK_PREP_PULL)
}

/**
 * Every gate expression appearing in a `requireAccess(req, …)` call in the given source text, split
 * by form:
 *
 *   literals    — quoted strings ('admin', 'read', 'write', …)
 *   identifiers — bare identifiers, i.e. the imported constants
 *
 * A suite uses this to assert two things a 403 alone cannot show: that the stock-prep gates are
 * written as CONSTANTS rather than string literals (a literal is exactly where a typo would live,
 * and this module refuses unknown tokens for everyone — including admins — so a typo is an outage),
 * and that no stray `stock-prep:*` literal has crept in beside them.
 */
function requireAccessGateExpressionsInSource(source) {
  const literals = new Set()
  const identifiers = new Set()
  // The lookbehind skips `function requireAccess(req, action)` — the DECLARATION, whose parameter
  // name is not a gate expression and would otherwise show up as a phantom identifier gate.
  const pattern = /(?<!function )requireAccess\(\s*req\s*,\s*(?:'([^']*)'|([A-Za-z_$][\w$]*))\s*\)/g
  const text = String(source || '')
  let match = pattern.exec(text)
  while (match) {
    if (match[1] !== undefined) literals.add(match[1])
    else identifiers.add(match[2])
    match = pattern.exec(text)
  }
  return {
    literals: [...literals].sort(),
    identifiers: [...identifiers].sort(),
  }
}

/**
 * The `stock-prep:*` tokens written as STRING LITERALS in a requireAccess gate. Expected to be
 * EMPTY: the gates reference the exported constants, so this is the tripwire for a hand-typed token.
 */
function stockPrepGateTokensInSource(source) {
  return requireAccessGateExpressionsInSource(source).literals.filter(isStockPrepPermissionCode).sort()
}

// ---------------------------------------------------------------------------
// P1-1 — THE WORKBENCH RAIL AND THE LANDING RULING (D2), MIRRORED
// ---------------------------------------------------------------------------
//
// The `/stock-prep` tab strip became a grouped vertical rail. Its grouping, its per-item gate and
// the landing item are stated here as DATA and as one pure decision, for exactly the reason the
// capability manifest above is: the browser half
// (`apps/web/src/services/integration/stockPreparation/workbenchAccess.ts`) is asserted byte-equal
// to this block by `stockPrepPermissionMatrix.spec.ts` F-01, so a rename or a re-tier on either side
// reddens a test instead of drifting.
//
// WHAT THIS BLOCK IS NOT. It grants nothing and no route consults it. It is vocabulary — the same
// role `STOCK_PREP_ROUTE_PERMISSION` above already plays for the route meta the browser declares.
// The permission decisions it composes are the existing ones: `satisfiesStockPrepAccess` and
// `holdsPlatformAdmin`, called and never restated.

/** Reachability alone: everyone who can OPEN `/stock-prep` sees the item. */
const STOCK_PREP_RAIL_GATE_ROUTE = 'route'
/** The operator VALUE tier (operate AND read) — 今天要处理 / 项目备料. */
const STOCK_PREP_RAIL_GATE_OPERATOR_BOARD = 'operator-board'
/** The workbench-scoped ceiling for deployment and membership administration. */
const STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN = 'workbench-admin'
/** Platform admin — the legacy MVP tabs, folded into 深度工具 but NOT re-tiered. */
const STOCK_PREP_RAIL_GATE_PLATFORM_ADMIN = 'platform-admin'
/**
 * 备料分批拉取第一期 step 4 PR-7 (register R-62 ①): the PULL tier exactly (`stock-prep:pull` ∧ operate ∧ read; the
 * ladder admits `stock-prep:admin` and a platform admin) — 「物料变更确认」, whose six routes gate on exactly this
 * code. NOT `integration:write`: `satisfiesStockPrepAccess` never grants a stock-prep code to it.
 */
const STOCK_PREP_RAIL_GATE_PULL = 'pull'

const STOCK_PREP_RAIL_GATES = Object.freeze([
  STOCK_PREP_RAIL_GATE_ROUTE,
  STOCK_PREP_RAIL_GATE_OPERATOR_BOARD,
  STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN,
  STOCK_PREP_RAIL_GATE_PLATFORM_ADMIN,
  STOCK_PREP_RAIL_GATE_PULL,
])

/**
 * The rail, group by group and item by item. `key` is the view key the browser renders as
 * `data-testid="stock-prep-tab-<key>"`; the GROUP HEADING is not an item and is not a tab.
 */
const STOCK_PREP_RAIL_GROUPS = Object.freeze([
  Object.freeze({
    group: 'work',
    items: Object.freeze([
      Object.freeze({ key: 'home', gate: STOCK_PREP_RAIL_GATE_OPERATOR_BOARD }),
      Object.freeze({ key: 'project-board', gate: STOCK_PREP_RAIL_GATE_OPERATOR_BOARD }),
      Object.freeze({ key: 'confirmation-queue', gate: STOCK_PREP_RAIL_GATE_ROUTE }),
      Object.freeze({ key: 'shortage', gate: STOCK_PREP_RAIL_GATE_ROUTE }),
      // 物料变更确认 (PR-7, R-62 ①) — the puller's holds of a governed project. The PULL tier re-tiers this one rail
      // item (R-33's "the pull code re-tiers no rail item" no longer holds); appended LAST so every existing
      // item keeps its position.
      Object.freeze({ key: 'refresh-queue', gate: STOCK_PREP_RAIL_GATE_PULL }),
    ]),
  }),
  Object.freeze({
    group: 'deploy',
    items: Object.freeze([
      Object.freeze({ key: 'getting-started', gate: STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN }),
      Object.freeze({ key: 'install', gate: STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN }),
      Object.freeze({ key: 'ops', gate: STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN }),
      Object.freeze({ key: 'material-rules', gate: STOCK_PREP_RAIL_GATE_PULL }),
      // 成员与权限 (S5b, R-39). The rail gate is the permission half only; the shell additionally hides
      // the item until the members read has answered (switch on, caller admitted by the host port), so
      // with STOCK_PREP_MEMBERS_PAGE_ENABLED off nobody sees it.
      Object.freeze({ key: 'members', gate: STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN }),
    ]),
    advancedGate: STOCK_PREP_RAIL_GATE_PLATFORM_ADMIN,
    advanced: Object.freeze([
      'project-workspace',
      'bom-snapshot-diff',
    ]),
  }),
  Object.freeze({
    group: 'help',
    items: Object.freeze([
      Object.freeze({ key: 'help', gate: STOCK_PREP_RAIL_GATE_ROUTE }),
    ]),
  }),
])

/**
 * Resolve one rail gate token against a flattened permission list. An UNKNOWN token is a refusal —
 * including for a platform admin — for the same reason `satisfiesStockPrepAccess` refuses an unknown
 * code: a mistyped gate must not fall through to a looser default.
 */
function satisfiesStockPrepRailGate(permissions, gate) {
  const held = Array.isArray(permissions) ? permissions : []
  if (gate === STOCK_PREP_RAIL_GATE_ROUTE) return satisfiesStockPrepAccess(held, STOCK_PREP_ROUTE_PERMISSION)
  if (gate === STOCK_PREP_RAIL_GATE_OPERATOR_BOARD) return satisfiesStockPrepAccess(held, STOCK_PREP_OPERATE)
  if (gate === STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN) return satisfiesStockPrepAccess(held, STOCK_PREP_ADMIN)
  if (gate === STOCK_PREP_RAIL_GATE_PLATFORM_ADMIN) return holdsPlatformAdmin(held)
  if (gate === STOCK_PREP_RAIL_GATE_PULL) return satisfiesStockPrepAccess(held, STOCK_PREP_PULL)
  return false
}

/** Every value `stockPrepWorkbenchLandingKey` can return, in decision order. */
const STOCK_PREP_LANDING_KEYS = Object.freeze([
  'getting-started',
  'ops',
  'home',
  'confirmation-queue',
])

/**
 * D2=A — WHERE A PRINCIPAL LANDS on `/stock-prep`.
 *
 * `deploymentReady` is THREE-valued and the third value is the point of the rule:
 *   true   the deployment answered and it is installed          -> 记录与排查
 *   false  the deployment answered and it is not installed yet  -> 开始使用
 *   null   nobody could read the preflight                      -> 开始使用
 * 「看不到」 is not 「装完了」, so an unreadable preflight lands on the wizard, never on the health
 * page. The argument is not consulted for a principal below the workbench-admin ceiling.
 */
function stockPrepWorkbenchLandingKey(permissions, deploymentReady) {
  const held = Array.isArray(permissions) ? permissions : []
  if (satisfiesStockPrepRailGate(held, STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN)) {
    return deploymentReady === true ? 'ops' : 'getting-started'
  }
  // The operator tier lands on 今天要处理. A platform admin never reaches this line — the workbench
  // ceiling above admits them first — which is how this stays aligned with the browser's own
  // `landsOnStockPrepProjectBoard` fold, that one excluding a platform admin from the operator
  // landing rather than admitting them earlier.
  //
  // 两侧同形,不吃通配. The browser half
  // (`apps/web/src/services/integration/stockPreparation/workbenchAccess.ts`) computes every gate,
  // landing key and capability set from its own transcription of `satisfiesStockPrepAccess` /
  // `holdsPlatformAdmin` over the SAME flattened principal — literal `includes`, no `*:*`, no
  // `stock-prep:*`, no `stock-prep:write` → read. `stockPrepPermissionMatrix.spec.ts` F-09/F-10
  // assert the two as a UNIVERSAL equality (every actor, every gate, every landing key, every
  // capability set), so there is no principal for whom the sides answer differently and no exception
  // to enumerate here.
  if (satisfiesStockPrepRailGate(held, STOCK_PREP_RAIL_GATE_OPERATOR_BOARD)) return 'home'
  return 'confirmation-queue'
}

module.exports = {
  PLATFORM_ADMIN_GATE,
  PLATFORM_ADMIN_PERMISSIONS,
  STOCK_PREP_ADMIN,
  STOCK_PREP_LANDING_KEYS,
  STOCK_PREP_OPERATE,
  STOCK_PREP_OPERATOR_PULL_ACTION_ID,
  STOCK_PREP_OPERATOR_PULL_STEPS,
  STOCK_PREP_PERMISSION_CODES,
  STOCK_PREP_PERMISSION_DESCRIPTORS,
  STOCK_PREP_PERMISSION_NAMESPACE,
  STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS,
  STOCK_PREP_PULL,
  STOCK_PREP_RAIL_GATES,
  STOCK_PREP_RAIL_GATE_OPERATOR_BOARD,
  STOCK_PREP_RAIL_GATE_PLATFORM_ADMIN,
  STOCK_PREP_RAIL_GATE_PULL,
  STOCK_PREP_RAIL_GATE_ROUTE,
  STOCK_PREP_RAIL_GATE_WORKBENCH_ADMIN,
  STOCK_PREP_RAIL_GROUPS,
  STOCK_PREP_READ,
  STOCK_PREP_ROUTE_PERMISSION,
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  grantedStockPrepCapabilities,
  holdsPlatformAdmin,
  isStockPrepPermissionCode,
  operatorMayRunStockPrepPull,
  requireAccessGateExpressionsInSource,
  satisfiesStockPrepAccess,
  satisfiesStockPrepRailGate,
  stockPrepGateTokensInSource,
  stockPrepWorkbenchLandingKey,
}

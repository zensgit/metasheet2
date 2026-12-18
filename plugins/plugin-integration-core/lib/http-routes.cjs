'use strict'

const crypto = require('node:crypto')

// ---------------------------------------------------------------------------
// HTTP routes — plugin-integration-core
//
// Thin REST control plane over the plugin-local registries and runner. The
// route layer handles auth/tenant scoping and error shaping; business behavior
// stays in the underlying services.
// ---------------------------------------------------------------------------

const ROUTES = [
  ['GET', '/api/integration/status', 'status'],
  ['GET', '/api/integration/internal/k3-wise/call-audit', 'k3WiseCallAudit'],
  ['GET', '/api/integration/adapters', 'adaptersList'],
  // 对接总览 — ONE read that answers "对接了哪些系统、各用哪个连接、谁在用、状态如何". Read-tier,
  // read-only, values-free: it joins the external-system registry to the data_sources DISPLAY
  // descriptor (name/type/status only), to the server-held stock-prep table-action binding, to
  // pipelines, and to approved read-source configs/compositions. It mutates nothing and grants no
  // authority the read tier did not already have — every input is a read this same principal can
  // already perform one endpoint at a time.
  ['GET', '/api/integration/hub/overview', 'integrationHubOverview'],
  ['GET', '/api/integration/external-systems', 'externalSystemsList'],
  ['POST', '/api/integration/external-systems', 'externalSystemsUpsert'],
  ['GET', '/api/integration/external-systems/:id', 'externalSystemsGet'],
  ['DELETE', '/api/integration/external-systems/:id', 'externalSystemsDelete'],
  ['POST', '/api/integration/external-systems/:id/test', 'externalSystemsTest'],
  ['POST', '/api/integration/external-systems/:id/read-smoke', 'externalSystemReadSmoke'],
  ['POST', '/api/integration/external-systems/:id/read-source-probe', 'externalSystemReadSourceProbe'],
  ['POST', '/api/integration/read-source-configs', 'readSourceConfigsSave'],
  ['GET', '/api/integration/read-source-configs', 'readSourceConfigsList'],
  ['GET', '/api/integration/read-source-configs/:id', 'readSourceConfigsGet'],
  ['GET', '/api/integration/read-source-configs/:id/audit', 'readSourceConfigsAudit'],
  ['POST', '/api/integration/read-source-configs/:id/approve', 'readSourceConfigsApprove'],
  ['POST', '/api/integration/read-source-configs/:id/retire', 'readSourceConfigsRetire'],
  ['POST', '/api/integration/read-source-configs/:id/read', 'readSourceConfigsRead'],
  ['POST', '/api/integration/read-source-compositions', 'readSourceCompositionsSave'],
  ['GET', '/api/integration/read-source-compositions', 'readSourceCompositionsList'],
  ['GET', '/api/integration/read-source-compositions/:id', 'readSourceCompositionsGet'],
  ['GET', '/api/integration/read-source-compositions/:id/audit', 'readSourceCompositionsAudit'],
  ['POST', '/api/integration/read-source-compositions/:id/approve', 'readSourceCompositionsApprove'],
  ['POST', '/api/integration/read-source-compositions/:id/retire', 'readSourceCompositionsRetire'],
  ['POST', '/api/integration/read-source-compositions/:id/run', 'readSourceCompositionsRun'],
  // BA-APPLY-2a (design-lock docs/development/bridge-agent-controlled-apply-design-lock-20260708.md
  // §2 形态 B backend channel): approval gate + values-free checklist staging ONLY. NO route here
  // ever writes to the Bridge Agent or applies anything — GET :id is the approval gate itself
  // (approved-only, fail-closed on draft/retired).
  ['POST', '/api/integration/bridge-agent-checklists', 'bridgeAgentChecklistsSave'],
  ['GET', '/api/integration/bridge-agent-checklists/:id', 'bridgeAgentChecklistsGet'],
  ['POST', '/api/integration/bridge-agent-checklists/:id/approve', 'bridgeAgentChecklistsApprove'],
  ['POST', '/api/integration/bridge-agent-checklists/:id/retire', 'bridgeAgentChecklistsRetire'],
  ['GET', '/api/integration/external-systems/:id/objects', 'externalSystemObjects'],
  ['GET', '/api/integration/external-systems/:id/schema', 'externalSystemSchema'],
  ['GET', '/api/integration/pipelines', 'pipelinesList'],
  ['POST', '/api/integration/pipelines', 'pipelinesUpsert'],
  ['GET', '/api/integration/pipelines/:id', 'pipelinesGet'],
  ['POST', '/api/integration/pipelines/:id/run', 'pipelinesRun'],
  ['POST', '/api/integration/pipelines/:id/dry-run', 'pipelinesDryRun'],
  ['POST', '/api/integration/pipelines/:id/external-write/dry-run', 'pipelinesExternalWriteDryRun'],
  ['POST', '/api/integration/pipelines/:id/external-write/apply', 'pipelinesExternalWriteApply'],
  ['GET', '/api/integration/table-actions', 'tableActionsList'],
  ['POST', '/api/integration/table-actions/:actionId/dry-run', 'tableActionDryRun'],
  // R67 ④: the SAME dry-run, off the request/response cycle — enqueue (202) + poll the caller's job
  // for one project. The synchronous route above stays for API / script callers.
  ['POST', '/api/integration/table-actions/:actionId/dry-run-jobs', 'tableActionDryRunJobStart'],
  ['GET', '/api/integration/table-actions/:actionId/dry-run-jobs', 'tableActionDryRunJobGet'],
  ['POST', '/api/integration/table-actions/:actionId/mvp-persist', 'tableActionMvpPersist'],
  ['POST', '/api/integration/table-actions/:actionId/apply', 'tableActionApply'],
  ['POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', 'tableActionLargeBomExpansionJobStart'],
  ['GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId', 'tableActionLargeBomExpansionJobGet'],
  ['POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', 'tableActionLargeBomExpansionJobRun'],
  ['POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', 'tableActionLargeBomExpansionJobPlan'],
  ['POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', 'tableActionLargeBomApplyJobStart'],
  ['GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId', 'tableActionLargeBomApplyJobGet'],
  ['POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', 'tableActionLargeBomApplyJobRun'],
  ['POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/cancel', 'tableActionLargeBomExpansionJobCancel'],
  ['GET', '/api/integration/table-actions/:actionId/conflict-policies', 'tableActionConflictPoliciesList'],
  ['PUT', '/api/integration/table-actions/:actionId/conflict-policies', 'tableActionConflictPoliciesSave'],
  ['DELETE', '/api/integration/table-actions/:actionId/conflict-policies', 'tableActionConflictPoliciesDelete'],
  // B-stage confirmation-decision LEDGER, first cut (duplicate_expanded_key x keep_multiple_rows
  // only). Reconcile repeats the readonly table-action plan SERVER-SIDE and persists values-free
  // decision metadata into the one managed supporting ledger table — no plan row is applied and no
  // request-supplied plan/revision is accepted. Admin-gated.
  ['POST', '/api/integration/table-actions/:actionId/confirmation-decisions/reconcile', 'tableActionConfirmationDecisionsReconcile'],
  // DEPLOYMENT PREFLIGHT — ONE call answering "is this deployment ready to run stock-prep, and if
  // not, exactly what do I run to fix it". It aggregates the readiness checks below plus the two
  // things none of them ever mentioned: the customer pack's OWN declared target, and the sandbox
  // WRITE authorization env allowlist. Read-only: it inspects and it provisions nothing.
  //
  // Gated on stock-prep:read (platform admin satisfies it as everywhere else), not on 'admin': the
  // whole point is that the operator who has to fix the deployment can see what is wrong, and the
  // response is values-free evidence — ids, counts, env KEY names — with no provisioning power.
  ['GET', '/api/integration/stock-preparation/preflight', 'stockPreparationPreflight'],
  // 源就绪预检 + 拓扑自测 — SOURCE PREFLIGHT. The deployment preflight above answers "is OUR side
  // ready"; this one answers the half that had no answer at all: is the CUSTOMER'S source reachable,
  // does it hold real BOM data, and WHICH schema shape is it — measured, not assumed. It ends with
  // the self-validating check: the measured bridge against the bridge the configured read plan
  // assumes, so "configured for the order module against a DesignBom-shaped source" is a loud
  // refusal instead of a run that expands zero rows and calls it success.
  //
  // Read-only, and read-TIER (`requireAccess(req, 'read')` — integration:read/write, or platform
  // admin). That tier is a deliberate choice between two live precedents, so it is stated here
  // rather than left to be inferred:
  //   - `externalSystemObjects` / `externalSystemSchema` construct an adapter and reach the source
  //     AT THE READ TIER already; this is the same class of act.
  //   - `externalSystemReadSmoke` / `externalSystemReadSourceProbe` sit at WRITE, on the rule that an
  //     active credentialed outbound probe is never end-user reachable.
  // What puts this one on the read side of that line is that it is fully non-steerable and produces
  // no data plane: the object roster is derived from the SERVER-held read plan (a request cannot name
  // an object), the page size is a module constant (a request cannot widen it), no filter, key or
  // page input exists, nothing is persisted, no B2a claim is consumed, and the response is shapes,
  // counts and closed-vocabulary codes checked by a values-free self-check before it is returned.
  // It is also NOT `stock-prep:read`: stock-preparation-workbench-access.cjs holds that triggering a
  // source read against the customer's system is an owner-level act and not a queue-operator one, and
  // that ruling is respected here — the stock-prep namespace does not open this route.
  ['GET', '/api/integration/stock-preparation/source-preflight', 'stockPreparationSourcePreflight'],
  ['GET', '/api/integration/stock-preparation/target/readiness', 'stockPreparationTargetReadiness'],
  ['POST', '/api/integration/stock-preparation/target/ensure', 'stockPreparationTargetEnsure'],
  ['GET', '/api/integration/stock-preparation/sandbox-target/readiness', 'stockPreparationSandboxTargetReadiness'],
  ['POST', '/api/integration/stock-preparation/sandbox-target/ensure', 'stockPreparationSandboxTargetEnsure'],
  // 「把系统表的英文表头改成中文」(客户反馈 2026-09-24 #4a): relabel the managed tables that ALREADY
  // exist from their English template labels to the Chinese ones — dry run unless `apply: true` +
  // the preview's `planDigest`, compare-and-set, one config-history row per rename; the write leg is
  // default OFF (MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED). stock-prep:admin (platform admin passes
  // too); tenant from the VERIFIED claim only. See stock-preparation-managed-table-relabel.cjs.
  ['POST', '/api/integration/stock-preparation/managed-tables/relabel-zh', 'stockPreparationManagedTableRelabel'],
  ['POST', '/api/integration/stock-preparation/options/sync', 'stockPreparationOptionsSync'],
  // #3751 MVP: provision the 9 frozen MVP tables (readonly-internal, structure-only, admin-gated).
  ['GET', '/api/integration/stock-preparation/mvp/readiness', 'stockPreparationMvpReadiness'],
  ['POST', '/api/integration/stock-preparation/mvp/ensure', 'stockPreparationMvpEnsure'],
  // #5721 终审 / W2 repair: ADDITIVE-ONLY column repair for an already-provisioned MVP table — adds
  // only the template fields the host's DB read says are missing (the same oracle as the mvp-persist
  // probe), never touches an existing column or a row, admin-gated, tenant from the principal only.
  ['POST', '/api/integration/stock-preparation/mvp/repair', 'stockPreparationMvpRepair'],
  ['POST', '/api/integration/stock-preparation/mvp/options/sync', 'stockPreparationMvpOptionsSync'],
  ['POST', '/api/integration/stock-preparation/mvp/sync/plan', 'stockPreparationMvpSyncPlan'],
  // #3751 MVP: COMMIT a previewed sync-run plan — persist its rows into the 9 internal MVP tables
  // (internal-only via target-scoped records API, idempotent, immutable, admin-gated, values-free).
  ['POST', '/api/integration/stock-preparation/mvp/sync/persist', 'stockPreparationMvpSyncPersist'],
  // #3889: approved readonly config -> normalized stock-preparation intake. The request selects a
  // stored config by reference; raw rows, paths, SQL, credentials, and write controls are absent.
  ['POST', '/api/integration/stock-preparation/mvp/source-runs/plm-bom', 'stockPreparationPlmBomSourceRun'],
  ['POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', 'stockPreparationErpMaterialSourceRun'],
  // T2: COMMIT already-normalized ERP/K3 material-master intake rows into erp_material_master (the
  // internal cache confirm-writes.cjs / generation-runtime.cjs already read from). Upsert, not
  // immutable; own 'erp_material_sync' run record; NOT project-scoped (tenant-level cache).
  ['POST', '/api/integration/stock-preparation/mvp/erp-materials/sync', 'stockPreparationErpMaterialSync'],
  // #4163 T1: readonly, values-free PROJECT list (FE view 1, the project workspace / selector — the
  // deep-link entry point into views 2-6). read-gated (broader than the rest of this module).
  ['GET', '/api/integration/stock-preparation/projects', 'stockPreparationProjectList'],
  // #3751 MVP view 2: readonly snapshot-batch LIST + DIFF reads (queryRecords-only, admin-gated,
  // values-free). List is exact-path; diff carries the batch id in the path.
  ['GET', '/api/integration/stock-preparation/snapshot-batches', 'stockPreparationSnapshotBatchList'],
  ['GET', '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/diff', 'stockPreparationSnapshotDiff'],
  // #3751 MVP W3 (diff rows): per-row diffType/changeTypes/reviewStatus browse for view 2 — closed
  // 11-key projection, optional caller-chosen base pair, optional enum filters, capped fail-closed.
  ['GET', '/api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/diff/rows', 'stockPreparationSnapshotDiffRows'],
  // #3751 MVP W3 (confirm reads): values-free confirmation-state summaries + review-queue lists for
  // FE views 3/4 (queryRecords-only; unit candidates COMPUTED per read, never persisted).
  ['GET', '/api/integration/stock-preparation/material-mappings/summary', 'stockPreparationMaterialMappingSummary'],
  ['GET', '/api/integration/stock-preparation/material-mappings/candidates', 'stockPreparationMaterialMappingCandidates'],
  ['GET', '/api/integration/stock-preparation/unit-conversions/summary', 'stockPreparationUnitConversionSummary'],
  ['GET', '/api/integration/stock-preparation/unit-conversions/candidates', 'stockPreparationUnitConversionCandidates'],
  // #3751 MVP W3 (confirm writes): candidate-sync feeds the mapping review queue; confirm/retire are
  // the human confirmation surface over the two confirmation tables (multitable-internal only,
  // admin-gated, server-stamped confirmedBy/confirmedAt, values-free).
  ['POST', '/api/integration/stock-preparation/material-mappings/candidates/sync', 'stockPreparationMaterialMappingCandidatesSync'],
  ['POST', '/api/integration/stock-preparation/material-mappings/confirm', 'stockPreparationMaterialMappingConfirm'],
  ['POST', '/api/integration/stock-preparation/material-mappings/retire', 'stockPreparationMaterialMappingRetire'],
  ['POST', '/api/integration/stock-preparation/unit-conversions/confirm', 'stockPreparationUnitConversionConfirm'],
  ['POST', '/api/integration/stock-preparation/unit-conversions/retire', 'stockPreparationUnitConversionRetire'],
  // W4b (execution-plan general-prep-execution-plan-20260722.md:125): the K2 carry confirm — the
  // human confirms a CARRY_VIA_CONFIRM proposal and the server carries the inactive predecessor's
  // human fields onto the re-keyed row — and, in the same patch, the machine write-back date into an
  // empty successor cell (owner ruling 2026-11-17) (applyCarryViaConfirm: admin-gated, closed body allowlist,
  // server-stamped carriedBy/carriedAt, no-overwrite, values-free audit). Optionally closes the
  // matching carry ledger row (decisionId + inputFingerprint together).
  ['POST', '/api/integration/stock-preparation/carry/confirm', 'stockPreparationCarryConfirm'],
  // #3751 MVP W4 (generation runtime): run the landed generation engine over CONFIRMED inputs and
  // persist draft prep lines + blocking exceptions + a run record (multitable-internal only); human
  // exception resolution single + bulk (same-reason gate). ready is computed SERVER-SIDE: engine
  // 'ready' AND zero unresolved blocking exceptions — never frontend-derived.
  ['POST', '/api/integration/stock-preparation/generation/run', 'stockPreparationGenerationRun'],
  ['POST', '/api/integration/stock-preparation/exceptions/resolve', 'stockPreparationExceptionResolve'],
  ['POST', '/api/integration/stock-preparation/exceptions/bulk-resolve', 'stockPreparationExceptionBulkResolve'],
  // #3751 MVP W5 (queue reads): values-free exception queue (view 6) + prep-line summary (view 5).
  // Value-bearing detail reads (drawing numbers / quantities / unit symbols) stay OWNER-GATED.
  ['GET', '/api/integration/stock-preparation/exceptions', 'stockPreparationExceptionList'],
  ['GET', '/api/integration/stock-preparation/prep-lines', 'stockPreparationPrepLineList'],
  // 按项目导出物料 Excel — 仓库/采购 export THIS PROJECT's plm_stock_preparation_main rows to xlsx after
  // the approval chain completes. Static literal segment before the bare '/prep-lines' collection GET
  // above cannot collide (no '/prep-lines/:id' route exists). VALUE-BEARING (material names,
  // quantities), unlike the values-free /prep-lines summary above, so it does NOT ride the same
  // stock-prep:read tier — see the handler for the gate choice and its justification.
  ['GET', '/api/integration/stock-preparation/prep-lines/export', 'stockPreparationPrepLineExport'],
  // 一线看得见自己工厂的项目 — the OPERATOR-scoped project directory/worklist. A SIBLING of the
  // values-free '/stock-preparation/projects' route above, never a widening of it: that one keeps its
  // byte-identical values-free projection for the platform/admin workspace, this one carries the
  // caller's OWN tenant's project NUMBER and NAME so a floor operator can find their project by name
  // instead of memorising that 200000006 is the 示例乙型容器. VALUE-BEARING, so it rides
  // stock-prep:operate (the same tier as value-entry and the Excel export), and its tenant is derived
  // from the AUTHENTICATED principal with the host vouching for the pairing — see the handler.
  ['GET', '/api/integration/stock-preparation/operator/projects', 'stockPreparationOperatorProjectDirectory'],
  // 通知下一步 —— 备料多人接力的交接。Several people each fill their OWN fields on a project's prep
  // rows in an agreed order; this pair is "whose turn is it" and "I'm done, tell the next one". Both
  // are VALUES-FREE (step keys from a closed vocabulary, cursor integers, booleans, handler COUNTS),
  // unlike the export above — so the read rides the broad stock-prep:read queue-watcher tier and only
  // the advance rides the OPERATE write tier. See stock-preparation-handoff.cjs for what this is (a
  // visible turn signal) and, emphatically, what it is not (a permission mechanism, an approval
  // graph, or an impersonation of the last approver).
  ['GET', '/api/integration/stock-preparation/handoff', 'stockPreparationHandoffStatus'],
  ['POST', '/api/integration/stock-preparation/handoff/advance', 'stockPreparationHandoffAdvance'],
  // 项目备料页 — ONE project's board: the read behind the operator's single page. A SIBLING of the
  // directory above and gated identically (stock-prep:operate ∧ read, tenant derived from the
  // AUTHENTICATED principal). It carries the caller's own tenant's project number/name plus counts,
  // timestamps and a multitable deep-link HANDLE — never a row value. An unknown number and another
  // tenant's number take the SAME code path to the SAME 404, so this route is not an existence
  // oracle across tenants. Path-addressed by projectNo because the board IS one project; the number
  // never reaches an audit row. See stock-preparation-project-board.cjs.
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/board', 'stockPreparationOperatorProjectBoard'],
  // 一个项目一张备料表 — S1 (ADR adr-stock-prep-project-sheets-20261008 §2 / §4; register R-35) and S4
  // (§6; register R-38). ALL FIVE answer 404 STOCK_PREPARATION_PROJECT_SHEETS_DISABLED, with ZERO IO,
  // unless MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED is the exact literal 'true'.
  //   GET  target  — the project's registry state (absent / active / archived), its deep-link handles
  //                  and row counts; OPERATE, same gate and tenant derivation as the board above, so a
  //                  floor operator can see whether their project has a sheet. `may.*` is computed on
  //                  the PULL tier (S0): a caller without pull sees `create: false`.
  //   POST target  — CREATE the project's sheet from the frozen template and register it; PULL tier.
  //                  This is the named exception to R-11 「stock-prep 档不开 provisioning」 (R-35):
  //                  only from this entry, only the frozen template, objectId and sheet id derived
  //                  server-side, an EMPTY closed request body, at most 200 rows per tenant, audited.
  //                  201 created / 200 already registered; the G1 role grant follows the create.
  //   GET  project-targets — the tenant's registry rows (handles and enums only); OPERATE.
  //   POST target/archive  — S4: 归档代替删除 (Q2). active → archived on the REGISTRY ROW ONLY: the
  //                  sheet is neither soft- nor hard-deleted, its grants, rows, ledger and handoff
  //                  cursor are untouched. PULL tier; the body is the closed allowlist
  //                  `{ confirmProjectNo }`, which must repeat the path's project number; audited
  //                  `project_target_archive` once. Archiving an archived project is a typed 409.
  //   POST target/restore  — S4: archived → active, same gate, same body, audited
  //                  `project_target_restore` once; restoring an active project is a typed 409. The
  //                  200 cap is not re-checked (an archived row already counts against it).
  // The static `project-targets` segment cannot collide with `projects/:projectNo/...`.
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/delete/receipt/:challengeId', 'stockPreparationProjectDeleteReceipt'],
  ['GET', '/api/integration/stock-preparation/project-delete/access', 'stockPreparationProjectDeleteAccess'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/delete/preview', 'stockPreparationProjectDeletePreview'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/delete/confirm', 'stockPreparationProjectDeleteConfirm'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/shared-recreation', 'stockPreparationSharedRecreationStatus'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/shared-recreation', 'stockPreparationSharedRecreate'],
  ['GET', '/api/integration/stock-preparation/project-targets', 'stockPreparationProjectTargetList'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target', 'stockPreparationProjectTargetGet'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target', 'stockPreparationProjectTargetCreate'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/archive', 'stockPreparationProjectTargetArchive'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/restore', 'stockPreparationProjectTargetRestore'],
  // 备料分批拉取第一期 step 3 PR B (plan §5.1 / §7 G5, G7 / §9.4 / §9.5 U05; register R-53, R-54) — THE
  // PILOT MARKER of one project sheet. Both stock-prep:admin (R-53 owner default ②), both 404 DISABLED
  // after the gate while the switch is off, zero IO.
  //   GET  target/pilot   — the pilot state + the values-free readiness (check ids and booleans).
  //   POST target/pilot   — ENABLE, set-once, body `{ confirmProjectNo }`: readiness must pass in full
  //                  (409 STOCK_PREP_PILOT_NOT_READY lists the failing ids), then the generation is bumped
  //                  (reason pilot_enable), then under the sheet write lease the host stamps the sheet
  //                  closed for grid export and the registry row is marked; audited `project_pilot_enable`
  //                  once. A re-POST repairs a missing stamp and writes no second audit row. NO unset.
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/pilot', 'stockPreparationProjectPilotGet'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/pilot', 'stockPreparationProjectPilotEnable'],
  // 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4 / §5.3 / §8 「B4」; register R-68) — THE PER-SHEET SWITCH
  // 「允许人工补充行」 of one project sheet and the last pull's reminder. Both 404 DISABLED after the gate while the
  // project-sheets switch is off (the host refuses a manual-row create then too), the tenant from the host-vouched
  // operator scope (never a header).
  //   GET  target/manual-rows   — PULL tier (OQ4: the reminder is on the project sync panel for the people who pull;
  //                  stock-prep:admin and the platform admin through the ladder): the switch (allowed / disabled, by
  //                  default or set), whether the key column carries the PLM lock, whether the host offers manual rows
  //                  on this sheet at all, and the last small-lane pull's persisted reminder (B1's plugin_kv record; NO
  //                  record = all zeros). `may.set` also needs the caller's ADMIN tier. Answers on an archived project.
  //   POST target/manual-rows   — stock-prep:admin (OQ6: the 备料主管理员 flips it): SET the switch, body
  //                  `{ confirmProjectNo, policy }` (the typed number must repeat the path's; policy 'allowed' |
  //                  'disabled'): one field property of the key column, through the host's provisioning port only, read
  //                  back after the write; an archived project is 409 ARCHIVED, a sheet the host never offers manual
  //                  rows on 409 NOT_SUPPORTED. Audited under 088's `project_fields_update` with mode
  //                  manual_rows_allowed / manual_rows_disabled.
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows', 'stockPreparationProjectManualRowsGet'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows', 'stockPreparationProjectManualRowsSet'],
  // 批次标识 BI-1b (design §8.7; register R-65) — THE PULL-BATCH STATUS of one project sheet: whether the two columns
  // 首次批次 / 本次拉取 are present (db mode), locked and visible in the fill / to-fill views, the ledger state and the
  // values-free row classes. stock-prep:admin; 404 DISABLED after the gate while the project-sheets switch is off. Reads
  // only, no audit (the pilot read precedent). The answer is FLAT (`switchOn`, `columns`, … — no `pullBatch` key, P-6);
  // with the pull-batch switch off it answers from host reads only (no ledger read, no rows read).
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/pull-batch', 'stockPreparationProjectPullBatchGet'],
  // 批次标识 BI-7 (design §5.5 / §7.1 / §11; register R-65; rulings C2 / C6 / C8 / C10) — THE PULL-BATCH SETTINGS of
  // 数据来源与体检. All three stock-prep:admin; all three 404 STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED after the gate and
  // before any IO unless BOTH the pull-batch switch and the project-sheets switch are exactly 'true' (C6: an off
  // feature is invisible); the tenant from the host-vouched operator scope (never a header).
  //   GET  pull-batch/settings   — the tenant default (built-in = the 10-27 design), the fixed facts, the vocabulary and
  //                  every registered project sheet's CAPTURED values with their locks. Reads only, no audit.
  //   POST pull-batch/settings   — the tenant default, closed body `{ expectedVersion, <settings> }`, compare-and-set;
  //                  a sheet that already captured its values never moves.
  //   POST projects/:projectNo/target/pull-batch/settings — one captured sheet's rule / format, closed body
  //                  `{ confirmProjectNo, expectedVersion, firstPullBatchRule?, labelFormat? }`; refused 409 CONFIG_LOCKED
  //                  once the sheet carries a batch label. Both POSTs audit under 088's `project_fields_update` with the
  //                  store's two closed modes, INSIDE the store's transaction; a no-op writes nothing.
  ['GET', '/api/integration/stock-preparation/pull-batch/settings', 'stockPreparationPullBatchSettingsGet'],
  ['POST', '/api/integration/stock-preparation/pull-batch/settings', 'stockPreparationPullBatchSettingsSet'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/pull-batch/settings', 'stockPreparationProjectPullBatchSettingsSet'],
  // 批次标识 BI-2 (design §8.1-§8.6; register R-65) — THE PER-SHEET INSTALL: `{ mode: dry_run | install | abort,
  // confirmProjectNo, approvalRef?, planDigest?, confirmHistoricalBatchCount?, historyMode?, placement?, landing?,
  // gapMinutes? }` (closed). stock-prep:admin; 404 DISABLED after the gate while the project-sheets switch is off; install /
  // abort 409 STOCK_PREP_PULL_BATCH_DISABLED before any IO while the pull-batch switch is off (dry_run then reads the host
  // only). The plan is persisted before the first cell write, the backfill is fill-blank only, a crash continues the
  // persisted plan. Every real run is owner gate ② per sheet. Audited under 088's `project_target_create`.
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/pull-batch', 'stockPreparationProjectPullBatchInstall'],
  // Batch-refresh step 6d-1b (S6-5; step-6 design §6.5 as rebaselined 2026-11-09; register R-91) — THE DOUBLED-SHEET CENSUS
  // and THE REMNANT ACKNOWLEDGEMENT. All four stock-prep:admin; all four 404 DISABLED after the gate while the
  // project-sheets switch is off (zero IO); the tenant from the host-vouched operator scope (never a header).
  //   GET  project-targets/census — per registry row (cursor = the last ordinal, limit <= 10): the census counts, the
  //                  governed token and the acknowledgement counts; a row that cannot be read answers incomplete with
  //                  a closed reason and NO counts. objectId is in this PRIVATE admin answer (never posted, RD G4).
  //                  Audited project_board_read / sheet_census_read, counts only, before the answer.
  //   GET  projects/:projectNo/target/census — one project: the counts and its D2 components by their PRIVATE handle,
  //                  each with its active acknowledgement. Audited the same way.
  //   POST projects/:projectNo/target/remnant-acknowledgements — `{ confirmProjectNo, componentHandle, basis:
  //                  'head_not_ordered', runbookRef, acknowledge: { customerAnswered: true } }` (closed): re-proves on a
  //                  fresh project read that the handle IS a D2 remnant now, then ONE transaction: the ruling row
  //                  (migration 107) and the exception_resolve / remnant_acknowledged audit row. Recorded on site only on
  //                  the customer's Q1 answer relayed by the owner (O6-5).
  //   POST …/remnant-acknowledgements/:acknowledgementId/revoke — `{ confirmProjectNo, runbookRef }`: ONE transaction,
  //                  status revoked + exception_resolve / remnant_acknowledgement_revoked.
  // The static `project-targets/census` segment cannot collide with `project-targets` or `projects/:projectNo/...`.
  ['GET', '/api/integration/stock-preparation/project-targets/census', 'stockPreparationSheetCensusList'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/census', 'stockPreparationProjectSheetCensusGet'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/remnant-acknowledgements', 'stockPreparationProjectRemnantAcknowledge'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/remnant-acknowledgements/:acknowledgementId/revoke', 'stockPreparationProjectRemnantAcknowledgementRevoke'],
  // Batch-refresh step 6d-2a (S6-6; design §6.6; register R-91) — THE DOUBLED-SHEET REPAIR of one project sheet. All three
  // stock-prep:admin; all three 404 after the gate, with zero IO, while the project-sheets switch or the repair switch
  // (MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED, default OFF) is off — preview and reads included.
  //   POST target/sheet-repair               `{ mode: preview | execute, recipe: retire_superseded_root_subtree |
  //                                          restore_retired_rows | verify_and_close_run, confirmProjectNo,
  //                                          componentHandle?, runId?, planDigest?, approvalRef? }` (closed). An execute
  //                                          recomputes the preview INSIDE the `sheet_repair` lease, requires the echoed
  //                                          digest, spends a one-shot claim and backs every row up before the first
  //                                          fenced patch; it is refused while the batch columns of the sheet are being
  //                                          installed (read from the batch ledger whatever the batch switch says).
  //                                          `verify_and_close_run` writes NO row: it verifies that every planned row
  //                                          of a run left open is in its target state and finishes that run. Every
  //                                          real run is owner gate ② per sheet.
  //   GET  target/sheet-repair/fills-report  which old row / copy pairs carry human fills and what the K2 carry could
  //                                          do with each, and how many machine write-back cells the old subtree
  //                                          holds — values-free, audited before the answer.
  //   GET  target/sheet-repair/runs         the values-free run list (the run ids a restore names).
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/target/sheet-repair', 'stockPreparationProjectSheetRepair'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/sheet-repair/fills-report', 'stockPreparationProjectSheetRepairFillsReport'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/sheet-repair/runs', 'stockPreparationProjectSheetRepairRuns'],
  // S3 (ADR §5; register R-37) — the O2(a) PROJECT-LEVEL COLUMNS and the PROJECT OVERVIEW (Q5). All
  // four 404 DISABLED after the gate while the switch is off. The GET / PATCH (OPERATE, as the ADR
  // writes them) are the ONLY surfaces that carry the three free texts (负责人 / 备注 / 计划完成) — the
  // registry stores them, the overview projects them, nothing audits them (the audit names the columns
  // changed, never a value). The PATCH body is the closed whitelist of those three keys; an archived
  // project answers the §6 409. Fix round 1 (R6): the overview is CREATED only by the PULL tier — the
  // project-target create route and the explicit `ensure` (PULL) — and the OPERATE refresh only projects
  // into an existing one (409 ABSENT otherwise), under the tenant's overview lock and a 60 s cooldown.
  // Both are audited `project_overview_refresh`; the overview's G1 READ grant is audited
  // `project_target_grant`.
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/target/project-fields', 'stockPreparationProjectFieldsGet'],
  ['PATCH', '/api/integration/stock-preparation/projects/:projectNo/target/project-fields', 'stockPreparationProjectFieldsUpdate'],
  // 备料分批拉取第一期 step 4 PR-4 (design §13; register R-59) — THE PULLER'S CONFIRMATION SURFACE over a
  // governed project. All six are the PULL tier (platform admin through the ladder), the tenant from the
  // host-vouched operator scope (never a header), the project from the path, the sheet from the overlay /
  // registry; every value-bearing read is audited BEFORE its response (project_board_read, values-free row);
  // confirm / end run ONE plugin-db transaction with the lock's in-transaction generation bump and the audit
  // row on the same handle (E03 / E04 / E09). A tenantless platform admin is refused by the scope (403).
  //   GET  refresh/holds                       the PRIVATE hold page (paged; a read receipt records what was served)
  //   GET  refresh/holds/:holdId/evidence       the demand facts behind one hold + the history side
  //   POST refresh/holds/:holdId/keep           「暂不处理」: audit only
  //   POST refresh/continuations/confirm        a candidate => a new relationship; a reconfirm hold => revision + 1
  //   GET  refresh/continuations/:id            header + members + evidence snapshot (audited private read)
  //   POST refresh/continuations/:id/end        an explicit outcome; release admissibility derived server-side
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/refresh/holds', 'stockPreparationRefreshHolds'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/evidence', 'stockPreparationRefreshHoldEvidence'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/holds/:holdId/keep', 'stockPreparationRefreshHoldKeep'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/continuations/confirm', 'stockPreparationRefreshContinuationConfirm'],
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/refresh/continuations/:id', 'stockPreparationRefreshContinuationGet'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/continuations/:id/end', 'stockPreparationRefreshContinuationEnd'],
  // Batch-refresh step 5 PR-8 (design §10.3, §13; register R-63) — the CHANGE PLAN, PULL tier like the six above:
  //   GET  refresh/change-plans/current        the proposal the open content holds make + the pending plan (audited
  //                                            private read; a written plan's current diff is recorded on a receipt)
  //   POST refresh/change-plans/confirm        the whole open content-class hold set as ONE plan (in-transaction bump)
  //   POST refresh/change-reviews/complete     the review of the written plan, bound to the content the sheet holds
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/current', 'stockPreparationRefreshChangePlanCurrent'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/change-plans/confirm', 'stockPreparationRefreshChangePlanConfirm'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/change-reviews/complete', 'stockPreparationRefreshChangeReviewComplete'],
  // Batch-refresh step 6a-2 (S6-2; design §3.5, §3.8, §5.1; register R-91) — THE RECOVERY of an unfinished execution:
  //   GET  refresh/executions                              the values-free list, newest first (PULL tier, audited)
  //   POST refresh/executions/:executionId/recover         verify (report + one audited page) / close (PULL tier), inside
  //                                                        the `recovery_verify` lease, with the typed project number
  //   POST refresh/executions/:executionId/close-unverified the runbook escape (ADMIN tier): inspect (sheet only) / close
  ['GET', '/api/integration/stock-preparation/projects/:projectNo/refresh/executions', 'stockPreparationRefreshExecutions'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/recover', 'stockPreparationRefreshExecutionRecover'],
  ['POST', '/api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/close-unverified', 'stockPreparationRefreshExecutionCloseUnverified'],
  ['POST', '/api/integration/stock-preparation/project-overview/refresh', 'stockPreparationProjectOverviewRefresh'],
  ['POST', '/api/integration/stock-preparation/project-overview/ensure', 'stockPreparationProjectOverviewEnsure'],
  // #3751 MVP W5b (#3890): values-free audit trail over the stock-prep write surface.
  ['GET', '/api/integration/stock-preparation/audit', 'stockPreparationAuditList'],
  // 工作台里选源 — WHICH source the pull action reads, chosen in the workbench instead of in a server
  // env file. Both legs are the integration ADMIN tier: the GET returns the eligible-source picker,
  // i.e. exactly the choices whose Save would succeed, so it is the same authority as the POST and
  // is gated identically rather than at the wider read tier. Taking effect needs no restart — the
  // binding is resolved per request inside the table-action registry, not captured at activation.
  ['GET', '/api/integration/stock-preparation/source-binding', 'stockPreparationSourceBindingGet'],
  ['POST', '/api/integration/stock-preparation/source-binding', 'stockPreparationSourceBindingSet'],
  // 备料「成员与权限」— S5b (ADR adr-stock-prep-project-sheets-20261008 §11.4–11.6; register R-39). ALL
  // FOUR answer 404 STOCK_PREP_MEMBERS_PAGE_DISABLED, with ZERO IO, unless STOCK_PREP_MEMBERS_PAGE_ENABLED
  // is the exact literal 'true'; the WORKBENCH_ADMIN gate runs first. Past both, the host's narrow members
  // port decides: platform admin or the admitted `stock-prep` delegated admin with a stock-prep scope.
  //   GET   members                     the four built-in roles (read-only), custom roles, their
  //                                     scope-visible members, this app's audit (read-only)
  //   POST  members/custom-roles        create — the id is server-generated (stock-prep_c_<8 hex>); the
  //                                     body is the closed allowlist { name, permissionCodes }
  //   PATCH members/custom-roles/:roleId  rename / change a CUSTOM role's stock-prep:* codes
  //   POST  members/custom-roles/:roleId/project-targets  add project sheets of the caller's own tenant
  //                                     (registered + active) through G1 — add-only, write level; also
  //                                     needs MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
  // Appoint / revoke / admission are the EXISTING /api/admin/role-delegation/... routes (core-backend).
  ['GET', '/api/integration/stock-preparation/members', 'stockPreparationMembersRead'],
  ['POST', '/api/integration/stock-preparation/members/custom-roles', 'stockPreparationMembersCustomRoleCreate'],
  ['PATCH', '/api/integration/stock-preparation/members/custom-roles/:roleId', 'stockPreparationMembersCustomRoleUpdate'],
  ['POST', '/api/integration/stock-preparation/members/custom-roles/:roleId/project-targets', 'stockPreparationMembersCustomRoleProjectTargets'],
  // B-stage confirmation-decision LEDGER surfaces. Static literal segments precede the bare
  // collection GET so they can never be mis-read as ids. The GET list is the AUTHORITATIVE
  // values-free exception queue of the takeover line (converged ruling); canonical-sheet filter
  // views are auxiliary only.
  //
  // O2 / R-11 permission split (stock-preparation-workbench-access.cjs holds the vocabulary):
  //   readiness, list        -> stock-prep:read     (values-free queue; the operator's entry surface)
  //   value-entry, confirm   -> stock-prep:operate  (the write tier + the author's own value readback)
  //   ensure                 -> platform admin      (PROVISIONS the ledger table — schema authoring,
  //                                                  which R-11 names as what the operator tier must
  //                                                  not open; unchanged by this PR)
  //   R-35 NAMED EXCEPTION (S1): the PULL tier may create ONE project's sheet from the frozen template
  //   through POST …/projects/:projectNo/target above — the only provisioning verb below platform
  //   admin, bounded as that route's note says. The ledger ensure stays platform admin.
  // Reconcile lives on the table-actions block above and also stays platform-admin: it re-runs the
  // readonly plan as a SOURCE READ and, when B2a is armed, consumes an operation claim. Handing a
  // customer operator the ability to trigger source reads is an owner-level decision, so the default
  // stands and this PR does not move it.
  ['GET', '/api/integration/stock-preparation/confirmation-decisions/readiness', 'stockPreparationConfirmationDecisionsReadiness'],
  ['POST', '/api/integration/stock-preparation/confirmation-decisions/ensure', 'stockPreparationConfirmationDecisionsEnsure'],
  ['POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', 'stockPreparationConfirmationDecisionsConfirm'],
  // O1' value unlock: the ONE surface where entered value CONTENTS may cross — a per-decision,
  // admin-gated operator read for the /stock-prep workbench detail pane. The queue (GET list) and
  // every evidence/log payload stay values-free (presence booleans only).
  ['GET', '/api/integration/stock-preparation/confirmation-decisions/value-entry', 'stockPreparationConfirmationDecisionsValueEntry'],
  ['GET', '/api/integration/stock-preparation/confirmation-decisions', 'stockPreparationConfirmationDecisionsList'],
  // CUSTOMER PACK entry point — the executable surface for the config pack line. Admin-gated; the
  // pack itself is NEVER request-supplied (server-held allowlist, see
  // stock-preparation-customer-pack-catalog.cjs). Static paths precede ':packId' so the literal
  // segments can never be captured as a pack id.
  ['GET', '/api/integration/stock-preparation/customer-packs', 'stockPreparationCustomerPackList'],
  ['GET', '/api/integration/stock-preparation/customer-packs/installs', 'stockPreparationCustomerPackInstallList'],
  // Dry run: ZERO writes. Reuses the installer's own pre-scan so what it reports is what install does.
  ['POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', 'stockPreparationCustomerPackDryRun'],
  ['POST', '/api/integration/stock-preparation/customer-packs/:packId/install', 'stockPreparationCustomerPackInstall'],
  // 列映射副驾 (schema-mapping copilot) — the first AI feature on the governed AI boundary. PROPOSE
  // gathers the schema signals a human would stare at (opaque columns + dictionary labels + sample
  // shapes), asks the governed boundary (dataClass:'business' → local-only) to PROPOSE per-column
  // meaning with reasoning, and cross-checks each proposal against the deterministic preset discovery.
  // The AI output is ADVISORY, never applied. CONFIRM takes the HUMAN-confirmed semantics and writes a
  // DETERMINISTIC vendor preset (the #5385 schema) — the authoritative artifact. Both integration:admin
  // (configuring a source's mapping). Fail-open: an absent/unavailable boundary degrades to manual.
  ['POST', '/api/integration/stock-preparation/schema-mapping-copilot/propose', 'schemaMappingCopilotPropose'],
  ['POST', '/api/integration/stock-preparation/schema-mapping-copilot/confirm', 'schemaMappingCopilotConfirm'],
  // FOS-2: generic field-option-sync (preset-driven). Stock-prep route above is a compat alias.
  ['POST', '/api/integration/field-options/sync', 'fieldOptionsSync'],
  ['GET', '/api/integration/templates', 'templatesList'],
  ['POST', '/api/integration/templates', 'templatesUpsert'],
  // S3-3: read-only reference-template catalog. MUST precede '/templates/:id' so ':id' can't capture 'references'.
  ['GET', '/api/integration/templates/references', 'templatesReferences'],
  ['GET', '/api/integration/templates/:id', 'templatesGet'],
  ['DELETE', '/api/integration/templates/:id', 'templatesDelete'],
  ['POST', '/api/integration/templates/preview', 'templatesPreview'],
  ['POST', '/api/integration/templates/derive', 'templatesDerive'],
  ['POST', '/api/integration/templates/:id/instantiate', 'templatesInstantiate'],
  ['GET', '/api/integration/staging/descriptors', 'stagingDescriptors'],
  ['POST', '/api/integration/staging/install', 'stagingInstall'],
  ['GET', '/api/integration/runs', 'runsList'],
  ['GET', '/api/integration/runs/:runId', 'runsGet'],
  // Q4a: per-run provenance sub-route. A distinct segment count from '/runs/:runId' above, so the
  // ':runId' pattern cannot capture it (no ordering hazard like '/templates/references').
  ['GET', '/api/integration/runs/:runId/provenance', 'runsProvenance'],
  ['GET', '/api/integration/provenance', 'provenanceByRow'],
  ['GET', '/api/integration/dead-letters', 'deadLettersList'],
  ['POST', '/api/integration/dead-letters/:id/replay', 'deadLettersReplay'],
]
const STOCK_PREPARATION_SQLSERVER_RUNTIME_ROUTE = Object.freeze([
  'POST',
  '/api/integration/internal/stock-preparation/sqlserver-sealed-snapshot/run',
  'stockPreparationSqlServerSealedSnapshotRun',
])
const EXTERNAL_SYSTEM_OBJECTS_MAX_ITEMS = 1000
// 列映射副驾 (schema-mapping copilot): reuse the deterministic preset-discovery machinery to gather +
// ground the AI's per-column proposals, and the boundary-consuming copilot core. The AI PROPOSES;
// a human CONFIRMS; only confirm produces a deterministic vendor preset (the authoritative artifact).
const schemaMappingCopilot = require('./schema-mapping-copilot.cjs')
const { loadVendorPresetsFromDir } = require('./source-vendor-presets/preset-schema.cjs')
const { sanitizeIntegrationPayload, scrubSecretStringValue } = require('./payload-redaction.cjs')
const { hasPrivateConfigMutation } = require('./external-systems.cjs')
const { createRunLogger } = require('./run-log.cjs')
const { getPath, setPath, transformRecord } = require('./transform-engine.cjs')
// DF-T1-0/DF-T1: compose the no-write preview through the SAME K3 Save-body composer the
// adapter uses, so the preview is byte-identical to the real Save (single source of truth —
// replaces the former divergent applyPreviewReferenceShape/projectRecordForTemplate copies).
// DF-T1 reuses applyReferenceShape (shaping) + findUnfilledPlaceholders (detection); it does
// NOT introduce a new K3 shaper/projector.
const { projectRecordForBody, findUnfilledPlaceholders, applyReferenceShape, isBlankValue } = require('./adapters/k3-save-body-composer.cjs')
const { getK3WiseCallAuditSnapshot } = require('./adapters/k3-wise-call-audit.cjs')
// DF-T3b-2a: from_reference_table resolves a per-material reference via the shared resolver (the
// SAME decision both the preview and the record materializer use, so they cannot diverge).
const { resolveReferenceRuleValue } = require('./reference-mapping-resolver.cjs')
// DF-T3b-2b: live mapping-sheet bulk-read → referenceMappingIndexes for the preview seam (read-only).
const { buildReferenceMappingIndexes } = require('./reference-mapping-source.cjs')
const {
  getReadSmokePreset,
  buildReadSmokeRequest,
  applyReadSmokePresetOverlay,
  readSmokeSuccessEvidence,
  readSmokeErrorEvidence,
  normalizeReadSmokeContract,
} = require('./read-smoke.cjs')
// S2-b (#1709 self-service): fixed locate-container probe runtime. Consumes the S2-a contract only;
// evidence is the S2-a values-free schema on success and failure alike.
const {
  ReadSourceProbeRuntimeError,
  prepareReadSourceProbe,
  executeReadSourceProbe,
} = require('./read-source-probe-runtime.cjs')
// #3889: the executor rejects an execution option it cannot honour (e.g. the record plane for a mode that
// has no single row plane) with the same contract error the request normalizers use.
const { ReadSourceProbeContractError } = require('./read-source-probe-contract.cjs')
// S2-c (#1709 self-service): content-keyed config persistence + values-free audit. Stores the S1
// normalized structure and a systemId reference only — never a resolved URL, credential, or probe response.
const {
  ReadSourceConfigValidationError,
  ReadSourceConfigNotFoundError,
  ReadSourceConfigConflictError,
  ReadSourceConfigNotApprovedError,
} = require('./read-source-config-store.cjs')
// C-R4-1 (#1709 composition): the composition config store error surface (mirrors the read-source-config
// store) — for the composition authoring routes + the approved-only run route error mapping.
const {
  ReadSourceCompositionConfigValidationError,
  ReadSourceCompositionConfigNotFoundError,
  ReadSourceCompositionConfigConflictError,
  ReadSourceCompositionConfigNotApprovedError,
} = require('./read-source-composition-config-store.cjs')
// BA-APPLY-2a: the bridge-agent change-checklist store error surface (mirrors the read-source-config
// store) — for the save/approve/retire routes + the approved-only GET route error mapping. NOTHING
// downstream of these errors ever contacts the Bridge Agent (design-lock hard lock).
const {
  BridgeAgentChecklistValidationError,
  BridgeAgentChecklistNotFoundError,
  BridgeAgentChecklistConflictError,
  BridgeAgentChecklistNotApprovedError,
} = require('./bridge-agent-change-checklist-store.cjs')
// S3-2 (#1709 self-service): runtime-tier configured read — consumes an APPROVED stored config version;
// data plane (mapped values) flows to the authorized caller, evidence stays values-free.
const {
  prepareConfiguredRead,
  executeConfiguredRead,
} = require('./read-source-read-runtime.cjs')
// C-R4-1 (#1709 composition): the chain runtime executor — orchestrates an approved two-hop composition
// read-only. The run route loads the approved composition + each approved step config + system, then
// hands them in; the executor throws only on a client-supplied runtime-request contract violation.
const {
  executeReadSourceComposition,
  ReadSourceCompositionRuntimeError,
} = require('./read-source-composition-runtime.cjs')
const { K3_REFERENCE_MAPPING_TEMPLATES } = require('./reference-mapping-templates.cjs')
// R-69 1b-i: the governed entries' optional `{ signal, checkpoint }` (validated once, then handed down).
const { normalizeGovernedEntryOptions } = require('./governed-entry-checkpoint.cjs')
const { listReferenceIntegrationTemplates } = require('./reference-integration-templates.cjs')
// DF-T2c: read-only derive route reuses the DF-T2a helper (no duplication; pure compute, no write).
const { deriveK3MaterialTemplateDraft, summarizeTemplateForEvidence, TemplateDeriveError } = require('./connector-template-derive.cjs')
const { validateRecord } = require('./validator.cjs')
const {
  ExternalWriteDryRunError,
  applyExternalWrite,
  dryRunExternalWrite,
} = require('./external-write-dry-run.cjs')
// S1b-3: own metasheet:multitable C6 write target (raw write-source + profile + flat-config derive).
const {
  MULTITABLE_WRITE_TARGET_KIND,
  MULTITABLE_WRITE_PROFILE,
  createMetaSheetMultitableWriteSource,
  deriveMultitablePlannerTargetConfig,
} = require('./adapters/metasheet-multitable-target-adapter.cjs')
const {
  K3_WISE_C6_WRITE_TARGET_KIND,
  K3_WISE_C6_MAX_APPLY_ROWS,
  K3_WISE_C6_WRITE_PROFILE,
  createK3WiseC6WriteSource,
  deriveK3WiseC6PlannerTargetConfig,
} = require('./adapters/k3-wise-c6-write-profile.cjs')
// E4 / G-4 LAYER 1 of FOUR (HG v1.2 §10.2). The permanent K3 external-write fence. Required at
// the ROUTE so the refusal happens before the request can cost anything: no credential reload, no
// dry-run token consumption, no source read, no adapter construction, no wire call.
const { assertK3ExternalWriteRefused } = require('./k3-external-write-permanent-fence.cjs')
// 对接总览 — the pure projection behind GET /api/integration/hub/overview. It performs no I/O; this
// route layer gathers the five already-authorized reads and hands them over. See that module's
// header for the values-free boundary it enforces structurally.
const {
  buildIntegrationHubOverview,
  collectDataSourcePointers,
  describeConnectorKind,
} = require('./integration-hub-overview.cjs')
const {
  PLM_STOCK_PREPARATION_ACTION_ID,
  StockPreparationTableActionError,
  __internals: tableActionInternals,
  hasIssuedDryRunToken,
  applyStockPreparationAction,
  assertProductionCleanRowsWithinBound,
  assertStockPrepApplyAllowed,
  assertStockPrepApplySandboxAllowed,
  assertStockPreparationTargetReady,
  createStockPreparationTableActionRegistry,
  createTargetScopedRecordsApi,
  dryRunStockPreparationAction,
  largeBomBackgroundExpansionCaps,
  prepareStockPreparationConfirmationDecisions,
  prepareStockPreparationMvpSnapshot,
  recoverStockPreparationExecution,
  // Batch-refresh step 6d-2a (S6-6): the doubled-sheet repair's source read (preview, and in the lease for an execute).
  readStockPreparationSheetRepairSource,
  STOCK_PREPARATION_SOURCE_CONTENT_DIGEST_PATTERN,
  stockPreparationSourceContentDigest,
  normalizeActionParameters,
  resolveStockPrepApplyProductionPolicy,
  resolveStockPrepApplySandboxPolicy,
} = require('./stock-preparation-table-actions.cjs')
// 备料 project write lock (batch-refresh phase 0 step 1, migration 100): the cross-process write lease
// and the plan generation for one target sheet (R-52).
const {
  PROJECT_WRITE_ERROR_CODES,
  StockPreparationProjectWriteLockError,
  sheetWriteScopeKey,
  writeBindingFromGeneration,
  writeObservationFromGeneration,
} = require('./stock-preparation-project-write-lock.cjs')
// 批次标识 (pull batch) BI-1b (register R-65): the lanes helper (switch, band, evaluations) and the status read. NOT the
// mvp archive's batch identity below — a different concept (design §3.1).
const pullBatchLanes = require('./stock-preparation-pull-batch-lanes.cjs')
const { PULL_BATCH_RESPONSE_REASONS } = require('./stock-preparation-pull-batch.cjs')
const pullBatchStatus = require('./stock-preparation-pull-batch-status.cjs')
// 批次标识 BI-7 (register R-65): the settings routes' helper (bodies, answers, the in-transaction audit adapter).
const pullBatchSettings = require('./stock-preparation-pull-batch-settings.cjs')
// 批次标识 BI-2 (register R-65): the per-sheet install library (portable: it requires the pure module only), and the helpers
// its server-held deps bind (pullBatchInstallDepsFor / pullBatchBirthDepsFor below).
const pullBatchInstall = require('./stock-preparation-pull-batch-install.cjs')
const { isPullBatchBandProperty, pullBatchBandFieldDescriptors, pullBatchBandProperty, resolveTemplateLabelLocale } = require('./stock-preparation-templates.cjs')
const { isPlmLockTargetObjectId, readProjectSheetPlmSystemColumnLock } = require('./stock-preparation-project-targets.cjs')
const { manualPrefixRowsOf } = require('./stock-preparation-manual-rows.cjs')
const { ensureStockPreparationFillView, ensureStockPreparationTodoView } = require('./stock-preparation-target-provisioning.cjs')
const { assertHostFencedWriteSupported } = require('./stock-preparation-apply-writer.cjs')
const { isHostWriteFenceError } = require('./stock-preparation-project-write-lock.cjs')
// Batch-refresh step 6d-2a (S6-6; design §6.6; register R-91): the doubled-sheet repair library — the switch reader,
// the retire / restore plans and digests, the run, the fills report (the routes below bind its server-held deps) — and the
// writer's own logical -> physical field-id mapping for the four cells a repair writes.
const stockPreparationSheetRepair = require('./stock-preparation-sheet-repair.cjs')
const { __internals: { mapFieldName: stockPreparationPhysicalFieldIdOf } } = require('./stock-preparation-apply-writer.cjs')
// 备料 batch identity — "物料创建日期(精确到小时)区分同一项目不同批次的物料". Pure and opt-in; see
// stock-preparation-batch-identity.cjs for why the content-revision digest stays the default.
const {
  StockPreparationBatchIdentityError,
  mintStockPreparationBatchIdentity,
  readStockPreparationBatchIdentityMode,
} = require('./stock-preparation-batch-identity.cjs')
// 工作台里选源 — the eligibility contract for the pull action's source, and the durable pointer that
// overrides the deploy-time env default. See stock-preparation-source-binding.cjs for why the
// allowlist is the BOM read kinds and why this line deliberately does NOT reuse the K3 fence token.
const {
  StockPreparationSourceBindingError,
  assertBindableSource,
  listEligibleSources,
  sourceBindingRefusalReason,
} = require('./stock-preparation-source-binding.cjs')
// B-stage confirmation-decision LEDGER (O1' semantics: duplicate_expanded_key; full frozen action
// vocabulary + Q2-A value entry). One managed supporting table; never a canonical-sheet write
// capability (see the module header).
const {
  StockPreparationConfirmationDecisionError,
  inspectConfirmationDecisionTarget,
  ensureConfirmationDecisionTarget,
  reconcileConfirmationDecisions,
  listConfirmationDecisions,
  confirmConfirmationDecision,
  confirmCarryConfirmationDecision,
  assertCarryConfirmDecisionBinding,
  readConfirmationDecisionValueEntry,
  readConfirmationDecisionProjectNo,
  loadConfirmedDuplicatePolicyReview,
} = require('./stock-preparation-confirmation-decisions.cjs')
// O2 / R-11: the confirmation-queue workbench permission vocabulary + capability manifest. Shared
// verbatim with the front end (the web alignment suite imports this same module), so the FE control
// set and the BE gate set cannot drift.
const {
  STOCK_PREP_ADMIN,
  STOCK_PREP_OPERATE,
  STOCK_PREP_OPERATOR_PULL_ACTION_ID,
  STOCK_PREP_PULL,
  STOCK_PREP_READ,
  isStockPrepPermissionCode,
  operatorMayRunStockPrepPull,
  satisfiesStockPrepAccess,
} = require('./stock-preparation-workbench-access.cjs')
// 一个项目一张备料表 (S1): the switch, the per-project sheet identity, provisioning through the ONE
// existing create path, the registry overlay the table-action registry applies, and the G1 grant
// call. The registry STORE itself is injected (services.stockPreparationProjectTargetStore).
const {
  PROJECT_SHEETS_ENABLED_ENV: STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV,
  MAX_PROJECT_TARGETS_PER_TENANT,
  StockPreparationProjectTargetError,
  stockPreparationProjectSheetsEnabled,
  resolveProjectSheetGrantRoleIds,
  resolveProjectTargetForAction,
  provisionProjectSheet,
  // G1 field defect (R67): the contract option sets onto ONE registered project sheet (the repair leg).
  syncProjectSheetContractOptions,
  // R-71 ⑦.4 PR-3: the frozen template's missing columns on ONE registered project sheet (report-first).
  reconcileProjectSheetTemplateColumns,
  markProjectSheetPlmSystemColumns,
  grantProjectSheetRoles,
  projectSheetViewHandles,
  buildProjectTargetBinding,
  // S2 (ADR §2 「客户包」): the deployment's customer pack, re-placed onto each project sheet.
  planProjectSheetCustomerPacks,
  preflightProjectSheetCustomerPacks,
  installProjectSheetCustomerPacks,
} = require('./stock-preparation-project-targets.cjs')
const {
  StockPreparationProjectTargetStoreError,
  // S3: the closed project-fields whitelist (the PUT body's allowlist) and its pure normalizer.
  PROJECT_FIELD_KEYS: STOCK_PREP_PROJECT_FIELD_KEYS,
  normalizeProjectFieldsPatch,
  // S3 fix round 1 (R10): a pull's refusal code as the registry may store it (UNKNOWN for a bad shape).
  normalizeProjectPullCode,
} = require('./stock-preparation-project-target-store.cjs')
// 备料分批拉取第一期 step 3 PR B: the pilot lane gate (large lane refused / over-cap preview refused for
// a pilot project; an unreadable state is 503, never "not pilot") and the readiness evaluator the enable
// route must satisfy in full. The marker itself lives on the registry row (migration 101).
const {
  PILOT_ERROR_CODES: STOCK_PREP_PILOT_ERROR_CODES,
  StockPreparationPilotError,
  createStockPreparationPilotGate,
} = require('./stock-preparation-pilot-gate.cjs')
const {
  CUSTOMER_PACK_NOT_APPLICABLE: STOCK_PREP_PILOT_CUSTOMER_PACK_NOT_APPLICABLE,
  SPEC_READ_PLAN_SLOT_NOT_APPLICABLE: STOCK_PREP_PILOT_SPEC_SLOT_NOT_APPLICABLE,
  collectGenericWriterTargets: collectStockPrepGenericWriterTargets,
  evaluatePilotReadiness: evaluateStockPrepPilotReadiness,
  readNoOpenSheetRepairRun: readStockPrepNoOpenSheetRepairRun,
} = require('./stock-preparation-pilot-readiness.cjs')
// 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4 / §5.3): the per-sheet switch (read, and set read-back
// confirmed, through the host's provisioning port) and the reader of B1's persisted last-pull reminder.
const {
  MANUAL_ROWS_POLICIES: STOCK_PREP_MANUAL_ROWS_POLICIES,
  manualRowsSupportedOnObject,
  manualRowsSwitchUnconfirmedError,
  readManualRowsKeyColumn,
  readManualRowsLastPull,
  setManualRowsPolicy,
} = require('./stock-preparation-manual-rows.cjs')
// S3 (ADR §5, register R-37): the project overview — the PULL tier's ensure of the host-stamped
// read-only sheet (+ its G1 READ grant), the bounded projection, the per-event row update, and the
// stamped lookup the list route hands the home page.
const {
  refreshProjectOverview,
  ensureProjectOverviewSheet,
  findProjectOverviewSheet,
  grantProjectOverviewRoles,
  updateProjectOverviewRow,
  PROJECT_OVERVIEW_REFRESH_COOLDOWN_MS,
  // S3 follow-ups 2 (item 1): the shorter cooldown an INCOMPLETE refresh leaves behind.
  PROJECT_OVERVIEW_REFRESH_INCOMPLETE_COOLDOWN_MS,
  // S3 follow-up C: the typed 503 of a refresh that could not write every project (audited `incomplete`).
  STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE_CODE,
  // S3 follow-ups 2, fix round 1: 409 BUSY for a click while this process's refresh of the tenant is still running.
  projectOverviewBusyError,
  // Pre-pilot fix batch 8(c): the directory's per-row refresh facts, derived as the overview derives them.
  refreshBlockedToken,
  refreshPostureInputOf,
  readRefreshStateForOverview,
} = require('./stock-preparation-project-overview.cjs')
// 备料「成员与权限」(S5b, register R-39): the page's switch and its routes' pure request checks. The
// decisions themselves (who may, which codes, which sheets) are the host's narrow members port.
const {
  STOCK_PREP_MEMBERS_CUSTOM_ROLE_CREATE_KEYS,
  STOCK_PREP_MEMBERS_CUSTOM_ROLE_UPDATE_KEYS,
  STOCK_PREP_MEMBERS_INTERNAL_CODE,
  STOCK_PREP_MEMBERS_PAGE_DISABLED_CODE,
  STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV,
  STOCK_PREP_MEMBERS_PROJECT_TARGETS_KEYS,
  STOCK_PREP_MEMBERS_REQUEST_INVALID_CODE,
  StockPrepMembersRequestError,
  normalizeStockPrepMembersProjectNos,
  stockPrepMembersPageEnabled,
} = require('./stock-preparation-members.cjs')
// DEPLOYMENT PREFLIGHT: the one read that aggregates every "this deployment cannot run stock-prep
// yet" condition and names the literal fix for each. It reuses the inspection functions the four
// readiness routes already call — it re-derives no notion of "ready" — and it writes nothing.
const {
  computeStockPreparationPreflight,
} = require('./stock-preparation-preflight.cjs')
// 「把系统表的英文表头改成中文」: the compare-and-set relabel of the managed tables that already exist.
const {
  runStockPreparationManagedTableRelabel,
  // The ONE plan-digest shape, shared with the module rather than copied here.
  PLAN_DIGEST_PATTERN: MANAGED_TABLE_RELABEL_PLAN_DIGEST_PATTERN,
} = require('./stock-preparation-managed-table-relabel.cjs')
// SOURCE PREFLIGHT + TOPOLOGY SELF-TEST: the other half of "is this ready" — the CUSTOMER'S source
// rather than this deployment. It measures reachability, business-data presence, WHICH bridge the
// source uses (order module vs DesignBom) and WHICH generic slot carries the BOM quantity, then
// checks all of that against the configured read plan. Read-only; values-free by self-check.
// (The route path itself is a literal in ROUTES above, which is built before this require runs; the
// suite cross-checks that literal against SOURCE_PREFLIGHT_ROUTE_PATH so the two cannot drift.)
const {
  DECLARABLE_BRIDGES,
  SourcePreflightError,
  runStockPreparationSourcePreflight,
  describeValuesFreeRefusal,
} = require('./stock-preparation-source-preflight.cjs')
const {
  assertAuthoritativeLargeBomExpansion,
  cancelLargeBomBackgroundExpansionJob,
  countOpenLargeBomCheckpointApplyJobsForSheet,
  createLargeBomBackgroundExpansionJob,
  createLargeBomCheckpointApplyJob,
  loadLargeBomBackgroundExpansionJob,
  loadLargeBomCheckpointApplyJob,
  planLargeBomBackgroundExpansionJob,
  publicBackgroundExpansionJob,
  publicCheckpointApplyJob,
  runLargeBomCheckpointApplyJobChunk,
  runLargeBomBackgroundExpansionJob,
} = require('./stock-preparation-large-bom-jobs.cjs')
const {
  launchDryRunJob,
  readDryRunJob,
  reserveDryRunJob,
} = require('./stock-preparation-dry-run-jobs.cjs')
const {
  buildConflictPolicyReview,
  deleteTableScopeConflictPolicies,
  loadTableScopeConflictPolicies,
  normalizeRunOnlyConflictPolicyReview,
  saveTableScopeConflictPolicies,
} = require('./stock-preparation-conflict-policies.cjs')
const {
  baseIdempotencyKeyOf,
  duplicateExpandedKeyDiagnosticsForRows,
} = require('./stock-preparation-conflict-planner.cjs')
const {
  StockPreparationTargetProvisioningError,
  hashEvidenceValue,
  inspectStockPreparationCanonicalTarget,
  ensureStockPreparationCanonicalTarget,
  inspectStockPreparationSandboxTarget,
  ensureStockPreparationSandboxTarget,
  sandboxStockPreparationTemplate,
  // S6-5b: the census key-column probe asks the same DATABASE-backed field existence readiness asks.
  resolveFieldExistence: resolveStockPrepFieldExistence,
  // The ONE carry-ownership verdict, shared with the deploy-time preflight so the wall and the
  // warning cannot drift apart.
  CARRY_TARGET_OWNERSHIP_STATES,
  decideCarryTargetOwnership,
  // ...and the three refusal vocabularies that verdict is mapped into: the carry's, the materials
  // export's and the handoff advance's. The wall below is ONE function; only the codes differ per route.
  CARRY_TARGET_OWNERSHIP_REFUSAL_CODES,
  PREP_LINE_EXPORT_TARGET_OWNERSHIP_REFUSAL_CODES,
  STOCK_PREPARATION_HANDOFF_TARGET_OWNERSHIP_REFUSAL_CODES,
} = require('./stock-preparation-target-provisioning.cjs')
const {
  StockPreparationOptionSyncError,
  syncStockPreparationOptions,
  syncStockPreparationSandboxOptions,
  optionSetsFromInput,
} = require('./stock-preparation-option-sync.cjs')
// CUSTOMER PACK entry point. The installer is additive-only (never ensureObject); the catalog is the
// server-held allowlist; the seam turns the install ledger into the planner's optional
// `installedFieldProperties` input.
const {
  StockPreparationCustomerPackInstallError,
  installCustomerPack,
  planCustomerPackInstall,
} = require('./stock-preparation-customer-pack-installer.cjs')
const {
  StockPreparationCustomerPackCatalogError,
  createCustomerPackCatalog,
  resolveCustomerPackCatalogConfig,
} = require('./stock-preparation-customer-pack-catalog.cjs')
const { loadPackInstalledFieldProperties } = require('./stock-preparation-pack-installed-fields.cjs')
// Batch-refresh step 4 PR-3a: the lane helpers — the scope digest (moved here verbatim), the governance handle
// builder every planning lane is handed, the source-binding check, the large-lane verdict and the carry's
// rows-based refusals.
const {
  StockPreparationRefreshLaneError,
  assertNoRunbookOnlyHold,
  assertNoUnfinishedExecution,
  createRefreshGovernanceHandle,
  isExecutionFinishedDuringPreview,
  largeLaneVerdictOf,
  planningInputsOrRefuse,
  sourceBindingDisagreementOf,
  stockPreparationSourceScopeDigest,
} = require('./stock-preparation-refresh-lanes.cjs')
// Batch-refresh step 4 PR-4: the puller's decisions over a governed project (the hold page, the evidence, the
// continuation detail, confirm / keep / end) — server-held inputs only; the routes below build the context.
const stockPreparationRefreshDecisions = require('./stock-preparation-refresh-decisions.cjs')
// Batch-refresh step 6a-2 (S6-2; R-91): the recovery assessment, the bodies, the audited list and the close's audit entry.
const stockPreparationExecutionRecovery = require('./stock-preparation-execution-recovery.cjs')
// Batch-refresh step 6d-1b (S6-5; R-91): the census answers, the acknowledgement bodies / audit entries, and the ruling
// store's typed codes (migration 107).
const stockPreparationRemnantAcknowledgement = require('./stock-preparation-remnant-acknowledgement.cjs')
// S6-5b (R-91): the census key columns and the verdict over the host's field existence read (both census forms).
const {
  SHEET_CENSUS_KEY_FIELD_IDS: STOCK_PREP_SHEET_CENSUS_KEY_FIELD_IDS,
  censusKeyFieldVerdict: stockPrepCensusKeyFieldVerdict,
} = require('./stock-preparation-sheet-census.cjs')
const { COMPONENT_RULING_ERROR_CODES: STOCK_PREP_COMPONENT_RULING_ERROR_CODES } = require('./stock-preparation-component-ruling-store.cjs')
const { UNFINISHED_EXECUTION_STATUSES: STOCK_PREP_UNFINISHED_EXECUTION_STATUSES, REFRESH_STORE_ERROR_CODES: STOCK_PREP_REFRESH_STORE_ERROR_CODES } = require('./stock-preparation-continuation-store.cjs')
// Batch-refresh step 4 PR-5: the formal-export gate (G0 -> C1 -> rows + file -> C2 -> G1), the ONE machine digest
// the settlement and the export share, and the ONE predicate every formal surface (export, handoff terminal hop)
// keys on.
const {
  StockPreparationExportGateError,
  auditableRefusalDetail,
  continuationExportInputOf,
  runFormalExportGate,
  runHandoffTerminalGate,
} = require('./stock-preparation-export-gate.cjs')
const { machineBandFieldIds, sheetMachineDigest } = require('./stock-preparation-continuation-pairing.cjs')
const { StockPreparationRefreshGovernanceError } = require('./stock-preparation-refresh-governance.cjs')
// The OTHER half of the pack line: a pack says WHICH tenant `ext_` columns exist, this says WHERE
// their values come from. Server-held and built once at registration, exactly like the catalog
// above. Absent config -> null -> the refresh path is byte-identical to one that never heard of it.
const {
  StockPreparationExtFieldMappingConfigError,
  createConfiguredExtFieldMapping,
} = require('./stock-preparation-ext-field-mapping-config.cjs')
// B2a trial registration. Dormant unless INTEGRATION_CORE_B2A_REGISTRY_PATH is set; once set, every
// gated stock-preparation source read must match a live, in-scope, unexpired entry.
const {
  readPlanSourceObjects,
  B2A_ERROR_CODES,
  B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
  B2A_PURPOSE_STOCK_PREPARATION_MVP_PERSIST,
  B2A_PURPOSE_C6_EXTERNAL_WRITE_DRY_RUN,
  B2A_PURPOSE_PIPELINE_RUNNER_READ,
  B2A_PURPOSE_SEALED_SNAPSHOT_SQLSERVER,
  B2A_PURPOSE_STOCK_PREPARATION_LARGE_BOM,
  C6_SAFE_LIFECYCLE_REQUIRED,
  SEALED_SNAPSHOT_BINDING_REF,
  // W-2: the already-asserted run marker. The pipeline fence now stands at this layer AND inside the
  // runner; this is what makes an HTTP-initiated run CONTINUE the claim taken here instead of being
  // refused by the runner as a second run on a spent registration. See the constant's own comment.
  B2A_AUTHORIZED_RUN_ID,
  // R-wave (external review finding 4): the server-side C6 write-lifecycle context. Attached by the
  // two governed write routes below AFTER their own lifecycle checks pass, and required by the
  // runner for any live write — which is what closes the cross-plugin write door. See the constant.
  C6_WRITE_LIFECYCLE_CONTEXT,
  // R-wave (external review finding 3): composes the object list the guard matches against
  // `objectScope`, including an object the source system's server-side config adds behind the read
  // plan's back (`data-source:sql-readonly`'s `lookupProjection.lookupObject`).
  resolveB2aSourceObjects,
  // H-4 (external review finding 4): the runtime artifact-replay refusal. Thrown at THIS layer ahead
  // of the read-authorization claim, so an armed replay the config layer permits no count for is
  // refused before it spends the registration's single operation.
  refuseB2aArtifactReplayNotAuthorized,
  B2aReadAuthorizationError,
  assertB2aReadAuthorization,
  createB2aRegistry,
} = require('./b2a-trial-registry.cjs')
// #3751 MVP: readiness / ensure / option-sync for the 9 frozen MVP tables. Metadata-only,
// structure-only (rows always []), admin-gated, values-free evidence, no external write.
const {
  inspectStockPreparationMvpTargets,
  ensureStockPreparationMvpTargets,
  repairStockPreparationMvpTargets,
  syncStockPreparationMvpOptions,
} = require('./stock-preparation-mvp-provisioning.cjs')
// #3751 MVP: readonly BOM-snapshot sync-RUN PLAN orchestrator. Pure/deterministic; composes the landed
// mapper + diff engines into a values-free plan (batch + lines + run + diff + flags). Persists nothing,
// admin-gated, no external/PLM/K3 write path.
const { planBomSnapshotSyncRun } = require('./stock-preparation-sync-run-plan.cjs')
// #3751 MVP: COMMIT step for a previewed sync-run plan. Recomputes the deterministic plan and persists
// its batch + line + run rows into the internal MVP tables via a target-scoped records API — the FIRST
// business-row write. Internal-only (structural), idempotent, immutable, admin-gated, values-free.
const { persistStockPreparationSyncRun } = require('./stock-preparation-sync-run-persist.cjs')
// T3b-1c: the pure intake→persist bridge (OD-3) + the pre-I/O structural config guard (OD-3 amendment).
// Both are pure — the route stays the only place that sequences them against real I/O.
const {
  assertPlmAutoPersistSourceConfigSafe,
  buildPlmSourcePersistInput,
} = require('./stock-preparation-plm-source-persist-bridge.cjs')
// #3889: approved PLM / ERP-K3 readonly config -> existing pure intake contract. Routes return only
// the values-free projection; normalized rows remain an internal backend data plane.
const {
  publicReadonlySourceRunResult,
  runErpMaterialReadonlySource,
  runPlmBomReadonlySource,
} = require('./stock-preparation-readonly-source-run.cjs')
// T2 (#3751): COMMIT step for ALREADY-NORMALIZED ERP/K3 material-master intake rows (the shape
// stock-preparation-readonly-source-run.cjs's runErpMaterialReadonlySource / normalizeStockPreparation-
// ReadonlyIntake produce) into the internal erp_material_master CACHE table. Own module / own
// 'erp_material_sync' run type — NOT bolted onto persistStockPreparationSyncRun (a BOM-snapshot commit
// with an unrelated project/batch scope); mirrors how generation-runtime.cjs earns 'prep_generate' in
// its own committer. Internal-only (structural), upsert (cache refresh, not immutable), admin-gated,
// values-free. NOT project-scoped (same reasoning as the ERP source-run request allowlist below).
const { persistStockPreparationErpMaterialSync } = require('./stock-preparation-erp-material-sync-persist.cjs')
// #3751 MVP view 2: READONLY snapshot-batch LIST + DIFF read endpoints. queryRecords-only; admin-gated;
// values-free; TWO-project split (staging locator via resolveIntegrationStagingProjectId vs business
// project row filter). Persists nothing, no external / PLM / K3 write path.
const {
  listSnapshotBatches,
  readNewestSnapshotBatchIdentity,
  getSnapshotDiff,
  listSnapshotDiffRows,
} = require('./stock-preparation-snapshot-reads.cjs')
// #4163 T1: READONLY project LIST (FE view 1, the project workspace / selector). queryRecords-only;
// READ-gated (broader than the rest of this module — see the route); values-free (projectName /
// sourceProjectNo never cross, OWNER-GATED OD-W3-1, not opened here).
const { listStockPreparationProjects } = require('./stock-preparation-project-reads.cjs')
// 一线看得见自己工厂的项目: the OPERATOR-tier sibling of the read above. Carries the caller's OWN
// tenant's projectNo + projectName; the values-free module it sits beside is not modified.
const {
  StockPreparationOperatorDirectoryError,
  listOperatorProjectDirectory,
} = require('./stock-preparation-operator-project-directory.cjs')
// The directory's union scan reads the WHOLE bound sheet, and it only runs at all for a caller that
// passed `?includePullTargets=1`. This is what stops the surfaces that DO pass it — with a refresh
// button on them — from paying that scan once per click. See the factory's note.
// S1: `scanPullTargetProjects` counts the rows of ONE project's sheet for the GET target read (the
// board's projection, through the same bounded scan and the same per-registration cache).
const { createPullTargetScanCache, scanPullTargetProjects } = require('./stock-preparation-pull-target-scan.cjs')
// 项目备料页 — ONE project's board. The fourth value-bearing stock-prep read; it rides the SAME
// operator value scope as the directory above and returns a frozen key set (numbers, names, counts,
// timestamps, handles), never a row value. See the module header.
const {
  STOCK_PREPARATION_PROJECT_BOARD_AUDIT_ACTION,
  STOCK_PREPARATION_PROJECT_BOARD_MODES,
  StockPreparationProjectBoardError,
  readOperatorProjectBoard,
} = require('./stock-preparation-project-board.cjs')
// ...and THE capability that decides whose data the caller may be shown. It is the one place a
// value-bearing read establishes "whose data is it", and it refuses a principal with no tenant of
// its own — which is how the platform/consultant side stays out of this surface.
const {
  StockPreparationOperatorScopeError,
  resolveOperatorValueScope,
  resolveProvenOwnTenant,
} = require('./stock-preparation-operator-scope.cjs')
// #3751 MVP W3 (diff rows): route-level enum gates for the diff-row filters come from the SAME frozen
// vocabularies the engine exports (never re-typed literals).
const { DIFF_TYPES: STOCK_PREPARATION_DIFF_TYPES, REVIEW_STATUSES: STOCK_PREPARATION_REVIEW_STATUSES } = require('./stock-preparation-snapshot-diff.cjs')
// #3751 MVP W3: HUMAN CONFIRM writes for the material-mapping / unit-conversion-rule tables (plus the
// candidate-sync that feeds the review queue). Multitable-internal only (target-scoped records API
// over the frozen MVP sheets under the STAGING project); confirmedBy is the route user identity and
// confirmedAt is stamped in the module — the request body can carry NEITHER (closed allowlists).
const {
  syncMaterialMappingCandidates,
  confirmMaterialMapping,
  retireMaterialMapping,
  confirmUnitConversionRule,
  retireUnitConversionRule,
  // W4a: the ONE consumer of a CARRY_VIA_CONFIRM decision — the K2 carry write
  // onto the canonical sheet's human band (server-stamped, no-overwrite).
  applyCarryViaConfirm,
} = require('./stock-preparation-confirm-writes.cjs')
// #3751 MVP W3: READONLY confirmation-state reads for FE views 3/4 (summaries + review queues;
// queryRecords-only; unit candidates computed per read; values-free rows).
const {
  getMaterialMappingSummary,
  listMaterialMappingCandidates,
  getUnitConversionSummary,
  listUnitConversionCandidates,
  listStockPreparationExceptions,
  listStockPreparationPrepLines,
} = require('./stock-preparation-confirm-reads.cjs')
// #3751 MVP W4: generation run + human exception resolution. resolvedBy is the route user identity;
// resolvedAt is stamped in the module — the body can carry neither (closed allowlists).
const {
  runStockPreparationGeneration,
  resolveStockPreparationException,
  bulkResolveStockPreparationExceptions,
} = require('./stock-preparation-generation-runtime.cjs')
const { MATCH_STATUSES: STOCK_PREPARATION_MATCH_STATUSES } = require('./stock-preparation-material-match.cjs')
// FOS-4: canonical stock-prep objectId — readiness is bound per TARGET, so any preset targeting this
// table (v1 replace + the disable-missing prove-the-path preset) reuses the canonical readiness check.
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require('./stock-preparation-templates.cjs')
// 按项目导出物料 Excel: reads the ACTIVE plm_stock_preparation_main rows of one business project,
// projected to the agreed EXPORT_COLUMNS. Structurally read-only; never touches xlsx itself.
const {
  exportStockPreparationPrepLines,
  stockPreparationProjectHasMainRows,
} = require('./stock-preparation-prep-line-export.cjs')
// 通知下一步: the pure half of the 备料 handoff — the closed step vocabulary, the deploy-config parse,
// the compare-and-set advance decision, and the values-free notification bodies. No I/O of its own.
const {
  parseStockPreparationHandoffConfig,
  planStockPreparationHandoffAdvance,
  buildStockPreparationHandoffNotification,
  chainHasDestinationForHop,
  assertStockPreparationHandoffNotifyOutcome,
  projectHandoffSteps,
  isHandlerOfStep,
} = require('./stock-preparation-handoff.cjs')
// The shared shape rule for a 备料 business project number. See stock-preparation-common.cjs for why
// this is a HANDLE and not free text: the same string reaches a record filter, an append-only audit
// row, a durable cursor row and a DingTalk markdown body.
const { withProjectDeleteActivity } = require('./stock-preparation-project-delete-activity.cjs')
const { fenceProjectWriters } = require('./stock-preparation-project-delete-writers.cjs')
const { isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { createProjectDeleteHandlers, isProjectDeleteEnabled } = require('./stock-preparation-project-delete-routes.cjs')
// FOS-2: generic field-option-sync route — resolve a FOS preset (FOS-1 catalog), validate operator
// option sets against the preset's source keys, and patch each mapped field's options + generic
// `fieldOptionSync` metadata through the SAME kernel stock-prep uses (no parallel write path).
const { syncFieldOptions } = require('./field-option-sync-runtime.cjs')
const {
  FieldOptionSyncContractError,
  listFieldOptionSyncPresets,
} = require('./field-option-sync-contract.cjs')
// FOS-4b-2: validate action-binding REFERENCES (registry ∩ preset.permittedActionIds) for the dry-run path.
// Used ONLY in dryRun mode — no apply/write/execution (that's a later, separately-gated sub-slice).
const { normalizeFieldOptionActionBinding } = require('./field-option-action-registry.cjs')

class HttpRouteError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'HttpRouteError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function sendJson(res, status, body) {
  if (typeof res.status === 'function') {
    return res.status(status).json(body)
  }
  res.statusCode = status
  return res.json(body)
}

function sendOk(res, data, status = 200) {
  return sendJson(res, status, { ok: true, data })
}

// The error half of the envelope, shared by `sendError` and the background dry-run (R67 ④), which
// stores exactly what the synchronous route would have answered.
function errorResponse(error) {
  const status = Number.isInteger(error.status) ? error.status : inferHttpStatus(error)
  const code = inferErrorCode(error)
  const message = error.message || 'Internal server error'
  const details = error.details ? sanitizeIntegrationPayload(error.details) : undefined
  return { status, error: { code, message, details } }
}

function sendError(res, error) {
  const { status, error: body } = errorResponse(error)
  return sendJson(res, status, {
    ok: false,
    error: body,
  })
}

// THE CARRY TENANT WALL — "is the sheet this deployment is bound to the CALLER'S sheet?"
//
// WHAT THIS IS NOT ANY MORE. The first cut asked whether `target.sheetId` equalled
// `findObjectSheet(callerProject, target.objectId).id`, i.e. whether the two halves of the binding
// were derived from one tuple. That is a binding-SHAPE rule, not a tenancy proof, and nothing else
// in this line maintains it: `normalizeTarget` accepts any sheetId and defaults objectId
// independently, the sandbox apply gate reads ONLY objectId, and the writer / export / conflict
// policies take sheetId verbatim. A binding whose two halves name different tuples is therefore a
// state this codebase accepts everywhere else — and pre-registry installs, whose sheets were
// provisioned before the ownership registry existed, are in exactly that state through no fault of
// their own. The derived-id rule refused all of them while apply, dry-run and the export kept
// working, and it blamed "tenancy" for what was a shape mismatch, sending an operator after a
// tenant/membership problem that did not exist.
//
// WHAT OWNERSHIP ACTUALLY IS. `meta_sheets` carries no project column; a sheet's project survives
// only inside its derived id, which is one-way and — as above — is not an invariant. The one place
// ownership is RECORDED is `plugin_multitable_object_registry` (sheet_id -> project_id), written by
// plugin-scoped `provisioning.ensureObject`. So the wall asks the registry, through the host port
// `isSheetOwnedByProject`, whether the bound sheet belongs to the CALLER's staging project.
// A hand-bound sheet that the caller's own tenant really provisioned passes — which is precisely the
// 222 window shape — and a sheet owned by another tenant is refused however its id was derived.
//
// THE PORT IS A BOOLEAN, NOT AN OWNER. Asking "who owns this sheet" would hand the answer to a
// caller who may not be entitled to it: the plugin-scope guard can only narrow by project
// NAMESPACE, and every tenant of this plugin shares `integration-core`, so a foreign tenant's
// project id would pass that guard on its way back out. Asking "is it THIS project's" leaks
// nothing — the caller already knows the project it named. The cost is that "owned by someone
// else" and "not registered at all" become one answer, which is why the derived-id fallback below
// exists and why a false answer is never by itself the final word.
//
// THE REGISTRY MISS IS NOT A PASS. A sheet with no registry row is not "yours", it is
// "unattributable" (a pre-registry legacy install, or an id nothing ever provisioned). For a WRITE
// that lands human work in a customer's table, an unprovable owner must not be treated as
// permission — so a miss falls back to the only other evidence there is, the derived id, and refuses
// with its OWN code when that fails too. The two refusals say different things on purpose, because
// they send an operator to different places.
//
// Values-free: refusals name the objectId (a public config identifier) and nothing else — never a
// sheet id, never a project id, never a row.
//
// ONE WALL, THREE ROUTES. The materials export (按项目导出物料) reads the very sheet the carry writes,
// through the very same deploy-global binding, so it needs the very same answer to "is this the
// caller's sheet". It gets it from THIS function — the same two facts, gathered in the same order
// from the same host port, decided by the same `decideCarryTargetOwnership` — and differs only in
// the refusal VOCABULARY it answers with (`STOCK_PREPARATION_TARGET_TENANT_WALLS` below). The
// handoff advance (通知下一步) is the third: it probes that same sheet for "does this project have any
// row" before it writes a cursor, an audit row and a DingTalk ping, and the probe's answer is itself
// a fact about the sheet, so it runs this wall first (#6121). A second copy of the fact-gathering
// would be a second place for "registry, then derived id" to drift; a change to how ownership is
// established must land in every route at once or in none.
async function assertStockPreparationTargetBelongsToTenant({ provisioning, targetProjectId, target, wall } = {}) {
  if (!wall || !wall.refusalCodes || !wall.portUnavailableCode) {
    // A programming error, never a request-shaped one: every caller passes a frozen wall below.
    throw new Error('assertStockPreparationTargetBelongsToTenant requires a tenant-wall vocabulary')
  }
  const boundSheetId = target && typeof target.sheetId === 'string' ? target.sheetId.trim() : ''
  const objectId = target && typeof target.objectId === 'string' ? target.objectId.trim() : ''
  if (!boundSheetId || !objectId) {
    throw new HttpRouteError(409, wall.refusalCodes[CARRY_TARGET_OWNERSHIP_STATES.UNBOUND], CARRY_TARGET_OWNERSHIP_MESSAGES[CARRY_TARGET_OWNERSHIP_STATES.UNBOUND], { objectId: objectId || null })
  }
  // REACHABLE, and deliberately so: the caller hands this the RAW host surface rather than a helper
  // that has already refused on its own terms, so a host without the ownership port fails here, with
  // the code that names what is missing, instead of behind a generic provisioning 503.
  if (!provisioning || typeof provisioning.isSheetOwnedByProject !== 'function') {
    throw new HttpRouteError(501, wall.portUnavailableCode, `the ${wall.label} tenant check requires multitable.provisioning.isSheetOwnedByProject`, { requiredMethods: ['isSheetOwnedByProject'] })
  }
  const ownedByProject = await provisioning.isSheetOwnedByProject(boundSheetId, targetProjectId) === true
  // The derived id is the ONLY fallback evidence, and it is gathered only when ownership was not
  // proven — a pure hash, no IO. THE VERDICT ITSELF IS NOT DECIDED HERE: it comes from
  // `decideCarryTargetOwnership`, the same function the deploy-time preflight calls, so what an
  // operator was warned about and what their click returns cannot drift apart.
  const derive = !ownedByProject && typeof provisioning.getObjectSheetId === 'function'
    ? provisioning.getObjectSheetId
    : null
  const derivedSheetId = derive ? String(derive.call(provisioning, targetProjectId, objectId) || '') : ''
  const verdict = decideCarryTargetOwnership({ boundSheetId, objectId, ownedByProject, derivedSheetId })
  if (verdict.ok) return
  throw new HttpRouteError(409, wall.refusalCodes[verdict.state], CARRY_TARGET_OWNERSHIP_MESSAGES[verdict.state], { objectId })
}

// The per-route refusal vocabularies. The carry keeps EXACTLY the codes it always answered (the
// preflight quotes them back, and the runbook tells a deployer what they mean); the export and the
// handoff advance each get their own family, so neither click is ever reported as a 结转 refusal.
// The handoff family stays inside the route's existing STOCK_PREPARATION_HANDOFF_* prefix.
const STOCK_PREPARATION_TARGET_TENANT_WALLS = Object.freeze({
  carry: Object.freeze({
    label: 'carry',
    refusalCodes: CARRY_TARGET_OWNERSHIP_REFUSAL_CODES,
    portUnavailableCode: 'CONFIRM_CARRY_PROVISIONING_UNAVAILABLE',
  }),
  prepLineExport: Object.freeze({
    label: 'prep-line export',
    refusalCodes: PREP_LINE_EXPORT_TARGET_OWNERSHIP_REFUSAL_CODES,
    portUnavailableCode: 'PREP_LINE_EXPORT_PROVISIONING_UNAVAILABLE',
  }),
  handoffAdvance: Object.freeze({
    label: 'handoff advance',
    refusalCodes: STOCK_PREPARATION_HANDOFF_TARGET_OWNERSHIP_REFUSAL_CODES,
    portUnavailableCode: 'STOCK_PREPARATION_HANDOFF_PROVISIONING_UNAVAILABLE',
  }),
  // S1 (ADR §3 「租户墙」): the FOURTH vocabulary, for the table-action routes that never ran the wall
  // before — dry-run, apply, reconcile, mvp-persist, expansion-start, conflict-policies. They run it
  // ONLY on a target the project-sheet overlay resolved (`action.projectTarget` present), because
  // only then is the sheet decided by the tenant; with the switch off not one of them changes.
  tableAction: Object.freeze({
    label: 'table action',
    refusalCodes: Object.freeze({
      [CARRY_TARGET_OWNERSHIP_STATES.NOT_OWNED]: 'TABLE_ACTION_TARGET_TENANT_MISMATCH',
      [CARRY_TARGET_OWNERSHIP_STATES.UNDECIDABLE]: 'TABLE_ACTION_TARGET_OWNER_UNKNOWN',
      [CARRY_TARGET_OWNERSHIP_STATES.UNBOUND]: 'TABLE_ACTION_TARGET_UNBOUND',
    }),
    portUnavailableCode: 'TABLE_ACTION_PROVISIONING_UNAVAILABLE',
  }),
})

function assertTableActionTargetBelongsToTenant({ provisioning, targetProjectId, target } = {}) {
  return assertStockPreparationTargetBelongsToTenant({ provisioning, targetProjectId, target, wall: STOCK_PREPARATION_TARGET_TENANT_WALLS.tableAction })
}

function assertCarryTargetBelongsToTenant({ provisioning, targetProjectId, target } = {}) {
  return assertStockPreparationTargetBelongsToTenant({ provisioning, targetProjectId, target, wall: STOCK_PREPARATION_TARGET_TENANT_WALLS.carry })
}

function assertPrepLineExportTargetBelongsToTenant({ provisioning, targetProjectId, target } = {}) {
  return assertStockPreparationTargetBelongsToTenant({ provisioning, targetProjectId, target, wall: STOCK_PREPARATION_TARGET_TENANT_WALLS.prepLineExport })
}

function assertHandoffAdvanceTargetBelongsToTenant({ provisioning, targetProjectId, target } = {}) {
  return assertStockPreparationTargetBelongsToTenant({ provisioning, targetProjectId, target, wall: STOCK_PREPARATION_TARGET_TENANT_WALLS.handoffAdvance })
}

// One message per refusing state. Values-free: they name no sheet id and no project id.
const CARRY_TARGET_OWNERSHIP_MESSAGES = Object.freeze({
  [CARRY_TARGET_OWNERSHIP_STATES.NOT_OWNED]: 'the sheet this deployment is bound to is not registered to the project of this caller, and its id is not the one derived for that project either',
  [CARRY_TARGET_OWNERSHIP_STATES.UNDECIDABLE]: 'the bound sheet is not registered to this project and this host exposes no id derivation to fall back on, so its owner cannot be established',
  [CARRY_TARGET_OWNERSHIP_STATES.UNBOUND]: 'the bound stock-preparation target cannot be attributed to a tenant',
})

function inferDataSourceBridgeErrorCode(error) {
  const code = error && error.code ? String(error.code) : ''
  if (/^DATA_SOURCE_/.test(code)) return code
  const message = error && error.message ? String(error.message) : ''
  if (message === 'data source read requires an owner principal (none provided)') {
    return 'DATA_SOURCE_PRINCIPAL_REQUIRED'
  }
  if (/^Data source with id '[^']+' not found$/.test(message)) {
    return 'DATA_SOURCE_NOT_FOUND'
  }
  if (/^data source '[^']+' is writable; the read-only bridge refuses a writable binding$/.test(message)) {
    return 'DATA_SOURCE_NOT_READ_ONLY'
  }
  return ''
}

function inferErrorCode(error) {
  const dataSourceCode = inferDataSourceBridgeErrorCode(error)
  if (dataSourceCode) return dataSourceCode
  return error.code || error.name || 'INTERNAL_ERROR'
}

// R2 — THE ONE WORD A ROUTE-FAILURE LOG LINE MAY CARRY.
// (docs/development/takeover-beiliao-20260821/stock-prep-connection-canonical-unavailable-diagnosis-20260925.md §5 R2)
// The route wrapper's warn used to carry only method + route template, so a 400 from the connection
// layer and a 500 from a bug read the same in the server log. It now also names the response's own
// code (`inferErrorCode`) — but only when that code is EXACTLY one of the words below; anything else
// is logged as ROUTE_FAILURE_UNLISTED_CODE. `error.code` is free text on an arbitrary thrown error (a
// driver, a dependency, a wrapped facade message, a code someone built by interpolating a value), and
// `inferErrorCode` itself passes any `DATA_SOURCE_*` code through verbatim, so admitting a code by
// PREFIX would let a value ride into the log behind a familiar prefix. Membership is exact-string only:
// no prefix, no case folding, no trimming.
// The response is untouched: `sendError` still answers with `inferErrorCode(error)` exactly as before.
const ROUTE_FAILURE_LOGGABLE_CODES = Object.freeze([
  // connection-resolver.cjs — every code a `new ConnectionResolutionError(...)` there can carry.
  // __tests__/route-failure-log-closed-code.test.cjs scans that file and fails if one is missing here.
  'CONNECTION_RESOLUTION_INVALID_BINDING',
  'CONNECTION_RESOLUTION_UNAVAILABLE',
  'CONNECTION_REGISTRATION_INVALID',
  'CONNECTION_ID_MISMATCH',
  'CONNECTION_ID_REQUIRED',
  'CONNECTION_TENANT_MISMATCH',
  'CONNECTION_TYPE_UNSUPPORTED',
  'CONNECTION_CANONICAL_UNAVAILABLE',
  'CONNECTION_BINDING_MISMATCH',
  'CONNECTION_LEGACY_FALLBACK_DENIED',
  'CONNECTION_LEGACY_POINTER_REQUIRED',
  'CONNECTION_LEGACY_UNAVAILABLE',
  'CONNECTION_SEALED_SNAPSHOT_UNAVAILABLE',
  'CONNECTION_SEALED_SNAPSHOT_KIND_UNSUPPORTED',
  'CONNECTION_SEALED_SNAPSHOT_USER_REQUIRED',
  'CONNECTION_SEALED_SNAPSHOT_INVALID',
  // external-systems.cjs — its fallback when the resolver threw something without a string code.
  'CONNECTION_RESOLUTION_FAILED',
  // The host data-source facade's and DataSourceManager's coded refusals
  // (packages/core-backend/src/data-adapters/data-source-plugin-facade.ts, DataSourceManager.ts).
  'DATA_SOURCE_PRINCIPAL_REQUIRED',
  'DATA_SOURCE_NOT_FOUND',
  'DATA_SOURCE_NOT_READ_ONLY',
  'DATA_SOURCE_NOT_WRITABLE',
  'DATA_SOURCE_NOT_C6_WRITE_TARGET',
  'DATA_SOURCE_QUERY_INVALID',
  'DATA_SOURCE_REQUEST_TIMEOUT_DISABLED',
  'DATA_SOURCE_SEALED_SNAPSHOT_CONNECTION_INVALID',
  'DATA_SOURCE_C6_WRITE_TARGET_QUERY_DISABLED',
  'DATA_SOURCE_C6_WRITE_TARGET_DELETE_UNSUPPORTED',
  'SOURCE_UNAVAILABLE',
  // `inferErrorCode` falls back to the error's class name when it carries no code.
  'ExternalSystemValidationError',
  'ExternalSystemNotFoundError',
  'ExternalSystemConflictError',
  'INTERNAL_ERROR',
])
const ROUTE_FAILURE_LOGGABLE_CODE_SET = new Set(ROUTE_FAILURE_LOGGABLE_CODES)
const ROUTE_FAILURE_UNLISTED_CODE = 'UNLISTED'
// S3 follow-ups, fix round 1: a failure the handler ALREADY logged with its own typed, values-free line (today only
// the overview refresh's REFRESH_INCOMPLETE) is not logged a second time by the wrapper's generic `route failed …`
// line. The mark is a MODULE-PRIVATE symbol on the thrown object itself (never a code a caller could set, never
// enumerable, so never serialized): only the handler that logged it sets it, right after its own warn. Both sides
// are synchronous and never throw — a frozen error just keeps the generic line; an exotic thrown value is unmarked.
const ROUTE_FAILURE_LOGGED_BY_HANDLER = Symbol('routeFailureLoggedByHandler')

function markRouteFailureLoggedByHandler(error) {
  try {
    Object.defineProperty(error, ROUTE_FAILURE_LOGGED_BY_HANDLER, { value: true, enumerable: false })
  } catch {
    // Not markable: the wrapper logs its generic line as before.
  }
}

function routeFailureLoggedByHandler(error) {
  try {
    if (error === null || typeof error !== 'object') return false
    const own = Object.getOwnPropertyDescriptor(error, ROUTE_FAILURE_LOGGED_BY_HANDLER)
    return Boolean(own && own.value === true)
  } catch {
    return false
  }
}

// The code a route-failure log line carries: the response's own code when it is in the closed list
// above, the fixed placeholder otherwise. Synchronous, no I/O, never throws — a thrown `null` or a
// throwing getter costs the word, never the `sendError` call that follows it (which then behaves
// exactly as it did before this line existed).
function loggableRouteFailureCode(error) {
  try {
    const code = inferErrorCode(error)
    return typeof code === 'string' && ROUTE_FAILURE_LOGGABLE_CODE_SET.has(code) ? code : ROUTE_FAILURE_UNLISTED_CODE
  } catch {
    return ROUTE_FAILURE_UNLISTED_CODE
  }
}

function inferHttpStatus(error) {
  const name = error && error.name ? String(error.name) : ''
  if (inferDataSourceBridgeErrorCode(error)) return 422
  if (error instanceof ExternalWriteDryRunError) return error.status
  if (error instanceof StockPreparationTableActionError) return error.status
  // 工作台里选源: a 404 for "not found" (so another tenant's id, a deleted one and a typo look
  // identical) and a 422 for every eligibility refusal. Mapped here so an ineligible pick can never
  // reach the admin as an untyped 500 — the reason token is what tells them which property failed.
  if (error instanceof StockPreparationSourceBindingError) return error.status
  if (error instanceof StockPreparationOptionSyncError) return error.status
  if (error instanceof StockPreparationCustomerPackInstallError) return error.status
  if (error instanceof StockPreparationCustomerPackCatalogError) return error.status
  // Registration-time only in practice (the mapping is built once, before any request), but mapped
  // anyway so it can never surface as an untyped 500 if a future call site builds one lazily.
  if (error instanceof StockPreparationExtFieldMappingConfigError) return error.status
  // B2a refusals are 403 and B2a config faults are 500; both already carry `.status`, which
  // `sendError` prefers. Mapped here anyway so the typed error can never degrade to a generic 500 if
  // a future path strips the field.
  if (error instanceof B2aReadAuthorizationError) return error.status
  if (/NotFound/.test(name)) return 404
  if (/Conflict/.test(name)) return 409
  if (/Validation|Transform|Watermark|DeadLetter/.test(name)) return 400
  // A `data-source:sql-readonly` external system bound to a deleted / not-visible data source is a
  // CONFIG error (its config.dataSourceId dangles), NOT a server fault — map to 422, not 500.
  // Deliberately NOT 404: the route's `:id` addresses the external system (which exists), so a 404
  // would falsely read as "no such external system" and collide with ExternalSystemNotFoundError.
  if (/PipelineRunner|DataSourceUnavailable/.test(name)) return 422
  return 500
}

function getUser(req) {
  return req.user || req.authUser || null
}

// C2b: the owner principal for a per-source-owner-scoped read (the data-source:sql-readonly bridge
// facade authorizes reads with it). Direct external-system test/objects/schema calls run AS the
// request user; a missing user yields undefined → the facade fails closed (never a system/admin
// fallback). Adapters that don't need a principal (staging/k3/http) ignore the extra dep.
function requestPrincipal(req) {
  const user = getUser(req)
  return user ? (user.id || user.email) : undefined
}

function listUserPermissions(user) {
  const permissions = []
  if (Array.isArray(user && user.permissions)) permissions.push(...user.permissions)
  if (Array.isArray(user && user.roles)) permissions.push(...user.roles.map((role) => `role:${role}`))
  if (user && typeof user.role === 'string') permissions.push(`role:${user.role}`)
  return permissions.map((permission) => String(permission))
}

function hasPermission(user, action) {
  const permissions = listUserPermissions(user)
  // O2 / R-11: the `/stock-prep` confirmation-queue workbench has its OWN vocabulary
  // (stock-prep:read | :operate | :admin), decided in stock-preparation-workbench-access.cjs and
  // shared verbatim with the front end. It is checked FIRST and it OWNS its whole namespace, so a
  // token in it can never fall through to the legacy integration:write default — a mistyped gate
  // refuses everyone rather than silently widening. Platform admin still passes, inside that
  // decision, so no admin capability is lost. Nothing here grants a stock-prep code to a holder of
  // integration:read/write: R-11's mapping is zero-automatic.
  if (isStockPrepPermissionCode(action)) return satisfiesStockPrepAccess(permissions, action)
  if (permissions.includes('role:admin') || permissions.includes('integration:admin')) return true
  if (action === 'admin') return false
  if (action === 'read') {
    return permissions.includes('integration:read') || permissions.includes('integration:write')
  }
  return permissions.includes('integration:write')
}

function isAdmin(user) {
  const permissions = listUserPermissions(user)
  return permissions.includes('role:admin') || permissions.includes('integration:admin')
}

function isTenantlessPlatformAdmin(user) {
  if (!listUserPermissions(user).includes('role:admin')) return false
  const userTenantId = typeof (user && user.tenantId) === 'string' ? user.tenantId.trim() : ''
  return userTenantId.length === 0
}

function requireAccess(req, action) {
  const user = getUser(req)
  if (!user) {
    throw new HttpRouteError(401, 'UNAUTHENTICATED', 'Authentication required')
  }
  if (!hasPermission(user, action)) {
    throw new HttpRouteError(403, 'FORBIDDEN', 'Insufficient integration permissions')
  }
  return user
}

/**
 * 拉取人员拉数据 — THE TABLE-ACTION GATE, WITH THE PULL SPLIT (was 一线自己拉数据).
 *
 * `requireAccess` answers "does this principal hold this tier". The pull sub-routes need a second
 * question answered after that one says no: "…or is this the ONE stock-prep pull action, and does
 * the caller hold the PULL tier (`stock-prep:pull` ∧ operate ∧ read, or `stock-prep:admin`)?".
 * Until 2026-10-08 that second question asked for the OPERATE tier — a floor operator could pull.
 * The owner reversed that (ADR adr-stock-prep-project-sheets-20261008 addendum A; register R-33):
 * the floor fills and decides, the 拉取人员 pulls. The tier is decided inside
 * `operatorMayRunStockPrepPull`, so this function and its one call site did not change shape.
 *
 * THE ORDER IS THE CONTRACT, and it is what makes this additive rather than a rewrite:
 *   1. no principal            -> 401, exactly as before;
 *   2. the LEGACY tier passes  -> admitted, exactly as before, with no operator check performed at
 *      all. Every caller who reaches these routes today takes this branch and nothing about them
 *      changes — not the tenant resolution below it, not the audit, not the B2a fence;
 *   3. otherwise, and ONLY for the one frozen action id, the stock-prep PULL tier is consulted;
 *   4. otherwise 403, with the same code and message `requireAccess` would have produced.
 *
 * It is therefore impossible for this helper to REMOVE an admission or to re-route an existing one.
 * The `actionId` it receives is the one the handler already resolved from the route params (falling
 * back to the stock-prep action), so the gate and the action lookup can never disagree about which
 * action is being authorized.
 *
 * NOT expressed as a `requireAccess(req, <stock-prep code>)` call on purpose: this is a DISJUNCTION
 * of two tiers scoped to one action id, and writing it as a gate token would either widen those
 * generic routes to every table action or make `stockPrepGateTokensInSource`'s typo tripwire read a
 * conditional gate as an unconditional one.
 *
 * ---------------------------------------------------------------------------------------------
 * WHY THE OPERATOR BRANCH ALSO VERIFIES THE TENANT, AND THE LEGACY BRANCH DOES NOT
 * ---------------------------------------------------------------------------------------------
 *
 * These routes resolve their tenant with `resolveTenantId`, which — correctly, for the tier it was
 * built for — accepts `user.tenantId`. But `user.tenantId` IS NOT ALWAYS A VERIFIED CLAIM: the host's
 * auth middleware copies the `x-tenant-id` REQUEST HEADER onto the user object when the token carries
 * no tenant claim (see stock-preparation-operator-scope.cjs's header for the exact code). For the
 * legacy `integration:*` tiers that is pre-existing and unchanged by this PR. For the operator tier
 * it would be NEW, and it would be new on a route that reads the customer's PLM through a per-tenant
 * source binding — so admitting an operator through `resolveTenantId` alone would hand this tier a
 * cross-tenant capability the split was never asked to grant.
 *
 * So the operator branch runs the SAME scope every other operator surface runs:
 * `resolveOperatorValueScope` — prefer the verified claim, refuse a contradicting header, refuse a
 * principal with no tenant of its own, refuse request-carried steering, and make the HOST vouch for
 * the (user, tenant) pairing. On a tenant-claimless deployment the host membership check is what
 * makes that safe; on a claim-bearing one the verified claim already did.
 *
 * `resolveOperatorValueScope` IS THE SOLE TENANCY AUTHORITY FOR THIS BRANCH, and that is a claim
 * about this code rather than a hope. An earlier cut also compared `resolveTenantId(req, {})`
 * against `scope.tenantId` here and called it defence in depth. It was not defence at all: by the
 * time control reaches this point the scope has ALREADY refused every input that could make the two
 * differ — a request-carried tenant (OPERATOR_SCOPE_TENANT_MISMATCH), a header contradicting the
 * verified claim (OPERATOR_SCOPE_TENANT_CONTRADICTED), a principal with no tenant of its own
 * (OPERATOR_SCOPE_TENANT_REQUIRED), a non-member (OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED) — so the
 * comparison was unreachable, untestable, and read as if it were the enforcement. A line no test can
 * turn red is not a guard; it is a claim. It is gone, and the scope's own refusals are pinned by
 * P-06 below, which is where that assurance actually lives.
 *
 * The legacy branch returns before any of this, so no existing caller pays for it or changes shape.
 */
async function requireTableActionAccess(req, actionId, legacyGate, tenantPrincipalDirectory) {
  const user = getUser(req)
  if (!user) {
    throw new HttpRouteError(401, 'UNAUTHENTICATED', 'Authentication required')
  }
  if (hasPermission(user, legacyGate)) {
    // W4 P1. The legacy branch returns BEFORE the operator scope, so it is the one door on this
    // function that a header-filled tenant could still walk through. The guard is a no-op unless
    // MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED is on; when it is on, the `integration:*` tiers owe
    // the same proof of provenance the operator branch below already owes.
    assertVerifiedTenantClaim(req)
    return user
  }
  if (!operatorMayRunStockPrepPull(listUserPermissions(user), actionId)) {
    throw new HttpRouteError(403, 'FORBIDDEN', 'Insufficient integration permissions')
  }
  // The scope's own refusals ARE the tenancy enforcement for this branch — see the header. Resolved
  // for its refusals, not for a value this function returns: nothing downstream reads it, because the
  // routes' own `resolveTenantId` cannot now differ from it for any caller who got this far.
  await resolveOperatorValueScope({
    user,
    authenticatedTenantId: req.authenticatedTenantId,
    explicitTenantIds: collectExplicitTenantIds(req, {}),
    tenantPrincipalDirectory,
  })
  return user
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

function resolveTenantId(req, input = {}) {
  const user = getUser(req)
  const tenantId = firstString(input.tenantId, req.query && req.query.tenantId, req.params && req.params.tenantId, user && user.tenantId)
  if (!tenantId) {
    throw new HttpRouteError(400, 'TENANT_REQUIRED', 'tenantId is required')
  }
  // Tenant-bound principals stay confined to their authenticated tenant, including tenant admins.
  // Only a tenantless platform admin retains the existing explicit cross-tenant read capability.
  if (user && !isTenantlessPlatformAdmin(user)) {
    const userTenantId = typeof user.tenantId === 'string' ? user.tenantId.trim() : ''
    if (!userTenantId) {
      throw new HttpRouteError(403, 'TENANT_CONTEXT_REQUIRED', 'tenant context is required')
    }
    if (userTenantId !== tenantId) {
      throw new HttpRouteError(403, 'TENANT_MISMATCH', 'tenant scope mismatch')
    }
  }
  // W4 P2. Everything above compares the request's tenant against `user.tenantId` — which the auth
  // middleware fills from the `x-tenant-id` HEADER when the verified token carries no tenant claim,
  // so on a claimless deployment those comparisons can be header against header. This adds the one
  // thing they cannot ask: was the tenant PROVEN. No-op unless the flag is on, and placed AFTER the
  // existing checks so that nothing above it changes order or verdict when it is off.
  assertVerifiedTenantClaim(req, tenantId)
  return tenantId
}

// 按项目导出物料 Excel: filename/sheet-name helpers. Pure, no I/O. buildXlsxBuffer itself sanitizes the
// sheet name a second time (sanitizeSheetName, xlsx-service.ts) — this is belt-and-braces plus the
// Chinese label the factory's own vocabulary uses; the filename sanitizer is load-bearing (an
// unsanitized projectNo could otherwise carry a path/quote character into a Content-Disposition header).
function stockPreparationExportTimestamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function stockPreparationExportSafeToken(value, fallback) {
  const safe = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  return safe || fallback
}

function stockPreparationExportSheetName(projectNo) {
  return `备料导出-${projectNo}`
}

function stockPreparationExportFilename(projectNo, now) {
  const safeProject = stockPreparationExportSafeToken(projectNo, 'project')
  return `stock-prep-${safeProject}-${stockPreparationExportTimestamp(now)}.xlsx`
}

// A tenant-scoped WRITE must derive its tenant from the AUTHENTICATED principal ONLY — never from the
// request. resolveTenantId above honors a request-supplied tenantId only for tenantless platform
// admins (cross-tenant READS depend on that). On a write route even that allowance is a steering
// vector, so this fail-closed helper derives the tenant without consulting the request at all.
function resolveAuthUserTenantId(req) {
  const user = getUser(req)
  const tenantId = typeof (user && user.tenantId) === 'string' ? user.tenantId.trim() : ''
  if (!tenantId) {
    throw new HttpRouteError(400, 'TENANT_REQUIRED', 'authenticated tenant context is required')
  }
  // W4 P3. This helper's own header says `user.tenantId` is the authenticated principal — and the
  // comment two functions down says plainly that it is not, because the middleware fills it from the
  // `x-tenant-id` header on a claimless token. This is where the two are reconciled: with the flag on,
  // the field must agree with the verified claim or the request ends here. No-op when the flag is off.
  assertVerifiedTenantClaim(req, tenantId)
  return tenantId
}

function collectExplicitTenantIds(req, input = {}) {
  const body = requestBody(req)
  const query = requestQuery(req)
  const params = requestParams(req)
  return [input.tenantId, body && body.tenantId, query && query.tenantId, params && params.tenantId]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .map((value) => value.trim())
}

// Write-bearing C6 Apply and private adapter-config mutation derive tenant from the
// authenticated principal only. Tenantless role:admin and any mismatched tenant carrier
// fail closed. An explicit tenantId that equals the auth tenant is compatibility-only.
function resolveAuthenticatedWriteTenantId(req, input = {}) {
  const tenantId = resolveAuthUserTenantId(req)
  for (const explicit of collectExplicitTenantIds(req, input)) {
    if (explicit !== tenantId) {
      throw new HttpRouteError(403, 'TENANT_MISMATCH', 'tenant scope mismatch')
    }
  }
  return tenantId
}

function scopedAuthenticatedWriteInput(req, input = {}) {
  return {
    ...input,
    tenantId: resolveAuthenticatedWriteTenantId(req, input),
    workspaceId: resolveWorkspaceId(req, input),
  }
}

// THE VERIFIED-CLAIM TENANT, for a write that can DELETE. Stricter than
// `resolveAuthenticatedWriteTenantId` above in the one way that matters here.
//
// `auth/jwt-middleware.ts` copies the `x-tenant-id` REQUEST HEADER onto `user.tenantId` when the
// verified token carries no tenant claim, so `resolveAuthUserTenantId` — which reads `user.tenantId`
// — can be steered by a header for a claimless platform admin. That is survivable for an additive
// write (the worst case is a column created in the wrong tenant's staging project, visible and
// removable). It is NOT survivable for the customer-pack install, which now issues a bounded DELETE
// against `field_permissions`: the sheet that delete is aimed at is a pure function of the tenant,
// so a header would be choosing whose enforced write denials get retired.
//
// This resolves from `req.authenticatedTenantId`, which the middleware sets ONLY from the verified
// token, and refuses everything else — a claimless principal (403, not the header's tenant), and any
// carried tenant that contradicts the claim (403). Same posture as the operator value scope
// (#5445) for reads, applied to the one write route with a delete behind it.
function resolveVerifiedClaimTenantId(req, input = {}) {
  const claimed = typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : ''
  if (!claimed) {
    throw new HttpRouteError(
      403,
      'TENANT_CLAIM_REQUIRED',
      'this route requires a tenant claim in the verified token; a request header cannot supply one',
    )
  }
  const user = getUser(req)
  const carried = typeof (user && user.tenantId) === 'string' ? user.tenantId.trim() : ''
  if (carried && carried !== claimed) {
    throw new HttpRouteError(403, 'TENANT_MISMATCH', 'tenant scope mismatch')
  }
  for (const explicit of collectExplicitTenantIds(req, input)) {
    if (explicit !== claimed) {
      throw new HttpRouteError(403, 'TENANT_MISMATCH', 'tenant scope mismatch')
    }
  }
  return claimed
}

// W4 — THE TENANT-CLAIM HARD DOOR. Staged behind a flag, default OFF.
//
// WHAT IT IS. `resolveVerifiedClaimTenantId` above is the same posture applied to ONE route (the
// customer-pack install, because it deletes). This is that posture made available to the WHOLE
// tenant-facing surface of this file, as a guard rather than as a resolver: it returns nothing and
// changes no tenant derivation — it only refuses a request whose tenant cannot be traced to the
// VERIFIED token payload. Every route keeps the resolver it already had; this either lets the
// request through unchanged or ends it with a 403.
//
// WHY A SEPARATE FUNCTION AND NOT A CALL TO `requireAccess`. It answers a different question.
// `requireAccess` asks "may this principal call this route" and knows nothing about tenancy; this
// asks "is this principal's tenant PROVEN, or merely carried". Writing it as a `requireAccess(req,
// …)` call would also put a non-permission token into the gate-expression scan that
// stock-preparation-permission-matrix's M-08 pins, which is precisely the kind of vocabulary drift
// that check exists to catch.
//
// WHY NOT `resolveOperatorValueScope`. That module's FIRST check is `holdsOperatorValueTier`, so
// routing the legacy `integration:read` / `integration:write` tiers through it would refuse them for
// lacking a stock-prep tier they were never asked to hold — a permission change wearing the costume
// of a tenancy one. And it would not stop there: it requires the host membership seam, so every
// deployment without a `tenantPrincipalDirectory` would start answering 501 on routes that have
// nothing to do with the operator plane. This guard therefore checks ONE thing, the provenance of
// the tenant, and leaves both permission and membership exactly where they are today.
//
// WHY NOT `verifyTenantMembership`. Membership is the SECOND rung and it needs the host seam this
// plugin cannot assume (501 OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE when absent). The login side
// already proves membership before it mints a tenant claim (`AuthService.resolveSessionTenantId`
// checks `user_orgs`), so a VERIFIED claim is a membership statement the host made at sign-in. What
// this guard adds is that the statement must come from the signed payload rather than from a
// request header the caller wrote.
//
// WHAT IT DOES NOT PROMISE. It is not a defence against someone holding the signing secret: a
// hand-minted token can carry any tenant claim it likes and this guard will believe it, exactly as
// every other verified-claim check in this file does. The guarantee is narrower and stateable: on a
// deployment with this flag on, the tenant a route acts under came from the VERIFIED TOKEN PAYLOAD,
// or from a tenant the HOST has vouched the principal belongs to (the operator scope's membership
// check) — and never from the `x-tenant-id` REQUEST HEADER.
//
// THAT SECOND CLAUSE IS NOT A HEDGE, IT IS THE OTHER HALF OF THE SURFACE. The seven routes already
// on `resolveOperatorValueScope` admit a principal that has a tenant of its own and no verified
// claim, PROVIDED the host says the pairing is real. That is deliberate (#5445: on a claimless
// deployment the membership check is what makes the pairing safe), this flag does not change it, and
// stock-preparation-permission-matrix's M-11 pins that it does not — it asserts the armed/disarmed
// DIFFERENCE is exactly the helper-plane capabilities and nothing else. Writing the guarantee as
// "the claim or nothing" would describe a stricter system than the one that ships.
//
// THE VOCABULARY IS BORROWED, DELIBERATELY. These are the operator-scope codes
// (stock-preparation-operator-scope.cjs), not new ones: the front end already has a plain-language
// sentence for OPERATOR_SCOPE_TENANT_REQUIRED, the rehearsal troubleshooting card already teaches
// them, and the pull-gate suite already classifies them as gate refusals. A fourth spelling of the
// same refusal would have needed all three taught again for no gain.
//
// The refusals carry a code and a fixed English sentence and NOTHING else — in particular no tenant
// id, neither the claimed one nor the carried one. A refusal that echoed both would tell an
// unauthorised caller which two tenants it had just been caught between.
//
// @param {object} req
// @param {string} [resolvedTenantId] the tenant the route's own resolver arrived at, when there is
//        one. Passing it turns the guard into an agreement check as well; omitting it (the
//        table-action legacy branch, which resolves its tenant later) checks provenance only.
function assertVerifiedTenantClaim(req, resolvedTenantId) {
  // OFF is the default and OFF must be a no-op — see the flag's own comment. Checked HERE, once, so
  // that the three call sites cannot drift into disagreeing about when the door is shut.
  if (!stockPreparationTenantClaimRequired()) return
  const claimed = typeof req.authenticatedTenantId === 'string' ? req.authenticatedTenantId.trim() : ''
  if (!claimed) {
    throw new HttpRouteError(
      403,
      'OPERATOR_SCOPE_TENANT_REQUIRED',
      'this deployment requires a tenant claim in the verified token; a request header cannot supply one',
    )
  }
  const user = getUser(req)
  const carried = typeof (user && user.tenantId) === 'string' ? user.tenantId.trim() : ''
  if (carried && carried !== claimed) {
    throw new HttpRouteError(
      403,
      'OPERATOR_SCOPE_TENANT_CONTRADICTED',
      'the carried tenant contradicts the verified tenant claim',
    )
  }
  const resolved = typeof resolvedTenantId === 'string' ? resolvedTenantId.trim() : ''
  if (resolved && resolved !== claimed) {
    throw new HttpRouteError(403, 'OPERATOR_SCOPE_TENANT_MISMATCH', 'tenant scope mismatch')
  }
}

function resolveWorkspaceId(req, input = {}) {
  return firstString(input.workspaceId, req.query && req.query.workspaceId, req.params && req.params.workspaceId)
}

function scopedInput(req, input = {}) {
  return {
    ...input,
    tenantId: resolveTenantId(req, input),
    workspaceId: resolveWorkspaceId(req, input),
  }
}

// Adapter resolution is an authority-bearing read: a canonical Connection is resolved for the
// same user that the adapter will execute as. Keeping this beside scopedInput prevents route
// callers from loading a connection under one identity and constructing the adapter under another.
function scopedAdapterInput(req, input = {}, principal = requestPrincipal(req)) {
  return scopedInput(req, {
    ...input,
    principal,
    runAs: 'user',
  })
}

function largeBomJobScope(req, input = {}) {
  const scope = scopedInput(req, input)
  return {
    tenantId: scope.tenantId,
    workspaceId: scope.workspaceId || 'workspace-default',
  }
}

function isIntegrationCoreProjectId(projectId) {
  if (typeof projectId !== 'string') return false
  const suffix = projectId.trim().split(':').pop()
  return suffix === 'integration-core' || suffix === 'plugin-integration-core'
}

function resolveIntegrationStagingProjectId(tenantId, requestedProjectId) {
  if (isIntegrationCoreProjectId(requestedProjectId)) return requestedProjectId.trim()
  return `${tenantId}:integration-core`
}

// T3a (OD-1): the ERP source-run auto-persist gate. Default OFF (staged) — a truthy value only when the
// env var is EXACTLY 'true' (trimmed, case-insensitive), same idiom as the other MULTITABLE_ gates. Off
// keeps the source-run read-only; on wires its intake into T2 persist within the same request.
function stockPreparationErpAutoPersistEnabled() {
  return String(process.env.MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED ?? '').trim().toLowerCase() === 'true'
}

// W4: the tenant-claim hard door (see `assertVerifiedTenantClaim`). Default OFF, same idiom as every
// other MULTITABLE_ gate — truthy ONLY when the env var is exactly 'true' (trimmed, case-insensitive).
//
// IT IS OFF BY DEFAULT BECAUSE TURNING IT ON IS A DEPLOYMENT EVENT, NOT A CODE ONE. On a deployment
// whose tokens carry no tenant claim — which is every deployment that ever relied on `x-tenant-id`,
// including the 222 ops runner before it learned `--tenant-id` — flipping this refuses the entire
// tenant-facing surface at once. The order that makes it safe is written down in
// docs/development/takeover-beiliao-20260821/customer-delivery-guide-20260904.md §5-5: fill `user_orgs`
// so every account has exactly one active row, re-issue tokens (`--tenant-id` for the ops runner),
// have everyone sign in again so their tokens carry the claim, and only then set this. Rolling back
// is NOT deleting the line: pm2 keeps a removed key in the running process. Set the line to `=false`,
// restart with scripts/ops/attendance-onprem-start-pm2.ps1, check the key in `pm2 env`, and only then
// delete the line. Nothing persists. The steps, and the rule that this switch stays on while any 备料
// pilot is enabled, are in customer-delivery-guide-20260904.md §5-5.
//
// ONE EXCEPTION TO "OFF CHANGES NOTHING", NAMED HERE SO NOBODY HAS TO DISCOVER IT. The PR that added
// this flag also moved `stockPreparationConfirmationDecisionsConfirm` from `resolveAuthUserTenantId`
// to `resolveOperatorValueScope` (F3). That change is UNCONDITIONAL — it is a fix, not a staged
// narrowing, and turning this flag off does not restore the old derivation. It is strictly stricter
// on that one route (a contradicting header 403s, a tenantless principal 403s, a deployment with no
// host membership seam 501s) and it is the write half of a read that was converted in #5445, so the
// two halves of one surface finally agree about whose queue is being confirmed. Everything the flag
// itself gates is a no-op when this returns false.
function stockPreparationTenantClaimRequired() {
  return String(process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED ?? '').trim().toLowerCase() === 'true'
}

// T3a OD-2: with auto-persist ON the ERP source-run has a write side-effect, so an explicit request
// tenant/projectId (a steering vector) is rejected FAIL-CLOSED before any I/O — same discipline as
// assertNoRequestBaseId. workspaceId is a SAME-TENANT scope selector (it never changes the auth-derived
// tenant or the write target) and is deliberately NOT rejected.
function assertStockPreparationErpAutoPersistNoSteering(req) {
  const steers = (src) =>
    src && (`${src.tenantId ?? ''}`.trim() !== '' || `${src.projectId ?? ''}`.trim() !== '')
  if (steers(requestBody(req)) || steers(requestQuery(req)) || steers(requestParams(req))) {
    throw new HttpRouteError(
      400,
      'STOCK_PREPARATION_ERP_AUTOPERSIST_STEERING_NOT_ALLOWED',
      'an explicit tenantId/projectId is not allowed on the auto-persisting ERP source-run; the tenant and cache target are derived from the authenticated principal',
    )
  }
}

// T3b (OD-1): the PLM source-run auto-persist gate — a SEPARATE flag from the T3a ERP one (the lock
// forbids folding T3b into the T3a flag or reusing the ERP cache's autoPersist gate). Same strict
// idiom: only the literal 'true' (trimmed, case-insensitive) turns it on; default OFF keeps the PLM
// source-run read-only byte-for-byte.
function stockPreparationPlmAutoPersistEnabled() {
  return String(process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED ?? '').trim().toLowerCase() === 'true'
}

// Direct readonly table-action -> internal MVP persistence is a separately staged capability. It is
// deliberately NOT implied by either source-run auto-persist flag: only the exact literal `true`
// enables this manually-invoked admin write route, and a missing/malformed value stays fail-closed.
// ONE HTTP REQUEST = ONE B2a SOURCE-READ RUN.
//
// `sourceReadOperationLimit` is 1, and the guard distinguishes "another page of the read I already
// authorized" from "a second read" by Run identity. Every page of one request's read happens inside
// that request, so a fresh id per request is exactly the boundary the limit is written against — and
// it is generated SERVER-SIDE so a caller cannot present someone else's run id and ride their claim.
//
// The large-BOM expansion path deliberately does NOT use this: its Run is the stored job, so it
// passes the job id and a re-run of the same job continues on the claim it already holds.
// The sealed-snapshot runtime binding's frozen `objectKey`. Restated as a literal rather than
// imported out of the pinned sealed-export store, so a silent change there surfaces here as a B2a
// refusal (an object outside the registered scope) instead of as agreeing drift on both sides.
const SEALED_SNAPSHOT_OBJECT_KEY = 'stock-preparation-bom'

function b2aRunId(label) {
  return `${label}:${crypto.randomUUID()}`
}

function stockPreparationTableActionMvpPersistEnabled() {
  return String(process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED ?? '').trim().toLowerCase() === 'true'
}

// Entity-level delivery containment. This negative gate is intentionally
// independent from the dry-run route: an internal evaluation environment can
// keep previews usable while refusing every C6 Apply before request parsing,
// token consumption, pipeline loading, or adapter/network activity.
function c6WriteApplyDisabled() {
  return String(process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED ?? '').trim().toLowerCase() === 'true'
}

// T3b OD-2 (layered semantics — deliberately NOT a copy of the ERP guard): with auto-persist ON the
// PLM source-run gains a write side-effect, so an explicit tenantId on ANY carrier is a steering
// vector and is rejected fail-closed BEFORE body normalization and any I/O. projectId differs from
// T3a: the BODY projectId is the REQUIRED business project key carried on the written rows (it never
// derives the tenant or the physical target), so only a query/params projectId — a second, ambiguous
// carrier — is rejected. workspaceId stays a same-tenant approved-config selector and is not rejected.
function assertStockPreparationPlmAutoPersistNoSteering(req) {
  const explicit = (src, key) => Boolean(src) && `${src[key] ?? ''}`.trim() !== ''
  const body = requestBody(req)
  const query = requestQuery(req)
  const params = requestParams(req)
  if (
    explicit(body, 'tenantId') || explicit(query, 'tenantId') || explicit(params, 'tenantId') ||
    explicit(query, 'projectId') || explicit(params, 'projectId')
  ) {
    throw new HttpRouteError(
      400,
      'STOCK_PREPARATION_PLM_AUTOPERSIST_STEERING_NOT_ALLOWED',
      'an explicit tenantId (any carrier) or a query/params projectId is not allowed on the auto-persisting PLM source-run; the tenant and staging target derive from the authenticated principal and the business projectId rides only in the body',
    )
  }
}

// The table-action MVP route derives every physical scope from the authenticated principal and the
// deployed action config. Reject all request carriers that could otherwise influence tenant,
// workspace, or project selection before action lookup, source-system lookup, adapter creation, or
// source I/O. The route parameter `actionId` and body `parameters.projectNo` are its only selectors.
// The optional body `sourceScopeDigest` (#6475, see `readMvpPersistSourceScopeDigest`) is NOT one: it
// is compared against what the route resolved on its own and can only make the route refuse. Nor is
// `sourceContentDigest` (#6475 round 2, see `readMvpPersistSourceContentDigest`), for the same reason.
function assertStockPreparationTableActionMvpPersistNoSteering(req) {
  const steeringKeys = [
    'tenantId', 'workspaceId', 'projectId', 'targetProjectId', 'baseId', 'sheetId', 'objectId',
    'syncRunId', 'snapshotBatchId', 'snapshotVersion',
  ]
  const steers = (src) => Boolean(src) && steeringKeys
    .some((key) => `${src[key] ?? ''}`.trim() !== '')
  const query = requestQuery(req)
  const params = requestParams(req)
  const unsupportedParam = Object.keys(params).some((key) => key !== 'actionId')
  if (steers(requestBody(req)) || Object.keys(query).length !== 0 || unsupportedParam || steers(params)) {
    throw new HttpRouteError(
      400,
      'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED',
      'tenantId, workspaceId, and projectId are derived from the authenticated principal and deployed action config',
    )
  }
}

// #6475 fix round 1 — WHICH SOURCE A WRITE READ, AS A VALUES-FREE TOKEN.
//
// The project-sync panel's dry-run (①) and apply (③) resolve the action's source through `scopedInput`
// — WITH the page's workspace hint — while mvp-persist (④) resolves it with none (its steering guard
// refuses every query carrier). The binding store answers a hint and a missing hint differently on
// purpose (`stock-preparation-source-binding-store.cjs` `get()`: exact row, then the tenant's null row,
// then — hint-less only — a single sibling, else the deploy-time default), so ③ and ④ can resolve two
// different sources, and ④ used to archive the OTHER one as this sync's batch.
//
// The apply answers this digest of the source it read; the panel hands it back to ④, which recomputes
// it for the source IT resolved and refuses on any difference. The digest selects nothing: ④'s tenant,
// workspace and source are derived exactly as before, so a request can use it only to make ④ refuse —
// never to make it read or write anything it would not have. One-way and truncated over three handles
// (tenant id, frozen action id, external-system row id): no host, no credential, no business value.
// The tenant is IN it on purpose: the apply credits its write to `resolveTenantId` and mvp-persist to
// `resolveAuthUserTenantId`, so a write credited to one tenant cannot vouch for an archive into another.
const STOCK_PREPARATION_SOURCE_SCOPE_DIGEST_PATTERN = /^[0-9a-f]{32}$/
const STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT_CODE = 'STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT'

// Batch-refresh step 4 PR-3a: the digest function itself now lives in lib/stock-preparation-refresh-lanes.cjs
// (moved verbatim, same name; imported at the top of this module) — the continuation's source identity and
// PR-4's confirm use the very same helper.

// Absent → null (a caller that cannot say which source its write read — see the route for what that
// caller gets instead). Present → exactly the shape the apply answers, or a 400 before any I/O.
function readMvpPersistSourceScopeDigest(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'sourceScopeDigest')) return null
  const value = body.sourceScopeDigest
  if (typeof value !== 'string' || !STOCK_PREPARATION_SOURCE_SCOPE_DIGEST_PATTERN.test(value)) {
    throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', 'sourceScopeDigest must be the digest the apply answered', { field: 'sourceScopeDigest' })
  }
  return value
}

// #6475 fix round 2 — WHAT THE WRITE READ, AS CONTENT. The apply answers `sourceContentDigest`
// (table-actions `stockPreparationSourceContentDigest`); the panel hands it back to ④ beside the scope
// digest. Present, mvp-persist archives only if the source still says what ③ read AND the sheet holds
// all of it (`prepareStockPreparationMvpSnapshot`). Like the scope digest it selects nothing — absent
// is the direct-call route it always was, present can only add a refusal. Same 400-before-any-I/O rule.
function readMvpPersistSourceContentDigest(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'sourceContentDigest')) return null
  const value = body.sourceContentDigest
  if (typeof value !== 'string' || !STOCK_PREPARATION_SOURCE_CONTENT_DIGEST_PATTERN.test(value)) {
    throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', 'sourceContentDigest must be the digest the apply answered', { field: 'sourceContentDigest' })
  }
  return value
}

// #6475 fix round 2 — A SHEET EDIT DOES NOT MAKE A KEPT BATCH UNKEEPABLE.
//
// mvp-persist mints `syncRunId` (and, under the default rule, the batch id itself) from a revision of
// its dry run, and the dry-run `revision` hashes the target sheet as it stands plus the plan computed
// against it. The review executed two consequences:
//   * one human edit (备注 and the other columns people own) moved both ids. The mint now hashes the
//     sheet WITHOUT those columns (`archiveRevision`, stock-preparation-table-actions.cjs), and since #6925
//     also without the machine write-back column(s) (MACHINE_WRITEBACK_FIELD_IDS). For a sheet nobody has
//     typed into and nothing has written back to, that is byte-identical to the old revision, so this
//     re-keys nothing kept; a sheet that already holds a written-back date re-keys once, at the install
//     that brings #6925.
//   * under the creation-hour rule the batch id (the newest material's creation hour) never moves with
//     the sheet, so ANY sheet-side difference that still reaches the mint — a sync that rewrote cells
//     (a partial write completed later, a hand edit of a PLM cell put back), or a batch kept before
//     this change from a sheet with human values — lands on the kept batch under a different run id.
//     The persist refused that 409 PERSIST_IDEMPOTENCY_CONFLICT snapshot_batch/content_mismatch on
//     every later archive, permanently, for lines it had already kept.
//
// So AFTER the persist refuses exactly that way, this asks it once more — under its own lock, with its
// complete exact-replay check (batch row, run row, every line, the project row, the live pointer) —
// whether this sync's content IS the kept batch under this batch id, replayed under the run id that
// batch was kept with. Only when that batch is the project's NEWEST: replaying an older one would pass
// against a pointer that has moved on, so content that went back to an older hour while a newer batch
// is kept stays refused. Equal: nothing is written, and the archive answers what it answers for any
// batch already kept (200, persisted:false). Anything else — the identity read failed, the newest batch
// is another one, the replay is not exact — and the ORIGINAL refusal stands, unchanged. The replay names
// a batch id the persist has just found (batch rows are never deleted), so it takes the persist's
// replay branch and cannot create. Under the default rule the batch id and run id share one digest, so
// the kept run id is the one just refused and the replay can only refuse again: inert there.
const MVP_PERSIST_REPLAY_FAMILY_CODES = new Set([
  'PERSIST_IDEMPOTENCY_CONFLICT',
  'PERSIST_EXISTING_BATCH_INCOMPLETE',
  'PERSIST_EXISTING_BATCH_READ_UNPROVABLE',
  'PERSIST_PROJECT_POINTER_STALE',
  'PERSIST_VERSION_NOT_MONOTONIC',
])

function isKeptBatchRunConflict(error) {
  return Boolean(error)
    && error.code === 'PERSIST_IDEMPOTENCY_CONFLICT'
    && isPlainObject(error.details)
    && error.details.target === 'snapshot_batch'
    && error.details.reason === 'content_mismatch'
}

async function replayKeptBatchUnderItsOwnRun(persistInput, refusal) {
  let newest = null
  try {
    newest = await readNewestSnapshotBatchIdentity({
      recordsApi: persistInput.recordsApi,
      provisioning: persistInput.provisioning,
      targetProjectId: persistInput.targetProjectId,
      businessProjectId: persistInput.projectId,
      permission: persistInput.permission,
    })
  } catch (_error) {
    throw refusal
  }
  if (!newest || newest.snapshotBatchId !== persistInput.snapshotBatchId) throw refusal
  try {
    return await persistStockPreparationSyncRun({ ...persistInput, syncRunId: newest.syncRunId })
  } catch (error) {
    if (error && MVP_PERSIST_REPLAY_FAMILY_CODES.has(error.code)) throw refusal
    throw error
  }
}

function mvpPersistSourceBindingSplit(reason) {
  return new HttpRouteError(
    409,
    STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT_CODE,
    'the archive cannot prove it reads the source this sync wrote from; nothing was read or stored',
    { reason },
  )
}

function requestBody(req) {
  return req.body && typeof req.body === 'object' ? req.body : {}
}

function requestQuery(req) {
  return req.query && typeof req.query === 'object' ? req.query : {}
}

function requestParams(req) {
  return req.params && typeof req.params === 'object' ? req.params : {}
}

// R-69 1b-i: the request fields the governed chain reads — and the only ones. Pinned by
// __tests__/governed-entry-abort-checkpoints.test.cjs against every `req.<field>` read in this file.
const GOVERNED_PRINCIPAL_CONTEXT_FIELDS = Object.freeze(['user', 'authUser', 'authenticatedTenantId', 'query', 'params', 'body'])

/**
 * R-69 1b-i: the principal context a governed entry runs as, built from an HTTP request. A plain object
 * holding the SAME values (same references) the handlers read off `req`, so every helper that used to
 * read the request reads the identical thing. No Express object, response, header or socket rides along.
 */
function governedPrincipalContextFromRequest(req) {
  const principalContext = {}
  for (const field of GOVERNED_PRINCIPAL_CONTEXT_FIELDS) principalContext[field] = req[field]
  // Module-private, never on the context itself: only the R67 ④ background lane asks which request a
  // context came from (its enqueue mark is keyed by the request).
  governedPrincipalContextRequests.set(principalContext, req)
  return principalContext
}

const governedPrincipalContextRequests = new WeakMap()

function requestOfGovernedPrincipalContext(principalContext) {
  return principalContext && typeof principalContext === 'object' ? governedPrincipalContextRequests.get(principalContext) : undefined
}

const MAX_LIST_LIMIT = 500
const MAX_LIST_OFFSET = 10000
const MAX_SAMPLE_LIMIT = 10000

// 对接总览 page sizes. SERVER-HELD, not request-tunable: the overview is a fixed first screen, so
// accepting a caller-supplied limit would only add a steering vector for no product gain. The
// system cap is deliberately smaller than the consumer cap — a tenant with 200 registered external
// systems has a governance problem this screen cannot fix, whereas one system can legitimately be
// referenced by many pipelines and approved read configs.
const HUB_OVERVIEW_SYSTEM_LIMIT = 200
const HUB_OVERVIEW_CONSUMER_LIMIT = MAX_LIST_LIMIT

// 工作台里选源 candidate page size. SERVER-HELD for the same reason and reusing the same number as
// the overview's system cap: both screens enumerate this tenant's registered external systems, and
// two different caps would mean a source visible on one screen and absent from the other.
const SOURCE_BINDING_CANDIDATE_LIMIT = HUB_OVERVIEW_SYSTEM_LIMIT

// The source-binding POST body may name a SOURCE and nothing else. Not "these are validated and the
// rest ignored" — an unlisted key is a 400. `kind`, `readPlan`, `target`, `actionId` and `tenantId`
// are all deliberately absent: the workbench moves WHERE the action reads, never what or how, and
// never whose.
const VALID_SOURCE_BINDING_BODY_KEYS = new Set(['externalSystemId'])

// `store.get()`'s public wire shape: the 7 columns `stock-preparation-source-binding-store.cjs`'s
// `rowToPublicBinding` produces. The store may additionally return `matchedWorkspaceId` /
// `scopeFallback` on a non-null result (its null-workspace scope-fallback), which is resolution
// metadata for callers that never pass a workspace hint at all — not something this picker screen
// was built to show. `publicPersistedBinding` is the one seam that decides what crosses the wire.
function publicPersistedBinding(binding) {
  if (!binding) return null
  const { tenantId, workspaceId, actionId, externalSystemId, updatedBy, createdAt, updatedAt } = binding
  return { tenantId, workspaceId, actionId, externalSystemId, updatedBy, createdAt, updatedAt }
}

function asPositiveInt(value) {
  if (value === undefined || value === null || value === '') return undefined
  const numeric = Number(value)
  return Number.isInteger(numeric) && numeric > 0 ? numeric : undefined
}

// 'replay' is internal-only: set by replayDeadLetter, not accepted over the API.
const VALID_USER_RUN_MODES = new Set(['manual', 'incremental', 'full'])

function asListLimit(value) {
  const n = asPositiveInt(value)
  if (n === undefined) return undefined
  return Math.min(n, MAX_LIST_LIMIT)
}

function asListOffset(value) {
  const n = asPositiveInt(value)
  if (n === undefined) return undefined
  return Math.min(n, MAX_LIST_OFFSET)
}

// f-prov200: the per-run provenance page cursor — a decimal eventIndex string, exactly the shape
// the route hands out as `nextCursor`. Same rule the registry re-checks
// (pipelines.cjs normalizeProvenanceRunCursor); kept here so a bad cursor is a typed 400 that
// never reaches the existence probe or the db.
function isProvenanceRunCursor(value) {
  return typeof value === 'string'
    && /^[0-9]{1,15}$/.test(value)
    && Number.isSafeInteger(Number(value))
}

function asSampleLimit(value) {
  const n = asPositiveInt(value)
  if (n === undefined) return undefined
  return Math.min(n, MAX_SAMPLE_LIMIT)
}

function publicRunInput(body = {}) {
  if (body.cursor !== undefined && body.cursor !== null && body.cursor !== '') {
    if (typeof body.cursor !== 'string') {
      throw new HttpRouteError(400, 'INVALID_CURSOR', 'cursor must be a string', {
        received: Array.isArray(body.cursor) ? 'array' : typeof body.cursor,
      })
    }
  }
  if (body.mode !== undefined && body.mode !== null && body.mode !== '') {
    if (!VALID_USER_RUN_MODES.has(body.mode)) {
      throw new HttpRouteError(
        400,
        'INVALID_RUN_MODE',
        `mode must be one of: ${Array.from(VALID_USER_RUN_MODES).join(', ')}`,
        { received: body.mode }
      )
    }
  }
  const input = {
    tenantId: body.tenantId,
    workspaceId: body.workspaceId,
    mode: body.mode,
    cursor: body.cursor,
    sampleLimit: asSampleLimit(body.sampleLimit),
  }
  for (const key of Object.keys(input)) {
    if (input[key] === undefined || input[key] === null || input[key] === '') delete input[key]
  }
  return input
}

// `includeMissingComponents` (W3a) is an OPT-IN for the one value-bearing key the dry-run response
// can carry. It is registered here because `normalizeTableActionBody` refuses any key not on this
// list — but registering it is only half of it: the handler ALSO runs `resolveOperatorValueScope`
// before honouring it, so the flag buys nothing without operate ∧ a proven tenant. Deliberately NOT
// added to the reconcile list below: the ledger lane must stay values-free.
const VALID_TABLE_ACTION_DRY_RUN_BODY_KEYS = new Set(['parameters', 'conflictPolicyReview', 'includeMissingComponents'])
// Confirmation-decision reconcile accepts EXACTLY the dry-run inputs MINUS the value-bearing opt-in:
// the plan/revision the ledger binds to are recomputed server-side and can never be request-supplied.
const VALID_TABLE_ACTION_CONFIRMATION_DECISION_RECONCILE_BODY_KEYS = new Set(['parameters', 'conflictPolicyReview'])
// `sourceScopeDigest` (#6475) and `sourceContentDigest` (#6475 round 2): refusal-only cross-checks,
// never selectors — see readMvpPersistSourceScopeDigest / readMvpPersistSourceContentDigest.
const VALID_TABLE_ACTION_MVP_PERSIST_BODY_KEYS = new Set(['parameters', 'sourceScopeDigest', 'sourceContentDigest'])
const VALID_TABLE_ACTION_APPLY_BODY_KEYS = new Set(['parameters', 'confirm'])
const VALID_TABLE_ACTION_LARGE_BOM_START_BODY_KEYS = new Set(['parameters'])
const VALID_TABLE_ACTION_LARGE_BOM_PLAN_BODY_KEYS = new Set(['conflictPolicyReview'])
const VALID_TABLE_ACTION_LARGE_BOM_APPLY_START_BODY_KEYS = new Set(['confirm'])
const VALID_EMPTY_REQUEST_KEYS = new Set()
// S5b (R-39): the members routes' closed body allowlists (stock-preparation-members.cjs owns the lists).
const VALID_STOCK_PREP_MEMBERS_CUSTOM_ROLE_CREATE_KEYS = new Set(STOCK_PREP_MEMBERS_CUSTOM_ROLE_CREATE_KEYS)
const VALID_STOCK_PREP_MEMBERS_CUSTOM_ROLE_UPDATE_KEYS = new Set(STOCK_PREP_MEMBERS_CUSTOM_ROLE_UPDATE_KEYS)
const VALID_STOCK_PREP_MEMBERS_PROJECT_TARGETS_KEYS = new Set(STOCK_PREP_MEMBERS_PROJECT_TARGETS_KEYS)
const VALID_C6_WRITE_DRY_RUN_BODY_KEYS = new Set(['tenantId', 'workspaceId', 'maxRows'])
const VALID_C6_WRITE_APPLY_BODY_KEYS = new Set(['tenantId', 'workspaceId', 'confirm'])
// S3-2: instantiate binds to caller-supplied systems by id only. The write profile / credentials
// are NEVER request-sourced; only these scope + binding keys are accepted (closed allowlist).
const VALID_TEMPLATE_INSTANTIATE_BODY_KEYS = new Set(['tenantId', 'workspaceId', 'targetSystemId', 'sourceSystemId', 'pipelineName'])
const VALID_C6_WRITE_APPLY_CONFIRM_KEYS = new Set(['dryRunToken'])
const VALID_STOCK_PREPARATION_TARGET_REQUEST_KEYS = new Set(['tenantId', 'workspaceId', 'projectId', 'baseId'])
// Confirmation-decision LEDGER request surfaces. Ensure takes NO body keys at all (the staging
// project is auth-derived; a projectId/baseId here would be a steering vector on a write route).
// The confirm body carries the full converged key vocabulary; resolvedValue/resolvedAuxValue are
// validated and stored by the module since the O1' ledger-semantics slice (Q2-A value unlock).
const VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_READINESS_QUERY_KEYS = new Set(['tenantId', 'workspaceId'])
// The preflight answers "is THIS deployment ready", so its only request surface is the scope the
// neighbouring readiness route already accepts. Deliberately no `projectId` and no `objectId`: the
// declared target comes from the PACK, and letting a request name one would recreate incident 2 at
// the API instead of in a chat window.
const VALID_STOCK_PREPARATION_PREFLIGHT_QUERY_KEYS = new Set(['tenantId', 'workspaceId'])
// S1 一个项目一张备料表: the GET target / list reads take the same two shape-compat keys the board
// takes (neither steers anything; see the audit-trail note at the top of createHandlers). The POST
// create body is the EMPTY closed allowlist (`VALID_EMPTY_REQUEST_KEYS`): no base, no name, no field.
const VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS = new Set(['tenantId', 'workspaceId'])
// The two S1 audit actions (migration 088), named once so the vocabulary probe and the append
// cannot drift.
const STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION = 'project_target_create'
const STOCK_PREPARATION_PROJECT_TARGET_GRANT_AUDIT_ACTION = 'project_target_grant'
// S4 (ADR §6, register R-38): the archive / restore body is ONE key — the typed confirmation — and
// the two lifecycle actions migration 088 already declared for this slice (no new vocabulary).
const VALID_STOCK_PREPARATION_PROJECT_TARGET_LIFECYCLE_BODY_KEYS = new Set(['confirmProjectNo'])
// G1 field defect (R67): the options-sync REPAIR leg's body is ONE key — the project number. No option
// set, no tenant, no projectId, no objectId: the sheet comes from the registry row, the sets from the
// server. Its audit row reuses 088's `project_target_create` (it is the part of creating the sheet that
// makes it usable — the S2 pack-install precedent) with this closed mode; no new vocabulary migration.
// R-71 ⑦.4 PR-3: two optional booleans beside `projectNo`. `dryRun: true` changes nothing and reports;
// `addMissingColumns: true` is the owner-gated field-creating write. Neither present = the pre-PR-3 repair
// (options + PLM lock) plus a read-only report of the missing template columns.
const VALID_STOCK_PREPARATION_PROJECT_SHEET_OPTION_REPAIR_KEYS = new Set(['projectNo', 'dryRun', 'addMissingColumns'])
const STOCK_PREPARATION_PROJECT_SHEET_OPTION_REPAIR_AUDIT_MODE = 'contract_options_synced'
const STOCK_PREPARATION_PROJECT_TARGET_ARCHIVE_AUDIT_ACTION = 'project_target_archive'
const STOCK_PREPARATION_PROJECT_TARGET_RESTORE_AUDIT_ACTION = 'project_target_restore'
// PR B (migration 101): the pilot enablement of one project sheet — written once per project.
const STOCK_PREPARATION_PROJECT_PILOT_ENABLE_AUDIT_ACTION = 'project_pilot_enable'
const STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH_CODE = 'STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH'
// S3 (register R-37): the two remaining 088 actions. `project_fields_update` records WHICH of the three
// O2(a) columns changed (a count map keyed by column name) and never a value; `project_overview_refresh`
// records counts only.
const STOCK_PREPARATION_PROJECT_FIELDS_UPDATE_AUDIT_ACTION = 'project_fields_update'
const STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_AUDIT_ACTION = 'project_overview_refresh'
// 人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4; register R-68): the per-sheet switch. Its body is the
// closed allowlist `{ confirmProjectNo, policy }`, and its audit row REUSES 088's `project_fields_update` — the switch
// is a project-level setting of the sheet, and a new action would need a new CHECK-constraint migration (the ADR's
// 「不需要迁移」) — with one of these two closed modes, one per value the switch is SET to.
const VALID_STOCK_PREPARATION_MANUAL_ROWS_SWITCH_BODY_KEYS = new Set(['confirmProjectNo', 'policy', 'setting'])
const STOCK_PREPARATION_MANUAL_ROWS_AUDIT_MODES = Object.freeze({
  allowed: 'manual_rows_allowed',
  disabled: 'manual_rows_disabled',
})

/** The `project_overview_refresh` audit detail of one run's summary: counts and booleans only (`refreshed` and `incomplete`). */
function projectOverviewRefreshAuditDetail(summary) {
  return {
    projectCount: summary.projectCount,
    countedCount: summary.countedCount,
    unreadableCount: summary.unreadableCount,
    boundedCount: summary.boundedCount,
    rowsCreated: summary.rowsCreated,
    rowsUpdated: summary.rowsUpdated,
    rowsUnchanged: summary.rowsUnchanged,
    rowsRemovedDuplicate: summary.rowsRemovedDuplicate,
    rowsRemovedOrphan: summary.rowsRemovedOrphan,
    truncated: summary.truncated,
    ledgerReady: summary.ledgerReady,
  }
}

/**
 * S3 fix round 1 (E2): the S3 handlers answer only TYPED refusals. Anything else that escapes them — a
 * driver error whose message quotes a submitted value (`invalid input syntax for type date: "…"`), a host
 * error quoting an id — is replaced by ONE fixed code and message with no details, so a submitted
 * project-field text or a database message never reaches the response. A database without the overview's
 * `system_kind` column (42703) is its own typed, values-free 503. A typed error (an integer `status` and an
 * error-code-shaped `code`) passes through as the handler built it.
 */
const STOCK_PREPARATION_S3_VALUES_FREE_HANDLERS = new Set([
  'stockPreparationProjectFieldsGet',
  'stockPreparationProjectFieldsUpdate',
  'stockPreparationProjectOverviewRefresh',
  'stockPreparationProjectOverviewEnsure',
])
const STOCK_PREPARATION_S3_TYPED_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,79}$/

function toValuesFreeS3RouteError(error) {
  if (error instanceof HttpRouteError) return error
  const status = error && Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : null
  const code = error && typeof error.code === 'string' ? error.code : null
  if (status !== null && code !== null && STOCK_PREPARATION_S3_TYPED_CODE_PATTERN.test(code)) return error
  if (code === '42703') {
    return new HttpRouteError(503, 'STOCK_PREPARATION_PROJECT_OVERVIEW_HOST_UNSUPPORTED', 'this database cannot serve the project overview yet; nothing was written', { reason: 'column_missing' })
  }
  return new HttpRouteError(500, 'STOCK_PREPARATION_PROJECT_ROUTE_FAILED', 'the request could not be completed; nothing in this response describes the submitted values', {})
}

/**
 * VALUES-FREE 500s FOR EVERY STOCK-PREP AND TABLE-ACTION ROUTE (integration-layer audit 2026-10-10).
 *
 * THE GAP. Outside the four S3 handlers above, a stock-prep / table-action handler that let an UNTYPED error
 * escape (a driver error, a host error, a TypeError) answered through the plain `sendError`, which puts the
 * error's `message` verbatim into the body — and a driver or host message can quote a host, a submitted value
 * or an id. Same rule as the admin trees (#6287, #6172) and S3 E2: a 5xx body never echoes caught error text.
 *
 * THE RULE (`stockPreparationRouteErrorIsTyped`). What a handler answers TODAY for a typed refusal is kept
 * byte-for-byte — status, code, message and details all come from the same `sendError` as before:
 *   - an `HttpRouteError` (the route layer's own typed refusals);
 *   - an error with an integer `status` in 400–599 other than 500 (the domain error classes all carry one);
 *   - an error with integer `status` 500 AND an error-code-shaped `code` (a deliberate typed 500, e.g. a B2a
 *     config fault) — the S3 typed rule;
 *   - an error with NO integer `status` that `inferHttpStatus` already maps to something other than 500 (the
 *     class-name / data-source mappings: NotFound → 404, Conflict → 409, Validation → 400, … → 422).
 * Anything else — i.e. everything that today answers an untyped 500 — becomes ONE fixed code and message with
 * empty details. A 42703 (missing column) has no special status here: outside the overview it names no
 * deployment state an operator can act on, so it is the same fixed 500 (the S3 handlers keep their 503).
 */
const STOCK_PREPARATION_ROUTE_FAILED_CODE = 'STOCK_PREPARATION_ROUTE_FAILED'
const STOCK_PREPARATION_ROUTE_FAILED_MESSAGE = 'the request could not be completed; this response does not describe the failure'

// The archive log admits exact response codes from this list. Adapter codes can carry arbitrary text.
const MVP_PERSIST_DISABLED_CODE = 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_DISABLED'
const MVP_PERSIST_LOGGABLE_CODES = new Set([
  ...ROUTE_FAILURE_LOGGABLE_CODES,
  ...B2A_ERROR_CODES,
  STOCK_PREPARATION_ROUTE_FAILED_CODE,
  MVP_PERSIST_DISABLED_CODE,
  STOCK_PREPARATION_MVP_SOURCE_BINDING_SPLIT_CODE,
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'TENANT_REQUIRED',
  'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED',
  'STOCK_PREPARATION_BATCH_IDENTITY_MODE_INVALID',
  'STOCK_PREPARATION_MVP_SOURCE_PROJECT_NOT_FOUND',
  'STOCK_PREPARATION_MVP_SOURCE_EXPANSION_BOUNDED',
  'STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY',
  'STOCK_PREPARATION_MVP_SYNC_PARITY_MISMATCH',
  'STOCK_PREPARATION_MVP_PROVISIONING_API_UNAVAILABLE',
  'STOCK_PREPARATION_PROJECT_ARCHIVED',
  'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE',
  'STOCK_PREPARATION_PROJECT_TARGET_PROVISIONING_UNAVAILABLE',
  'TABLE_ACTION_CONFIG_INVALID',
  'TABLE_ACTION_PARAMETERS_INVALID',
  'TABLE_ACTION_REQUEST_INVALID',
  'TABLE_ACTION_NOT_FOUND',
  'TABLE_ACTION_NOT_CONFIGURED',
  'TABLE_ACTION_SOURCE_BINDING_SCOPE_REQUIRED',
  'TABLE_ACTION_SOURCE_INVALID',
  'TABLE_ACTION_SOURCE_NOT_ACTIVE',
  'TABLE_ACTION_RECORDS_API_UNAVAILABLE',
  'TABLE_ACTION_RECORDS_API_INVALID',
  'TABLE_ACTION_EXISTING_ROWS_TOO_LARGE',
  'TABLE_ACTION_FIELD_IDS_UNRESOLVED',
  'TABLE_ACTION_PROVISIONING_UNAVAILABLE',
  'TABLE_ACTION_TARGET_OWNER_UNKNOWN',
  'TABLE_ACTION_TARGET_TENANT_MISMATCH',
  'TABLE_ACTION_TARGET_UNBOUND',
  'TARGET_SCHEMA_INCOMPLETE',
  'TARGET_SCHEMA_UNAVAILABLE',
  'PERSIST_CONFIG_INVALID',
  'PERSIST_EXISTING_BATCH_INCOMPLETE',
  'PERSIST_EXISTING_BATCH_READ_UNPROVABLE',
  'PERSIST_IDEMPOTENCY_CONFLICT',
  'PERSIST_PERMISSION_DENIED',
  'PERSIST_PLAN_LINE_KEY_AMBIGUOUS',
  'PERSIST_PLAN_TOO_LARGE',
  'PERSIST_PROJECT_POINTER_STALE',
  'PERSIST_PROVISIONING_API_UNAVAILABLE',
  'PERSIST_RECORDS_API_INVALID',
  'PERSIST_TARGET_NOT_PROVISIONED',
  'PERSIST_TARGET_OBJECT_ID_INVALID',
  'PERSIST_UNIT_OF_WORK_UNAVAILABLE',
  'PERSIST_VERSION_NOT_MONOTONIC',
])

function logMvpPersistOutcome(logger, status, code = null) {
  // Keep the skip cases aligned with classifyArchiveFailure in the workbench.
  let outcome = 'ok'
  if (status >= 400) {
    const skipped = status === 401 || status === 403
      || code === MVP_PERSIST_DISABLED_CODE || code === 'PERSIST_TARGET_NOT_PROVISIONED'
    outcome = skipped ? 'skip' : 'fail'
  }
  const level = outcome === 'fail' ? 'warn' : 'info'
  const message = '[plugin-integration-core] archive completed: POST /api/integration/table-actions/:actionId/mvp-persist'
  writeStockPrepDiagnostic(logger, level, message, () => ({
    outcome,
    status,
    code: code === null || MVP_PERSIST_LOGGABLE_CODES.has(code) ? code : ROUTE_FAILURE_UNLISTED_CODE,
  }))
}

function writeStockPrepDiagnostic(logger, level, message, projectFields) {
  try {
    if (logger === console) console[level](message, projectFields())
    else logger?.logWithoutRequestContext?.(level, message, projectFields())
  } catch {
    // Diagnostics never change the operation's response.
  }
}

// Project only the integers, booleans and known reasons. The full evidence, result and request
// can contain identifiers, cell values or tokens. Missing measurements are never reported as zero.
function logPullCounts(logger, operation, result) {
  writeStockPrepDiagnostic(logger, 'info', '[plugin-integration-core] stock-preparation pull counts', () => pullCountFields(operation, result))
}

const PULL_OBSERVATION_STATUSES = new Set(['ready', 'manual_confirm_required', 'not_found', 'large_bom_bounded',
  'suspended', 'recovery_pending', 'review_pending', 'failed', 'succeeded'])

function pullCountFields(operation, result) {
  const applying = operation === 'apply'
  const evidence = applying ? result.evidence?.dryRun : result.evidence
  const plan = evidence?.plan
  const expansion = evidence?.expansion
  const fields = { operation }
  if (PULL_OBSERVATION_STATUSES.has(result.status)) fields.status = result.status
  if (['expanded', 'failed', 'not_found'].includes(expansion?.status)) fields.expansionStatus = expansion.status
  const counters = { rowsExpanded: expansion?.rowsExpanded }
  // A missing source project returns emptyPlan() before the target sheet is read. Its zeroes are
  // placeholders, even when the top-level recovery status takes precedence over not_found.
  if (result.status !== 'not_found' && (expansion?.status === 'expanded' || expansion?.status === 'failed')) {
    const counts = applying ? plan?.counts : result.counts
    Object.assign(counters, {
      existingRows: plan?.existingRows, plannedAdd: counts?.add, plannedUpdate: counts?.update,
      plannedSkip: counts?.skip, plannedInactive: counts?.inactive, plannedManualConfirm: counts?.manual_confirm,
    })
  }
  const batch = result.pullBatch
  if (applying) {
    const written = result.apply?.counts
    Object.assign(counters, {
      created: written?.created, updated: written?.updated, skipped: written?.skipped,
      inactive: written?.inactive, held: written?.held, failed: written?.failed,
      batchNo: batch?.batchNo, stampedRowCount: batch?.createdRowCount,
    })
    if (typeof batch?.stamped === 'boolean') fields.stamped = batch.stamped
  } else if (typeof batch?.wouldStamp === 'boolean') {
    fields.wouldStamp = batch.wouldStamp
  }
  for (const [key, value] of Object.entries(counters)) {
    if (Number.isSafeInteger(value) && value >= 0) fields[key] = value
  }
  const reasons = applying ? PULL_BATCH_RESPONSE_REASONS : pullBatchLanes.PULL_BATCH_PREVIEW_REASONS
  if (reasons.includes(batch?.reason)) fields.batchReason = batch.reason
  return fields
}

/**
 * Every stock-prep (`…/stock-preparation/…`, including the internal SQL Server run) and table-action
 * (`/api/integration/table-actions…`) handler that is not one of the four S3 handlers. Hand-written ON PURPOSE
 * so a reviewer can read it; `__tests__/stock-preparation-route-values-free.test.cjs` derives the registered
 * route list from `registerIntegrationRoutes` and fails if a stock-prep / table-action route is missing here
 * (or in the S3 set), or if any other route is in neither a values-free set nor the pending set below.
 */
const STOCK_PREPARATION_VALUES_FREE_HANDLERS = new Set([
  // table-actions
  'tableActionsList',
  'tableActionDryRun',
  'tableActionDryRunJobStart',
  'tableActionDryRunJobGet',
  'tableActionMvpPersist',
  'tableActionApply',
  'tableActionLargeBomExpansionJobStart',
  'tableActionLargeBomExpansionJobGet',
  'tableActionLargeBomExpansionJobRun',
  'tableActionLargeBomExpansionJobPlan',
  'tableActionLargeBomApplyJobStart',
  'tableActionLargeBomApplyJobGet',
  'tableActionLargeBomApplyJobRun',
  'tableActionLargeBomExpansionJobCancel',
  'tableActionConflictPoliciesList',
  'tableActionConflictPoliciesSave',
  'tableActionConflictPoliciesDelete',
  'tableActionConfirmationDecisionsReconcile',
  // stock-preparation
  'stockPreparationPreflight',
  'stockPreparationSourcePreflight',
  'stockPreparationTargetReadiness',
  'stockPreparationTargetEnsure',
  'stockPreparationSandboxTargetReadiness',
  'stockPreparationSandboxTargetEnsure',
  'stockPreparationManagedTableRelabel',
  'stockPreparationOptionsSync',
  'stockPreparationMvpReadiness',
  'stockPreparationMvpEnsure',
  'stockPreparationMvpRepair',
  'stockPreparationMvpOptionsSync',
  'stockPreparationMvpSyncPlan',
  'stockPreparationMvpSyncPersist',
  'stockPreparationPlmBomSourceRun',
  'stockPreparationErpMaterialSourceRun',
  'stockPreparationErpMaterialSync',
  'stockPreparationProjectList',
  'stockPreparationSnapshotBatchList',
  'stockPreparationSnapshotDiff',
  'stockPreparationSnapshotDiffRows',
  'stockPreparationMaterialMappingSummary',
  'stockPreparationMaterialMappingCandidates',
  'stockPreparationUnitConversionSummary',
  'stockPreparationUnitConversionCandidates',
  'stockPreparationMaterialMappingCandidatesSync',
  'stockPreparationMaterialMappingConfirm',
  'stockPreparationMaterialMappingRetire',
  'stockPreparationUnitConversionConfirm',
  'stockPreparationUnitConversionRetire',
  'stockPreparationCarryConfirm',
  'stockPreparationGenerationRun',
  'stockPreparationExceptionResolve',
  'stockPreparationExceptionBulkResolve',
  'stockPreparationExceptionList',
  'stockPreparationPrepLineList',
  'stockPreparationPrepLineExport',
  'stockPreparationOperatorProjectDirectory',
  'stockPreparationHandoffStatus',
  'stockPreparationHandoffAdvance',
  'stockPreparationOperatorProjectBoard',
  'stockPreparationProjectTargetList',
  'stockPreparationProjectTargetGet',
  'stockPreparationProjectDeleteAccess',
  'stockPreparationProjectDeleteReceipt',
  'stockPreparationProjectDeletePreview',
  'stockPreparationProjectDeleteConfirm',
  'stockPreparationSharedRecreationStatus',
  'stockPreparationSharedRecreate',
  'stockPreparationProjectTargetCreate',
  'stockPreparationProjectTargetArchive',
  'stockPreparationProjectTargetRestore',
  // 备料分批拉取第一期 step 3 PR B: the pilot read (marker booleans, a clock, an actor handle, readiness
  // check ids) and the enable (the same, plus the outcome booleans) — handles, enums and check ids only.
  'stockPreparationProjectPilotGet',
  'stockPreparationProjectPilotEnable',
  // 人工补充行 B4 (R-68): the per-sheet switch — closed tokens, booleans, counts, handles and capped record ids only;
  // the switch library's refusals (typed status + code) answer as themselves, an untyped escape the fixed 500.
  'stockPreparationProjectManualRowsGet',
  'stockPreparationProjectManualRowsSet',
  // 批次标识 BI-1b (R-65): the pull-batch status — modes, booleans, closed reason tokens, counts, a batch number and label.
  'stockPreparationProjectPullBatchGet',
  // 批次标识 BI-7 (R-65): the pull-batch settings — closed tokens, booleans, versions, ISO times, sheet handles and the
  // tenant's own project numbers (admin); the store's and the helper's typed refusals answer as themselves.
  'stockPreparationPullBatchSettingsGet',
  'stockPreparationPullBatchSettingsSet',
  'stockPreparationProjectPullBatchSettingsSet',
  // 批次标识 BI-2 (R-65): the per-sheet install — modes, closed tokens, counts, booleans, ISO times, ordinals and labels.
  'stockPreparationProjectPullBatchInstall',
  // Batch-refresh step 4 PR-4 (R-59): the six refresh decision routes — their typed refusals (the store's, the
  // lock's, the lanes' and the decision library's) answer as themselves; an untyped escape answers the fixed 500.
  'stockPreparationRefreshHolds',
  'stockPreparationRefreshHoldEvidence',
  'stockPreparationRefreshHoldKeep',
  'stockPreparationRefreshContinuationConfirm',
  'stockPreparationRefreshContinuationGet',
  'stockPreparationRefreshContinuationEnd',
  'stockPreparationRefreshChangePlanCurrent',
  'stockPreparationRefreshChangePlanConfirm',
  'stockPreparationRefreshChangeReviewComplete',
  // Batch-refresh step 6a-2 (S6-2, R-91): the executions list and the recovery (verify / close, close-unverified) — the
  // store's, the lock's, the recovery lib's and the decision library's typed refusals answer as themselves.
  'stockPreparationRefreshExecutions',
  'stockPreparationRefreshExecutionRecover',
  'stockPreparationRefreshExecutionCloseUnverified',
  // Batch-refresh step 6d-1b (S6-5, R-91): the census (tenant-wide and one project) and the remnant acknowledgement /
  // revoke — the ruling store's, the census lib's and the reader's typed refusals answer as themselves.
  'stockPreparationSheetCensusList',
  'stockPreparationProjectSheetCensusGet',
  'stockPreparationProjectRemnantAcknowledge',
  'stockPreparationProjectRemnantAcknowledgementRevoke',
  // Batch-refresh step 6d-2a (S6-6, R-91): the doubled-sheet repair (preview / execute), its fills report and its run
  // list — the repair library's, its ledger's and the lock's typed refusals answer as themselves.
  'stockPreparationProjectSheetRepair',
  'stockPreparationProjectSheetRepairFillsReport',
  'stockPreparationProjectSheetRepairRuns',
  'stockPreparationAuditList',
  'stockPreparationSourceBindingGet',
  'stockPreparationSourceBindingSet',
  'stockPreparationMembersRead',
  'stockPreparationMembersCustomRoleCreate',
  'stockPreparationMembersCustomRoleUpdate',
  'stockPreparationMembersCustomRoleProjectTargets',
  'stockPreparationConfirmationDecisionsReadiness',
  'stockPreparationConfirmationDecisionsEnsure',
  'stockPreparationConfirmationDecisionsConfirm',
  'stockPreparationConfirmationDecisionsValueEntry',
  'stockPreparationConfirmationDecisionsList',
  'stockPreparationCustomerPackList',
  'stockPreparationCustomerPackInstallList',
  'stockPreparationCustomerPackDryRun',
  'stockPreparationCustomerPackInstall',
  'schemaMappingCopilotPropose',
  'schemaMappingCopilotConfirm',
  'stockPreparationSqlServerSealedSnapshotRun',
])

/**
 * 切片 9（集成层线）接管 — TRANSITIONAL. The integration-admin handlers (external systems, read sources,
 * pipelines, data factory, templates, runs, dead letters, …) still answer an untyped error through the plain
 * `sendError`. They are listed here so the stock-prep guard can tell "deliberately not yet covered" from
 * "forgotten": a registered route in NEITHER a values-free set NOR this list turns that guard red. The
 * integration-layer line moves these names into its own `INTEGRATION_ADMIN_VALUES_FREE_HANDLERS` set (one
 * more row in `VALUES_FREE_ROUTE_ERROR_MAPPERS` below) and deletes them from here. Nothing reads this list at
 * request time.
 */
const INTEGRATION_ADMIN_VALUES_FREE_PENDING = Object.freeze([
  'status',
  'k3WiseCallAudit',
  'adaptersList',
  'integrationHubOverview',
  'externalSystemsList',
  'externalSystemsUpsert',
  'externalSystemsGet',
  'externalSystemsDelete',
  'externalSystemsTest',
  'externalSystemReadSmoke',
  'externalSystemReadSourceProbe',
  'readSourceConfigsSave',
  'readSourceConfigsList',
  'readSourceConfigsGet',
  'readSourceConfigsAudit',
  'readSourceConfigsApprove',
  'readSourceConfigsRetire',
  'readSourceConfigsRead',
  'readSourceCompositionsSave',
  'readSourceCompositionsList',
  'readSourceCompositionsGet',
  'readSourceCompositionsAudit',
  'readSourceCompositionsApprove',
  'readSourceCompositionsRetire',
  'readSourceCompositionsRun',
  'bridgeAgentChecklistsSave',
  'bridgeAgentChecklistsGet',
  'bridgeAgentChecklistsApprove',
  'bridgeAgentChecklistsRetire',
  'externalSystemObjects',
  'externalSystemSchema',
  'pipelinesList',
  'pipelinesUpsert',
  'pipelinesGet',
  'pipelinesRun',
  'pipelinesDryRun',
  'pipelinesExternalWriteDryRun',
  'pipelinesExternalWriteApply',
  'fieldOptionsSync',
  'templatesList',
  'templatesUpsert',
  'templatesReferences',
  'templatesGet',
  'templatesDelete',
  'templatesPreview',
  'templatesDerive',
  'templatesInstantiate',
  'stagingDescriptors',
  'stagingInstall',
  'runsList',
  'runsGet',
  'runsProvenance',
  'provenanceByRow',
  'deadLettersList',
  'deadLettersReplay',
])

/** See the rule above. Synchronous, never throws: a hostile thrown value (throwing getter, `null`) is untyped. */
function stockPreparationRouteErrorIsTyped(error) {
  try {
    if (error instanceof HttpRouteError) return true
    if (error === null || typeof error !== 'object') return false
    const status = error.status
    if (Number.isInteger(status)) {
      if (status < 400 || status >= 600) return false
      if (status !== 500) return true
      return typeof error.code === 'string' && STOCK_PREPARATION_S3_TYPED_CODE_PATTERN.test(error.code)
    }
    const inferred = inferHttpStatus(error)
    return Number.isInteger(inferred) && inferred >= 400 && inferred < 600 && inferred !== 500
  } catch {
    return false
  }
}

function toValuesFreeStockPreparationRouteError(error) {
  if (stockPreparationRouteErrorIsTyped(error)) return error
  return new HttpRouteError(500, STOCK_PREPARATION_ROUTE_FAILED_CODE, STOCK_PREPARATION_ROUTE_FAILED_MESSAGE, {})
}

/**
 * Step-4 review follow-ups (item 2, #6566 N2): the `export_refused` audit detail for ANY failure that escapes the
 * formal-export gate call (R-60 ②: a refusal streams nothing and audits the code and closed tokens only).
 * The plugin's own refusal classes carry values-free details by construction, so their closed-token slice rides
 * along; anything else — a host read failure, a driver error, a defect — records only the code the caller is
 * answered (a typed error's code-shaped code, else the fixed route-failure code): never a message, never its
 * details, never a SQL driver code as the refusal.
 */
function stockPreparationExportRefusalAuditDetail(error) {
  if (error instanceof StockPreparationExportGateError
    || error instanceof StockPreparationRefreshGovernanceError
    || error instanceof StockPreparationRefreshLaneError) {
    return { operation: 'prep_line_export', refusal: error.code, ...auditableRefusalDetail(error.details) }
  }
  let refusal = STOCK_PREPARATION_ROUTE_FAILED_CODE
  try {
    if (stockPreparationRouteErrorIsTyped(error) && typeof error.code === 'string' && STOCK_PREPARATION_S3_TYPED_CODE_PATTERN.test(error.code)) {
      refusal = error.code
    }
  } catch {
    refusal = STOCK_PREPARATION_ROUTE_FAILED_CODE
  }
  return { operation: 'prep_line_export', refusal }
}

/**
 * THE ONE REGISTRY the route wrapper consults: handler set → the function that turns whatever escaped the
 * handler into what the response may carry. A handler is in at most one set (the guard checks). EXTENSION
 * POINT for 切片 9（集成层线）: add `{ handlers: INTEGRATION_ADMIN_VALUES_FREE_HANDLERS, toValuesFree: … }`
 * as one more row and move those names out of INTEGRATION_ADMIN_VALUES_FREE_PENDING.
 */
const VALUES_FREE_ROUTE_ERROR_MAPPERS = Object.freeze([
  Object.freeze({ handlers: STOCK_PREPARATION_S3_VALUES_FREE_HANDLERS, toValuesFree: toValuesFreeS3RouteError }),
  Object.freeze({ handlers: STOCK_PREPARATION_VALUES_FREE_HANDLERS, toValuesFree: toValuesFreeStockPreparationRouteError }),
])

/** The values-free mapper for a handler, or null when its route still answers through the plain `sendError`. */
function valuesFreeRouteErrorMapperFor(handlerName) {
  for (const entry of VALUES_FREE_ROUTE_ERROR_MAPPERS) {
    if (entry.handlers.has(handlerName)) return entry.toValuesFree
  }
  return null
}

/**
 * S3 fix round 1 (R5): an error's code as a per-event overview-update log line may carry it — the code
 * when it has error-code shape, otherwise the closed word UNKNOWN. Never a message, never a value.
 */
function loggableOverviewUpdateCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : null
  return code !== null && STOCK_PREPARATION_S3_TYPED_CODE_PATTERN.test(code) ? code : 'UNKNOWN'
}
// The PUT body's closed allowlist IS the store's whitelist — one list, not two.
const VALID_STOCK_PREPARATION_PROJECT_FIELDS_BODY_KEYS = new Set(STOCK_PREP_PROJECT_FIELD_KEYS)

/** S3: the project number of a project-fields request — pure, before any IO. */
function stockPreparationProjectFieldsProjectNo(req) {
  const projectNo = firstString(requestParams(req).projectNo)
  if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
  }
  return projectNo
}

/**
 * S3: what the two project-fields routes answer. The ONE response shape that carries the three free
 * texts; `may.update` is the state alone (the caller already passed the OPERATE gate).
 */
function stockPreparationProjectFieldsResponse(projectNo, fields) {
  if (!fields) {
    return { projectNo, status: 'absent', fields: null, updatedAt: null, may: { update: false } }
  }
  return {
    projectNo,
    status: fields.status,
    fields: {
      responsibleLabel: fields.responsibleLabel,
      note: fields.note,
      plannedFinishOn: fields.plannedFinishOn,
    },
    updatedAt: fields.projectFieldsUpdatedAt,
    may: { update: fields.status === 'active' },
  }
}

/**
 * S4: the archive / restore REQUEST — pure, no IO, so a malformed or mismatched request costs nothing.
 * The body is the closed allowlist `{ confirmProjectNo }`; the path's project number must be a plain
 * project number; the confirmation must repeat it EXACTLY (both sides trimmed the same way, nothing
 * else folded — no case folding, no prefix match). The refusal names the FIELD and never echoes
 * either value. Returns the path's project number.
 */
function stockPreparationProjectTargetLifecycleRequest(req) {
  const body = normalizeStockPreparationConfirmBody(
    requestBody(req),
    VALID_STOCK_PREPARATION_PROJECT_TARGET_LIFECYCLE_BODY_KEYS,
    'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
  )
  const projectNo = firstString(requestParams(req).projectNo)
  if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
  }
  const confirmProjectNo = typeof body.confirmProjectNo === 'string' ? body.confirmProjectNo.trim() : ''
  if (confirmProjectNo !== projectNo) {
    throw new HttpRouteError(400, STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH_CODE, 'confirmProjectNo must repeat the project number in the path exactly', { field: 'confirmProjectNo' })
  }
  return projectNo
}

/** S4: what archive / restore answer — the row's handles and enums, `may.*` from its new status. */
function stockPreparationProjectTargetLifecycleResponse(projectNo, row) {
  return {
    projectNo,
    status: row.status,
    sheetId: row.sheetId,
    archivedAt: row.archivedAt,
    restoredAt: row.restoredAt,
    // The caller passed the PULL gate, so the only thing left to decide is the state.
    may: { create: false, archive: row.status === 'active', restore: row.status === 'archived' },
  }
}

/**
 * 人工补充行 B4: the switch REQUEST — pure, no IO, so a malformed or unconfirmed request costs nothing. The body is
 * the closed allowlist `{ confirmProjectNo, policy }`; the path's project number must be a plain project number; the
 * typed confirmation must repeat it EXACTLY (the S4 rule: both sides trimmed the same way, nothing else folded); the
 * policy must be one of the two closed values — a request never relies on the sanitizer's "anything else is disabled",
 * which is the STORED value's rule, not a way to ask. Refusals name the FIELD and never echo a value.
 */
function stockPreparationManualRowsSwitchRequest(req) {
  const body = normalizeStockPreparationConfirmBody(
    requestBody(req),
    VALID_STOCK_PREPARATION_MANUAL_ROWS_SWITCH_BODY_KEYS,
    'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
  )
  const projectNo = firstString(requestParams(req).projectNo)
  if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
  }
  const confirmProjectNo = typeof body.confirmProjectNo === 'string' ? body.confirmProjectNo.trim() : ''
  if (confirmProjectNo !== projectNo) {
    throw new HttpRouteError(400, STOCK_PREPARATION_PROJECT_CONFIRM_MISMATCH_CODE, 'confirmProjectNo must repeat the project number in the path exactly', { field: 'confirmProjectNo' })
  }
  if (!STOCK_PREP_MANUAL_ROWS_POLICIES.includes(body.policy)) {
    throw new HttpRouteError(400, 'STOCK_PREP_MANUAL_ROWS_POLICY_INVALID', "policy must be 'allowed' or 'disabled'", { field: 'policy' })
  }
  if (body.setting !== undefined && body.setting !== 'unnumberedParents') {
    throw new HttpRouteError(400, 'STOCK_PREP_MANUAL_ROWS_POLICY_INVALID', 'Unknown manual-row setting', { field: 'setting' })
  }
  return { projectNo, policy: body.policy, setting: body.setting }
}

/** 人工补充行 B4: the switch read of a project that has no registry row — a state, never an error. */
function stockPreparationManualRowsAbsentResponse(projectNo) {
  return {
    projectNo,
    status: 'absent',
    sheetId: null,
    viewId: null,
    manualRowsSupported: null,
    keyColumn: null,
    policy: null,
    policySource: null,
    keyLocked: null,
    lastPull: null,
    may: { set: false },
  }
}

/**
 * 人工补充行 B4: what both switch routes answer for a registered project — the registry row's handles, whether the
 * host offers manual rows on this sheet at all (`manualRowsSupported`: the registered project-sheet object-id shape,
 * host predicate (a); false on an adopted older sandbox sheet), the key column's switch (`policy` the effect,
 * `policySource` 'default' while nothing was ever set), whether the key column carries the PLM human-write lock (a
 * manual row can only be added once it does, ADR §3.2 condition 3), and the persisted last-pull reminder. `viewId` is
 * the fill view's derived handle (the panel's 「查看这些行」 deep links). `may.set` is the state AND the caller:
 * `callerMaySet` is the ADMIN tier the POST gate admits (the read itself is the PULL tier). Values-free: closed
 * tokens, booleans, counts, handles and capped record ids.
 */
function stockPreparationManualRowsResponse({ projectNo, row, key, lastPull, viewId, callerMaySet }) {
  const supported = manualRowsSupportedOnObject(row.objectId)
  return {
    projectNo,
    status: row.status,
    sheetId: row.sheetId,
    viewId: viewId || null,
    manualRowsSupported: supported,
    keyColumn: key.present ? 'present' : 'missing',
    ...(key.allowUnnumberedParents ? { allowUnnumberedParents: true } : {}),
    policy: key.present ? key.policy : null,
    policySource: key.present ? key.source : null,
    keyLocked: key.present ? key.locked === true : null,
    lastPull,
    may: { set: callerMaySet === true && supported && row.status === 'active' && key.present },
  }
}
// SOURCE preflight. `externalSystemId` is the ONE addition, and it is a REGISTERED-SYSTEM SELECTOR,
// not a connection: it names a row the caller's tenant already owns, and everything about how to
// reach that row — host, credentials, driver — stays server-held exactly as it is for every other
// route. Deliberately absent: any object/table name, any filter, any limit, any read plan. A request
// that could name the object to read would be a bulk-read surface wearing a preflight's name, and a
// request that could supply a read plan would be able to make the alignment check agree with itself.
// `declaredBridge` is the SECOND addition, and it is a DECLARATION, not a widening. When both bridge
// candidates fill the bounded sample the probe cannot rank them, and the honest answer is a refusal;
// this lets a human who knows the deployment answer the question the sample could not, and the report
// then says the bridge was declared rather than measured. It cannot overrule a measurement that DID
// come out decisive (that is its own blocker), it cannot conjure a bridge into an empty catalog, and
// the module validates it against a two-value closed vocabulary — so it is not a free-text channel.
// Still deliberately absent: any object/table name, any filter, any limit, any read plan.
const VALID_STOCK_PREPARATION_SOURCE_PREFLIGHT_QUERY_KEYS = new Set(['tenantId', 'workspaceId', 'externalSystemId', 'declaredBridge'])
const VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_ENSURE_BODY_KEYS = new Set()
const VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_LIST_QUERY_KEYS = new Set(['tenantId', 'workspaceId', 'projectNo', 'status'])
const VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_VALUE_ENTRY_QUERY_KEYS = new Set(['tenantId', 'workspaceId', 'decisionId'])
const VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_CONFIRM_BODY_KEYS = new Set([
  'decisionId',
  'inputFingerprint',
  'resolutionAction',
  'resolvedValue',
  'resolvedAuxValue',
  'notes',
])
// CUSTOMER PACK install: `mode` is the ONLY accepted body key, and that is the whole point of the
// allowlist. A `pack` key would turn an admin-authenticated request into schema authoring on the
// canonical sheet (arbitrary `ext_` columns with arbitrary ownership bands) — packs are deploy-time
// data resolved from the server-held catalog, never from a request. `tenantId` / `projectId` /
// `objectId` are absent for the same reason the target-ensure write route rejects them: on a write
// route they are steering vectors, and the tenant is auth-derived.
const VALID_CUSTOMER_PACK_INSTALL_BODY_KEYS = new Set(['mode'])
const VALID_STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_KEYS = new Set(['tenantId', 'workspaceId', 'projectId', 'baseId', 'objectId', 'label', 'optionSets', 'optionSources', 'configInfo'])
const VALID_STOCK_PREPARATION_OPTION_SYNC_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'optionSets',
  'optionSources',
  'configInfo',
])
// #3751 MVP: closed allowlists for the MVP readiness/ensure + option-sync routes. `objectIds`
// (optional) scopes to a subset of the 9 frozen MVP tables; never a sheetId / credentials.
const VALID_STOCK_PREPARATION_MVP_TARGET_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'baseId',
  'objectIds',
])
// #5721 终审: the MVP REPAIR route's closed allowlist. Deliberately NARROWER than the ensure one — a
// repair is a structure write against an EXISTING customer table, so the three steering axes
// (tenantId / projectId / baseId) are not even accepted-and-ignored: a request that carries one is
// refused 400 before any host call (assertNoRequestBaseId + assertStockPreparationMvpRepairNoSteering),
// and a caller-supplied field list has no key to arrive through — the repair set is always the
// template's missing set, computed server-side. 反驳 r1: `workspaceId` was accepted-and-ignored here
// (the handler never used it, the verb has no such parameter) — on a route whose design point is
// "no accepted-and-ignored key", it is gone: `objectIds` is the ONLY key.
const VALID_STOCK_PREPARATION_MVP_REPAIR_REQUEST_KEYS = new Set([
  'objectIds',
])
const VALID_STOCK_PREPARATION_MVP_OPTION_SYNC_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'objectIds',
  'optionSets',
  'optionSources',
  'configInfo',
])
// #3751 MVP: closed allowlist for the readonly sync-RUN PLAN route — ALSO reused verbatim by the
// COMMIT (persist) route below it (same body the admin previewed with /plan is replayed to /persist).
// Carries the readonly plan inputs only — an already-produced expansion result + optional prior
// batch/lines + plan ids/version/source — PLUS (#4163 T1) the project row's own populator inputs
// (`sourceProjectNo` / `projectName`): the plan orchestrator ignores both (it has no project-row
// concept), but /persist consumes them to upsert the project row. NEVER a credential, sheetId, or SQL.
// `projectId` here is the PLM business project id (preserved verbatim into the plan row), not a
// workspace sheet id.
const VALID_STOCK_PREPARATION_MVP_SYNC_PLAN_REQUEST_KEYS = new Set([
  'projectId',
  'syncRunId',
  'snapshotBatchId',
  'snapshotVersion',
  'sourceSystem',
  'sourceProjectNo',
  'projectName',
  'expansionResult',
  'previousSnapshotBatchId',
  'previousLines',
  'readPlan',
  'defaultDesignUnit',
])
// #3889 source-run bodies select an approved read config by reference and may supply only its named
// key input. No raw source row, endpoint/path, SQL, page control, credential, or external-write flag.
const VALID_STOCK_PREPARATION_PLM_SOURCE_RUN_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'sourceProjectNo',
  'projectName',
  'readSourceConfigId',
  'inputs',
  'syncRunId',
  'snapshotBatchId',
  'snapshotVersion',
])
// The ERP material run is not project-scoped (it caches the ERP material master), so it does NOT take a
// projectId — a field accepted and then ignored is an invitation to believe it scopes something.
const VALID_STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'readSourceConfigId',
  'inputs',
  'syncRunId',
])
// T2: the ERP material SYNC (commit) request — same "not project-scoped" reasoning as the source-run
// allowlist above (this is a tenant-level cache commit, not a per-PLM-project write). `erpMaterials` is
// the caller's ALREADY-NORMALIZED row array (e.g. the output of runErpMaterialReadonlySource /
// normalizeStockPreparationReadonlyIntake, or a sample/fixture in the same shape) — this route does not
// itself read K3/ERP or re-derive business keys.
// NO tenantId / workspaceId here: this is a tenant-scoped WRITE, so the tenant is derived server-side
// from the authenticated principal (resolveAuthUserTenantId), never from the request. Accepting a
// request tenantId would be a steering vector (an admin could redirect the write to another tenant's
// staging project) — the closed allowlist rejects it outright, on top of the auth-only derivation.
const VALID_STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_KEYS = new Set([
  'syncRunId',
  'erpMaterials',
])
// #4163 T1: closed query allowlist for the readonly PROJECT list. Unlike every other read in this
// module family, this route is NOT scoped to one business projectId — the project table IS the
// top-level list an operator picks a projectId FROM — so only the tenant/workspace scope rides the
// query (used to derive the STAGING targetProjectId; never a sheetId / credential / SQL).
const VALID_STOCK_PREPARATION_PROJECT_LIST_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
])
// #3751 MVP view 2: closed query allowlist for the readonly snapshot-batch LIST + DIFF reads. Only the
// tenant/workspace scope + the (business) projectId; the batch id rides the DIFF route PATH, never the
// query. Never a sheetId / credential / SQL.
const VALID_STOCK_PREPARATION_SNAPSHOT_READ_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
])
// #3751 MVP W3: the DIFF route additionally accepts a caller-chosen base batch id; the DIFF/ROWS
// route adds the two enum filters. Separate Sets per route — extending DIFF must not widen LIST.
const VALID_STOCK_PREPARATION_SNAPSHOT_DIFF_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'baseSnapshotBatchId',
])
const VALID_STOCK_PREPARATION_SNAPSHOT_DIFF_ROWS_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'baseSnapshotBatchId',
  'reviewStatus',
  'diffType',
])
// #3751 MVP W3 (confirm reads): closed query allowlists — one Set per route.
const VALID_STOCK_PREPARATION_MAPPING_SUMMARY_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
])
const VALID_STOCK_PREPARATION_MAPPING_CANDIDATES_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'matchStatus',
])
const VALID_STOCK_PREPARATION_UNIT_SUMMARY_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
])
const VALID_STOCK_PREPARATION_UNIT_CANDIDATES_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'snapshotBatchId',
])
// #3751 MVP W3: closed request allowlists for the confirm-write routes — one Set per route (no
// sharing that would widen a sibling parser). The confirmation stamps (confirmedBy / confirmedAt)
// are DELIBERATELY absent from every list: they are server-derived (route user identity + module
// stamp time), so a body that supplies either is rejected as an unknown field.
const VALID_STOCK_PREPARATION_MAPPING_CANDIDATES_SYNC_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'snapshotBatchId',
  'defaultVersionPolicy',
])
const VALID_STOCK_PREPARATION_MAPPING_CONFIRM_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'mappingId',
  'mapping',
  'notes',
])
const VALID_STOCK_PREPARATION_MAPPING_RETIRE_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'mappingId',
])
const VALID_STOCK_PREPARATION_UNIT_CONFIRM_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'conversionRuleId',
  'contextFingerprint',
  'snapshotBatchId',
  'rule',
])
// W4b: closed carry-confirm allowlist. The stamps (carriedBy / carriedAt — and the confirm stamps
// too) are DELIBERATELY absent: carriedBy is the route user identity and carriedAt is stamped in
// the carry executor, so a body that supplies either is rejected as an unknown field. decisionId /
// inputFingerprint are the OPTIONAL ledger-close pair (both or neither).
const VALID_STOCK_PREPARATION_CARRY_CONFIRM_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'decision',
  'decisionId',
  'inputFingerprint',
])
const VALID_STOCK_PREPARATION_UNIT_RETIRE_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'conversionRuleId',
])
// #3751 MVP W4: closed allowlists for the generation/exception routes. The resolution stamps
// (resolvedBy / resolvedAt) are DELIBERATELY absent — server-derived, body-supplied => 400.
const VALID_STOCK_PREPARATION_GENERATION_RUN_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'snapshotBatchId',
])
const VALID_STOCK_PREPARATION_EXCEPTION_RESOLVE_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'exceptionId',
  'resolutionAction',
])
const VALID_STOCK_PREPARATION_EXCEPTION_BULK_RESOLVE_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'exceptionIds',
  'resolutionAction',
])
const VALID_STOCK_PREPARATION_EXCEPTION_LIST_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'snapshotBatchId',
  'status',
  'exceptionType',
  'severity',
])
const VALID_STOCK_PREPARATION_AUDIT_LIST_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'action',
  'limit',
])
const VALID_STOCK_PREPARATION_PREP_LINE_LIST_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'snapshotBatchId',
  'prepStatus',
])
// 按项目导出物料 Excel: `projectNo`, NOT `projectId` — plm_stock_preparation_main's own business-project
// field (stock-preparation-templates.cjs), the same identifier the confirmation-decision ledger family
// scopes on (VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_LIST_QUERY_KEYS above), not the confirm-
// reads family's MVP-ledger `projectId`.
const VALID_STOCK_PREPARATION_PREP_LINE_EXPORT_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectNo',
])
// 一线看得见自己工厂的项目: the operator project directory takes NO project selector at all — it IS the
// selector, and it always returns the caller's whole own-tenant directory so the front end can tell
// "that number is not in this system" from "that project is real and has nothing pending". `tenantId`
// is accepted for shape-compatibility with every other call in this family and is NEVER a steering
// vector: the scope resolver refuses any value that is not the caller's own authenticated tenant.
// TWO SELECTORS, AND NEITHER SELECTS WHOSE DATA IS READ — the tenant is the resolved scope's, always.
//
// `includePendingCounts` asks for one extra top-level key (`pendingCountsByProjectNo`,
// projectNo -> count) over the SAME tenant-scoped ledger read the response already performs. It is
// opt-in because this route's top-level key set is frozen and asserted (S-02a): a value-bearing
// projection widens on a reviewed, explicitly requested basis or not at all.
//
// `includePullTargets` asks for the 设计稿 N1 UNION — the bound table-action target scanned for the
// project numbers the operator's own pull wrote — and it is opt-in for COST, on the owner's ruling.
// That scan reads the whole bound sheet with no DISTINCT and no projection, and the records port
// pages by LIMIT/OFFSET, so a P-page pass touches ≈P²·500/2 rows (~2.5·10⁶ at the 50,000-row bound).
// A home page and a board mount may not be charged that on every open; a caller that needs the union
// asks for it and throttles itself. WITHOUT IT THIS ROUTE ANSWERS EXACTLY WHAT IT ANSWERED BEFORE
// N1 — same top-level keys, same row keys, same audit detail, and not one query against that sheet.
const VALID_STOCK_PREPARATION_OPERATOR_PROJECT_DIRECTORY_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'includePendingCounts',
  'includePullTargets',
  'recentProjectNos',
])
// 通知下一步: the status READ. `projectNo` for the same reason the export uses it — the business
// project number, which is what a person means by "this project".
const VALID_STOCK_PREPARATION_HANDOFF_STATUS_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectNo',
])
// 通知下一步: the ADVANCE body. `fromStepKey` — the step the caller believes they are completing — is
// what turns a blind increment into a compare-and-set, which is the whole idempotency story (a double
// click is a detectable replay rather than a second advance). Deliberately ABSENT, so that a body
// supplying one is refused as an unknown field: `actor`/`advancedBy` (the principal is the ROUTE
// user, never the body), `toStepKey`/`stepIndex` (the destination is derived from the configured
// chain, never chosen by the caller — otherwise anyone could skip to the terminal step and fire the
// 仓库/采购 notice), and any destination id (the notification targets are deploy config).
const VALID_STOCK_PREPARATION_HANDOFF_ADVANCE_BODY_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectNo',
  'fromStepKey',
])

// 项目备料页: the board's query allowlist. `projectNo` is deliberately NOT here — it is a PATH
// param, so a request that also passes it as a query key is a malformed request and is refused
// rather than silently resolved toward one of the two. `tenantId` is accepted only so the shared
// `collectExplicitTenantIds` check can refuse a steering attempt with the right code; it never
// selects anything.
//
// NEITHER DOES `workspaceId`, AND THAT IS THE POINT. It used to be forwarded verbatim into the audit
// row's `workspace_id`, which made this route's "the trail never carries the projectNo" claim
// depend on the caller not putting it there: `?workspaceId=200000006` wrote the number to a column
// no gate looked at. This plugin has no workspace registry to validate it against, so the honest
// answer is to select nothing from it — the key stays accepted for shape compatibility with the rest
// of this family (and so a client that sends it is not 400'd), exactly like `tenantId`.
const VALID_STOCK_PREPARATION_OPERATOR_PROJECT_BOARD_QUERY_KEYS = new Set([
  'tenantId',
  'workspaceId',
])
// Batch-refresh step 4 PR-4: the closed allow-lists of the six refresh routes (design §13). The hold page's
// query is paging + the receipt id; the confirm body binds to the server's own fingerprints and receipt; the
// end body is the revision, the outcome, a note and — for a release — the id + fingerprint of the hold the page
// showed (`factsHoldId` / `factsHoldFingerprint`, bound inside the store's transaction); NEVER the release
// precondition itself, which the store decides under its lock.
const VALID_STOCK_PREPARATION_REFRESH_HOLDS_QUERY_KEYS = new Set(['tenantId', 'cursor', 'limit', 'holdId', 'pairCursor', 'pairLimit', 'receipt'])
const VALID_STOCK_PREPARATION_REFRESH_EVIDENCE_QUERY_KEYS = new Set(['tenantId', 'cursor'])
const VALID_STOCK_PREPARATION_REFRESH_DETAIL_QUERY_KEYS = new Set(['tenantId'])
const VALID_STOCK_PREPARATION_REFRESH_CONFIRM_REQUEST_KEYS = new Set([
  'tenantId', 'confirmProjectNo', 'holdId', 'holdFingerprint', 'comparisonFingerprint', 'evidenceFingerprint',
  'candidateId', 'continuation', 'readReceipt', 'basis', 'acknowledge',
])
const VALID_STOCK_PREPARATION_REFRESH_KEEP_REQUEST_KEYS = new Set(['tenantId', 'confirmProjectNo', 'holdFingerprint'])
const VALID_STOCK_PREPARATION_REFRESH_END_REQUEST_KEYS = new Set(['tenantId', 'confirmProjectNo', 'revision', 'outcome', 'note', 'factsHoldId', 'factsHoldFingerprint'])
// Step 5 PR-8: the change-plan page's query is paging + the receipt id; the confirm binds the hold set, the plan
// fingerprint and the source digest the page showed (+ the combined candidates); the review binds the plan id, the
// content digest the page showed, a conclusion and optional private notes. Nothing else selects anything.
const VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_QUERY_KEYS = new Set(['tenantId', 'recordCursor', 'recordLimit', 'receipt'])
const VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_CONFIRM_KEYS = new Set(['tenantId', 'confirmProjectNo', 'holdIds', 'holdSetFingerprint', 'planFingerprint', 'sourceContentDigest', 'readReceipt', 'candidates'])
const VALID_STOCK_PREPARATION_REFRESH_CHANGE_REVIEW_KEYS = new Set(['tenantId', 'confirmProjectNo', 'changePlanId', 'contentDigest', 'conclusion', 'notes', 'readReceipt'])
// Step 6a-2 (design §3.5): the list pages by the last execution id; the recover body names the mode, the typed project, the
// verify digest a close echoes and the verify page cursor; close-unverified names the mode, the typed project, the inspect
// digest a close echoes, a values-free ticket handle and the acknowledgement. Nothing else selects anything.
const VALID_STOCK_PREPARATION_REFRESH_EXECUTIONS_QUERY_KEYS = new Set(['tenantId', 'limit', 'cursor'])
const VALID_STOCK_PREPARATION_REFRESH_RECOVER_KEYS = new Set(['tenantId', 'confirmProjectNo', 'mode', 'verifyDigest', 'pageCursor'])
const VALID_STOCK_PREPARATION_REFRESH_CLOSE_UNVERIFIED_KEYS = new Set(['tenantId', 'confirmProjectNo', 'mode', 'inspectDigest', 'runbookRef', 'acknowledge'])
// Step 6d-1b (design §6.5): the census pages by the last ordinal; the acknowledgement names the typed project, the private
// component handle the project census listed, the one basis, a values-free ticket handle and the customer-answered
// statement; the revoke names the typed project and its own ticket handle. Nothing else selects anything.
const VALID_STOCK_PREPARATION_SHEET_CENSUS_QUERY_KEYS = new Set(['tenantId', 'cursor', 'limit'])
const VALID_STOCK_PREPARATION_REMNANT_ACKNOWLEDGEMENT_KEYS = new Set(['tenantId', 'confirmProjectNo', 'componentHandle', 'basis', 'runbookRef', 'acknowledge'])
const VALID_STOCK_PREPARATION_REMNANT_REVOKE_KEYS = new Set(['tenantId', 'confirmProjectNo', 'runbookRef'])
// FOS-2: generic field-option-sync request — closed allowlist. Operator names a preset (FOS-1
// catalog) + supplies option sets keyed by the preset's source keys. No sheetId / credentials.
const VALID_FIELD_OPTION_SYNC_REQUEST_KEYS = new Set([
  'tenantId',
  'workspaceId',
  'projectId',
  'presetId',
  'optionSets',
  'dryRun', // FOS-4b-2: dry-run-only mode (validate + preview, NO write). Required to carry action bindings.
])

function normalizeTableActionBody(body = {}, allowedKeys = VALID_TABLE_ACTION_DRY_RUN_BODY_KEYS) {
  if (!isPlainObject(body)) {
    throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', 'request body must be an object')
  }
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return body
}

function normalizeCustomerPackBody(body = {}, allowedKeys = VALID_EMPTY_REQUEST_KEYS) {
  if (!isPlainObject(body)) {
    throw new HttpRouteError(400, 'CUSTOMER_PACK_REQUEST_INVALID', 'request body must be an object')
  }
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      throw new HttpRouteError(400, 'CUSTOMER_PACK_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return body
}

function normalizeC6WriteDryRunBody(body = {}) {
  if (!isPlainObject(body)) {
    throw new HttpRouteError(400, 'C6_WRITE_DRY_RUN_REQUEST_INVALID', 'request body must be an object')
  }
  for (const key of Object.keys(body)) {
    if (!VALID_C6_WRITE_DRY_RUN_BODY_KEYS.has(key)) {
      throw new HttpRouteError(400, 'C6_WRITE_DRY_RUN_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(body.tenantId),
    workspaceId: firstString(body.workspaceId),
    maxRows: body.maxRows,
  }
}

function normalizeTemplateInstantiateBody(body = {}) {
  if (!isPlainObject(body)) {
    throw new HttpRouteError(400, 'TEMPLATE_INSTANTIATE_REQUEST_INVALID', 'request body must be an object')
  }
  for (const key of Object.keys(body)) {
    if (!VALID_TEMPLATE_INSTANTIATE_BODY_KEYS.has(key)) {
      throw new HttpRouteError(400, 'TEMPLATE_INSTANTIATE_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(body.tenantId),
    workspaceId: firstString(body.workspaceId),
    targetSystemId: firstString(body.targetSystemId),
    sourceSystemId: firstString(body.sourceSystemId),
    pipelineName: firstString(body.pipelineName),
  }
}

function normalizeC6WriteApplyBody(body = {}) {
  if (!isPlainObject(body)) {
    throw new HttpRouteError(400, 'C6_WRITE_APPLY_REQUEST_INVALID', 'request body must be an object')
  }
  for (const key of Object.keys(body)) {
    if (!VALID_C6_WRITE_APPLY_BODY_KEYS.has(key)) {
      throw new HttpRouteError(400, 'C6_WRITE_APPLY_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  const confirm = body.confirm === undefined || body.confirm === null ? {} : body.confirm
  if (!isPlainObject(confirm)) {
    throw new HttpRouteError(400, 'C6_WRITE_APPLY_REQUEST_INVALID', 'confirm must be an object', { field: 'confirm' })
  }
  for (const key of Object.keys(confirm)) {
    if (!VALID_C6_WRITE_APPLY_CONFIRM_KEYS.has(key)) {
      throw new HttpRouteError(400, 'C6_WRITE_APPLY_REQUEST_INVALID', `unsupported confirm field: ${key}`, { field: `confirm.${key}` })
    }
  }
  const dryRunToken = firstString(confirm.dryRunToken)
  if (!dryRunToken) {
    throw new HttpRouteError(400, 'C6_WRITE_DRY_RUN_TOKEN_REQUIRED', 'dryRunToken is required for apply', { field: 'confirm.dryRunToken' })
  }
  return {
    tenantId: firstString(body.tenantId),
    workspaceId: firstString(body.workspaceId),
    confirm: {
      dryRunToken,
    },
  }
}

// S1b-3: resolve the C6 write-source + profile + flat planner target config SERVER-SIDE by
// target kind. The profile is NEVER taken from the request — it IS the per-kind safety policy.
// metasheet:multitable rides the same C6 dry-run->apply lifecycle via its own-sheet raw
// write-source (zero external write); any other (default) target uses the host SQL write
// facade unchanged. Used by BOTH the dry-run and apply handlers with identical inputs so the
// apply recompute reproduces the same dry-run revision (the revision fence).
// C6 targets whose write source builds a TARGET ADAPTER, and therefore need credentials on the
// loaded system. Everything else (SQL write-gated, multitable) is served by dataSourceWrites and
// is deliberately loaded config-only.
const ADAPTER_BACKED_C6_TARGET_KINDS = new Set([K3_WISE_C6_WRITE_TARGET_KIND])

function resolveC6WritePlanInputs({ targetSystem, pipeline, context, adapterRegistry, ownerPrincipal, readSourceConfigs, getExternalSystem, instanceDigestOf, governedSheetProbe }) {
  // K3WriteDecision (owner, 20260805): the K3 connector rides the same C6 dry-run->apply
  // lifecycle via its own profile + adapter-backed write source. `enforcedMaxRows` pins the
  // plan-level source read to the profile's frozen cap — a caller-supplied maxRows is
  // OVERRIDDEN for K3 targets (a >cap source read would only ever produce not_applyable).
  if (targetSystem && targetSystem.kind === K3_WISE_C6_WRITE_TARGET_KIND) {
    const flatConfig = deriveK3WiseC6PlannerTargetConfig({
      system: targetSystem,
      object: pipeline.targetObject,
      fieldMappings: pipeline.fieldMappings,
    })
    return {
      planTargetSystem: { ...targetSystem, config: flatConfig },
      dataSourceWrites: createK3WiseC6WriteSource({
        system: targetSystem,
        createAdapter: (system) => adapterRegistry.createAdapter(system, { role: 'target', principal: ownerPrincipal }),
        // B4 consumption scope (owner review 20260805): the approved read binding must belong to
        // one of THIS pipeline's endpoints — source OR target, since the K3 system may
        // legitimately be either or both. (This comment said "source system" through round 9;
        // the code has accepted both since the round-3 relation fix. Corrected — a comment that
        // disagrees with its code is how three earlier defects on this PR hid.)
        //
        // Server-side wiring only, never request-sourced: the values come from the PIPELINE
        // record, and the pipeline is resolved by an exact scope match upstream, so a request
        // claiming a different tenant/workspace does not reach this branch.
        //
        // COVERAGE, STATED EXACTLY (round 11 caught the previous wording overclaiming). The
        // round-10 comment said this property "is asserted in http-routes-plm-k3wise-poc" — it
        // is not, or not fully:
        //   * the test covers the WORKSPACE half only; the tenant half exits earlier through a
        //     different door (403 TENANT_MISMATCH) and is uncovered;
        //   * the test drives its own fake pipeline registry, so the real upstream guard in
        //     `lib/pipelines.cjs` does not execute in it;
        //   * it is not gate-exclusive — neutering the harness's own workspace comparison still
        //     leaves a 404 door standing.
        // What the test DOES prove, and all it proves, is the property that matters here: a
        // spoofed-workspace request reaches ZERO B4 lookups. The upstream guard's own negative
        // case belongs to `pipelines.test.cjs`, whose fixtures are all single-workspace today —
        // filed as follow-up rather than claimed.
        b4: {
          readSourceConfigs,
          tenantId: pipeline.tenantId,
          workspaceId: pipeline.workspaceId ?? null,
          // The binding must belong to one of THIS pipeline's endpoints (review P2-B1): the K3
          // system may legitimately be the source, the target, or both.
          // OWNER REVIEW 20260806 [P1]: with only the two pipeline endpoints here, the customer's
          // real K3 READ record is neither, so B4 could only ever bind to the TARGET — and the
          // same-instance check then compared the target against ITSELF. The check was structurally
          // incapable of detecting a read/write mismatch no matter how good the comparator was.
          //
          // The write target now DECLARES its paired read record (`config.pairedReadSystemId`), and
          // that one id joins the relation set. This is deliberately narrow: it admits exactly the
          // record the target itself names — not an arbitrary third system — and the binding must
          // still clear the ratified-contract match, the kind gate, and the same-instance check.
          //
          // NOTE this WIDENS #4769's relation check by one target-declared id. That is a change to
          // a ratified gate, made on the owner's explicit instruction to "让 B4 绑定真实
          // read-system，并比较 read/write 两条记录的规范实例身份".
          pipelineSystemIds: [
            pipeline.sourceSystemId,
            pipeline.targetSystemId,
            (targetSystem.config && targetSystem.config.pairedReadSystemId) || null,
          ].filter(Boolean),
          // SAME-INSTANCE CHECK (owner ruling 20260805: "A, bind B4 to the K3-write record").
          // The B4 contract is the material-LIST read contract, and a PROFILE-ARMED record
          // cannot hold list-read config — #4769 makes every readList* key a forbidden overlay,
          // and strips it even when it arrives from the frozen first-party read-smoke preset.
          // So the customer needs TWO K3 records (see delivery MD step 0-b), and with a non-K3
          // pipeline source the read record is neither endpoint. Binding to the TARGET record is
          // therefore the only option that satisfies the relation check.
          //
          // That is only honest while both records address the SAME physical K3. Without this
          // check, "bind to the target" would let one K3's read contract vouch for a DIFFERENT
          // K3's write — exactly the round-3 defect the relation check exists to stop, reopened
          // one level down. The check is fail-closed: it can only refuse bindings the relation
          // check already accepted, never admit new ones.
          targetBaseUrl: (targetSystem.config && targetSystem.config.baseUrl) || '',
          // Scope derived from the PIPELINE record, same as tenantId/workspaceId above — NOT
          // from the request. `scopedInput(req, …)` reads workspaceId from query/params but not
          // the body, so a workspace-scoped pipeline fell out of scope and the lookup returned
          // null, which the fail-closed comparator then read as "different instance".
          // OWNER RULING 20260806 [P1]: identity is (kind, origin, acctId), not origin alone.
          // The digest is computed inside external-systems — the only module holding decrypted
          // credentials — and ONLY the digest crosses this boundary, so the profile never sees
          // acctId. Both legs go through the SAME function, so a digest difference is a difference
          // in (kind, origin, account set) and nothing else.
          //
          // This REPLACES loadSystemById + targetBaseUrl: comparing baseUrls could not see the
          // account set at all, which is what made same-server/different-账套 compare equal.
          // `externalSystems` is NOT in this function's scope — only what the call sites inject is.
          // The first version referenced it here and every C6 dry-run died with a ReferenceError
          // that surfaced as "the route never consulted the read-source store", i.e. the gate
          // vanished rather than failing loudly. Injected like getExternalSystem is.
          instanceDigestOf: typeof instanceDigestOf === 'function'
            ? (id) => instanceDigestOf({
              id, tenantId: pipeline.tenantId, workspaceId: pipeline.workspaceId ?? null,
            })
            : undefined,
          targetSystemId: pipeline.targetSystemId,
        },
      }),
      targetWriteProfile: K3_WISE_C6_WRITE_PROFILE,
      enforcedMaxRows: K3_WISE_C6_MAX_APPLY_ROWS,
    }
  }
  if (targetSystem && targetSystem.kind === MULTITABLE_WRITE_TARGET_KIND) {
    const flatConfig = deriveMultitablePlannerTargetConfig({
      system: targetSystem,
      object: pipeline.targetObject,
      fieldMappings: pipeline.fieldMappings,
    })
    return {
      planTargetSystem: { ...targetSystem, config: flatConfig },
      // Batch-refresh step 4 PR-6: the governed-sheet probe (server-held, from index.cjs services) — the
      // write-source refuses a governed stock-prep sheet in `test()` (before the mint / before any row).
      dataSourceWrites: createMetaSheetMultitableWriteSource({ system: targetSystem, context, governedSheetProbe }),
      targetWriteProfile: MULTITABLE_WRITE_PROFILE,
    }
  }
  // default (data-source:sql-write-gated): host SQL write facade, planner uses its SQL profile.
  return {
    planTargetSystem: targetSystem,
    dataSourceWrites: context && context.api && context.api.dataSourceWrites,
    targetWriteProfile: undefined,
  }
}

function normalizeStockPreparationTargetRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_TARGET_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_STOCK_PREPARATION_TARGET_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_TARGET_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(input.tenantId),
    workspaceId: firstString(input.workspaceId),
    projectId: firstString(input.projectId),
    baseId: firstString(input.baseId),
  }
}

// GHSA-m6qv-2rpf-q7mh step-1 follow-up: WRITE-path input. Same shape as stockPreparationTargetInput, but the
// tenant comes from the AUTHENTICATED principal only (resolveTenantId would honor a request tenantId
// for admins) AND the staging project is derived from that tenant WITHOUT a request projectId
// (resolveIntegrationStagingProjectId returns a request "X:integration-core" VERBATIM). stockPreparationTargetInput
// itself is UNCHANGED — its READ caller keeps today's behavior; whether an audited cross-tenant admin
// READ is desirable is GHSA step 2, decided separately.
// GHSA-m6qv-2rpf-q7mh step-1 follow-up (owner decision A): a stock-preparation WRITE request must NOT
// carry an explicit baseId. After the tenant/projectId steering vectors are closed, baseId is a THIRD,
// independent axis: the host writes meta_sheets.base_id from this value with NO base-ownership check
// (provisioning.ensureSheet INSERTs base_id verbatim), so an explicit baseId parents a structure write
// into ANOTHER tenant's base. baseId is optional — trial provisioning binds no base — so we reject an
// explicit one, fail-closed, BEFORE any provisioning call. A future re-binding must derive a writable
// base from the AUTHENTICATED principal (a host resolveBaseWritable), never trust the request baseId.
function assertNoRequestBaseId(rawInput) {
  if (rawInput && Object.prototype.hasOwnProperty.call(rawInput, 'baseId') && `${rawInput.baseId ?? ''}`.trim() !== '') {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_BASE_ID_NOT_ALLOWED', 'an explicit baseId is not allowed on a stock-preparation write; the target base is derived server-side from the authenticated tenant')
  }
}

function stockPreparationTargetWriteInput(req, rawInput = {}) {
  assertNoRequestBaseId(rawInput)
  const input = normalizeStockPreparationTargetRequest(rawInput)
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
  }
}

// 「把系统表的英文表头改成中文」 — the relabel request has exactly TWO legal shapes:
//   {}                                  the dry run (also `{ apply: false }`)
//   { apply: true, planDigest: 'sha256:<64 hex>' }   the apply of THAT preview
// `apply` must be a real boolean (a string "true" or a 1 is refused rather than coerced), a digest
// without `apply: true` is refused, and `apply: true` without a well-formed digest is refused — so
// the one bit that decides whether anything is written cannot be produced by accident, and cannot be
// produced at all without having looked at a preview. The tables, the target names and the project
// are all server-derived, so any other body key and ANY query key is a steering attempt and is
// refused before the host is asked anything.
const VALID_MANAGED_TABLE_RELABEL_BODY_KEYS = new Set(['apply', 'planDigest'])

function normalizeManagedTableRelabelRequest(req) {
  const body = requestBody(req)
  if (!isPlainObject(body)) {
    throw new HttpRouteError(400, 'MANAGED_TABLE_RELABEL_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(body)) {
    if (!VALID_MANAGED_TABLE_RELABEL_BODY_KEYS.has(key)) {
      throw new HttpRouteError(400, 'MANAGED_TABLE_RELABEL_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  const queryKeys = Object.keys(requestQuery(req))
  if (queryKeys.length > 0) {
    throw new HttpRouteError(400, 'MANAGED_TABLE_RELABEL_REQUEST_INVALID', `unsupported query field: ${queryKeys[0]}`, { field: queryKeys[0] })
  }
  if (Object.prototype.hasOwnProperty.call(body, 'apply') && typeof body.apply !== 'boolean') {
    throw new HttpRouteError(400, 'MANAGED_TABLE_RELABEL_REQUEST_INVALID', 'apply must be a boolean', { field: 'apply' })
  }
  const apply = body.apply === true
  const hasDigest = Object.prototype.hasOwnProperty.call(body, 'planDigest')
  if (hasDigest && !apply) {
    throw new HttpRouteError(400, 'MANAGED_TABLE_RELABEL_REQUEST_INVALID', 'planDigest is only accepted together with apply: true', { field: 'planDigest' })
  }
  if (apply && (typeof body.planDigest !== 'string' || !MANAGED_TABLE_RELABEL_PLAN_DIGEST_PATTERN.test(body.planDigest))) {
    throw new HttpRouteError(400, 'MANAGED_TABLE_RELABEL_REQUEST_INVALID', 'apply requires the planDigest of the preview being confirmed', { field: 'planDigest' })
  }
  return { apply, planDigest: apply ? body.planDigest : null }
}

function stockPreparationTargetInput(req, rawInput = {}) {
  const input = normalizeStockPreparationTargetRequest(rawInput)
  const tenantId = resolveTenantId(req, input)
  const projectId = resolveIntegrationStagingProjectId(tenantId, input.projectId)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    baseId: input.baseId,
  }
}

function optionSetAliasValue(input, errorCode) {
  const aliases = ['optionSets', 'optionSources', 'configInfo'].filter((key) =>
    Object.prototype.hasOwnProperty.call(input, key),
  )
  if (aliases.length > 1) {
    throw new HttpRouteError(400, errorCode, 'use only one option set request field alias', { fields: aliases.sort() })
  }
  return aliases.length === 1 ? input[aliases[0]] : {}
}

function normalizeStockPreparationSandboxTargetRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(input.tenantId),
    workspaceId: firstString(input.workspaceId),
    projectId: firstString(input.projectId),
    baseId: firstString(input.baseId),
    objectId: firstString(input.objectId),
    label: firstString(input.label),
    optionSets: optionSetAliasValue(input, 'STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_INVALID'),
  }
}

// GHSA-m6qv-2rpf-q7mh step-1 follow-up: WRITE-path input. Same shape as stockPreparationSandboxTargetInput, but the
// tenant comes from the AUTHENTICATED principal only (resolveTenantId would honor a request tenantId
// for admins) AND the staging project is derived from that tenant WITHOUT a request projectId
// (resolveIntegrationStagingProjectId returns a request "X:integration-core" VERBATIM). stockPreparationSandboxTargetInput
// itself is UNCHANGED — its READ caller keeps today's behavior; whether an audited cross-tenant admin
// READ is desirable is GHSA step 2, decided separately.
function stockPreparationSandboxTargetWriteInput(req, rawInput = {}) {
  assertNoRequestBaseId(rawInput)
  const input = normalizeStockPreparationSandboxTargetRequest(rawInput)
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    objectId: input.objectId,
    label: input.label,
    optionSets: input.optionSets,
  }
}

function stockPreparationSandboxTargetInput(req, rawInput = {}) {
  const input = normalizeStockPreparationSandboxTargetRequest(rawInput)
  const tenantId = resolveTenantId(req, input)
  const projectId = resolveIntegrationStagingProjectId(tenantId, input.projectId)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    baseId: input.baseId,
    objectId: input.objectId,
    label: input.label,
    optionSets: input.optionSets,
  }
}

function validateStockPreparationSandboxOptionSeedInput(input = {}) {
  const template = sandboxStockPreparationTemplate({ objectId: input.objectId, label: input.label })
  const optionSets = optionSetsFromInput(input.optionSets || {})
  const allowedSourceKeys = new Set(
    template.fields
      .filter((field) => field.type === 'select' && field.optionSource)
      .map((field) => field.optionSource.key),
  )
  const unknownSourceKey = Object.keys(optionSets).find((sourceKey) => !allowedSourceKeys.has(sourceKey))
  if (unknownSourceKey) {
    throw new StockPreparationOptionSyncError(422, 'OPTION_SYNC_UNKNOWN_SOURCE', 'option set source key is not declared by the stock-preparation sandbox template', {
      sourceKey: unknownSourceKey,
      targetObjectIdHash: hashEvidenceValue(template.objectId),
    })
  }
}

function normalizeStockPreparationOptionSyncRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_STOCK_PREPARATION_OPTION_SYNC_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(input.tenantId),
    workspaceId: firstString(input.workspaceId),
    projectId: firstString(input.projectId),
    optionSets: optionSetAliasValue(input, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID'),
  }
}

function stockPreparationOptionSyncInput(req, rawInput = {}) {
  const input = normalizeStockPreparationOptionSyncRequest(rawInput)
  // GHSA-m6qv-2rpf-q7mh step-1 follow-up: WRITE-only face — hardened IN PLACE (no read caller), so
  // no steerable variant survives. Tenant from the AUTHENTICATED principal; staging project derived
  // from it WITHOUT a request projectId (both are steering vectors: resolveTenantId honors a request
  // tenantId for admins, and resolveIntegrationStagingProjectId returns "X:integration-core" verbatim).
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    optionSets: input.optionSets,
  }
}

// #3751 MVP: `objectIds` may arrive as a JSON array (POST body) or a
// comma-separated query string (GET). Collapse to a trimmed string[] or
// undefined (undefined => all 9 MVP tables). The module validates membership.
function normalizeRequestedMvpObjectIds(raw) {
  if (raw === undefined || raw === null) return undefined
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [raw]
  const cleaned = []
  for (const value of list) {
    const objectId = firstString(value)
    if (objectId) cleaned.push(objectId)
  }
  return cleaned.length ? cleaned : undefined
}

function normalizeStockPreparationMvpTargetRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_TARGET_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_STOCK_PREPARATION_MVP_TARGET_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_TARGET_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(input.tenantId),
    workspaceId: firstString(input.workspaceId),
    projectId: firstString(input.projectId),
    baseId: firstString(input.baseId),
    objectIds: normalizeRequestedMvpObjectIds(input.objectIds),
  }
}

// GHSA-m6qv-2rpf-q7mh step-1 follow-up: WRITE-path input. Same shape as stockPreparationMvpTargetInput, but the
// tenant comes from the AUTHENTICATED principal only (resolveTenantId would honor a request tenantId
// for admins) AND the staging project is derived from that tenant WITHOUT a request projectId
// (resolveIntegrationStagingProjectId returns a request "X:integration-core" VERBATIM). stockPreparationMvpTargetInput
// itself is UNCHANGED — its READ caller keeps today's behavior; whether an audited cross-tenant admin
// READ is desirable is GHSA step 2, decided separately.
function stockPreparationMvpTargetWriteInput(req, rawInput = {}) {
  assertNoRequestBaseId(rawInput)
  const input = normalizeStockPreparationMvpTargetRequest(rawInput)
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    objectIds: input.objectIds,
  }
}

// #5721 终审: the MVP repair route's steering wall. Same discipline as assertNoRequestBaseId and the
// T3a ERP auto-persist guard: an explicit tenantId / projectId / baseId anywhere on the request (body,
// query, params) is a steering vector into ANOTHER tenant's table structure, so it is refused 400
// fail-closed BEFORE any host call — never accepted-and-ignored. Only the AUTHENTICATED principal
// decides which `${tenant}:integration-core` project gets repaired.
function assertStockPreparationMvpRepairNoSteering(req, rawInput) {
  const steeringKeys = ['tenantId', 'projectId', 'baseId']
  const steers = (src) =>
    Boolean(src) && typeof src === 'object' && steeringKeys.some((key) => `${src[key] ?? ''}`.trim() !== '')
  if (steers(rawInput) || steers(requestBody(req)) || steers(requestQuery(req)) || steers(requestParams(req))) {
    throw new HttpRouteError(
      400,
      'STOCK_PREPARATION_MVP_REPAIR_STEERING_NOT_ALLOWED',
      'an explicit tenantId/projectId/baseId is not allowed on the MVP repair route; the repaired staging project is derived from the authenticated principal',
    )
  }
}

function normalizeStockPreparationMvpRepairRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_REPAIR_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_STOCK_PREPARATION_MVP_REPAIR_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_REPAIR_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  const objectIds = normalizeRequestedMvpObjectIds(input.objectIds)
  if (input.objectIds !== undefined && input.objectIds !== null && objectIds === undefined) {
    // 反驳 r1: an objectIds key that names NOTHING ([] / [123, null] / '') must not widen into
    // "all 9 MVP tables" — that is the OMITTED-key meaning, and only an omitted key may mean it.
    throw new HttpRouteError(
      400,
      'STOCK_PREPARATION_MVP_REPAIR_REQUEST_INVALID',
      'objectIds must name at least one MVP objectId when present; omit the key to repair every MVP table',
      { field: 'objectIds' },
    )
  }
  return { objectIds }
}

// #5721 终审: WRITE-path input for the MVP repair route. The tenant/project derivation is byte-identical
// to stockPreparationMvpTargetWriteInput (assertNoRequestBaseId, resolveAuthUserTenantId,
// resolveIntegrationStagingProjectId(tenantId, undefined)); the ONE deliberate difference is that a
// request tenantId/projectId is refused rather than allowlisted-and-ignored (see the steering wall).
function stockPreparationMvpRepairInput(req, rawInput = {}) {
  assertNoRequestBaseId(rawInput)
  assertStockPreparationMvpRepairNoSteering(req, rawInput)
  const input = normalizeStockPreparationMvpRepairRequest(rawInput)
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    projectId,
    objectIds: input.objectIds,
  }
}

function stockPreparationMvpTargetInput(req, rawInput = {}) {
  const input = normalizeStockPreparationMvpTargetRequest(rawInput)
  const tenantId = resolveTenantId(req, input)
  const projectId = resolveIntegrationStagingProjectId(tenantId, input.projectId)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    baseId: input.baseId,
    objectIds: input.objectIds,
  }
}

function normalizeStockPreparationMvpOptionSyncRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_OPTION_SYNC_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_STOCK_PREPARATION_MVP_OPTION_SYNC_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_OPTION_SYNC_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    tenantId: firstString(input.tenantId),
    workspaceId: firstString(input.workspaceId),
    projectId: firstString(input.projectId),
    objectIds: normalizeRequestedMvpObjectIds(input.objectIds),
    optionSets: optionSetAliasValue(input, 'STOCK_PREPARATION_MVP_OPTION_SYNC_REQUEST_INVALID'),
  }
}

function stockPreparationMvpOptionSyncInput(req, rawInput = {}) {
  const input = normalizeStockPreparationMvpOptionSyncRequest(rawInput)
  // GHSA-m6qv-2rpf-q7mh step-1 follow-up: WRITE-only face — hardened IN PLACE (no read caller), so
  // no steerable variant survives. Tenant from the AUTHENTICATED principal; staging project derived
  // from it WITHOUT a request projectId (both are steering vectors: resolveTenantId honors a request
  // tenantId for admins, and resolveIntegrationStagingProjectId returns "X:integration-core" verbatim).
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    objectIds: input.objectIds,
    optionSets: input.optionSets,
  }
}

// #3751 MVP: parse the readonly sync-RUN PLAN body against a CLOSED allowlist. Deep validation of the
// plan inputs lives in the orchestrator; this only rejects unknown fields and passes the readonly plan
// inputs through. `projectId` is NOT rewritten to a staging sheet id — it is the PLM business project
// id and must reach the plan row verbatim.
function stockPreparationMvpSyncPlanInput(rawInput = {}) {
  if (!isPlainObject(rawInput)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_SYNC_PLAN_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(rawInput)) {
    if (!VALID_STOCK_PREPARATION_MVP_SYNC_PLAN_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_SYNC_PLAN_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    projectId: rawInput.projectId,
    syncRunId: rawInput.syncRunId,
    snapshotBatchId: rawInput.snapshotBatchId,
    snapshotVersion: rawInput.snapshotVersion,
    sourceSystem: rawInput.sourceSystem,
    expansionResult: rawInput.expansionResult,
    previousSnapshotBatchId: rawInput.previousSnapshotBatchId,
    previousLines: rawInput.previousLines,
    readPlan: rawInput.readPlan,
    defaultDesignUnit: rawInput.defaultDesignUnit,
  }
}

// #3751 MVP: the COMMIT request allowlist is IDENTICAL to the sync-plan allowlist (same body the admin
// previewed with /plan is replayed to /persist). Reuse the frozen key set; a persist-specific error code.
// #4163 T1: `sourceProjectNo` / `projectName` ALSO ride this same body — persist (unlike plan) actually
// consumes them to upsert the project row.
function stockPreparationMvpSyncPersistInput(rawInput = {}) {
  if (!isPlainObject(rawInput)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_SYNC_PERSIST_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(rawInput)) {
    if (!VALID_STOCK_PREPARATION_MVP_SYNC_PLAN_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_MVP_SYNC_PERSIST_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  return {
    projectId: rawInput.projectId,
    syncRunId: rawInput.syncRunId,
    snapshotBatchId: rawInput.snapshotBatchId,
    snapshotVersion: rawInput.snapshotVersion,
    sourceSystem: rawInput.sourceSystem,
    sourceProjectNo: rawInput.sourceProjectNo,
    projectName: rawInput.projectName,
    expansionResult: rawInput.expansionResult,
    previousSnapshotBatchId: rawInput.previousSnapshotBatchId,
    previousLines: rawInput.previousLines,
    readPlan: rawInput.readPlan,
    defaultDesignUnit: rawInput.defaultDesignUnit,
  }
}

function normalizeStockPreparationSourceRunInputs(value, code) {
  if (value === undefined || value === null) return undefined
  if (!isPlainObject(value)) {
    throw new HttpRouteError(400, code, 'source-run inputs must be an object', { field: 'inputs' })
  }
  if (Object.keys(value).some((key) => key !== 'key')) {
    throw new HttpRouteError(400, code, 'source-run inputs contain an unsupported field', { field: 'inputs.<unexpected>' })
  }
  return Object.prototype.hasOwnProperty.call(value, 'key') ? { key: value.key } : {}
}

function normalizeStockPreparationSourceRunBody(rawInput, allowedKeys, code) {
  if (!isPlainObject(rawInput)) {
    throw new HttpRouteError(400, code, 'source-run request must be an object')
  }
  for (const key of Object.keys(rawInput)) {
    if (!allowedKeys.has(key)) {
      throw new HttpRouteError(400, code, 'source-run request contains an unsupported field', { field: '<unexpected>' })
    }
  }
  return {
    tenantId: firstString(rawInput.tenantId),
    workspaceId: firstString(rawInput.workspaceId),
    projectId: firstString(rawInput.projectId),
    sourceProjectNo: firstString(rawInput.sourceProjectNo),
    projectName: firstString(rawInput.projectName),
    readSourceConfigId: firstString(rawInput.readSourceConfigId),
    inputs: normalizeStockPreparationSourceRunInputs(rawInput.inputs, code),
    syncRunId: firstString(rawInput.syncRunId),
    snapshotBatchId: firstString(rawInput.snapshotBatchId),
    snapshotVersion: rawInput.snapshotVersion,
  }
}

// #3751 MVP view 2: parse the readonly snapshot-read query against the CLOSED allowlist. Rejects any
// unknown query field; returns only the tenant/workspace scope + the raw (business) projectId.
function normalizeStockPreparationSnapshotReadQuery(input = {}, code, allowedKeys = VALID_STOCK_PREPARATION_SNAPSHOT_READ_QUERY_KEYS) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, code, 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new HttpRouteError(400, code, `unsupported request field: ${key}`, { field: key })
    }
  }
  const out = {}
  for (const key of allowedKeys) {
    out[key] = firstString(input[key])
  }
  return out
}

// #4163 T1: PROJECT LIST query — tenant/workspace scope only (no business projectId: this route lists
// every synced project, it does not filter rows OF one). `targetProjectId` is the STAGING locator the
// MVP tables were provisioned under, derived from the auth tenant (never request-sourced), via the
// SAME resolveIntegrationStagingProjectId the ensure/readiness/persist routes use.
function stockPreparationProjectListInput(req, rawQuery = {}) {
  const input = normalizeStockPreparationSnapshotReadQuery(rawQuery, 'STOCK_PREPARATION_PROJECT_LIST_REQUEST_INVALID', VALID_STOCK_PREPARATION_PROJECT_LIST_QUERY_KEYS)
  const tenantId = resolveTenantId(req, input)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
  }
}

// LIST: `projectId` is the PLM business project (REQUIRED — it filters + is echoed). `targetProjectId`
// is the STAGING locator the MVP tables were provisioned under, derived from the auth tenant (never
// request-sourced) via the same resolveIntegrationStagingProjectId the ensure/readiness routes use.
function stockPreparationSnapshotBatchListInput(req, rawQuery = {}) {
  const input = normalizeStockPreparationSnapshotReadQuery(rawQuery, 'STOCK_PREPARATION_SNAPSHOT_BATCH_LIST_REQUEST_INVALID')
  const tenantId = resolveTenantId(req, input)
  const businessProjectId = input.projectId
  if (!businessProjectId) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_SNAPSHOT_BATCH_LIST_REQUEST_INVALID', 'projectId is required', { field: 'projectId' })
  }
  return {
    tenantId,
    workspaceId: input.workspaceId,
    businessProjectId,
    targetProjectId: resolveIntegrationStagingProjectId(tenantId, businessProjectId),
  }
}

// DIFF: the batch id rides the PATH. `projectId` query is OPTIONAL (the FE diff call sends none — the
// business project is read from the batch row server-side); `targetProjectId` is the STAGING locator
// derived from the auth tenant.
function stockPreparationSnapshotDiffInput(req, rawQuery = {}) {
  const input = normalizeStockPreparationSnapshotReadQuery(rawQuery, 'STOCK_PREPARATION_SNAPSHOT_DIFF_REQUEST_INVALID', VALID_STOCK_PREPARATION_SNAPSHOT_DIFF_QUERY_KEYS)
  const tenantId = resolveTenantId(req, input)
  const snapshotBatchId = firstString(requestParams(req).snapshotBatchId)
  if (!snapshotBatchId) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_SNAPSHOT_DIFF_REQUEST_INVALID', 'snapshotBatchId is required', { field: 'snapshotBatchId' })
  }
  return {
    tenantId,
    workspaceId: input.workspaceId,
    businessProjectId: input.projectId,
    snapshotBatchId,
    baseSnapshotBatchId: input.baseSnapshotBatchId,
    targetProjectId: resolveIntegrationStagingProjectId(tenantId, input.projectId),
  }
}

// #3751 MVP W3: diff/rows query — DIFF keys + the two ENUM filters, gated against the engine's frozen
// vocabularies at the route (values-free 400 with the field name only).
function stockPreparationSnapshotDiffRowsInput(req, rawQuery = {}) {
  const input = normalizeStockPreparationSnapshotReadQuery(rawQuery, 'STOCK_PREPARATION_SNAPSHOT_DIFF_ROWS_REQUEST_INVALID', VALID_STOCK_PREPARATION_SNAPSHOT_DIFF_ROWS_QUERY_KEYS)
  const tenantId = resolveTenantId(req, input)
  const snapshotBatchId = firstString(requestParams(req).snapshotBatchId)
  if (!snapshotBatchId) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_SNAPSHOT_DIFF_ROWS_REQUEST_INVALID', 'snapshotBatchId is required', { field: 'snapshotBatchId' })
  }
  if (input.reviewStatus && !Object.values(STOCK_PREPARATION_REVIEW_STATUSES).includes(input.reviewStatus)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_SNAPSHOT_DIFF_ROWS_REQUEST_INVALID', 'reviewStatus must be one of the review-status vocabulary', { field: 'reviewStatus' })
  }
  if (input.diffType && !Object.values(STOCK_PREPARATION_DIFF_TYPES).includes(input.diffType)) {
    throw new HttpRouteError(400, 'STOCK_PREPARATION_SNAPSHOT_DIFF_ROWS_REQUEST_INVALID', 'diffType must be one of the diff-type vocabulary', { field: 'diffType' })
  }
  return {
    tenantId,
    workspaceId: input.workspaceId,
    businessProjectId: input.projectId,
    snapshotBatchId,
    baseSnapshotBatchId: input.baseSnapshotBatchId,
    reviewStatus: input.reviewStatus,
    diffType: input.diffType,
    targetProjectId: resolveIntegrationStagingProjectId(tenantId, input.projectId),
  }
}

// #3751 MVP W3 (confirm reads): shared parse for the four read routes. `projectId` is REQUIRED on
// every one (FE always sends it; #4002-LIST parity) even where the table is tenant-scoped.
function stockPreparationConfirmReadInput(req, rawQuery, allowedKeys, code) {
  const input = normalizeStockPreparationSnapshotReadQuery(rawQuery, code, allowedKeys)
  const tenantId = resolveTenantId(req, input)
  if (!input.projectId) {
    throw new HttpRouteError(400, code, 'projectId is required', { field: 'projectId' })
  }
  return {
    ...input,
    tenantId,
    targetProjectId: resolveIntegrationStagingProjectId(tenantId, input.projectId),
  }
}

// #3751 MVP W3: parse a confirm-write body against ITS route's closed allowlist. Unknown fields
// (including body-supplied confirmedBy / confirmedAt) are rejected with the field NAME only.
function normalizeStockPreparationConfirmBody(input, allowedKeys, code) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, code, 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      throw new HttpRouteError(400, code, `unsupported request field: ${key}`, { field: key })
    }
  }
  return input
}

function normalizeFieldOptionSyncRequest(input = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'FIELD_OPTION_SYNC_REQUEST_INVALID', 'request must be an object')
  }
  for (const key of Object.keys(input)) {
    if (!VALID_FIELD_OPTION_SYNC_REQUEST_KEYS.has(key)) {
      throw new HttpRouteError(400, 'FIELD_OPTION_SYNC_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
    }
  }
  const presetId = firstString(input.presetId)
  if (!presetId) {
    throw new HttpRouteError(400, 'FIELD_OPTION_SYNC_REQUEST_INVALID', 'presetId is required', { field: 'presetId' })
  }
  return {
    tenantId: firstString(input.tenantId),
    workspaceId: firstString(input.workspaceId),
    projectId: firstString(input.projectId),
    presetId,
    optionSets: isPlainObject(input.optionSets) ? input.optionSets : {},
    dryRun: input.dryRun === true,
  }
}

function fieldOptionSyncInput(req, rawInput = {}) {
  const input = normalizeFieldOptionSyncRequest(rawInput)
  // GHSA-m6qv-2rpf-q7mh step-1 follow-up: WRITE-only face — hardened IN PLACE (no read caller), so
  // no steerable variant survives. Tenant from the AUTHENTICATED principal; staging project derived
  // from it WITHOUT a request projectId (both are steering vectors: resolveTenantId honors a request
  // tenantId for admins, and resolveIntegrationStagingProjectId returns "X:integration-core" verbatim).
  const tenantId = resolveAuthUserTenantId(req)
  const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
  return {
    tenantId,
    workspaceId: input.workspaceId,
    projectId,
    presetId: input.presetId,
    optionSets: input.optionSets,
    dryRun: input.dryRun === true,
  }
}

// FOS-2: resolve a FOS preset from the FOS-1 catalog by presetId (422 on unknown). Returns the
// validated, deep-copied preset (values-free by FOS-1 construction).
function resolveFieldOptionSyncPreset(presetId) {
  const preset = listFieldOptionSyncPresets().find((entry) => entry.presetId === presetId)
  if (!preset) {
    throw new HttpRouteError(422, 'FIELD_OPTION_SYNC_PRESET_UNKNOWN', 'field-option-sync preset is not in the catalog', { presetId })
  }
  return preset
}

// FOS-2: project preset optionFields ({valueField=sourceKey, targetField=field id}) into the kernel's
// optionFields shape ([{ id, optionSource:{ key, type } }]). type is the FOS source kind (metadata only).
function fieldOptionSyncKernelFields(preset) {
  return preset.optionFields.map((field) => ({
    id: field.targetField,
    optionSource: { key: field.valueField, type: preset.sourceKind },
  }))
}

// FOS-4b-2: strip action bindings from option sets before the (option-only) normalizer. Action bindings
// are validated separately via the FOS-4b-1 registry; this keeps the option normalizer free of them.
function stripActionBindingsFromOptionSets(optionSets) {
  const out = {}
  for (const [key, value] of Object.entries(optionSets)) {
    if (!Array.isArray(value)) { out[key] = value; continue }
    out[key] = value.map((option) => {
      if (!isPlainObject(option)) return option
      const { actionBindings, actions, ...rest } = option
      return rest
    })
  }
  return out
}

// FOS-2: values-free per-field evidence for the generic route (no option values/labels, no sheetId).
function summarizeFieldOptionSyncEvidence({ preset, synced, skipped }) {
  return {
    presetId: preset.presetId,
    targetTable: preset.targetTable,
    fields: synced.map((entry) => ({
      field: entry.field,
      sourceKey: entry.optionSource.key,
      optionCount: entry.set.options.length,
    })),
    skipped: skipped.map((entry) => ({
      field: entry.field,
      sourceKey: entry.optionSource.key,
      reason: entry.reason,
    })),
  }
}

function publicStockPreparationTargetResult(result) {
  return {
    ready: result.ready === true,
    mode: result.mode,
    targetBinding: result.target ? cloneJson(result.target) : null,
    evidence: result.evidence,
  }
}

function publicStockPreparationSandboxTargetResult(result) {
  return {
    ready: result.ready === true,
    mode: result.mode,
    targetBindingAvailable: result.target != null,
    // THE BINDING THIS ROUTE JUST CREATED OR VERIFIED — the thing a deployer has to paste into
    // `INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON`. This route IS the sanctioned
    // generator (the 222 window runbook sends operators here), and returning nothing made that
    // instruction impossible to follow: the response carried no sheetId, no fieldIdMap, not even a
    // plaintext objectId.
    //
    // It is the SAME key and shape the canonical sibling has always returned at this same admin tier
    // (publicStockPreparationTargetResult), so this removes an asymmetry rather than opening a door.
    // Nothing here is a disclosure: `objectId` is the caller's own request body, and `sheetId` and
    // every fieldIdMap entry are pure functions of (projectId, objectId) that
    // scripts/ops/stock-preparation-derive-target-binding.mjs prints offline with no auth at all.
    //
    // `evidence` below is deliberately NOT changed: it still hashes the objectId and carries no
    // option values or labels, because that half travels into issue reports while this half is an
    // answer to the admin who just asked.
    targetBinding: result.target ? cloneJson(result.target) : null,
    evidence: result.evidence,
    ...(result.optionSync ? { optionSync: result.optionSync } : {}),
  }
}

function sandboxTargetRouteError(error) {
  if (error instanceof HttpRouteError) return error
  if (error instanceof StockPreparationTargetProvisioningError) {
    const code = error.code || 'TARGET_SANDBOX_PROVISIONING_FAILED'
    if (
      code === 'TARGET_SANDBOX_OBJECT_ID_INVALID' ||
      code === 'TARGET_PROVISIONING_CONFIG_INVALID' ||
      code === 'TARGET_PROVISIONING_PERMISSION_DENIED' ||
      code === 'TARGET_PROVISIONING_API_UNAVAILABLE' ||
      code === 'TARGET_SCHEMA_INCOMPLETE'
    ) {
      return new HttpRouteError(
        Number.isInteger(error.status) ? error.status : 422,
        code,
        error.message || 'sandbox stock-preparation target provisioning failed',
        error.details || {},
      )
    }
  }
  if (error instanceof StockPreparationOptionSyncError) {
    return new HttpRouteError(
      Number.isInteger(error.status) ? error.status : 422,
      error.code || 'TARGET_SANDBOX_OPTION_SYNC_FAILED',
      error.message || 'sandbox stock-preparation target option sync failed',
      error.details || {},
    )
  }
  return new HttpRouteError(
    503,
    'TARGET_SANDBOX_PROVISIONING_FAILED',
    'sandbox stock-preparation target provisioning failed',
    { reason: 'provisioning_failed' },
  )
}

// #5721 终审: the MVP repair route's status projection. Every refusal the verb raises already carries
// its own status (409 MVP_REPAIR_TARGET_ABSENT / 422 MVP_TARGET_OBJECT_ID_INVALID / 409
// REPAIR_CONCURRENT_FIELD_APPEARED / 409 MVP_REPAIR_SCOPE_UNAVAILABLE — the verb's own values-free
// re-cast of the host's status-less MultitableObjectScopeError, 反驳 r1 / …) and passes through
// sendError unchanged. The ONE re-cast: a
// host without the atomic repair runner (runObjectFieldsRepairTransaction) is "this server cannot
// perform the repair" — 501 Not Implemented at the route, on the verb's own code/message/details, so
// an old host is refused explicitly and values-free, never answered 200 as if the table had been
// repaired. The verb keeps its 503 (its unit pin (c2)); only the HTTP face differs.
function mvpRepairRouteError(error) {
  if (error instanceof HttpRouteError) return error
  if (error instanceof StockPreparationTargetProvisioningError && error.code === 'MVP_REPAIR_API_UNAVAILABLE') {
    return new HttpRouteError(
      501,
      'MVP_REPAIR_API_UNAVAILABLE',
      error.message || 'stock-preparation MVP repair requires multitable.provisioning.runObjectFieldsRepairTransaction (atomic repair)',
      error.details || { requiredMethods: ['runObjectFieldsRepairTransaction'] },
    )
  }
  return error
}

// THE BACKGROUND LANE'S OWN CAPS, not the interactive dry-run's. This used to
// copy `action.maxRows` / `maxPages` / `maxReadCount` / `maxElapsedMs`
// verbatim, which meant the background job re-hit the very cap that sent the
// caller here — `max_rows_exceeded`, `authoritative: false`, and the plan route
// then refusing with LARGE_BOM_ARTIFACT_NOT_AUTHORITATIVE. `pageLimit` and
// `maxDepth` stay interactive on purpose: a page SIZE and the BOM tree's depth
// are not scale budgets. See `largeBomBackgroundExpansionCaps` in
// stock-preparation-table-actions.cjs for the precedence and the ceilings.
function largeBomExpansionOptionsForAction(action = {}) {
  const source = isPlainObject(action.source) ? action.source : {}
  const options = {
    readPlan: source.readPlan,
    pageLimit: action.pageLimit,
    maxDepth: action.maxDepth,
    ...largeBomBackgroundExpansionCaps(action),
  }
  for (const key of Object.keys(options)) {
    if (options[key] === undefined || options[key] === null || options[key] === '') delete options[key]
  }
  return options
}

function assertApplyJobMatchesExpansion(applyJob, jobId) {
  if (firstString(applyJob && applyJob.sourceJobId) === firstString(jobId)) return applyJob
  throw new HttpRouteError(404, 'LARGE_BOM_APPLY_JOB_NOT_FOUND', 'large-BOM checkpoint apply job was not found', {
    applyJobIdPresent: Boolean(firstString(applyJob && applyJob.jobId)),
    sourceJobIdPresent: Boolean(firstString(jobId)),
  })
}

function redactDeadLetter(deadLetter, fullPayload = false) {
  if (!deadLetter || typeof deadLetter !== 'object') return deadLetter
  if (fullPayload) {
    return {
      ...deadLetter,
      sourcePayload: sanitizeIntegrationPayload(deadLetter.sourcePayload),
      transformedPayload: sanitizeIntegrationPayload(deadLetter.transformedPayload),
      // Scrub secret-shaped values from the free-text error message at display time too,
      // so pre-fix dead-letters (stored before write-time scrubbing) cannot leak on read.
      errorMessage: scrubSecretStringValue(deadLetter.errorMessage),
      payloadRedacted: true,
    }
  }
  const { sourcePayload: _sourcePayload, transformedPayload: _transformedPayload, ...safe } = deadLetter
  return {
    ...safe,
    errorMessage: scrubSecretStringValue(deadLetter.errorMessage),
    payloadRedacted: true,
  }
}

function redactSystemForTest(system) {
  if (!system || typeof system !== 'object') return system
  return {
    ...system,
    credentials: undefined,
    credentialsEncrypted: undefined,
  }
}

const TEST_CONNECTION_RESULT_KEYS = new Set([
  'ok',
  'status',
  'code',
  'message',
  'authenticated',
  'connected',
])
// Secret-text shapes are no longer maintained here — consolidated into the shared
// scrubber (payload-redaction.cjs `scrubSecretStringValue`). See redactSecretText below.
const DEFAULT_ADAPTER_SUPPORTS = ['testConnection', 'listObjects', 'getSchema', 'read', 'upsert']
const DEFAULT_ADAPTER_ROLES = ['source', 'target', 'bidirectional']
const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

// Route-level secret-text redaction delegates to the shared scrubber
// (payload-redaction.cjs) — single secret-shape source, no second regex set here.
// DSN userinfo now preserves the username and masks only the password
// (scheme://user:[redacted]@host), matching the shared diagnostic-preserving behavior.
const redactSecretText = scrubSecretStringValue

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function describeAdapterKind(kind, adapterMetadata) {
  const metadata = adapterMetadata || {}
  return {
    kind,
    label: metadata.label || kind,
    roles: Array.isArray(metadata.roles) ? [...metadata.roles] : [...DEFAULT_ADAPTER_ROLES],
    supports: Array.isArray(metadata.supports) ? [...metadata.supports] : [...DEFAULT_ADAPTER_SUPPORTS],
    advanced: metadata.advanced === true,
    ...(metadata.guardrails ? { guardrails: cloneJson(metadata.guardrails) } : {}),
  }
}

function assertRelativeTemplatePath(value, field) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field} must be a string`, { field })
  }
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('//')) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field} must be relative to the external-system base URL`, { field })
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed) || trimmed.includes('\\')) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field} must be a safe URL path`, { field })
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function normalizeTemplateSchema(schema, field) {
  if (schema === undefined || schema === null) return []
  if (!Array.isArray(schema)) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field}.schema must be an array`, { field: `${field}.schema` })
  }
  return schema.map((item, index) => {
    if (!isPlainObject(item)) {
      throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field}.schema[${index}] must be an object`, {
        field: `${field}.schema[${index}]`,
      })
    }
    const name = firstString(item.name)
    if (!name) {
      throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field}.schema[${index}].name is required`, {
        field: `${field}.schema[${index}].name`,
      })
    }
    return {
      ...sanitizeIntegrationPayload(item),
      name,
      label: firstString(item.label) || name,
      type: firstString(item.type) || 'string',
      required: item.required === true,
    }
  })
}

function normalizeDocumentTemplate(template, index) {
  const field = `config.documentTemplates[${index}]`
  if (!isPlainObject(template)) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field} must be an object`, { field })
  }
  const id = firstString(template.id)
  if (!id) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field}.id is required`, { field: `${field}.id` })
  }
  const label = firstString(template.label)
  if (!label) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field}.label is required`, { field: `${field}.label` })
  }
  const object = firstString(template.object)
  if (!object) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATE', `${field}.object is required`, { field: `${field}.object` })
  }
  const bodyKey = firstString(template.bodyKey) || 'Data'
  const endpointPath = assertRelativeTemplatePath(
    firstString(template.endpointPath, template.savePath, template.path),
    `${field}.endpointPath`,
  )
  const operations = Array.isArray(template.operations) && template.operations.length > 0
    ? template.operations.map((operation) => firstString(operation)).filter(Boolean)
    : ['upsert']
  return {
    id,
    name: object,
    object,
    label,
    operations: operations.length > 0 ? operations : ['upsert'],
    schema: normalizeTemplateSchema(template.schema, field),
    source: 'documentTemplate',
    template: sanitizeIntegrationPayload({
      id,
      version: firstString(template.version),
      bodyKey,
      endpointPath,
      source: 'custom',
    }),
  }
}

function listDocumentTemplates(system) {
  const templates = system && system.config ? system.config.documentTemplates : undefined
  if (templates === undefined || templates === null) return []
  if (!Array.isArray(templates)) {
    throw new HttpRouteError(400, 'INVALID_DOCUMENT_TEMPLATES', 'config.documentTemplates must be an array', {
      field: 'config.documentTemplates',
    })
  }
  return templates.map((template, index) => normalizeDocumentTemplate(template, index))
}

function findDocumentTemplate(system, object) {
  return listDocumentTemplates(system).find((template) => template.object === object || template.name === object) || null
}

function normalizePreviewFieldMappings(value) {
  if (!Array.isArray(value)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'fieldMappings must be an array', { field: 'fieldMappings' })
  }
  return value
}

function normalizePreviewBodyKey(value) {
  const bodyKey = firstString(value) || 'Data'
  if (DANGEROUS_JSON_KEYS.has(bodyKey)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'template.bodyKey is unsafe', { field: 'template.bodyKey' })
  }
  if (/[\u0000-\u001F\u007F]/.test(bodyKey)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'template.bodyKey must be a safe JSON key', { field: 'template.bodyKey' })
  }
  return bodyKey
}

function normalizePreviewTemplate(value) {
  if (value === undefined || value === null) {
    return {
      bodyKey: 'Data',
      schema: [],
      meta: { bodyKey: 'Data' },
    }
  }
  if (!isPlainObject(value)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'template must be an object', { field: 'template' })
  }
  const endpointPath = assertRelativeTemplatePath(
    firstString(value.endpointPath, value.savePath, value.path),
    'template.endpointPath',
  )
  const bodyKey = normalizePreviewBodyKey(value.bodyKey)
  return {
    bodyKey,
    schema: normalizeTemplateSchema(value.schema, 'template'),
    meta: sanitizeIntegrationPayload({
      id: firstString(value.id),
      version: firstString(value.version),
      documentType: firstString(value.documentType, value.object, value.targetObject),
      bodyKey,
      endpointPath,
    }),
  }
}

function schemaRequiredErrors(record, schema) {
  const errors = []
  for (const field of schema || []) {
    if (field && field.required === true) {
      const value = getPath(record, field.name)
      if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
        errors.push({
          field: field.name,
          code: 'REQUIRED',
          message: `${field.label || field.name} is required`,
          value,
          rule: 'required',
          details: { source: 'template.schema' },
        })
      }
    }
  }
  return errors
}

// projectRecordForTemplate / applyPreviewReferenceShape / normalizePreviewReferenceIdentifier
// moved to the shared K3 Save-body composer (DF-T1-0): the preview now composes
// byte-identically to the adapter Save instead of via a divergent duplicate.

// ---- DF-T1: target payload template preview (shape B — evidence under targetPayloadPreview) ----
const DF_T1_SOURCE_TYPES = new Set(['from_staging', 'from_constant', 'preserve_template', 'from_reference_table'])
const DF_T1_SHAPES = new Set(['scalar', 'object-passthrough', 'by-fnumber', 'by-fid'])
const DF_T1_COMPLETENESS = new Set(['none', 'require-fnumber-fname', 'require-fid-fname'])

function normalizeFieldRules(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'fieldRules must be an array', { field: 'fieldRules' })
  }
  return value.map((rule, index) => {
    if (!isPlainObject(rule)) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `fieldRules[${index}] must be an object`, { field: `fieldRules[${index}]` })
    }
    const targetField = firstString(rule.targetField)
    if (!targetField) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `fieldRules[${index}].targetField is required`, { field: `fieldRules[${index}].targetField` })
    }
    const sourceType = firstString(rule.sourceType) || 'from_staging'
    if (!DF_T1_SOURCE_TYPES.has(sourceType)) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `fieldRules[${index}].sourceType is invalid`, { field: `fieldRules[${index}].sourceType` })
    }
    const shape = firstString(rule.shape) || 'scalar'
    if (!DF_T1_SHAPES.has(shape)) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `fieldRules[${index}].shape is invalid`, { field: `fieldRules[${index}].shape` })
    }
    const completeness = firstString(rule.completeness) || 'none'
    if (!DF_T1_COMPLETENESS.has(completeness)) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `fieldRules[${index}].completeness is invalid`, { field: `fieldRules[${index}].completeness` })
    }
    return {
      targetField,
      sourceType,
      sourceField: firstString(rule.sourceField) || targetField,
      value: rule.value,
      shape,
      completeness,
      required: rule.required === true,
      // DF-T3b-2a: domain selects the mapping index for a from_reference_table rule (else undefined).
      domain: firstString(rule.domain) || undefined,
    }
  })
}

// Reuse the shared composer's reference shaping — never a new K3 shaper (DF-T1 req #3).
function applyDfT1Shape(value, shape) {
  if (shape === 'by-fnumber') return applyReferenceShape(value, { reference: { identifier: 'FNumber' } })
  if (shape === 'by-fid') return applyReferenceShape(value, { reference: { identifier: 'FID' } })
  return value // scalar / object-passthrough → as-is
}

function checkReferenceCompleteness(completeness, value) {
  if (completeness === 'require-fnumber-fname') {
    return isPlainObject(value) && !isBlankValue(value.FNumber) && !isBlankValue(value.FName) ? null : 'require-fnumber-fname'
  }
  if (completeness === 'require-fid-fname') {
    return isPlainObject(value) && !isBlankValue(value.FID) && !isBlankValue(value.FName) ? null : 'require-fid-fname'
  }
  return null
}

// DF-T3b-2b: bindings telling the preview which staging system/object holds each domain's mapping
// sheet. Tenant-scoped (the system is loaded scoped to the request) — the client names a binding, the
// server does the bulk-read. [{ domain, systemId, object }].
function normalizeReferenceMappingSources(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'referenceMappingSources must be an array', { field: 'referenceMappingSources' })
  }
  const seenDomains = new Set()
  return value.map((source, index) => {
    if (!isPlainObject(source)) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `referenceMappingSources[${index}] must be an object`, { field: `referenceMappingSources[${index}]` })
    }
    const domain = firstString(source.domain)
    const systemId = firstString(source.systemId)
    const object = firstString(source.object)
    if (!domain || !systemId || !object) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `referenceMappingSources[${index}] requires domain, systemId, object`, { field: `referenceMappingSources[${index}]` })
    }
    // P2: one sheet per domain (#2036). A duplicate domain is a config error — fail closed rather than
    // silently letting the last binding win (Object.assign would otherwise overwrite).
    if (seenDomains.has(domain)) {
      throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `referenceMappingSources has a duplicate domain: ${domain}`, { field: `referenceMappingSources[${index}].domain` })
    }
    seenDomains.add(domain)
    return { domain, systemId, object }
  })
}

function buildTargetPayloadPreview(input, options = {}) {
  if (!isPlainObject(input.sourceRecord)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'sourceRecord must be an object', { field: 'sourceRecord' })
  }
  // DF-T3b-2a: mapping indexes are SERVER-SIDE only (not from the client body) — passed via options.
  // T3b-2a injects them in tests; T3b-2b will source them from a live mapping-sheet bulk-read.
  const referenceMappingIndexes = isPlainObject(options.referenceMappingIndexes) ? options.referenceMappingIndexes : undefined
  // Reuse the legacy preview's bodyKey guard (rejects __proto__/prototype/constructor and
  // control chars) — DF-T1 must NOT bypass it (P2).
  const bodyKey = normalizePreviewBodyKey(
    firstString(input.bodyKey) || (isPlainObject(input.template) ? firstString(input.template.bodyKey) : null),
  )
  const fieldRules = normalizeFieldRules(input.fieldRules)
  // Preserve whole-object payloadTemplate defaults; rules replace only the declared fields.
  const merged = cloneJson(input.payloadTemplate)
  const fieldProvenance = {}
  const missingRequiredFields = []
  const unresolvedReferenceComponents = []
  const referenceResolutions = [] // DF-T3b-2a: values-free resolution evidence per from_reference_table rule
  for (const rule of fieldRules) {
    if (rule.sourceType === 'preserve_template') {
      fieldProvenance[rule.targetField] = 'template'
    } else {
      let raw
      if (rule.sourceType === 'from_staging') {
        raw = getPath(input.sourceRecord, rule.sourceField)
      } else if (rule.sourceType === 'from_reference_table') {
        // DF-T3b-2a: resolve the material's sourceCode via the injected mapping index for rule.domain,
        // through the SHARED decision fn (so preview ≡ the record materializer). Non-resolved
        // (unresolved/ambiguous/incomplete) → UNRESOLVED sentinel → fail-closed via
        // findUnfilledPlaceholders, identical to the Save side. Evidence is values-free.
        const resolution = resolveReferenceRuleValue(referenceMappingIndexes, rule, getPath(input.sourceRecord, rule.sourceField))
        raw = resolution.value
        referenceResolutions.push({ field: rule.targetField, status: resolution.outcome.status, evidence: resolution.outcome.evidence })
      } else {
        raw = rule.value // from_constant
      }
      fieldProvenance[rule.targetField] = rule.sourceType === 'from_staging' ? 'staging'
        : rule.sourceType === 'from_constant' ? 'constant' : 'reference_table'
      const shaped = applyDfT1Shape(raw, rule.shape)
      if (isBlankValue(shaped)) {
        if (rule.required) missingRequiredFields.push(rule.targetField)
        // leave the template default in place; if it is a placeholder, fail-closed catches it.
      } else {
        setPath(merged, rule.targetField, shaped)
      }
    }
    const finalValue = getPath(merged, rule.targetField)
    if (rule.required && isBlankValue(finalValue) && !missingRequiredFields.includes(rule.targetField)) {
      missingRequiredFields.push(rule.targetField)
    }
    const incomplete = checkReferenceCompleteness(rule.completeness, finalValue)
    if (incomplete) unresolvedReferenceComponents.push({ field: rule.targetField, rule: incomplete })
  }

  const payload = { [bodyKey]: cloneJson(merged) }
  // Same placeholder DETECTION + CODE as the Save path (shared composer findUnfilledPlaceholders).
  const placeholderErrors = findUnfilledPlaceholders(payload).map((path) => ({
    field: path,
    code: 'K3_WISE_PRESET_PLACEHOLDER_UNFILLED',
    message: `unfilled template placeholder at ${path}`,
  }))
  // DF-T1.5: when the workbench UI path supplied fieldMappings, the DF-T1 branch ran the same
  // transform + (non-required) validation the legacy pipeline runs and passes the errors through
  // here, so the preview reflects the real pipeline. Runbook callers omit fieldMappings → both
  // stay [] (shape B). required stays owned by the fieldRules (missingRequiredFields).
  const transformErrors = (Array.isArray(input.transformErrors) ? input.transformErrors : []).map((e) => cloneJson(e))
  const validationErrors = (Array.isArray(input.validationErrors) ? input.validationErrors : []).map((e) => cloneJson(e))
  const errors = [
    ...transformErrors,
    ...validationErrors,
    ...placeholderErrors,
    ...missingRequiredFields.map((field) => ({ field, code: 'REQUIRED', message: `${field} is required` })),
    ...unresolvedReferenceComponents.map((u) => ({ field: u.field, code: 'INCOMPLETE_REFERENCE', message: `${u.field} requires ${u.rule}` })),
  ].map((e) => cloneJson(e))

  const response = sanitizeIntegrationPayload({
    valid: errors.length === 0,
    payload,
    targetRecord: cloneJson(merged),
    errors,
    placeholderErrors: placeholderErrors.map((e) => cloneJson(e)),
    // Shape-B: schemaErrors stays []. transformErrors/validationErrors are populated only when
    // fieldMappings were supplied (the UI path); runbook callers (no fieldMappings) keep them []
    // (P2). required is owned by the fieldRules (missingRequiredFields), not validationErrors.
    transformErrors,
    validationErrors,
    schemaErrors: [],
    targetPayloadPreview: {
      eligibleForSaveOnly: errors.length === 0,
      unresolvedPlaceholders: placeholderErrors.map((e) => e.field),
      unresolvedReferenceComponents: cloneJson(unresolvedReferenceComponents),
      missingRequiredFields: cloneJson(missingRequiredFields),
      fieldProvenance: cloneJson(fieldProvenance),
      // DF-T3b-2a: values-free per-reference resolution evidence (field/domain/sourceCode-presence/
      // error-type only — never customer values). Empty unless from_reference_table rules ran.
      referenceResolutions: cloneJson(referenceResolutions),
      compositionSource: 'k3-save-body-composer',
    },
  })
  // Redaction self-check: no secret-shaped value survived the sanitizer (DF-T1 req #4).
  const serialized = JSON.stringify(response)
  response.targetPayloadPreview.redactionSelfCheck = {
    applied: true,
    clean: serialized === scrubSecretStringValue(serialized),
  }
  return response
}

function buildTemplatePreview(input, options = {}) {
  if (!isPlainObject(input)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'input must be an object')
  }
  // DF-T1: target payload template mode (payloadTemplate + fieldRules). DF-T1 evidence is
  // namespaced under `targetPayloadPreview`; the legacy fieldMappings/schema preview is unchanged
  // and never carries that field (DF-T1 req #1, #2).
  if (Object.prototype.hasOwnProperty.call(input, 'payloadTemplate') && !isPlainObject(input.payloadTemplate)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'payloadTemplate must be an object', { field: 'payloadTemplate' })
  }
  if (isPlainObject(input.payloadTemplate)) {
    // DF-T1.5 reachability wire: when fieldMappings are provided (the workbench UI path), run the
    // SAME transform the legacy pipeline runs and compose from the TRANSFORMED record (keyed by
    // target field) so the DF-T1 preview predicts the real Save body, not raw staging values.
    // Derived fieldRules use sourceField = targetField. Callers that omit fieldMappings (operator
    // runbook evidence with a target-shaped sourceRecord) keep reading raw — same shape, two callers.
    const rawMappings = Array.isArray(input.fieldMappings) ? input.fieldMappings : []
    if (rawMappings.length > 0) {
      const fieldMappings = normalizePreviewFieldMappings(rawMappings)
      const transformed = transformRecord(input.sourceRecord, fieldMappings)
      // Run the SAME validation the legacy pipeline runs — but strip `required` from the mappings:
      // required is already enforced by the derived fieldRules (missingRequiredFields), so this avoids
      // double-counting while still surfacing non-required validations (min/max/regex/...) that the
      // pipeline would reject. Closes the residual "green DF-T1 preview but pipeline rejects" gap.
      const nonRequiredMappings = fieldMappings.map((mapping) => ({
        ...mapping,
        validation: Array.isArray(mapping.validation) ? mapping.validation.filter((rule) => rule && rule.type !== 'required') : [],
      }))
      const validation = transformed.ok ? validateRecord(transformed.value, nonRequiredMappings) : { errors: [] }
      // transformed.value is always an object (the legacy path projects it even when !ok); the errors
      // carry the bad news and are surfaced via transformErrors / validationErrors below.
      return buildTargetPayloadPreview({
        ...input,
        sourceRecord: transformed.value,
        transformErrors: transformed.errors,
        validationErrors: validation.errors,
      }, options)
    }
    return buildTargetPayloadPreview(input, options)
  }
  if (!isPlainObject(input.sourceRecord)) {
    throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', 'sourceRecord must be an object', { field: 'sourceRecord' })
  }
  const fieldMappings = normalizePreviewFieldMappings(input.fieldMappings)
  const template = normalizePreviewTemplate(input.template)
  const transformed = transformRecord(input.sourceRecord, fieldMappings)
  const validation = transformed.ok ? validateRecord(transformed.value, fieldMappings) : { ok: true, valid: true, errors: [] }
  const requiredErrors = transformed.ok ? schemaRequiredErrors(transformed.value, template.schema) : []
  // Compose through the shared composer (same projection + reference shaping + drop-blank the
  // adapter Save uses). template carries .schema + .bodyKey, so it serves as the objectConfig.
  const targetRecord = projectRecordForBody(transformed.value, template)
  const payload = {
    [template.bodyKey]: cloneJson(targetRecord),
  }
  // Same placeholder DETECTION as the Save path; the preview's disposition is valid:false
  // (the Save path throws). A clean preview therefore cannot hide a placeholder the Save rejects.
  // Same error CODE as the Save path's throw, so an operator can correlate a preview-detected
  // placeholder with the Save-side failure that would follow.
  const placeholderErrors = findUnfilledPlaceholders(payload).map((path) => ({
    field: path,
    code: 'K3_WISE_PRESET_PLACEHOLDER_UNFILLED',
    message: `unfilled template placeholder at ${path}`,
  }))
  const errors = [
    ...transformed.errors,
    ...validation.errors,
    ...requiredErrors,
    ...placeholderErrors,
  ].map((error) => cloneJson(error))
  return sanitizeIntegrationPayload({
    valid: errors.length === 0,
    payload,
    targetRecord: cloneJson(targetRecord),
    errors,
    transformErrors: transformed.errors.map((error) => cloneJson(error)),
    validationErrors: validation.errors.map((error) => cloneJson(error)),
    schemaErrors: requiredErrors.map((error) => cloneJson(error)),
    placeholderErrors: placeholderErrors.map((error) => cloneJson(error)),
    template: template.meta,
  })
}

function sanitizeTestConnectionResult(result) {
  const safe = {}
  for (const key of TEST_CONNECTION_RESULT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(result, key)) continue
    const value = result[key]
    safe[key] = typeof value === 'string' ? redactSecretText(value) : value
  }
  return safe
}

function normalizeTestConnectionResult(result) {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return sanitizeTestConnectionResult(result)
  }
  return {
    ok: result !== false,
  }
}

function testConnectionErrorResult(error) {
  return {
    ok: false,
    code: error && (error.code || error.name) ? String(error.code || error.name) : 'TEST_CONNECTION_FAILED',
    message: redactSecretText(error && error.message ? error.message : String(error)),
  }
}

function resolveTestedStatus(system, result) {
  if (!result || result.ok !== true) return 'error'
  // A connection test must not silently enable an intentionally inactive
  // external system. It only clears a previous error status after success.
  if (system && system.status === 'inactive') return 'inactive'
  return 'active'
}

function resolveTestError(result) {
  if (result && result.ok === true) return null
  return firstString(
    result && typeof result.message === 'string' ? redactSecretText(result.message) : result && result.message,
    result && typeof result.code === 'string' ? redactSecretText(result.code) : result && result.code,
    'connection test failed',
  )
}

async function persistExternalSystemTestResult(externalSystems, req, system, result) {
  if (!system || !system.id || !system.name || !system.kind) return null
  const update = scopedInput(req, {
    id: system.id,
    name: system.name,
    kind: system.kind,
    role: system.role || 'bidirectional',
    projectId: system.projectId,
    status: resolveTestedStatus(system, result),
    lastTestedAt: new Date().toISOString(),
    lastError: resolveTestError(result),
  })
  // SAVE UNDER THE ROW'S OWN SCOPE, not the caller's workspace hint. The read above
  // (`getExternalSystemForAdapter`) may have reached this row through the registry's tenant-wide
  // fallback (workspace_id IS NULL) while the request still carries a workspace hint. Writes are
  // exact-scope by design and must stay that way (#5471 widened reads only), so persisting under
  // the hint misses `findExisting` and takes the INSERT branch — "connectionId is required" for a
  // canonical SQL binding, a duplicate-id insert for everything else — and the tested status never
  // lands. The loaded system carries the scope it was actually matched under; write exactly there.
  // A registry that does not report a scope (test doubles) keeps the request scope as before.
  if (system.workspaceId !== undefined) update.workspaceId = system.workspaceId ?? null
  return externalSystems.upsertExternalSystem(update)
}

// S2-c: map read-source-config store errors to HTTP, keeping the payload values-free — the S1
// validator's { code, field, reason } tuples ride through untouched; nothing echoes the submitted
// config, a path, or a key.
function mapReadSourceConfigError(error) {
  if (error instanceof ReadSourceConfigValidationError) {
    // S1 tuples are values-free EXCEPT the unexpected-field case, where `field` is the raw
    // caller-supplied key name (could be URL/secret-shaped). Coarsen it here at the route boundary;
    // the S1 validator itself stays untouched.
    let details = error.details
    if (details && Array.isArray(details.errors)) {
      details = {
        ...details,
        errors: details.errors.map((entry) => (
          entry && entry.code === 'READ_SOURCE_UNEXPECTED_FIELD' ? { ...entry, field: '(unexpected)' } : entry
        )),
      }
    }
    return new HttpRouteError(400, 'READ_SOURCE_CONFIG_INVALID', 'read-source config is invalid', details)
  }
  if (error instanceof ReadSourceConfigNotFoundError) {
    return new HttpRouteError(404, 'READ_SOURCE_CONFIG_NOT_FOUND', 'read-source config not found')
  }
  if (error instanceof ReadSourceConfigNotApprovedError) {
    // Fail-closed runtime gate: draft/retired versions are not consumable. Coarse status enum only.
    return new HttpRouteError(409, 'READ_SOURCE_CONFIG_NOT_APPROVED', 'read-source config version is not approved', { status: error.details && error.details.status })
  }
  if (error instanceof ReadSourceConfigConflictError) {
    return new HttpRouteError(409, 'READ_SOURCE_CONFIG_STATUS_CONFLICT', 'read-source config status transition is not allowed', error.details)
  }
  return error
}

// C-R4-1: map composition config store errors to HTTP, values-free — the C-R1 validator's
// { code, field, reason } tuples ride through untouched; nothing echoes the submitted config, a step
// config id, a host, or a key. Mirrors mapReadSourceConfigError.
function mapReadSourceCompositionConfigError(error) {
  if (error instanceof ReadSourceCompositionConfigValidationError) {
    // The C-R1 validator uses fixed markers for unexpected keys ('(unexpected)' / 'steps.N.(unexpected)'),
    // so no raw caller key rides in field — the tuples are already values-free; pass them through.
    return new HttpRouteError(400, 'READ_SOURCE_COMPOSITION_CONFIG_INVALID', 'read-source composition config is invalid', error.details)
  }
  if (error instanceof ReadSourceCompositionConfigNotFoundError) {
    return new HttpRouteError(404, 'READ_SOURCE_COMPOSITION_CONFIG_NOT_FOUND', 'read-source composition config not found')
  }
  if (error instanceof ReadSourceCompositionConfigNotApprovedError) {
    return new HttpRouteError(409, 'READ_SOURCE_COMPOSITION_CONFIG_NOT_APPROVED', 'read-source composition config version is not approved', { status: error.details && error.details.status })
  }
  if (error instanceof ReadSourceCompositionConfigConflictError) {
    return new HttpRouteError(409, 'READ_SOURCE_COMPOSITION_CONFIG_STATUS_CONFLICT', 'read-source composition config status transition is not allowed', error.details)
  }
  return error
}

// BA-APPLY-2a: map bridge-agent checklist store errors to HTTP, values-free — the contract
// validator's { code, field, reason } tuples ride through untouched (field is always a structural
// path, never a submitted object/field-key value). Mirrors mapReadSourceConfigError.
function mapBridgeAgentChecklistError(error) {
  if (error instanceof BridgeAgentChecklistValidationError) {
    return new HttpRouteError(400, 'BRIDGE_AGENT_CHECKLIST_INVALID', 'bridge-agent checklist is invalid', error.details)
  }
  if (error instanceof BridgeAgentChecklistNotFoundError) {
    return new HttpRouteError(404, 'BRIDGE_AGENT_CHECKLIST_NOT_FOUND', 'bridge-agent checklist not found')
  }
  if (error instanceof BridgeAgentChecklistNotApprovedError) {
    // Fail-closed approval gate: a draft/retired checklist is not fetchable by the apply consumer.
    return new HttpRouteError(409, 'BRIDGE_AGENT_CHECKLIST_NOT_APPROVED', 'bridge-agent checklist is not approved', { status: error.details && error.details.status })
  }
  if (error instanceof BridgeAgentChecklistConflictError) {
    return new HttpRouteError(409, 'BRIDGE_AGENT_CHECKLIST_STATUS_CONFLICT', 'bridge-agent checklist status transition is not allowed', error.details)
  }
  return error
}

function createHandlers(services, options = {}) {
  function requireService(name, methods) {
    const service = services[name]
    if (!service) throw new Error(`registerIntegrationRoutes: ${name} is required`)
    for (const method of methods) {
      if (typeof service[method] !== 'function') {
        throw new Error(`registerIntegrationRoutes: ${name}.${method} is required`)
      }
    }
    return service
  }

  // G4/M2 (#5553 §3): `getExternalSystemForAdapter` is a HARD registration dependency, not an
  // optional capability. Before this line every adapter load point read
  //   typeof externalSystems.getExternalSystemForAdapter === 'function' ? ForAdapter : getExternalSystem
  // so a services object that simply omitted the accessor silently downgraded EVERY credential load
  // to the credential-stripped PUBLIC projection — with no error, no log, and no failing test. That
  // is the #5538 shape: the guard held only because each call site remembered to ask for it.
  // Requiring it here makes the omission unrepresentable at mount time instead of invisible at
  // request time. Registration is the right place: it runs once, before any route can be called.
  const externalSystems = requireService('externalSystemRegistry', ['upsertExternalSystem', 'getExternalSystem', 'getExternalSystemForAdapter', 'deleteExternalSystem', 'listExternalSystems'])
  // W5b (#3890): the stock-prep audit store is OPTIONAL at registration (environments without the
  // SQL db can still register read routes), but every W5b human-decision write fails closed without
  // it — an unaudited confirm/generation/resolve is refused, not silently allowed. System-sync
  // persists instead carry their immutable run record inside the same unit of work.
  const stockPreparationAudit = services.stockPreparationAuditStore || null
  // ONE PER REGISTRATION — not per request, and not module-global. In production `createHandlers`
  // runs once, so this is one small bounded memo for the process; in the suites it runs per mount,
  // so no test can be answered out of another test's window. It holds pull-target SCAN RESULTS keyed
  // by an already-proved-own sheet id; the module that owns it explains why that is safe. Only the
  // `?includePullTargets=1` path ever puts anything in it, because that is the only path that scans.
  const pullTargetScanCache = createPullTargetScanCache()
  async function projectDirectoryScanContext(tenantId, projectNos = [], boundTarget = null) {
    const deletion = services.stockPreparationProjectDelete
    if (!deletion?.deletionSnapshot) {
      return { cache: projectWriterActivityRequired() ? null : pullTargetScanCache, deleted: [] }
    }
    try {
      const { version, deleted } = await deletion.deletionSnapshot({ tenantId, projectNos, boundTarget })
      return { cache: { resolve: (key, run) => pullTargetScanCache.resolve(JSON.stringify([tenantId, version, key]), run) }, deleted }
    } catch {
      // An unreadable audit or ambiguous project must neither erase local history nor serve a stale scan.
      return { cache: null, deleted: [] }
    }
  }

  // NO ROUTE FORWARDS A CALLER'S RAW `?workspaceId` INTO THE AUDIT TRAIL.
//
// `workspace_id` is a plain nullable TEXT column on that table, and the store cannot shape-gate it
// (see stock-preparation-audit-store.cjs: gating a caller column turns a completed write into an
// unaudited 422, and turns a legitimate free-text project number into a refused export). So the
// discipline lives here instead, and it is one sentence: this plugin has NO workspace registry to
// validate a caller-supplied workspace against, so it selects nothing from one. `workspaceId` stays
// in the query allowlists for shape compatibility — a client that sends it is not 400'd — and it
// steers nothing, exactly like `tenantId` on the operator surfaces.
//
// Before this rule, `?workspaceId=<a project number>` was enough to put a customer business value on
// a trail whose entire claim is that it carries none, on any of twelve routes.
function requireStockPreparationAudit() {
    if (!stockPreparationAudit || typeof stockPreparationAudit.append !== 'function') {
      throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store is not available; writes are refused without an audit trail')
    }
    return stockPreparationAudit
  }
  // 工作台里选源 (migration 079): the persisted source binding. Optional at REGISTRATION for the same
  // reason the audit store is — an environment without the SQL db must still be able to register
  // routes, and a deployment that never binds anything keeps resolving the env default forever.
  //
  // NOT optional where it matters. Its two ROUTES fail closed without it (an admin must never be
  // shown a picker whose Save silently lands nowhere), and — more importantly — the RESOLVER below
  // is only wired when the store exists. Those two facts are the same fact: if the store is absent
  // there is no override to read, so the action resolves the env default exactly as it did before
  // this line existed. Absence degrades to the OLD behaviour, never to a wrong source.
  const stockPreparationSourceBinding = services.stockPreparationSourceBindingStore || null
  function requireStockPreparationSourceBinding() {
    if (!stockPreparationSourceBinding
      || typeof stockPreparationSourceBinding.get !== 'function'
      || typeof stockPreparationSourceBinding.set !== 'function') {
      throw new HttpRouteError(501, 'SOURCE_BINDING_STORE_UNAVAILABLE', 'stock-preparation source binding store is not available; the source cannot be read or changed here')
    }
    return stockPreparationSourceBinding
  }
  // Customer-pack install LEDGER. Optional at registration, exactly like the audit store above: an
  // environment without the SQL db still registers the read/dry-run routes. The INSTALL route,
  // however, fails closed without it — an install whose columns cannot be enumerated afterwards is
  // the very gap this line exists to close, so writing one unrecorded is refused, not allowed
  // silently. The refresh seam treats its absence as "no pack-aware information" (legacy bands).
  const stockPreparationPackInstalls = services.stockPreparationPackInstallStore || null
  function requireStockPreparationPackInstalls() {
    if (!stockPreparationPackInstalls || typeof stockPreparationPackInstalls.recordInstall !== 'function') {
      throw new HttpRouteError(501, 'CUSTOMER_PACK_LEDGER_UNAVAILABLE', 'customer pack install ledger is not available; installs are refused without it')
    }
    return stockPreparationPackInstalls
  }
  // HG v1.2 PR-A: DB-backed single-active-reconciler lease (migration 077). Optional at
  // registration like the two stores above; the reconcile WRITE fails closed without it — an
  // in-process lock is not a concurrency guarantee, so reconciling without the lease is refused.
  const stockPreparationConfirmationLease = services.stockPreparationConfirmationDecisionLease || null
  function requireConfirmationDecisionReconcileLease() {
    if (!stockPreparationConfirmationLease
      || typeof stockPreparationConfirmationLease.acquire !== 'function'
      || typeof stockPreparationConfirmationLease.release !== 'function') {
      throw new HttpRouteError(501, 'CONFIRMATION_DECISION_RECONCILE_LEASE_UNAVAILABLE', 'confirmation-decision reconcile lease is not available; reconcile is refused without a durable concurrency guarantee')
    }
    return stockPreparationConfirmationLease
  }
  // Batch-refresh phase 0 step 1 (migration 100): the project write lock — one cross-process write
  // lease plus the plan generation per target sheet (R-52). Optional at registration like the
  // lease above; every small apply (and, from the large-lane wiring, every large chunk) fails closed
  // 501 without it. The dry-run consults it when present (precheck + generation bump) and otherwise
  // mints an UNBOUND token, which apply refuses anyway.
  const stockPreparationProjectWriteLock = services.stockPreparationProjectWriteLock || null
  function requireStockPreparationProjectWriteLock() {
    if (!stockPreparationProjectWriteLock
      || typeof stockPreparationProjectWriteLock.withProjectWriteLease !== 'function'
      || typeof stockPreparationProjectWriteLock.bumpGeneration !== 'function'
      || typeof stockPreparationProjectWriteLock.assertNoLiveWriter !== 'function'
      || typeof stockPreparationProjectWriteLock.observeGeneration !== 'function'
      || typeof stockPreparationProjectWriteLock.readGeneration !== 'function') {
      throw new HttpRouteError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the stock-prep project write lock is not available; nothing is written without it')
    }
    return stockPreparationProjectWriteLock
  }
  // Batch-refresh step 4 PR-3a (plan-final §2.8 HR-2): THE REFRESH GOVERNANCE — the reader every planning and
  // writing lane consults, and the continuation store a governed computation reconciles into / an execution is
  // ledgered in (both wired by index.cjs from migrations 102 / 103). Optional at registration like the lock;
  // resolved LAZILY by the handle, so a deployment without them answers 501 by name at consult time — inside
  // the lane, before any source read — and never silently plans the pre-step-4 way (P3-G2).
  const stockPreparationRefreshGovernance = services.stockPreparationRefreshGovernance || null
  const stockPreparationContinuationStore = services.stockPreparationContinuationStore || null
  // 批次标识 BI-1b (migration 105; register R-65): the pull-batch ledger store, read only while the pull-batch switch is on.
  const stockPreparationPullBatchStore = services.stockPreparationPullBatchStore || null
  // Batch-refresh step 6d-1b (migration 107; register R-91): the component ruling ledger (remnant acknowledgements).
  // Optional at registration: absent => the acknowledgement routes 501 by name, the census reads its counts as null and
  // readiness v5's remnant check is ok:false (no enable).
  const stockPreparationComponentRulingStore = services.stockPreparationComponentRulingStore || null
  // Batch-refresh step 6d-2a (migration 108; register R-91): the sheet-repair ledger (run rows with their backup, the
  // one-shot claims). The repair routes touch it only while the repair switch is on; pilot readiness v7 (S6-5b,
  // no_open_sheet_repair_run) and the enable's re-read under its lease READ it whatever the switch says (unwired or
  // unreadable => no enable).
  const stockPreparationSheetRepairStore = services.stockPreparationSheetRepairStore || null
  // Batch-refresh step 4 PR-6: the governed-sheet probe the C6 multitable write-source is built with (index.cjs
  // builds it from the same stores). Absent => the write-source applies its not-wired rule (namespace objects 501).
  const stockPreparationGovernedSheetProbe = services.stockPreparationGovernedSheetProbe || null
  function requireStockPreparationRefreshServices() {
    if (!stockPreparationRefreshGovernance || typeof stockPreparationRefreshGovernance.consult !== 'function'
      || !stockPreparationContinuationStore
      || typeof stockPreparationContinuationStore.reconcileHolds !== 'function'
      || typeof stockPreparationContinuationStore.beginExecution !== 'function'
      || typeof stockPreparationContinuationStore.finishExecution !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREP_REFRESH_STORE_UNAVAILABLE', 'the stock-prep refresh governance is not available on this deployment; nothing is planned or written without it', { reason: 'governance_service' })
    }
    return { governance: stockPreparationRefreshGovernance, store: stockPreparationContinuationStore }
  }
  // Batch-refresh step 4 PR-4: the decision routes need the store's decision transactions, the lock's
  // in-transaction bump and an audit store that appends inside a transaction — each refused 501 by name.
  function requireStockPreparationContinuationDecisions() {
    const { governance, store } = requireStockPreparationRefreshServices()
    for (const method of ['confirmContinuation', 'reconfirmContinuation', 'endContinuation', 'readContinuation', 'readHold', 'readChangePlan', 'confirmChangePlan', 'completeChangeReview']) {
      if (typeof store[method] !== 'function') {
        throw new HttpRouteError(501, 'STOCK_PREP_REFRESH_STORE_UNAVAILABLE', 'the continuation store on this deployment cannot decide; nothing is confirmed or ended without it', { reason: 'decision_store' })
      }
    }
    const lock = requireStockPreparationProjectWriteLock()
    // (PR-8: the review's `assertNoLiveWriter` is already required by requireStockPreparationProjectWriteLock.)
    if (typeof lock.bumpGenerationWithin !== 'function') {
      throw new HttpRouteError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet write lock offers no in-transaction bump; nothing is confirmed or ended without it', { reason: 'bump_within' })
    }
    return { governance, store, lock }
  }
  // The read receipts (U04) live in the plugin's durable storage, like the dry-run tokens. Built once.
  let stockPreparationReadReceiptsCache = null
  function stockPreparationReadReceipts() {
    if (!stockPreparationReadReceiptsCache) {
      stockPreparationReadReceiptsCache = stockPreparationRefreshDecisions.createReadReceiptStore({ storage: context && context.storage })
    }
    return stockPreparationReadReceiptsCache
  }
  /**
   * THE DECISION CONTEXT every refresh route builds, in this order and only here (PR-4, design §13 / §4.4):
   * the PULL gate; the closed body / query allow-list; the typed `confirmProjectNo` (pure, before any await);
   * the host-vouched operator scope (never a header; a tenantless platform admin is refused here); the audit
   * vocabulary probe; the resolved table action (an archived project refuses a WRITE purpose here) and its
   * tenant wall; ONE governance consult (503 unreadable / 409 retargeted or tenant mismatch / 501 unwired).
   */
  // Step 6a-2 (rebaseline (h)): `tier` — the operator-scope tier the route requires (default the PULL tier; close-unverified
  // asks for the ADMIN tier, so a puller's own scope proof is refused there as well as at its gate).
  async function stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose, confirmTyped, auditAction, auditMigration, tier = STOCK_PREP_PULL }) {
    if (!user) throw new HttpRouteError(401, 'UNAUTHENTICATED', 'Authentication required')
    const audit = requireStockPreparationAudit()
    const projectNo = firstString(requestParams(req).projectNo)
    if (!projectNo) throw new HttpRouteError(400, 'PROJECT_NO_REQUIRED', 'projectNo is required', { field: 'projectNo' })
    if (confirmTyped && firstString(input.confirmProjectNo) !== projectNo) {
      throw new HttpRouteError(400, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', 'confirmProjectNo must repeat the project number of the path', { field: 'confirmProjectNo' })
    }
    const scope = await resolveOperatorValueScope({
      user,
      authenticatedTenantId: req.authenticatedTenantId,
      explicitTenantIds: collectExplicitTenantIds(req, input),
      tenantPrincipalDirectory,
      requiredTier: tier,
    })
    await requireStockPreparationAuditVocabulary(audit, auditAction, auditMigration, scope.tenantId)
    const services = requireStockPreparationContinuationDecisions()
    const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
      tenantId: scope.tenantId,
      actionId: PLM_STOCK_PREPARATION_ACTION_ID,
      projectNo,
      targetPurpose,
    }))
    await assertResolvedProjectTargetTenancy(action, scope.tenantId)
    const consult = await refreshGovernanceFor(scope.tenantId).consult({ projectNo, sheetId: action.target.sheetId })
    // Step 5 PR-8 (correction C9): the change-plan page and the review READ THE MAIN SHEET, so the sheet must be proven
    // the caller's own before a single row is read — the table-action wall, UNCONDITIONALLY (the export's own posture;
    // `assertResolvedProjectTargetTenancy` above walls only an overlaid target). Lazy: only those two reads call it.
    const readSheetRows = async () => {
      await assertTableActionTargetBelongsToTenant({
        provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
        targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        target: action.target,
      })
      return tableActionInternals.readExistingStockPreparationRows(getMultitableRecordsApi(), action.target, projectNo, { pullBatchBand: pullBatchBandFor(scope.tenantId, action.target) })
    }
    return Object.freeze({
      scope: Object.freeze({ tenantId: scope.tenantId, sheetId: action.target.sheetId, projectNo }),
      actorId: scope.actorId,
      tenantClaimVerified: scope.tenantClaimVerified,
      action,
      consult,
      store: services.store,
      projectWriteLock: services.lock,
      audit,
      receipts: stockPreparationReadReceipts(),
      readSheetRows,
      // Step 5 PR-8 review fix N1: the pilot marker read ON a decision transaction's handle (PR B's projection with the
      // handle as executor), so the combined change-plan confirm re-decides it under the state-row lock.
      readPilotWithin: typeof services.governance.readPilotWithin === 'function'
        ? (trx) => services.governance.readPilotWithin({ tenantId: scope.tenantId, projectNo, sheetId: action.target.sheetId }, trx)
        : null,
    })
  }
  // Batch-refresh step 6a-2: the recovery routes need the store's recovery methods, the lock's in-transaction holder assert
  // and an audit store that appends inside a transaction — each refused 501 by name (never extended onto the decision
  // routes' own check, which every older binding satisfies).
  function requireStockPreparationRecoveryServices() {
    const { governance, store } = requireStockPreparationRefreshServices()
    for (const method of ['readExecutionForRecovery', 'closeExecution', 'listExecutions']) {
      if (typeof store[method] !== 'function') {
        throw new HttpRouteError(501, 'STOCK_PREP_REFRESH_STORE_UNAVAILABLE', 'the continuation store on this deployment cannot recover an execution', { reason: 'recovery_store' })
      }
    }
    const lock = requireStockPreparationProjectWriteLock()
    if (typeof lock.assertHolderWithin !== 'function') {
      throw new HttpRouteError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet write lock offers no in-transaction holder assert; nothing is recovered without it', { reason: 'holder_within' })
    }
    const audit = requireStockPreparationAudit()
    if (typeof audit.appendWithin !== 'function') {
      throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'the audit store cannot append inside a transaction; nothing is recovered without it', { reason: 'append_within' })
    }
    return { governance, store, lock, audit }
  }
  /**
   * THE RECOVERY (design §3.5 order of operations; S6-2): the advisory prelude (404 / NOT_UNFINISHED before any lock
   * write — a takeover of an abandoned lease is one), the `recovery_verify` lease, B2a and the source adapter as the apply
   * (verify / close only — close-unverified reads the sheet only), ONE lib call, then — after the release, for a close —
   * the `recovery_closed` bump, awaited and best effort (T6-8: `generationBumped: false` never turns a close into an
   * error). The close's audit row rides the close's own transaction (`auditCloseWithin`), the verify page's is appended
   * before the page is answered (`auditVerifyRead`).
   */
  async function runStockPreparationRecovery(req, ctx, { operation, executionId, verifyDigest = null, pageCursor = null, inspectDigest = null, runbookRef = null, acknowledge = null }) {
    const { store, lock, audit } = requireStockPreparationRecoveryServices()
    const { scope, action } = ctx
    const audits = stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT
    const head = executionId ? await store.readExecutionForRecovery({ ...scope, executionId, includeIntent: false }) : null
    if (!head) throw new HttpRouteError(404, STOCK_PREP_REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_FOUND, 'this project has no such execution', { partial: false })
    if (!STOCK_PREP_UNFINISHED_EXECUTION_STATUSES.includes(head.execution.status)) {
      throw new HttpRouteError(409, STOCK_PREP_REFRESH_STORE_ERROR_CODES.EXECUTION_NOT_UNFINISHED, 'this execution is not unfinished; there is nothing to recover', { reason: head.execution.status === 'verified_closed' ? 'verified_closed' : 'execution_finished', partial: false })
    }
    const runbook = operation === 'inspect' || operation === 'close_unverified'
    const parameters = { projectNo: scope.projectNo }
    const recoveryRunId = b2aRunId('refresh-recover')
    const writeScope = sheetWriteScopeKey(action.target.sheetId)
    let answer = null
    await lock.withProjectWriteLease(writeScope, { purpose: 'recovery_verify', runId: recoveryRunId, tenantId: scope.tenantId }, async (projectWriteGuard) => {
      let sourceAdapter
      let b2aSourceObjects
      if (!runbook) {
        const authorized = await assertB2aStockPreparationReadAuthorized(action, parameters, {
          req,
          tenantScope: scope.tenantId,
          purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
          runId: recoveryRunId,
        })
        b2aSourceObjects = authorized.sourceObjects
        sourceAdapter = await loadTableActionSourceAdapter(req, action, { b2aAuthorization: authorized.authorization })
      }
      answer = await recoverStockPreparationExecution({
        operation,
        action,
        parameters,
        tenantId: scope.tenantId,
        executionId,
        verifyDigest,
        pageCursor,
        inspectDigest,
        runbookRef,
        acknowledge,
        sourceAdapter,
        recordsApi: getMultitableRecordsApi(),
        installedFieldProperties: runbook ? undefined : await resolveInstalledFieldProperties(req, action),
        targetFieldExistence: targetFieldExistenceForTenant(scope.tenantId),
        extFieldMapping: stockPreparationExtFieldMapping,
        confirmationDecisionResolver: confirmationDecisionResolverForRequest(req),
        policyStore: context.storage,
        b2aTrialRegistry,
        b2aClaimStore: context.storage,
        b2aOperationClaim,
        b2aRunId: recoveryRunId,
        b2aSourceObjects,
        now: Date.now(),
        refreshGovernance: refreshGovernanceFor(scope.tenantId),
        projectWriteGuard,
        projectWriteRunId: recoveryRunId,
        closedBy: ctx.actorId,
        readSheetRows: ctx.readSheetRows,
        // Rebaseline (c): the HR precedent of the pull-batch holder (reason recovery_close).
        holderWithin: (trx) => lock.assertHolderWithin(trx, projectWriteGuard.scopeKey, { leaseId: projectWriteGuard.hostWriteFence().leaseId, fencingEpoch: projectWriteGuard.fencingEpoch, reason: 'recovery_close' }),
        auditVerifyRead: (detail) => audit.append({
          tenantId: scope.tenantId,
          action: audits.readAction,
          actor: ctx.actorId,
          mode: audits.modes.executionVerifyRead,
          detail: { ...detail, tenantClaimVerified: ctx.tenantClaimVerified === true },
        }),
        auditCloseWithin: (trx, event) => {
          const entry = stockPreparationExecutionRecovery.recoveryCloseAuditEntryOf(event)
          return audit.appendWithin(trx, { tenantId: scope.tenantId, actor: ctx.actorId, ...entry, detail: { ...entry.detail, tenantClaimVerified: ctx.tenantClaimVerified === true } })
        },
        // 批次标识 BI-1b: band + switch + ledger + THIS lease's holder assert (built inside the lease callback).
        pullBatch: pullBatchContextFor(scope.tenantId, action.target, { guard: projectWriteGuard }),
        logger: routeLogger,
      })
    })
    if (!answer || !answer.closed) return answer
    let generationBumped = false
    try {
      await lock.bumpGeneration(writeScope, { reason: 'recovery_closed', tenantId: scope.tenantId })
      generationBumped = true
    } catch (error) {
      if (routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn('[plugin-integration-core] stock-prep recovery: the generation bump after a close failed; the takeover epoch fences older plans regardless', { code: error && typeof error.code === 'string' ? error.code : 'bump_failed' })
      }
    }
    return { operation: answer.operation, ...answer.closed, generationBumped, nextStep: 'preview_again' }
  }
  // THE handle a lane hands `computeDryRun` (built by the lane module, so a direct lib test drives the same
  // code): bound to the lane's OWN tenant (TD-6 — the value its tenant wall and its source read already use),
  // server-held, never request-supplied. Its strict pack read and its source-binding check run under the same
  // tenant, only when the consult answers governed (TD-21 / TD-22).
  function refreshGovernanceFor(tenantId) {
    return createRefreshGovernanceHandle({
      tenantId,
      resolveServices: requireStockPreparationRefreshServices,
      sourceBindingStore: stockPreparationSourceBinding,
      packInstallStore: stockPreparationPackInstalls,
      resolveProvisioning: getPackReadbackProvisioning,
      projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
      defaultObjectId: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId,
      extFieldMapping: stockPreparationExtFieldMapping,
      // Step 5 PR-8 (refutation m2; C08 「每一步的状态、导出结果与审计可见」): a computation that invalidates a confirmed
      // change plan appends ONE values-free `exception_resolve` / `change_plan_invalidated` row ON ITS OWN reconcile
      // transaction (a system event: no actor). Resolved lazily — a deployment without the audit store refuses only
      // that invalidation (501 by name), never an ordinary computation; a missing vocabulary fails the insert (503).
      // Step 6a-1: the same hook carries the self-verifying finish's `execution_self_verified` row — one closed event map.
      auditWithin: (trx, event) => requireStockPreparationAudit().appendWithin(trx, {
        tenantId,
        actor: null,
        ...stockPreparationRefreshDecisions.refreshSystemAuditEntryOf(event),
      }),
    })
  }
  // The large lane refuses every governed project (design §7.1 rows 7-11): governed => 409
  // STOCK_PREP_REFRESH_LARGE_LANE_REFUSED; otherwise the not-governed verdict the chunk hands its writer. Called by the
  // four non-write routes (start, run, plan, approve — PR-3b; the plan records the verdict) right after PR B's pilot
  // gate, and by the chunk's in-lease gate (PR-3a). One consult per call; never a store write.
  async function consultLargeLane({ tenantId, projectNo, sheetId }, lane) {
    const consult = await requireStockPreparationRefreshServices().governance.consult({ tenantId, projectNo, sheetId })
    return largeLaneVerdictOf(consult, lane)
  }
  // PR-5: the derived-state reader of the READ surfaces (board / directory / overview), bound to the proven tenant.
  // `null` when the governance service is not wired: those surfaces then show the `unreadable` state BY NAME (never
  // zero, never "complete"). The FORMAL surfaces — the export and the handoff's terminal hop — go through
  // requireStockPreparationRefreshServices() instead and refuse 501 unwired, like every lane.
  function refreshStateReaderOrNull(tenantId) {
    if (!stockPreparationRefreshGovernance || typeof stockPreparationRefreshGovernance.readRefreshState !== 'function') return null
    return ({ projectNo, sheetId }) => stockPreparationRefreshGovernance.readRefreshState({ tenantId, projectNo, sheetId })
  }
  // PR-5 (design §11): the tenant's OPEN refresh holds by project number — the directory's union count. A store that is
  // not wired or cannot read answers `ready: false`, which the directory surfaces as `ledgerReady: false` (its pending
  // counts cannot be trusted) — never as "no holds".
  async function openHoldCountsFor(tenantId) {
    const store = stockPreparationContinuationStore
    if (!store || typeof store.countOpenHoldsByProjectNo !== 'function') return { ready: false, byProjectNo: new Map() }
    try {
      const counted = await store.countOpenHoldsByProjectNo({ tenantId })
      const ready = Boolean(counted && counted.ok === true && counted.byProjectNo instanceof Map)
      return { ready, byProjectNo: ready ? counted.byProjectNo : new Map() }
    } catch (error) {
      return { ready: false, byProjectNo: new Map() }
    }
  }
  // Pre-pilot fix batch 8(c) (register R-91; PR-9 residual 5): THE DIRECTORY'S PER-ROW REFRESH FACTS for the registry rows
  // (switch on, union opt-in) — so a home card / 项目查询 row never says 「可以导出」 where the formal export refuses.
  // Cost: ONE governed index (the registry's pilot markers + the store's state / relationship / open-hold project
  // numbers: four bounded reads per directory response) and ONE consult per GOVERNED registry row — never per project:
  // on today's build (CONTINUATION_SUPPORT_VERSION 0, no pilot) that is the index alone. `null` (governance or either
  // index read not wired) adds no key (absent, not false); a failed index read is `{ ready: false }` (every registry
  // row `unreadable`); a failed consult is that row's `unreadable` (readRefreshStateForOverview), the rest go on.
  async function directoryRefreshFactsFor(tenantId, projectTargetRows) {
    if (!Array.isArray(projectTargetRows)) return null
    const reader = refreshStateReaderOrNull(tenantId)
    const store = stockPreparationContinuationStore
    const registry = stockPreparationProjectTargets
    if (!reader || !store || typeof store.listGovernedProjectNos !== 'function' || !registry || typeof registry.listPilotStates !== 'function') return null
    let candidates
    try {
      const [pilots, indexed] = [await registry.listPilotStates({ tenantId }), await store.listGovernedProjectNos({ tenantId })]
      if (!Array.isArray(pilots) || !indexed || indexed.ok !== true || !(indexed.projectNos instanceof Set)) return { ready: false, byProjectNo: new Map() }
      candidates = new Set(indexed.projectNos)
      for (const pilot of pilots) if (pilot && pilot.pilot === true && typeof pilot.projectNo === 'string') candidates.add(pilot.projectNo)
    } catch {
      return { ready: false, byProjectNo: new Map() }
    }
    const byProjectNo = new Map()
    for (const row of projectTargetRows) {
      const no = row && typeof row.projectNo === 'string' ? row.projectNo : null
      if (!no || !candidates.has(no) || byProjectNo.has(no)) continue
      const state = await readRefreshStateForOverview(reader, { projectNo: no, sheetId: row.sheetId })
      byProjectNo.set(no, Object.freeze({
        refreshBlocked: refreshBlockedToken(refreshPostureInputOf(state)),
        pendingReviewCount: state && state.readable === true && state.counts && Number.isInteger(state.counts.pendingReviews) ? state.counts.pendingReviews : null,
      }))
    }
    return { ready: true, byProjectNo }
  }
  // PR-5 (design §7.1 row 25, D-17): the handoff's TERMINAL hop is a formal handover and is refused while the
  // project's refresh state is unfinished or unreadable — the ONE predicate the export keys on
  // (`formalSurfaceVerdict`: a not-governed project passes; a governed one only when complete AND settled). The
  // reader's own refusals (409 RETARGETED / TENANT_MISMATCH) propagate.
  // Pre-pilot fix batch 8(d) (register R-91): ONE consult is not enough (PR-5's stated residual — a whole failed run in
  // the consult's snapshot-to-lock-read gap let the chain complete and ping while the export then refused). The hop now
  // runs `runHandoffTerminalGate`: G0 lock generation -> C1 derived state -> (governed only) no lease at G0, and G1 with
  // the same token AND fencing epoch and no lease. A not-governed project keeps today's answer (one consult, allowed).
  // The lock is required (501 by name, like the export). Refusals: 503 unreadable / 409 state | not_settled |
  // lease_in_flight | state_changed, all STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE.
  async function assertHandoffTerminalHopAllowed({ tenantId, projectNo, sheetId }) {
    const services = requireStockPreparationRefreshServices()
    const lock = requireStockPreparationProjectWriteLock()
    const gate = await runHandoffTerminalGate({
      readGeneration: () => lock.readGeneration(sheetWriteScopeKey(sheetId)),
      readRefreshState: () => services.governance.readRefreshState({ tenantId, projectNo, sheetId }),
    })
    if (gate.allowed) return gate.state
    const state = gate.state
    const unreadable = gate.reason === 'unreadable'
    const failure = state && state.unreadable && typeof state.unreadable === 'object' ? state.unreadable : {}
    const moved = gate.reason === 'state_changed'
    throw new HttpRouteError(
      unreadable ? 503 : 409,
      'STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE',
      unreadable
        ? 'the project\'s refresh state could not be read; the final handoff step is refused'
        : (gate.reason === 'lease_in_flight'
          ? 'a pull is writing this sheet or a crashed pull left its lease; the final handoff step is refused — retry after it finishes or run a preview with the pull tier'
          : (moved
            ? 'the project\'s write generation moved while the final handoff step was being checked; nothing was handed over — try again'
            : 'this project has an unfinished refresh state; the final handoff step is refused until it is complete and checked')),
      {
        reason: gate.reason,
        status: state ? state.status : 'unreadable',
        governed: state ? state.governed : 'unknown',
        counts: state && state.counts ? { ...state.counts } : null,
        ...(typeof failure.store === 'string' ? { store: failure.store } : {}),
        ...(typeof failure.operation === 'string' ? { operation: failure.operation } : {}),
        ...(moved ? { generationMoved: gate.generationMoved === true, epochMoved: gate.epochMoved === true, leaseAtG1: gate.leaseAtG1 === true } : {}),
        partial: false,
      },
    )
  }
  // THE write scope of a table action: the resolved target sheet (R-52). The project number is validated
  // first with the plan's own validator, so a malformed number is the same 400 the plan would answer.
  function stockPreparationProjectWriteScope(action, rawParameters) {
    // The project number is validated (the plan's own 400) but is NOT part of the scope: the scope is the
    // target sheet (R-52), which the foreign-project guard keeps to one active project.
    normalizeActionParameters(rawParameters)
    return sheetWriteScopeKey(action.target.sheetId)
  }
  // Review round 1 (item 2): only a caller who would pass the APPLY gate may supersede other plans. The
  // dry-run route is read-tier; a read-tier caller's clean trial must not cancel a puller's pending
  // token, so it gets an UNBOUND token (same response shape; apply refuses it token_unbound). The check
  // is the apply route's own gate, run without its refusal: any refusal (or failure) answers "no".
  async function callerMayBindPlanGeneration(req, actionId) {
    try {
      await requireTableActionAccess(req, actionId, 'write', tenantPrincipalDirectory)
      return true
    } catch {
      return false
    }
  }
  // Review rounds 1 + 2: the ONE `refused` stamp for a refusal that wrote nothing — a write-lock refusal
  // raised before the work starts (no lock service, a malformed project number, a lock store that cannot
  // be read) and every dry-run refusal. WRITE_LOCKED is deliberately NOT stamped, wherever it comes from
  // (apply acquire, dry-run precheck, dry-run generation bump, contention): it describes ANOTHER run that
  // holds the sheet and stamps its own outcome when it releases, and a late `refused` stamp from the loser
  // could land after — and overwrite — the holder's `applied`.
  async function stampWriteLockRefusal(action, tenantId, error) {
    if (error && error.code === PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED) return
    // Design §23.8 F-18 (step-4 review follow-ups): the preview's straddle refusal (`execution_finished_during_preview`)
    // likewise describes ANOTHER run — the apply that just finished and stamped its own `applied` — so no `refused`
    // stamp (and no overview update) from this preview may land over it.
    if (isExecutionFinishedDuringPreview(error)) return
    await stampProjectPullOutcome(action, tenantId, { outcome: 'refused', code: error && error.code })
    if (isPlainObject(action.projectTarget)) await updateProjectOverviewRowBestEffort(tenantId, action.projectTarget.projectNo)
  }
  const adapterRegistry = requireService('adapterRegistry', ['createAdapter', 'listAdapterKinds'])
  const pipelineRegistry = requireService('pipelineRegistry', ['upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns'])
  const runner = requireService('pipelineRunner', ['runPipeline'])
  const deadLetters = requireService('deadLetterStore', ['listDeadLetters'])
  const stagingInstaller = requireService('stagingInstaller', ['installStaging', 'listStagingDescriptors'])
  const templateRegistry = requireService('templateRegistry', ['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate'])
  const readSourceConfigs = requireService('readSourceConfigStore', ['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime'])
  const readSourceCompositions = requireService('readSourceCompositionConfigStore', ['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime'])
  // BA-APPLY-2a: only the methods the 4 routes below actually call are required — save/approve/retire
  // (write-tier) + getForApply (the fail-closed approval gate for the GET route).
  const bridgeAgentChecklists = requireService('bridgeAgentChecklistStore', ['saveVersion', 'approve', 'retire', 'getForApply'])
  const stockPreparationSqlServerRuntime =
    services && services.stockPreparationSqlServerRuntime
  const context = options.context || {}
  const projectWriterActivity = context.services?.stockPreparationProjectWriterActivity
  // Updated SQL hosts participate even before their local administrator enables deletion.
  // A host that can observe durable deletions must refuse writes if its coordination port is lost.
  const projectWriterActivityRequired = () => Boolean(projectWriterActivity || services.stockPreparationProjectDeletionStatus || isProjectDeleteEnabled())
  // Values-free warnings only (the pack read-back seam's degrade-to-legacy notice).
  const routeLogger = options.logger || (context && context.logger) || null
  const configuredTableActions = context && context.config
    ? (context.config.stockPreparationTableActions || context.config.tableActions)
    : undefined
  // THE NO-RESTART SEAM. `actions` is still the deploy-time snapshot, drained into the registry's
  // Map once, right here, at activation — correct for the target sheet, template, read plan and
  // bounds. `resolveSourceBinding` is the one field that escapes that: it is an async callback the
  // registry invokes INSIDE `getTableAction`, which every stock-prep route already calls per
  // request, so a source picked in the workbench is read by the very next call. There is no cache to
  // invalidate because nothing is cached — the override is not read until a request asks for it.
  //
  // Wired ONLY when the store exists, and it hands back the id or null. A throw from the store
  // PROPAGATES (the registry does not catch): "the binding table is unreachable" must not be
  // indistinguishable from "no binding exists", because the second one silently resolves the env
  // default — which on a customer deployment is the synthetic demo source.
  // 一个项目一张备料表 (migration 087): the project-sheet REGISTRY. Optional at REGISTRATION for the
  // same reason the source-binding store is; the three S1 routes fail closed without it (501), and
  // the overlay below is wired only when it exists. The resolver reads the switch PER CALL and
  // answers null while it is off — so a registered deployment with the switch off resolves the env
  // target byte for byte as it did before S1 (the registry's own test pins that deep-equal).
  const stockPreparationProjectTargets = services.stockPreparationProjectTargetStore || null
  function requireStockPreparationProjectTargets() {
    if (!stockPreparationProjectTargets
      || typeof stockPreparationProjectTargets.get !== 'function'
      || typeof stockPreparationProjectTargets.create !== 'function'
      || typeof stockPreparationProjectTargets.count !== 'function'
      || typeof stockPreparationProjectTargets.list !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry is not available; project sheets cannot be created or resolved here')
    }
    return stockPreparationProjectTargets
  }
  // S4: the two lifecycle routes need the store's archive / restore on top of the S1 surface. Kept
  // apart from the S1 check so an older store binding still serves the S1 routes; the lifecycle
  // routes fail closed (the same 501) without both methods.
  function requireStockPreparationProjectTargetLifecycle() {
    const store = requireStockPreparationProjectTargets()
    if (typeof store.archive !== 'function' || typeof store.restore !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot archive or restore here')
    }
    return store
  }
  // S3: the project-fields routes need the store's O2(a) surface; the overview refresh needs the
  // list, the project-fields map and the count stamp. Same posture as the lifecycle check above: an
  // older store binding serves the older routes and these fail closed (501).
  function requireStockPreparationProjectFields() {
    const store = requireStockPreparationProjectTargets()
    if (typeof store.getProjectFields !== 'function' || typeof store.updateProjectFields !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot read or write project-level fields here')
    }
    return store
  }
  function requireStockPreparationProjectOverview() {
    const store = requireStockPreparationProjectTargets()
    if (typeof store.listProjectFields !== 'function' || typeof store.recordCounts !== 'function'
      || typeof store.getProjectFields !== 'function' || typeof store.tryWithOverviewLock !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot serve the project overview here')
    }
    return store
  }
  // 备料分批拉取第一期 step 3 PR B: the pilot routes need the store's pilot surface (migration 101). Same
  // posture as the lifecycle check: an older store binding serves the older routes, these fail closed (501).
  function requireStockPreparationProjectPilot() {
    const store = requireStockPreparationProjectTargets()
    if (typeof store.getPilotState !== 'function' || typeof store.getPilotStateBySheetId !== 'function'
      || typeof store.markPilotEnabled !== 'function' || typeof store.probeTableReadable !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot read or mark the pilot here')
    }
    return store
  }
  /**
   * THE PILOT LANE GATE (PR B; plan §5.1 / §9.4 L01–L05). Built over the registry store the routes already
   * resolve projects through — null store (no plugin SQL db): nothing can be pilot, and the gate says so by
   * name. Consulted on every large-BOM route by (tenant, project number) AND by the sheet the route is about
   * to work on, and by the small lane's over-cap rule. An unreadable state is 503, never "not pilot".
   */
  const stockPreparationPilotGate = createStockPreparationPilotGate({ store: stockPreparationProjectTargets })
  async function assertLargeLaneAllowedForPilot(input, lane) {
    return stockPreparationPilotGate.assertLargeLaneAllowed(input, lane)
  }
  /** The server-held 规格 read-plan slot declaration (plugin config, exact literal; never a request value). */
  function stockPreparationPilotSpecSlotDeclaration() {
    const pilotConfig = context && isPlainObject(context.config) && isPlainObject(context.config.stockPreparationPilot) ? context.config.stockPreparationPilot : null
    return pilotConfig && pilotConfig.specReadPlanSlot === STOCK_PREP_PILOT_SPEC_SLOT_NOT_APPLICABLE ? STOCK_PREP_PILOT_SPEC_SLOT_NOT_APPLICABLE : null
  }
  /** Pre-enable hardening O-8: the server-held "no customer pack here" declaration (plugin config, exact literal). */
  function stockPreparationPilotCustomerPackDeclaration() {
    const pilotConfig = context && isPlainObject(context.config) && isPlainObject(context.config.stockPreparationPilot) ? context.config.stockPreparationPilot : null
    return pilotConfig && pilotConfig.customerPack === STOCK_PREP_PILOT_CUSTOMER_PACK_NOT_APPLICABLE ? STOCK_PREP_PILOT_CUSTOMER_PACK_NOT_APPLICABLE : null
  }
  /**
   * The pilot readiness of ONE registered, ACTIVE project (PR B): resolves the project's sheet through the
   * registry overlay (a WRITE lookup — an archived project is the §6 409 here), walls it to the tenant, and
   * runs every check of stock-preparation-pilot-readiness.cjs over server-held inputs only. Returns the
   * resolved action, its sheet write scope and the values-free readiness answer.
   */
  async function evaluateStockPreparationProjectPilotReadiness({ tenantId, workspaceId, projectNo, pilotRow, store }) {
    const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
      tenantId,
      actionId: PLM_STOCK_PREPARATION_ACTION_ID,
      projectNo,
      targetPurpose: 'write',
    }))
    await assertResolvedProjectTargetTenancy(action, tenantId)
    const provisioning = getMultitableProvisioning()
    const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
    const writeScope = sheetWriteScopeKey(action.target.sheetId)
    const readiness = await evaluateStockPrepPilotReadiness({
      row: pilotRow,
      sheetId: action.target.sheetId,
      objectId: action.target.objectId,
      projectId,
      projectNo,
      tenantId,
      action,
      target: action.target,
      recordsApi: getMultitableRecordsApi(),
      provisioning,
      assertTargetSheetHoldsNoForeignActiveRows: tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows,
      // Pre-enable hardening (step-4 design §23.4): O-6 reads the project's rows the planner plans from; F-3
      // scans the large-BOM job store (the same `context.storage` every large route writes) for this sheet;
      // O-8 reads the pack-install ledger and the host strictly.
      readExistingStockPreparationRows: tableActionInternals.readExistingStockPreparationRows,
      // 批次标识 BI-1b (readiness v3): the reader band (O-6's read strips like every other) and ONE status read.
      pullBatchBand: pullBatchBandFor(tenantId, action.target),
      // Batch-refresh step 6a-2 (readiness v4): the recovery entry's wired facts — the refresh store, and 批次标识's
      // ledger and switch (its close hooks are required only while the switch is on, rebaseline B-6).
      recoveryStore: stockPreparationContinuationStore,
      pullBatchEnabled: pullBatchLanes.stockPrepPullBatchEnabled(),
      pullBatchStore: stockPreparationPullBatchStore,
      readPullBatchStatus: () => pullBatchStatus.readPullBatchReadinessStatus(pullBatchStatusDepsFor({ tenantId, projectNo, target: action.target })),
      // Batch-refresh step 6d-1b (readiness v5): the component ruling ledger the remnant check reads (migration 107).
      componentRulingStore: stockPreparationComponentRulingStore,
      // Owner ruling 2026-11-11 (readiness v6, R-91 option A): the staged tenant-claim door's ONE reader, asked per
      // request — a pilot cannot be enabled while a tenantless admin can still pull into a named tenant.
      tenantClaimRequired: stockPreparationTenantClaimRequired(),
      // Batch-refresh S6-5b (readiness v7, R-91): the sheet-repair ledger whose open-run read the check asks (108).
      sheetRepairStore: stockPreparationSheetRepairStore,
      lock: stockPreparationProjectWriteLock,
      writeScope,
      countOpenLargeJobs: () => countOpenLargeBomCheckpointApplyJobsForSheet({ storage: context.storage, sheetId: action.target.sheetId }),
      probeTableReadable: (table) => store.probeTableReadable(table),
      specReadPlanSlotDeclaration: stockPreparationPilotSpecSlotDeclaration(),
      packInstallStore: stockPreparationPackInstalls,
      customerPackDeclaration: stockPreparationPilotCustomerPackDeclaration(),
      collectGenericWriterTargets: () => collectStockPrepGenericWriterTargets({
        externalSystemRegistry: externalSystems,
        pipelineRegistry,
        tenantId,
        workspaceId,
      }),
    })
    return { action, projectId, writeScope, readiness }
  }
  // ── Batch-refresh step 6d-1b (S6-5; design §6.5; register R-91): the census and the remnant acknowledgement ──────────
  function requireStockPreparationComponentRulingStore() {
    const store = stockPreparationComponentRulingStore
    if (!store || ['listActiveRulings', 'listRulings', 'recordRemnantAcknowledgement', 'revokeRemnantAcknowledgement'].some((method) => typeof store[method] !== 'function')) {
      throw new HttpRouteError(501, STOCK_PREP_COMPONENT_RULING_ERROR_CODES.STORE_UNAVAILABLE, 'the component ruling ledger is not wired on this deployment; nothing is acknowledged without it', { reason: 'component_ruling_store' })
    }
    return store
  }
  // Keep project reads and the writes based on them in the same deletion interval.
  function withProjectWriterActivity(tenantId, projectNo, operation) {
    if (!projectWriterActivityRequired()) return operation()
    return withProjectDeleteActivity(projectWriterActivity, { tenantId, projectNo }, operation)
  }
  // THE ONE project-scoped read of the census (both forms) and the acknowledgement's re-proof: the sheet is proven the
  // caller's own first (the table-action wall, unconditionally — the readSheetRows posture), then the planner's own reader
  // with the server-held band (RS-1). `progress.stage` names what failed for the tenant-wide census row. `afterWall`
  // (S6-5b: both census forms and the acknowledgement's re-proof) runs between the wall and the rows read: the census
  // key-column guard, which throws in its caller's own closed way.
  async function readStockPreparationCensusRows(tenantId, action, projectNo, progress = {}, afterWall = null) {
    progress.stage = 'tenant_wall'
    await assertTableActionTargetBelongsToTenant({
      provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
      targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
      target: action.target,
    })
    progress.stage = 'rows_unreadable'
    if (typeof afterWall === 'function') await afterWall()
    return tableActionInternals.readExistingStockPreparationRows(getMultitableRecordsApi(), action.target, projectNo, { pullBatchBand: pullBatchBandFor(tenantId, action.target) })
  }
  // S6-5b (R-91, closing the accepted residual ㉕): are the census key columns (SHEET_CENSUS_KEY_FIELD_IDS — the pack's
  // `required` list) on THIS sheet? Asked of the host's DATABASE-backed field existence read; only a `db` answer is
  // evidence. Answers `{ provable: true, missing }`; THROWS when the read fails or cannot speak from the database (the
  // caller reads that as unreadable, never as "present" and never as "missing").
  async function readStockPreparationCensusKeyFields(tenantId, action) {
    const provisioning = getMultitableProvisioning()
    const existence = await resolveStockPrepFieldExistence({
      provisioning,
      projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
      objectId: action.target.objectId,
      fieldIds: [...STOCK_PREP_SHEET_CENSUS_KEY_FIELD_IDS],
    })
    const verdict = stockPrepCensusKeyFieldVerdict(existence)
    if (verdict.provable !== true || !Number.isSafeInteger(verdict.missing)) throw new Error('the census key columns could not be read from the database')
    return verdict
  }
  // The single-project census and the acknowledgement's re-proof refuse the same closed way (the afterWall hook): 409
  // FIELD_MISSING (a key column is gone — a re-proof over it could find a "remnant" the correct read would not), 503
  // FIELDS_UNREADABLE (the database could not say). Thrown before any record read, before any audit row or ledger write.
  function stockPreparationCensusKeyFieldsGuard(tenantId, action) {
    return async () => {
      let keyFields
      try {
        keyFields = await readStockPreparationCensusKeyFields(tenantId, action)
      } catch (error) {
        throw new HttpRouteError(503, stockPreparationRemnantAcknowledgement.REMNANT_ACKNOWLEDGEMENT_ERROR_CODES.FIELDS_UNREADABLE, 'the key columns of this sheet could not be read from the database; the census is not answered', { reason: 'fields_unreadable', partial: false })
      }
      if (keyFields.missing !== 0) {
        throw new HttpRouteError(409, stockPreparationRemnantAcknowledgement.REMNANT_ACKNOWLEDGEMENT_ERROR_CODES.FIELD_MISSING, 'a key column the census reads is missing from this sheet; the census is not answered', { reason: 'field_missing', missing: keyFields.missing, partial: false })
      }
    }
  }
  // The human columns the census counts over (design §6.4): the template band plus every installed pack column the
  // planner would treat as human or could not classify, read STRICTLY — a ledger or host failure throws (the row is then
  // incomplete, never a silent template-only count). No ledger wired => no pack can be installed => the template band.
  async function readStockPreparationCensusHumanFieldIds(tenantId, action) {
    const ledger = stockPreparationPackInstalls
    if (!ledger || typeof ledger.listInstalledFieldIds !== 'function') return stockPreparationRemnantAcknowledgement.censusHumanFieldIdsOf([])
    const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
    const listed = await ledger.listInstalledFieldIds({ tenantId, projectId, objectId: action.target.objectId })
    const fieldIds = isPlainObject(listed) && Array.isArray(listed.fieldIds) ? listed.fieldIds.filter((id) => typeof id === 'string' && id.trim() !== '') : null
    if (!fieldIds) throw new Error('pack install ledger answered no list')
    if (fieldIds.length === 0) return stockPreparationRemnantAcknowledgement.censusHumanFieldIdsOf([])
    const provisioning = getPackReadbackProvisioning()
    if (!provisioning) throw new Error('host field read unavailable')
    // The physical id is the host's PURE derivation (the derivePullBatchBand precedent): the field read answers
    // { name, type, property, order } and never an id, and the reader keys an unmapped pack column's cell by it. Strict like
    // the rest: a host without the derivation, or one answering no id, throws.
    const content = await provisioning.readObjectFieldsContent({ projectId, objectId: action.target.objectId, fieldIds })
    if (!isPlainObject(content)) throw new Error('host field read answered no map')
    const installed = []
    for (const fieldId of fieldIds) {
      const live = content[fieldId]
      if (!isPlainObject(live)) continue
      const physicalId = provisioning.getFieldId(projectId, action.target.objectId, fieldId)
      if (typeof physicalId !== 'string' || physicalId.trim() === '') throw new Error('host field id derivation answered no id')
      installed.push({ fieldId, physicalId, property: isPlainObject(live.property) ? live.property : {} })
    }
    return stockPreparationRemnantAcknowledgement.censusHumanFieldIdsOf(installed)
  }
  // The governed token (the refresh-state derivation's; unreadable / unwired / a refusal => 'unreadable') and every ruling
  // of the project (null when the ledger is unwired or cannot be read — the census still answers its counts).
  async function readStockPreparationCensusGoverned(tenantId, projectNo, sheetId) {
    const reader = refreshStateReaderOrNull(tenantId)
    if (!reader) return 'unreadable'
    try {
      // The governance answers { consult, error, state }; the token is the derived state's.
      const read = await reader({ projectNo, sheetId })
      return stockPreparationRemnantAcknowledgement.governedTokenOf(isPlainObject(read) ? read.state : null)
    } catch (error) {
      return 'unreadable'
    }
  }
  async function readStockPreparationCensusRulings(scope) {
    const store = stockPreparationComponentRulingStore
    if (!store || typeof store.listRulings !== 'function') return null
    try {
      return await store.listRulings(scope)
    } catch (error) {
      return null
    }
  }
  // ONE row of the tenant-wide census; never throws for a row (fail closed: incomplete with a closed reason, no counts).
  async function stockPreparationCensusRowOf(tenantId, registryRow, ordinal) {
    const governed = await readStockPreparationCensusGoverned(tenantId, registryRow.projectNo, registryRow.sheetId)
    const rulings = await readStockPreparationCensusRulings({ tenantId, sheetId: registryRow.sheetId, projectNo: registryRow.projectNo })
    const progress = { stage: 'target_unresolved' }
    let census = null
    try {
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
        tenantId,
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        projectNo: registryRow.projectNo,
        targetPurpose: 'read',
      }))
      if (!action.target || action.target.sheetId !== registryRow.sheetId) {
        progress.stage = 'sheet_mismatch'
        throw new Error('the resolved sheet is not the registry row\'s')
      }
      // S6-5b: a sheet that lost a key column answers incomplete / field_missing with NO counts (a read that cannot say
      // stays rows_unreadable).
      const rows = await readStockPreparationCensusRows(tenantId, action, registryRow.projectNo, progress, async () => {
        const keyFields = await readStockPreparationCensusKeyFields(tenantId, action)
        if (keyFields.missing !== 0) {
          progress.stage = 'field_missing'
          throw new Error('a census key column is missing from the sheet')
        }
      })
      progress.stage = 'pack_unreadable'
      const humanFieldIds = await readStockPreparationCensusHumanFieldIds(tenantId, action)
      progress.stage = 'rows_unreadable'
      census = stockPreparationRemnantAcknowledgement.projectCensusOf(rows, { tenantId, projectNo: registryRow.projectNo, humanFieldIds })
    } catch (error) {
      const reason = error && error.code === 'TABLE_ACTION_EXISTING_ROWS_TOO_LARGE' ? 'rows_too_large' : progress.stage
      return stockPreparationRemnantAcknowledgement.censusRowAnswer({ ordinal, registryRow, incompleteReason: reason, governed, rulings })
    }
    return stockPreparationRemnantAcknowledgement.censusRowAnswer({ ordinal, registryRow, census, governed, rulings })
  }
  /** The acknowledgement routes' audit store: the in-transaction append is required (501 by name without it). */
  function requireStockPreparationAuditWithin() {
    const audit = requireStockPreparationAudit()
    if (typeof audit.appendWithin !== 'function') {
      throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'the audit store cannot append inside a transaction; nothing is acknowledged without it', { reason: 'append_within' })
    }
    return audit
  }
  /** The ruling store's audit hook: the entry on the store's own transaction handle, with the scope proof's flag. */
  function remnantAcknowledgementAuditWithin(audit, scope) {
    return (trx, event) => {
      const entry = stockPreparationRemnantAcknowledgement.acknowledgementAuditEntryOf(event)
      return audit.appendWithin(trx, { tenantId: scope.tenantId, actor: scope.actorId, ...entry, detail: { ...entry.detail, tenantClaimVerified: scope.tenantClaimVerified === true } })
    }
  }
  /** The pilot read of the enable / read routes: a store failure is the gate's 503, never a 500 or "not pilot". */
  async function readStockPreparationProjectPilotRow(store, { tenantId, projectNo }) {
    try {
      return await store.getPilotState({ tenantId, projectNo })
    } catch (error) {
      const sqlState = error && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined
      throw new StockPreparationPilotError(503, STOCK_PREP_PILOT_ERROR_CODES.STATE_UNREADABLE, 'the pilot state of this project could not be read', { operation: 'pilot_state_read', ...(sqlState ? { sqlState } : {}), partial: false })
    }
  }
  /** What the pilot routes answer about the marker: booleans, a server clock, an actor handle, an integer. */
  function publicStockPreparationPilot(pilotRow) {
    return {
      enabled: pilotRow.pilot === true,
      enabledAt: pilotRow.pilotEnabledAt,
      enabledBy: pilotRow.pilotEnabledBy,
      readinessVersion: pilotRow.pilotReadinessVersion,
    }
  }
  // S3 fix round 1 (R6): the refresh cooldown, per tenant, in THIS process. Keyed by the VERIFIED tenant
  // (the operator scope), stamped when a refresh starts and cleared when it fails, so a second click within
  // PROJECT_OVERVIEW_REFRESH_COOLDOWN_MS answers 200 `fresh: false` with no refresh IO. Per process by
  // design: a cooldown shared across processes would need a write to decide that nothing should be
  // written; the tenant's overview lock still serializes refreshes that land on different processes.
  // S3 follow-ups 2 (item 1): the value is `{ atMs, cooldownMs, incomplete }`. A refresh that RAN but answered 503
  // REFRESH_INCOMPLETE is not cleared: it is re-stamped with PROJECT_OVERVIEW_REFRESH_INCOMPLETE_COOLDOWN_MS from
  // when it ended (`incomplete: true`, which the cooled answer carries so the page never calls that overview
  // current). Every other failure still clears the stamp (409 BUSY included — nothing ran).
  // Follow-ups 2, fix round 1: while the refresh that set it is still RUNNING the stamp carries `running: true`, and a
  // click inside its window answers 409 BUSY (nothing done, the stamp kept) — never 200 `fresh: false`, which the page
  // reads as "the numbers are current" although that run may still end 503 INCOMPLETE. A run that ends fresh re-stamps
  // the same window (from its start) without `running`.
  const projectOverviewRefreshStartedAt = new Map()
  /**
   * S3 fix round 1 (R5): ONE project's overview row after an event — best-effort BY CONTRACT. Only with
   * the project-sheets switch on (switch off: no call, no IO, byte-identical to before); a missing overview
   * is a no-op inside `updateProjectOverviewRow`; any failure is logged with its CODE only and swallowed —
   * the registry is the authority and the next refresh heals the overview, so the event that already
   * happened never answers differently because its projection could not be written.
   */
  async function updateProjectOverviewRowBestEffort(tenantId, projectNo, { recount = false } = {}) {
    if (!stockPreparationProjectSheetsEnabled(process.env)) return null
    if (!tenantId || !projectNo || !stockPreparationProjectTargets || typeof stockPreparationProjectTargets.tryWithOverviewLock !== 'function') return null
    try {
      return await updateProjectOverviewRow({
        provisioning: getMultitableProvisioning(),
        recordsApi: getMultitableRecordsApi(),
        store: stockPreparationProjectTargets,
        tenantId,
        projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        projectNo,
        recount,
        // PR-5: the per-event row keeps the same 「状态」 rule as the full refresh.
        readRefreshState: refreshStateReaderOrNull(tenantId),
      })
    } catch (error) {
      if (routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn('[plugin-integration-core] stock-prep project overview row could not be updated; the event stands and the next refresh heals it', {
          code: loggableOverviewUpdateCode(error),
        })
      }
      return null
    }
  }
  /**
   * S3 fix round 1 (R6 / R1): the PULL tier's overview provisioning — ensure-if-absent of the stamped
   * overview, then the G1 READ grant for the configured roles, each audited. Shared by the explicit
   * `ensure` route (which surfaces every refusal) and the project-target create route (which calls it
   * best-effort, see `ensureProjectOverviewBestEffort`).
   */
  async function ensureProjectOverviewAndGrant({ audit, tenantId, projectId: targetProjectId, actor }) {
    const provisioning = getMultitableProvisioning()
    const sheet = await ensureProjectOverviewSheet({
      provisioning,
      projectId: targetProjectId,
      tenantId,
      env: process.env,
    })
    if (sheet.created) {
      await audit.append({
        tenantId,
        action: STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_AUDIT_ACTION,
        subjectId: sheet.sheetId,
        mode: 'sheet_created',
        actor,
        detail: {
          viewsCreated: sheet.views && Number.isInteger(sheet.views.created) ? sheet.views.created : 0,
          ownBaseCreated: sheet.ownBaseCreated === true,
        },
      })
    }
    // G1 READ on the overview — ON CONFLICT DO NOTHING at the host, so every ensure heals a grant that
    // failed earlier and never adds a second row. Server-configured roles only; a host refusal propagates.
    const grant = await grantProjectOverviewRoles({
      provisioning,
      projectId: targetProjectId,
      sheetId: sheet.sheetId,
      roleIds: resolveProjectSheetGrantRoleIds(process.env),
      actorId: actor,
    })
    if (grant.attempted) {
      await audit.append({
        tenantId,
        action: STOCK_PREPARATION_PROJECT_TARGET_GRANT_AUDIT_ACTION,
        subjectId: sheet.sheetId,
        mode: grant.granted > 0 ? 'overview_read_granted' : 'overview_read_already_granted',
        actor,
        detail: { roleCount: grant.roleCount, granted: grant.granted, alreadyGranted: grant.alreadyGranted },
      })
    }
    return { sheet, grant }
  }
  /**
   * S3 fix round 1 (R6): the project-target create route's leg — the overview is ensured when a project is
   * registered and the overview is absent. BEST-EFFORT: the create's job is the project sheet; an overview
   * that cannot be provisioned here (an older host, an unstamped sheet at its id, a role refusal) is logged
   * by code and left to the explicit `ensure` route, which surfaces the refusal to the puller.
   */
  async function ensureProjectOverviewBestEffort({ audit, tenantId, projectId, actor }) {
    try {
      const outcome = await ensureProjectOverviewAndGrant({ audit, tenantId, projectId, actor })
      return { ensured: true, created: outcome.sheet.created === true, code: null }
    } catch (error) {
      const code = loggableOverviewUpdateCode(error)
      if (routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn('[plugin-integration-core] stock-prep project overview could not be ensured with the project sheet; the create stands', { code })
      }
      return { ensured: false, created: false, code }
    }
  }
  /**
   * S3 (ADR §1.2 `last_pull_*`; §5 「最近拉取」): stamp a pull's outcome on the registry row the overlay
   * resolved. NEVER FAILS THE PULL: the registry row is a projection input, the pull result is the
   * fact, so a stamp that cannot be written is logged (values-free) and the response stands. A no-op
   * when no overlay was applied (switch off / env target) or the store cannot stamp.
   */
  async function stampProjectPullOutcome(action, tenantId, { outcome, code, missingComponentsCount } = {}) {
    if (!action || !isPlainObject(action.projectTarget) || !stockPreparationProjectTargets || typeof stockPreparationProjectTargets.recordPullOutcome !== 'function') return
    // S3 fix round 1 (R10): a refusal whose code does not have error-code shape is recorded as UNKNOWN —
    // never a throw over a shape, never the shape itself in the registry or the log.
    const pullCode = normalizeProjectPullCode(code)
    if (pullCode.mapped && routeLogger && typeof routeLogger.warn === 'function') {
      routeLogger.warn('[plugin-integration-core] stock-prep pull outcome carried a code without error-code shape; recorded as UNKNOWN')
    }
    try {
      await stockPreparationProjectTargets.recordPullOutcome({
        tenantId,
        projectNo: action.projectTarget.projectNo,
        outcome,
        code: pullCode.code,
        ...(Number.isInteger(missingComponentsCount) && missingComponentsCount >= 0 ? { missingComponentsCount } : {}),
      })
    } catch (error) {
      if (routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn('[plugin-integration-core] stock-prep pull outcome could not be stamped on the project registry; the pull result stands')
      }
    }
  }
  /**
   * G1 field defect (R67): WHAT A FINISHED APPLY STAMPS. An apply that ran but whose target refused rows
   * (`apply.counts.failed > 0`, or `apply.status === 'failed'`) used to be stamped `applied` — the overview's
   * 「最近拉取」 then said success over 652 `select_option_not_found` rows. It is now `failed` with the
   * DOMINANT row error code (the most frequent in the writer's values-free `errorSummaries`, ties to the
   * first in their code order), upper-cased into the registry's closed code shape (`select_option_not_found`
   * → `SELECT_OPTION_NOT_FOUND`); a partial failure is `failed` too. Held-only rows (an accepted
   * manual-confirm hold) are not failures and still stamp `applied`. Pure; values-free.
   */
  function projectPullOutcomeForApply(result) {
    const apply = isPlainObject(result) && isPlainObject(result.apply) ? result.apply : null
    const counts = apply && isPlainObject(apply.counts) ? apply.counts : {}
    const failedRows = Number.isInteger(counts.failed) && counts.failed > 0 ? counts.failed : 0
    if (failedRows === 0 && !(apply && apply.status === 'failed')) return { outcome: 'applied', code: null }
    let dominant = null
    for (const summary of (apply && Array.isArray(apply.errorSummaries) ? apply.errorSummaries : [])) {
      if (!isPlainObject(summary) || typeof summary.code !== 'string' || !Number.isInteger(summary.count)) continue
      if (!dominant || summary.count > dominant.count) dominant = summary
    }
    const fallback = apply && Array.isArray(apply.errorCodes) && typeof apply.errorCodes[0] === 'string' ? apply.errorCodes[0] : null
    const raw = dominant ? dominant.code : fallback
    return { outcome: 'failed', code: raw ? raw.trim().toUpperCase() : 'APPLY_FAILED' }
  }
  /** The run's DISTINCT missing-component count, off the result's values-free evidence (the board's number). */
  function distinctMissingComponentCount(result) {
    if (!isPlainObject(result)) return undefined
    if (isPlainObject(result.missingComponents) && Number.isInteger(result.missingComponents.distinctCount)) return result.missingComponents.distinctCount
    const evidence = isPlainObject(result.evidence) ? result.evidence : {}
    const dryRunEvidence = isPlainObject(evidence.dryRun) ? evidence.dryRun : evidence
    const expansion = isPlainObject(dryRunEvidence.expansion) ? dryRunEvidence.expansion : null
    return expansion && Number.isInteger(expansion.missingComponentDistinctCount) ? expansion.missingComponentDistinctCount : undefined
  }
  /** PR-3a: the code a `previewed` stamp carries for the two preview statuses that say "this pull will not apply". */
  function previewStampCode(status) {
    if (status === 'suspended') return { code: 'STOCK_PREP_PULL_SUSPENDED' }
    if (status === 'recovery_pending') return { code: 'STOCK_PREP_REFRESH_RECOVERY_PENDING' }
    // Step 5 PR-8: a written change awaits its review (the apply would answer REVIEW_PENDING).
    if (status === 'review_pending') return { code: 'STOCK_PREP_REFRESH_REVIEW_PENDING' }
    return {}
  }
  const tableActions = createStockPreparationTableActionRegistry({
    actions: configuredTableActions,
    resolveSourceBinding: stockPreparationSourceBinding
      ? async (scope) => {
          const binding = await stockPreparationSourceBinding.get(scope)
          return binding ? binding.externalSystemId : null
        }
      : null,
    checkDeletedProject: async ({ tenantId, projectNo, targetPurpose, boundTarget }) => {
      if (stockPreparationProjectSheetsEnabled(process.env)) return
      const enabled = isProjectDeleteEnabled()
      if (targetPurpose !== 'write' && !(enabled && targetPurpose === 'read')) return
      const status = services.stockPreparationProjectDeletionStatus || services.stockPreparationProjectDelete?.isDeleted
      if (typeof status !== 'function') {
        // Legacy hosts without a DB cleanup capability cannot have issued a deletion. The enabled
        // feature on an incompletely wired host still fails closed.
        if (enabled) throw new HttpRouteError(503, 'STOCK_PREPARATION_PROJECT_DELETE_UNAVAILABLE', 'Project cleanup status is unavailable')
        return
      }
      if (await status({ tenantId, projectNo, boundTarget })) {
        throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'This project must be created before it can be pulled')
      }
    },
    resolveProjectTarget: stockPreparationProjectTargets
      ? async ({ tenantId, projectNo, targetPurpose, extensionFieldIds }) => resolveProjectTargetForAction({
          store: stockPreparationProjectTargets,
          provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
          projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
          tenantId,
          projectNo,
          targetPurpose,
          extensionFieldIds,
          env: process.env,
        })
      : null,
  })
  // SERVER-HELD pack allowlist, built once at registration so a malformed deploy-time pack fails
  // here (visibly, at activation) rather than on a deployer's first install call. Absent config →
  // empty catalog → every packId is refused. Nothing about this map is request-influenced.
  const customerPackCatalog = createCustomerPackCatalog({
    packs: resolveCustomerPackCatalogConfig(context && context.config),
  })
  // SERVER-HELD source->`ext_` mapping, built here for the same reason and with the same posture as
  // the catalog above: once, at activation, so a malformed deploy-time mapping fails visibly here
  // rather than on a deployer's first dry-run. Its pack comes from the catalog, never from the
  // mapping config itself, so "which `ext_` columns exist and who owns them" keeps exactly one
  // authority. Absent config -> null -> both refresh routes omit `extFieldMapping` entirely, which
  // is byte-identical to the behaviour before the mapper existed.
  const stockPreparationExtFieldMapping = createConfiguredExtFieldMapping({
    config: context && context.config,
    packCatalog: customerPackCatalog,
  })
  // B2a TRIAL REGISTRATION, built once here for the same reason as the two above: a malformed
  // registration file must fail visibly at plugin activation, not on a deployer's first dry-run.
  //
  // TWO STATES, and the difference between them is the difference between a gate and no gate:
  //   * `null` (INTEGRATION_CORE_B2A_REGISTRY_PATH unset) -> DORMANT. Every stock-prep route below
  //     behaves byte-identically to a deployment that never heard of B2a. Real customer usage
  //     without a registration file is forbidden by the W0 operator checklist, not by this code —
  //     see the module header for why that trade was made deliberately.
  //   * a built registry (env set) -> ARMED. Every gated stock-prep source read must match a live
  //     entry on (tenant, external system, project-in-scope, purpose, effective, not expired) or is
  //     refused BEFORE `loadTableActionSourceAdapter` gets anywhere near a source row.
  //
  // Nothing about it is request-influenced: it is read once off server config and threaded, exactly
  // like `stockPreparationExtFieldMapping`.
  const b2aTrialRegistry = createB2aRegistry({ config: context && context.config })
  // Migration 078: the DB-enforced one-shot operation claim, built in index.cjs off the same `db`
  // handle the other stores use. Optional at REGISTRATION for the same reason the audit store and
  // the PR-A reconcile lease are — an environment without the SQL db must still be able to register
  // routes — but NOT optional at CHECK time: `assertB2aReadAuthorization` refuses an armed read that
  // reaches it without one (`operation_claim_unavailable`) rather than degrading to the kv-only
  // read-then-write path. A DORMANT deployment never gets that far, so its behaviour is unchanged.
  const b2aOperationClaim = (services && services.b2aOperationClaim) || null

  // 列映射副驾: the governed AI boundary is INJECTED (packages/core-backend GovernedAiService), OPTIONAL
  // at registration — an environment that never wired it still registers the routes and the copilot
  // fail-opens to manual mapping. It is duck-typed to { suggest(request, env?) }; nothing else here
  // reaches a provider. The server-held vendor preset catalog (committed, values-free structure) is
  // loaded once and reused for family detection + as the confirm skeleton — NEVER request-supplied.
  const governedAi = (services && services.governedAi) || null

  // 列级写权限: the narrow host port that writes the PLATFORM's own `field_permissions`
  // rows, injected per-plugin exactly like governedAi above. OPTIONAL here on purpose —
  // a customer pack that declares no `fieldWritePolicies` never reaches for it, so an
  // environment that has not wired it installs precisely as it does today. A pack that
  // DOES declare policies and finds no port makes the installer fail closed rather than
  // report a complete install whose scoping would not be enforced.
  const stockPreparationFieldPermissions = (services && services.stockPreparationFieldPermissions) || null

  // 备料「成员与权限」(S5b, register R-39): the host's NARROW members port (packages/core-backend
  // services/stock-preparation-members.ts), injected for this plugin only. It owns every decision the
  // four members routes need — the caller tier (platform admin or the admitted stock-prep delegated
  // admin), the delegation scope, the three invariants and the audit — so these routes add only the
  // WORKBENCH_ADMIN gate, the switch, the closed bodies and (for project sheets) the tenant-bound
  // registry lookup and the G1 call. REQUIRED where used: absent → 501, never a fallback.
  // Duck-typed to { describe, createCustomRole, updateCustomRole, grantCustomRoleProjectSheets }.
  const stockPreparationMembers = (services && services.stockPreparationMembers) || null
  function requireStockPreparationMembers() {
    if (!stockPreparationMembers
      || typeof stockPreparationMembers.describe !== 'function'
      || typeof stockPreparationMembers.createCustomRole !== 'function'
      || typeof stockPreparationMembers.updateCustomRole !== 'function'
      || typeof stockPreparationMembers.grantCustomRoleProjectSheets !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREP_MEMBERS_PORT_UNAVAILABLE', 'the stock-prep members port is not available on this host')
    }
    return stockPreparationMembers
  }
  /** The S5b switch, read PER REQUEST, exact literal only. Every members route refuses before any IO. */
  function requireMembersPageEnabled() {
    if (!stockPrepMembersPageEnabled(process.env)) {
      throw new HttpRouteError(404, STOCK_PREP_MEMBERS_PAGE_DISABLED_CODE, `the stock-prep members page is disabled on this deployment (${STOCK_PREP_MEMBERS_PAGE_ENABLED_ENV} is not 'true')`)
    }
  }
  /**
   * VALUES-FREE FAILURES on the four members routes (fix round 1, S9). `sendError` answers with
   * `error.message` verbatim, so an untyped error (a driver's "duplicate key … (id)=(…)", a
   * dependency's text) would reach the body. Here a TYPED REFUSAL — an integer 4xx status and an
   * UPPER_SNAKE code, the plugin's own and the host port's — passes as it is; anything else, and any
   * 5xx, answers a fixed message (and, when untyped, the fixed code STOCK_PREP_MEMBERS_INTERNAL) with
   * no details. The original stays on `cause` for the route-failure log, which logs codes only.
   */
  function membersRouteFailure(error) {
    const status = error && Number.isInteger(error.status) ? error.status : 0
    const code = error && typeof error.code === 'string' ? error.code : ''
    const typed = status >= 400 && status <= 599 && /^[A-Z][A-Z0-9_]{2,80}$/.test(code)
    if (typed && status < 500) return error
    const failure = new Error('the stock-prep members request could not be completed')
    failure.name = 'StockPrepMembersRouteFailure'
    failure.status = typed ? status : 500
    failure.code = typed ? code : STOCK_PREP_MEMBERS_INTERNAL_CODE
    failure.cause = error
    return failure
  }
  /** Runs a members route's body past the gate and the switch, through membersRouteFailure. */
  async function withMembersFailures(body) {
    try {
      return await body()
    } catch (error) {
      throw membersRouteFailure(error)
    }
  }

  // 按项目导出物料 Excel: the xlsx BUFFER BUILDER is INJECTED (packages/core-backend xlsx-service.ts
  // buildXlsxBuffer, wrapped around a lazily-imported `xlsx` module), same INJECTED-per-plugin shape as
  // governedAi above and for the same reason — the plugin has no `xlsx` dependency of its own (it is
  // not resolvable from this package's node_modules under the workspace's strict pnpm layout) and must
  // not add one; the ONE existing xlsx builder is reused via this host-provided seam instead. Duck-typed
  // to { buildWorkbookBuffer({ sheetName, headers, rows }) => Promise<Buffer> }.
  const stockPreparationXlsxExport = (services && services.stockPreparationXlsxExport) || null
  // 一线看得见自己工厂的项目: the host TENANT PRINCIPAL DIRECTORY (packages/core-backend
  // tenant-principal-directory-boundary.ts), same INJECTED-per-plugin shape as governedAi and
  // stockPreparationXlsxExport above. Unlike both of those it is NOT fail-open — the operator project
  // directory refuses with a named 501 when it is absent, because a value-bearing tenant-scoped read
  // that cannot get the host to vouch for the principal must not run on `req.user.tenantId` alone
  // (the auth middleware fills that field from the `x-tenant-id` header when the token has no claim).
  // Duck-typed to { verifyTenantMembership({ userId, tenantId }) => Promise<{ member }> }.
  const tenantPrincipalDirectory = (services && services.tenantPrincipalDirectory) || null

  // 通知下一步: the durable cursor (migration 084). OPTIONAL at REGISTRATION for the same reason the
  // audit store is — an environment without the SQL db must still be able to register routes — and
  // NOT optional where it matters: both handoff routes fail closed without it, because a turn signal
  // nobody can persist is worse than no turn signal (it would show a plausible "current step" that
  // resets on the next request).
  const stockPreparationHandoffStore = (services && services.stockPreparationHandoffStore) || null
  function requireStockPreparationHandoffStore() {
    if (!stockPreparationHandoffStore
      || typeof stockPreparationHandoffStore.get !== 'function'
      || typeof stockPreparationHandoffStore.advance !== 'function'
      // RC1: the notification claim is a THIRD store call now. A binding that has advance but not
      // claimNotification would move turns and never notify anyone, silently — exactly the failure
      // mode the split exists to remove — so the seam is required at the gate, not discovered later.
      || typeof stockPreparationHandoffStore.claimNotification !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_HANDOFF_STORE_UNAVAILABLE', 'stock-preparation handoff store is not available; the handoff cannot be read or advanced here')
    }
    return stockPreparationHandoffStore
  }

  // ── 一个项目一张备料表 (S1) — the four route-layer helpers ──────────────────────────────────────

  /** The switch, read PER REQUEST, exact literal only. The three S1 routes refuse before any IO. */
  function requireProjectSheetsEnabled() {
    if (!stockPreparationProjectSheetsEnabled(process.env)) {
      throw new HttpRouteError(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED', `per-project stock-preparation sheets are disabled on this deployment (${STOCK_PREP_PROJECT_SHEETS_ENABLED_ENV} is not 'true')`)
    }
  }

  /**
   * G1 FIELD DEFECT (R67) — THE REPAIR LEG of `POST …/options/sync`, chosen by `projectNo` in the body.
   *
   * Every project sheet created before the fix carries NO options on its contract select column, so every
   * apply to it fails `select_option_not_found`. The field team calls this once per such sheet. It writes the
   * SAME contract sets the create path now writes (`syncProjectSheetContractOptions`), onto the sheet the
   * REGISTRY names for (verified tenant, projectNo) — never an objectId, a projectId or an option set from
   * the request.
   *
   * THE GUARD CHAIN is the stricter of this route's and the project-target create route's, in the create's
   * order: the route's own `admin` gate (already passed by the caller of this function — every principal it
   * admits is a platform admin, which the create's PULL gate admits too, so it is the stricter one) → the
   * project-sheets switch (404 DISABLED, before any IO) → the audit store → the closed ONE-key body → the
   * project-number shape → the host-vouched operator scope (the create's tenant derivation, never
   * `user.tenantId`) → the registry → the 088 vocabulary probe → the registry row (ABSENT → 404; another
   * tenant's project is ABSENT here, the registry is keyed by the verified tenant) → the row re-read ACTIVE
   * under the per-tenant lock archive / restore take (archived → 409, the create replay's rule) → the patch →
   * ONE audit row (`project_target_create` / `contract_options_synced`, the sheet as subject, the objectId and
   * counts in the detail).
   *
   * B (awaiting the owner's A/B/C ruling): the same locked step also marks the sheet's `plm_system` columns
   * read-only for people (`markProjectSheetPlmSystemColumns`, idempotent — already-marked columns are not
   * written again). This is the rollout path for project sheets created before the lock existed; it changes
   * column metadata only, never a row. The counts ride the same audit row.
   *
   * R-71 ⑦.4 PR-3 — THE MISSING TEMPLATE COLUMNS (report-first). A template column merged after a sheet was
   * created makes that sheet's pull answer 422 TARGET_SCHEMA_INCOMPLETE until the column exists there. The same
   * locked step now reconciles the FROZEN main template's columns on the registry row's object, FIRST. An added
   * `plm_system` column is INSERTED already carrying `humanWriteLock: 'plm_system'` (Y7 review MEDIUM-1), so it is
   * read-only for people from the statement that creates it, even if the option sync or the lock step below then
   * fails; the option set lands in the option sync's own later write (retryable). Three modes, chosen by two
   * optional exact-boolean body keys (anything but a boolean is 400, nothing is coerced):
   *   * neither (the pre-PR-3 call): options + lock exactly as before, plus a READ-ONLY report of the missing
   *     columns (`columns.missingFieldIds`); nothing is added.
   *   * `dryRun: true`: CHANGES NOTHING — no column, no option patch, no lock patch, no audit row. Reports what
   *     an add would add (`columns.missingFieldIds` minus `refusedFieldIds`) and the current lock state. Wins
   *     over `addMissingColumns`.
   *   * `addMissingColumns: true`: the owner-gated FIELD-CREATING write. Additive, frozen template only,
   *     atomic (one host transaction; existing columns byte-compared before/after), idempotent (a second call
   *     reports every column `alreadyPresent` and adds 0, with no write call). There is no UI undo.
   * The audit row records the column counts (`columnAddedCount` …) whatever the mode; a dry-run writes none.
   */
  async function repairProjectSheetContractOptions(req, res) {
    const user = getUser(req)
    requireProjectSheetsEnabled()
    const audit = requireStockPreparationAudit()
    const body = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_PROJECT_SHEET_OPTION_REPAIR_KEYS, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID')
    const projectNo = firstString(body.projectNo)
    if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
    }
    for (const flag of ['dryRun', 'addMissingColumns']) {
      if (Object.prototype.hasOwnProperty.call(body, flag) && typeof body[flag] !== 'boolean') {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID', `${flag} must be a boolean`, { field: flag })
      }
    }
    const dryRun = body.dryRun === true
    const addMissingColumns = !dryRun && body.addMissingColumns === true
    const scope = await resolveOperatorValueScope({
      user,
      authenticatedTenantId: req.authenticatedTenantId,
      explicitTenantIds: collectExplicitTenantIds(req, {}),
      tenantPrincipalDirectory,
    })
    const tenantId = scope.tenantId
    const store = requireStockPreparationProjectTargets()
    if (typeof store.withActiveRowLocked !== 'function') {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot re-check a registered sheet under its lock here')
    }
    await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION, '088', tenantId)
    const registered = await store.get({ tenantId, projectNo })
    if (!registered) {
      throw new HttpRouteError(404, 'STOCK_PREPARATION_PROJECT_ABSENT', 'this project has no registered stock-preparation sheet in your tenant', { field: 'projectNo' })
    }
    // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
    const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    if (dryRun) {
      // R-71 ⑦.4 PR-3: reads only, under the same row lock (so archived is the same 409), and no audit row.
      const inspected = await store.withActiveRowLocked({ tenantId, projectNo }, async (locked) => ({
        row: locked,
        columns: await reconcileProjectSheetTemplateColumns({ provisioning, projectId: targetProjectId, objectId: locked.objectId, sheetId: locked.sheetId, add: false }),
        plmColumnLock: await readProjectSheetPlmSystemColumnLock({ provisioning, projectId: targetProjectId, objectId: locked.objectId }),
      }))
      const lockChecked = inspected.plmColumnLock.readBeforeWrite === true
      return sendOk(res, {
        ok: true,
        dryRun: true,
        projectNo,
        target: { sheetId: inspected.row.sheetId, objectId: inspected.row.objectId },
        columns: publicProjectSheetColumnReport(inspected.columns, 'dry_run'),
        plmColumnLock: {
          checked: lockChecked,
          alreadyMarked: lockChecked ? inspected.plmColumnLock.marked : null,
          unmarked: lockChecked ? inspected.plmColumnLock.unmarked : null,
          missing: lockChecked ? inspected.plmColumnLock.missing : null,
        },
      })
    }
    // R-71 ⑦.4 PR-3 (review round 1): the column add COMMITS in its own host transaction, BEFORE the option sync
    // and the PLM lock run. A failure in either of those (or in releasing the registry row) leaves the added
    // columns in place — a field-creating write with no UI undo — so that write is audited on its OWN failure
    // path: `committedColumns` is set the moment the add returns, `laterStep` names the step that was running,
    // and the catch below appends ONE row (same action and mode, `outcome: 'failed_after_columns_added'`) with
    // the column counts before the original error is rethrown. Nothing added ⇒ no extra row (the pre-PR-3
    // failure behaviour, unchanged).
    let committedColumns = null
    let laterStep = null
    let repaired
    try {
      repaired = await store.withActiveRowLocked({ tenantId, projectNo }, async (locked) => {
        // R-71 ⑦.4 PR-3: columns FIRST. An added plm_system column is already locked by its own INSERT (MEDIUM-1); the
        // option sync below gives an added select column its options, and the lock step finds the added ones marked.
        const columns = await reconcileProjectSheetTemplateColumns({ provisioning, projectId: targetProjectId, objectId: locked.objectId, sheetId: locked.sheetId, add: addMissingColumns })
        if (addMissingColumns) committedColumns = { row: locked, columns }
        laterStep = 'options'
        const options = await syncProjectSheetContractOptions({ provisioning, projectId: targetProjectId, objectId: locked.objectId })
        laterStep = 'plm_lock'
        // B (awaiting owner): the same call marks the sheet's PLM columns read-only for people — the rollout
        // path for sheets created before the lock existed. Idempotent; registry-resolved objectId only.
        const plmColumnLock = await markProjectSheetPlmSystemColumns({ provisioning, projectId: targetProjectId, objectId: locked.objectId })
        laterStep = 'registry_release'
        return { row: locked, columns, options, plmColumnLock }
      })
    } catch (error) {
      const committedReport = committedColumns ? publicProjectSheetColumnReport(committedColumns.columns, 'add') : null
      if (committedReport && committedReport.added > 0) {
        const failureCode = error && typeof error.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'UNTYPED'
        try {
          await audit.append({
            tenantId,
            projectId: projectNo,
            action: STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION,
            subjectId: committedColumns.row.sheetId,
            mode: STOCK_PREPARATION_PROJECT_SHEET_OPTION_REPAIR_AUDIT_MODE,
            actor: user.id || user.email,
            detail: {
              objectId: committedColumns.row.objectId,
              outcome: 'failed_after_columns_added',
              failedStep: laterStep || 'columns',
              failureCode,
              ...projectSheetColumnAuditDetail(committedReport),
            },
          })
        } catch (auditError) {
          // The caller gets the ORIGINAL failure; the missing audit row is logged (codes only, never a value).
          if (routeLogger && typeof routeLogger.error === 'function') {
            try {
              routeLogger.error('stock-prep project-sheet repair: columns were added but the failure audit row could not be written', {
                failureCode,
                auditCode: auditError && typeof auditError.code === 'string' ? auditError.code : 'UNTYPED',
              })
            } catch (_ignored) { /* a broken logger must not replace the original failure */ }
          }
        }
      }
      throw error
    }
    const columnReport = publicProjectSheetColumnReport(repaired.columns, addMissingColumns ? 'add' : 'report')
    await audit.append({
      tenantId,
      projectId: projectNo,
      action: STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION,
      subjectId: repaired.row.sheetId,
      mode: STOCK_PREPARATION_PROJECT_SHEET_OPTION_REPAIR_AUDIT_MODE,
      actor: user.id || user.email,
      detail: {
        objectId: repaired.row.objectId,
        syncedFieldCount: repaired.options.synced,
        skippedFieldCount: repaired.options.skipped,
        optionCount: repaired.options.optionCount,
        plmLockMarkedFieldCount: repaired.plmColumnLock.marked,
        plmLockAlreadyMarkedFieldCount: repaired.plmColumnLock.alreadyMarked,
        plmLockMissingFieldCount: repaired.plmColumnLock.missing,
        // R-71 ⑦.4 PR-3: how many template columns this call found missing, added, and left (counts only).
        ...projectSheetColumnAuditDetail(columnReport),
      },
    })
    return sendOk(res, {
      ok: true,
      projectNo,
      target: { sheetId: repaired.row.sheetId, objectId: repaired.row.objectId, fieldCount: repaired.options.synced },
      evidence: repaired.options.evidence,
      plmColumnLock: { marked: repaired.plmColumnLock.marked, alreadyMarked: repaired.plmColumnLock.alreadyMarked, missing: repaired.plmColumnLock.missing },
      columns: columnReport,
    })
  }

  /**
   * R-71 ⑦.4 PR-3: the seven column counts both audit rows of the repair leg carry (the success row and the
   * `failed_after_columns_added` row), from a public column report. Counts, booleans and the mode enum only.
   */
  function projectSheetColumnAuditDetail(columnReport) {
    return {
      columnMode: columnReport.mode,
      columnsChecked: columnReport.checked,
      templateColumnCount: columnReport.templateFieldCount,
      columnAlreadyPresentCount: columnReport.checked ? columnReport.alreadyPresent : 0,
      columnMissingBeforeCount: columnReport.missingFieldIds.length,
      columnAddedCount: columnReport.added,
      columnRefusedCount: columnReport.refusedFieldIds.length,
    }
  }

  /**
   * R-71 ⑦.4 PR-3: the column summary the repair leg answers, values-free (logical template ids and counts).
   * `missingFieldIds` is what was missing BEFORE this call; `addedFieldIds` what this call added (only in mode
   * `add`); `refusedFieldIds` what an add would refuse (a human column outside the whitelist), reported by the
   * read-only modes. `checked: false` = a host without the existence read (nothing could be judged).
   */
  function publicProjectSheetColumnReport(summary, mode) {
    const s = summary || {}
    const list = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
    const missing = list(s.missingFieldIds)
    const refused = list(s.refusedFieldIds)
    const added = list(s.addedFieldIds)
    return {
      mode,
      checked: s.checked === true,
      templateFieldCount: Number.isInteger(s.templateFieldCount) ? s.templateFieldCount : 0,
      alreadyPresent: s.checked === true && Number.isInteger(s.alreadyPresent) ? s.alreadyPresent : null,
      missingFieldIds: missing,
      // What `addMissingColumns: true` would add now (empty once this call added them).
      wouldAddFieldIds: mode === 'add' ? [] : missing.filter((id) => !refused.includes(id)),
      addedFieldIds: added,
      added: added.length,
      refusedFieldIds: refused,
    }
  }

  /**
   * THE WRITE GATE'S SERVER-HELD INPUT (ADR §3 「写入门」). Built ONLY from the overlay marker the
   * registry stamped on a resolved action — the registry row's objectId and the deployment's env
   * objectId — never from the request. `undefined` when no overlay was applied (switch off or a
   * source/readiness lookup), which leaves `assertStockPrepApplySandboxAllowed` byte-identical.
   */
  function projectSheetGateFor(action) {
    if (!action || !isPlainObject(action.projectTarget)) return undefined
    return {
      enabled: stockPreparationProjectSheetsEnabled(process.env),
      registeredProjectObjectId: action.target && typeof action.target.objectId === 'string' ? action.target.objectId : null,
      deploymentTargetObjectId: typeof action.projectTarget.deploymentTargetObjectId === 'string' ? action.projectTarget.deploymentTargetObjectId : null,
    }
  }

  /**
   * THE STALE-JOB CHECK (fix round 1, R1). A large-BOM job carries the target it was PLANNED against
   * in its stored snapshot (`actionSnapshot.target`, copied into the checkpoint apply job's `target`),
   * and the plan / apply-start / apply-run routes work on that snapshot, never on the live binding
   * (ADR §3). A job started BEFORE the project-sheets switch was flipped therefore carries the
   * deployment env sheet; once the switch is on the registry answers a DIFFERENT sheet for the same
   * project, and the write gate's project branch admits only the registry's objectId — the env
   * snapshot would fall through to the legacy allowlist and keep writing the old mixed sheet. So,
   * whenever the route's lookup resolved a project sheet (the marker is present: switch on and a
   * registry row answered), the stored target must name THAT sheet — objectId AND sheetId — or the
   * job is refused 409 (typed, values-free: booleans only; the operator starts a new expansion). No
   * marker (switch off, or no overlay) → no-op, so the switch-off path stays byte-identical.
   */
  function assertLargeBomJobTargetMatchesProjectTarget(storedTarget, projectAction, which) {
    if (!projectAction || !isPlainObject(projectAction.projectTarget)) return
    const registry = isPlainObject(projectAction.target) ? projectAction.target : {}
    const stored = isPlainObject(storedTarget) ? storedTarget : {}
    const objectIdMatches = typeof stored.objectId === 'string' && stored.objectId === registry.objectId
    const sheetIdMatches = typeof stored.sheetId === 'string' && stored.sheetId === registry.sheetId
    if (objectIdMatches && sheetIdMatches) return
    throw new HttpRouteError(
      409,
      'STOCK_PREPARATION_JOB_TARGET_STALE',
      'this large-BOM job was planned against a target that is not the project\'s registered stock-preparation sheet; start a new expansion',
      { field: 'jobId', snapshot: which, objectIdMatches, sheetIdMatches },
    )
  }

  /**
   * THE WALL ON AN OVERLAID TARGET (ADR §3 「租户墙」). A no-op for an action the overlay did not touch
   * — the env target is deploy-global and these routes never walled it; with the switch on the sheet
   * is decided by the tenant, so the same `assertStockPreparationTargetBelongsToTenant` the carry,
   * export and handoff run decides it here, in the table-action vocabulary. The staging project is
   * derived from the tenant the lookup was scoped to, never from a request projectId.
   */
  async function assertResolvedProjectTargetTenancy(action, tenantId) {
    if (!action || !isPlainObject(action.projectTarget)) return
    await assertTableActionTargetBelongsToTenant({
      provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
      targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
      target: action.target,
    })
  }

  /**
   * The project number a 结转 decision addresses, read off its `idempotencyKey` exactly as
   * confirm-writes.cjs reads it (a real key EMBEDS its projectNo; bom-expansion makeIdempotencyKey).
   * A key that does not parse yields null, which the overlay turns into 400 PROJECT_NO_REQUIRED
   * while the switch is on, and which the in-lease refresh consult refuses 422 (TD-26).
   *
   * Batch-refresh step 4 PR-3a review round 1 (V50B-16): a DUPLICATE-RESOLVED key (the conflict planner's
   * `<base>::duplicate:<kind>:<hash>`) is parsed through its BASE (`baseIdempotencyKeyOf`, the ONE strip the
   * executor's key-vs-rows check uses too), so the consulted project is the project of the row the carry
   * patches. Before the strip such a key parsed to null: with the switch off that newly met the consult's 422
   * (a carry that worked before this PR), and with the switch on it met the overlay's 400.
   */
  function projectNoFromCarryDecision(decision) {
    if (!isPlainObject(decision)) return null
    let parsed = null
    try {
      parsed = JSON.parse(baseIdempotencyKeyOf(decision.idempotencyKey))
    } catch (error) {
      parsed = null
    }
    if (!isPlainObject(parsed) || parsed.projectNo === undefined || parsed.projectNo === null) return null
    return firstString(String(parsed.projectNo))
  }

  // 通知下一步: the DingTalk seam. INJECTED by the host for this plugin only — the same
  // INJECTED-per-plugin shape as governedAi and stockPreparationXlsxExport above, and for the same
  // reason: the plugin has no DingTalk client of its own and must not grow one. The host wraps the
  // EXISTING group-destination machinery (packages/core-backend dingtalk-group-destination-service.ts),
  // which is also why the seam speaks in DESTINATION IDs rather than webhooks or people.
  //
  // OPTIONAL — absent → every advance reports `notifyOutcome: 'not_configured'` and still moves the
  // turn. Turn state and notification are separate concerns and a deployment is allowed to want only
  // the first. Duck-typed to
  //   { sendToDestinations({ destinationIds, title, body, initiatedBy }) => Promise<{ delivered, failed }> }.
  const stockPreparationHandoffNotifier = (services && services.stockPreparationHandoffNotifier) || null

  // 通知下一步: the deploy-time chain, parsed ONCE and memoized.
  //
  // LAZY, not resolved at registration, and the difference is load-bearing. A MALFORMED chain must
  // throw rather than degrade (a typo must never be indistinguishable from "nothing configured", or
  // the deployment silently notifies nobody), but that throw must not take the whole plugin's route
  // surface down with it. Resolving here means a bad `stockPreparationHandoff` key fails exactly the
  // two handoff routes, loudly and by name, while every other integration route keeps serving.
  //
  // ABSENT key → `{ configured: false }` → the status read answers `configured: false` and the
  // advance refuses with a named 501 BEFORE touching the store, the notifier or the audit trail. A
  // deployment that never sets it is byte-identical to one that never heard of this feature.
  let stockPreparationHandoffChainCache = null
  function loadStockPreparationHandoffChain() {
    if (!stockPreparationHandoffChainCache) {
      stockPreparationHandoffChainCache = parseStockPreparationHandoffConfig(context && context.config)
    }
    return stockPreparationHandoffChainCache
  }
  /**
   * 通知下一步: dispatch one composed handoff notification. Returns an OUTCOME ENUM, never throws.
   *
   * NOT THROWING IS THE POINT. This runs AFTER the turn has already committed, so a throw here would
   * turn a successful handoff into a 500 and the operator would reasonably click again — at which
   * point they would be told "already handed off" and would have no idea whether anyone was ever
   * notified. Returning an enum lets the route answer honestly: the turn moved, the message did not
   * go out, go and tell them yourself.
   *
   *   'no_destination' —— no notifier injected, or the chain names no destination for this hop. The
   *                       turn still moved; a deployment is allowed to want turn state without
   *                       notifications. Since J3 the route no longer reaches this function in either
   *                       case (both fold into `hopHasDestination`, so no claim is spent), but the
   *                       guards stay: a dispatcher that can be called with nothing to send to must
   *                       still answer honestly rather than inventing a delivery.
   *                       NOT 'not_configured' — that meant "this deployment has no chain", which is
   *                       the advance route's 501 and has its own error copy.
   *   'sent'           —— every destination took it.
   *   'partial'        —— SOME destinations took it and some did not (RC4). Only the terminal hop
   *                       fans out — 仓库 AND 采购 — and that is exactly the hop where collapsing this
   *                       into 'sent' was worst: the department whose robot is broken is never told,
   *                       the operator is told in words that the group HAS been told, and at-most-once
   *                       means clicking again can never fix it. The host already keeps going past a
   *                       failure and returns both counts; the route used to discard `failed`.
   *   'failed'         —— the host threw, or every destination refused it.
   */
  async function dispatchStockPreparationHandoffNotification(notification) {
    if (!notification || !Array.isArray(notification.destinationIds) || notification.destinationIds.length === 0) {
      return 'no_destination'
    }
    if (!stockPreparationHandoffNotifier || typeof stockPreparationHandoffNotifier.sendToDestinations !== 'function') {
      return 'no_destination'
    }
    try {
      const result = await stockPreparationHandoffNotifier.sendToDestinations({
        destinationIds: notification.destinationIds,
        title: notification.title,
        body: notification.body,
      })
      const delivered = result && Number.isFinite(Number(result.delivered)) ? Number(result.delivered) : 0
      const failed = result && Number.isFinite(Number(result.failed)) ? Number(result.failed) : 0
      if (delivered === 0) return 'failed'
      return failed > 0 ? 'partial' : 'sent'
    } catch (error) {
      // Values-free by construction: the outcome is an enum and the host's own message is discarded
      // here rather than echoed, so a webhook error string can never reach the caller or the UI.
      if (routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn('[plugin-integration-core] stock-prep handoff notification failed; the turn already advanced')
      }
      return 'failed'
    }
  }

  // RC1 — IS THE DATABASE'S AUDIT VOCABULARY WIDE ENOUGH FOR THIS ACTION YET?
  //
  // `requireStockPreparationAudit()` proves the audit SERVICE is wired. It cannot prove the audit
  // TABLE will accept what we are about to write, and those are different facts: `db:migrate` is a
  // separate CLI, so a deployment can run code that knows about `handoff_advance` against a schema
  // whose CHECK constraint stops at 082. Every advance then moved the cursor, failed at the audit
  // insert, and handed the operator a raw constraint-violation message.
  //
  // ONLY THE POSITIVE VERDICT IS CACHED (G4), and the asymmetry is the whole point. The first cut
  // memoised whatever came back, so a deployment that ran migration 085 exactly as the 503 told it to
  // kept being refused until somebody restarted the process — a refusal its own instructions could
  // not clear, with nothing anywhere saying a restart was needed.
  //
  //   supported:true  — a deployment fact that cannot regress (a CHECK constraint is never narrowed
  //                     by a later migration), so it is cached for the life of the process and the
  //                     steady state costs nothing.
  //   supported:false — a TRANSIENT deployment state that the operator is actively being told to fix.
  //                     Re-probed on every request: one rolled-back INSERT per request while the
  //                     route is genuinely broken and refusing anyway is cheap, and it means the very
  //                     next click after `db:migrate` succeeds.
  //
  // The probe fails OPEN on anything it cannot diagnose — see the store — so a connection blip
  // degrades to "just try the write", exactly as before this existed.
  const stockPreparationAuditVocabularySupported = new Set()
  async function requireStockPreparationAuditVocabulary(audit, action, migration, tenantId) {
    if (!audit || typeof audit.supportsAction !== 'function') return
    if (stockPreparationAuditVocabularySupported.has(action)) return
    let verdict
    try {
      verdict = await audit.supportsAction(action, { tenantId })
    } catch (error) {
      // A probe that itself blew up tells us nothing; do not convert it into a refusal.
      return
    }
    if (verdict && verdict.supported === false) {
      throw new HttpRouteError(
        503,
        'STOCK_PREPARATION_AUDIT_VOCABULARY_UNAVAILABLE',
        `this database does not yet accept the '${action}' audit action; run migration ${migration} before using this route`,
        { migration },
      )
    }
    stockPreparationAuditVocabularySupported.add(action)
  }

  // How far back the status read looks for notification_lost rows. Bounded because this is a display
  // hint on a hot read: a project whose trail is longer than this has had far bigger problems, and the
  // banner degrades to showing the recent losses rather than to costing the page.
  const STOCK_PREPARATION_HANDOFF_LOST_LOOKBACK = 200

  function requireConfiguredStockPreparationHandoffChain() {
    const chain = loadStockPreparationHandoffChain()
    if (!chain.configured) {
      throw new HttpRouteError(501, 'STOCK_PREPARATION_HANDOFF_NOT_CONFIGURED', 'this deployment has no stock-preparation handoff chain configured')
    }
    return chain
  }

  /**
   * IS THIS CHAIN THIS TENANT'S? Returns the chain when the answer is yes.
   *
   * Every configured chain names its tenant — the parser refuses one that does not — and it belongs
   * to that tenant alone: the destination ids it carries are deploy config, the host proves only that
   * they are admin-managed, and nothing downstream relates a destination's org to the tenant whose
   * project is about to be announced into it. So the refusal is here, before any write.
   *
   * G7 — AND THE REFUSAL IS INDISTINGUISHABLE FROM "THERE IS NO CHAIN HERE". The first cut answered a
   * distinct 403 CHAIN_NOT_FOR_THIS_TENANT, which meant one POST told a foreign tenant that this
   * deployment HAS a 备料 chain and it is somebody else's — a one-bit cross-tenant configuration
   * disclosure that the sibling status route was deliberately written to prevent (it answers
   * `configured: false` to exactly the same caller). A guard that the neighbouring route undoes is
   * not a guard, so the wire answer is now the same 501 an unconfigured deployment gives, and the
   * DISTINCT reason stays where an operator can use it and a stranger cannot: the log.
   *
   * The `chain.tenantId &&` guard is retained for the unconfigured chain object (whose tenantId is
   * null), which callers never reach with a real tenant because they check `configured` first.
   */
  function requireStockPreparationHandoffChainForTenant(chain, tenantId) {
    if (chain.tenantId && chain.tenantId !== tenantId) {
      if (routeLogger && typeof routeLogger.warn === 'function') {
        // Tenant ids are handles, not customer values, and this line is the operability half the wire
        // answer gives up.
        routeLogger.warn(
          `[plugin-integration-core] stock-prep handoff chain belongs to tenant ${chain.tenantId}; refusing an advance from ${tenantId} as not-configured`,
        )
      }
      throw new HttpRouteError(
        501,
        'STOCK_PREPARATION_HANDOFF_NOT_CONFIGURED',
        'this deployment has no stock-preparation handoff chain configured',
      )
    }
    return chain
  }
  let vendorPresetCatalogCache = null
  function loadVendorPresetCatalog() {
    if (vendorPresetCatalogCache) return vendorPresetCatalogCache
    try {
      vendorPresetCatalogCache = loadVendorPresetsFromDir().map((entry) => entry.preset)
    } catch (err) {
      // A broken catalog must not take the routes down; the copilot degrades to family-agnostic.
      if (routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn('[plugin-integration-core] vendor preset catalog failed to load; copilot runs family-agnostic')
      }
      vendorPresetCatalogCache = []
    }
    return vendorPresetCatalogCache
  }

  function getMultitableRecordsApi() {
    const records = context && context.api && context.api.multitable && context.api.multitable.records
    if (!records || typeof records.queryRecords !== 'function') {
      throw new HttpRouteError(501, 'TABLE_ACTION_RECORDS_API_UNAVAILABLE', 'multitable records API is not available')
    }
    return records
  }

  // #3751 MVP: multitable provisioning accessor for the sync-run PERSIST route (findObjectSheet resolves
  // each MVP objectId -> sheetId). Same dep the MVP readiness/ensure paths use (context.api.multitable
  // .provisioning); we only need findObjectSheet here (persist never creates a sheet).
  function getMultitableProvisioning() {
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    if (!provisioning || typeof provisioning.findObjectSheet !== 'function') {
      throw new HttpRouteError(503, 'STOCK_PREPARATION_MVP_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available', {
        requiredMethods: ['findObjectSheet'],
      })
    }
    return provisioning
  }

  // Confirmation-ledger readback, resolved HERE on the server exactly like
  // `installedFieldProperties` / `extFieldMapping`: from auth-derived tenant +
  // server-held multitable APIs, threaded into the table-action as a parameter,
  // NEVER request-supplied (the body allowlists cannot name it). Before the
  // ledger table is provisioned it degrades to an empty review — the pre-ledger
  // dry-run behaviour, byte-identical: no reusable decision, the planner holds.
  function confirmationDecisionResolverForRequest(req) {
    const tenantId = resolveTenantId(req, {})
    const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
    return async ({ projectNo, plan, sourceRevision }) => {
      try {
        return await loadConfirmedDuplicatePolicyReview({
          recordsApi: getMultitableRecordsApi(),
          provisioning: getMultitableProvisioning(),
          targetProjectId,
          permission: 'admin',
          projectNo,
          plan,
          sourceRevision,
        })
      } catch (error) {
        if (error instanceof StockPreparationConfirmationDecisionError && error.code === 'CONFIRMATION_DECISION_TARGET_NOT_READY') {
          return { scope: 'table_scope', policies: [] }
        }
        // Same degradation for a host that cannot resolve the ledger object's field ids at all
        // (no provisioning.resolveFieldIds, or no staging project) — the documented pre-ledger
        // posture. Degrading is the FAIL-CLOSED direction here: no readback means no confirmed
        // decision, so every manual-confirm hold simply stands.
        if (error && error.code === 'TABLE_ACTION_FIELD_IDS_UNRESOLVED') {
          return { scope: 'table_scope', policies: [] }
        }
        throw error
      }
    }
  }

  // The scoped provisioning surface the customer-pack installer asserts. Handed over as-is: the
  // installer does its own REQUIRED_PROVISIONING_METHODS check (which deliberately does NOT include
  // ensureObject), so the route must not narrow or widen that list here.
  function getCustomerPackProvisioning() {
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    if (!provisioning) {
      throw new HttpRouteError(503, 'CUSTOMER_PACK_API_UNAVAILABLE', 'customer pack install requires the multitable provisioning API')
    }
    return provisioning
  }

  // Read-back seam accessor. Returns null rather than throwing when the host cannot serve the
  // per-field read: the refresh path must degrade to the (strictly narrower) legacy bands, never
  // start 503-ing because a pack ledger exists.
  function getPackReadbackProvisioning() {
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    if (!provisioning || typeof provisioning.readObjectFieldsContent !== 'function') return null
    return provisioning
  }

  /**
   * Resolve `installedFieldProperties` for one refresh. THIS is what closes the executable gap the
   * comment in stock-preparation-table-actions.cjs used to describe: the ledger names the candidate
   * `ext_` ids, the host says which of them are still live and how they are classified, and the
   * planner is handed the result unchanged.
   *
   * `undefined` (no ledger, no pack installed, or any read failure) means the caller must OMIT the
   * parameter, which is byte-identical to the pre-pack behaviour.
   *
   * FIVE call sites: the small-BOM dry-run, the confirmation-decision route and the small-BOM apply
   * resolve it per request, immediately before one in-process plan/apply. The large-BOM family
   * resolves it twice — once when a plan is built, once when an apply job is APPROVED — and the
   * apply resolution is stored on the job so that the many HTTP chunks of one approved run cannot
   * drift apart.
   */
  async function resolveInstalledFieldProperties(req, action) {
    const objectId = (action && action.target && action.target.objectId)
      || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId
    const tenantId = resolveTenantId(req, {})
    return loadPackInstalledFieldProperties({
      packInstallStore: stockPreparationPackInstalls,
      provisioning: getPackReadbackProvisioning(),
      tenantId,
      projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
      objectId,
      logger: routeLogger,
    })
  }

  /**
   * 目标表字段存在性探针 — the plan layer's input for `assertTargetFieldsExist`
   * (stock-preparation-table-actions.cjs, run first thing inside `computeDryRun`). Threaded EXACTLY
   * like `installedFieldProperties` above: the host's own provisioning surface plus the caller's
   * STAGING project derived from the tenant the route already authenticated —
   * `resolveIntegrationStagingProjectId(tenantId, undefined)`, the same locator readiness/ensure and
   * the pack read-back resolve their project through — and never a request field (the table-action
   * body allowlists cannot name it). The probe decides for itself whether the host can answer: only a
   * host exposing the DB-backed `resolveExistingObjectFieldIds` can, and only its `db` verdict
   * refuses. A host without provisioning gets `undefined` here and plans byte for byte as before.
   *
   * FOUR call sites, one per entry point that plans through `computeDryRun`: the small-BOM dry-run,
   * the confirmation-decision reconcile, mvp-persist and the small-BOM apply. Each passes the tenant
   * it already derived for its own B2a/adapter scope, so the probe's project and the source read's
   * tenant are one value.
   *
   * THREE MORE on the large-BOM lane, which never plans through `computeDryRun`: the expansion-job
   * PLAN route (plans against the target from the stored artifact), the apply-job START route
   * (approves a write) and the apply-job RUN route (writes a chunk). Each calls the SAME exported
   * probe on the STORED expansion job's action snapshot — the target the plan was built for and the
   * target the checkpoint job writes, never the live binding — before the existing-row read, the
   * approval, and the chunk write respectively. The judgement is still the one function; the lane
   * has no shared plan seam to hang it on, so its entry points call it the way they thread
   * `installedFieldProperties`.
   */
  function targetFieldExistenceForTenant(tenantId) {
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    if (!provisioning) return undefined
    return { provisioning, projectId: resolveIntegrationStagingProjectId(tenantId, undefined) }
  }

  // 批次标识 BI-1b (design §4.4, §6.1, §7.1; register R-65) — THE PULL-BATCH LANE INPUT, server-held, built per request.
  //   band          the two PHYSICAL band ids the install would create (the host's pure getFieldId derivation), whatever
  //                 the switch says: every reader strips both cells onto a Symbol (hash-neutral). NEVER throws: a host
  //                 without provisioning / getFieldId has no band (critic M1) — never a 503 while the switch is off.
  //   enabled       the pull-batch switch, read HERE per request (the lanes helper is its one reader).
  //   store         the ledger, only while the switch is on (off => zero ledger IO by construction).
  //   holderWithin  inside a lease only: the lock's in-transaction holder assert, run FIRST in every ledger transaction
  //                 the run makes (S6 C-6), so a frozen writer woken after a takeover can neither open nor close a batch.
  function pullBatchBandFor(tenantId, target) {
    let projectId
    try {
      projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
    } catch {
      return undefined
    }
    return pullBatchLanes.derivePullBatchBand({ provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning, projectId, target })
  }
  function pullBatchHolderWithinFor(guard) {
    const lock = stockPreparationProjectWriteLock
    if (!guard || typeof guard.hostWriteFence !== 'function' || !lock || typeof lock.assertHolderWithin !== 'function') return null
    return (trx) => lock.assertHolderWithin(trx, guard.scopeKey, { leaseId: guard.hostWriteFence().leaseId, fencingEpoch: guard.fencingEpoch, reason: 'pull_batch' })
  }
  // The status read's server-held inputs (the ADMIN status route, readiness v3, the board stanza): host reads, the band
  // for the reader strip, and the ledger only while the switch is on (off => no ledger read, no rows read).
  function pullBatchStatusDepsFor({ tenantId, projectNo, target, enabled = pullBatchLanes.stockPrepPullBatchEnabled() }) {
    return {
      enabled,
      provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
      projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
      objectId: target && target.objectId,
      tenantId,
      sheetId: target && target.sheetId,
      projectNo,
      store: enabled ? stockPreparationPullBatchStore : null,
      recordsApi: getMultitableRecordsApi(),
      target,
      readExistingStockPreparationRows: tableActionInternals.readExistingStockPreparationRows,
      band: pullBatchBandFor(tenantId, target),
    }
  }
  // 批次标识 BI-2 (design §8.2, §9; register R-65) — THE INSTALL'S SERVER-HELD DEPS, built per request. Wiring only: the
  // library (lib/stock-preparation-pull-batch-install.cjs) decides everything. The ledger, the lease, the bump and the audit
  // exist only while the switch is on (OFF: the dry-run reads the host only). Nothing guard-bound is built eagerly: the
  // fenced patch is a FACTORY the library calls inside the lease. The staging project is derived from the VERIFIED tenant.
  function pullBatchKnownFieldIdsOf(target, extra = []) {
    return Array.from(new Set([
      ...STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => field.id),
      ...Object.keys((target && target.fieldIdMap) || {}),
      ...(Array.isArray(extra) ? extra.filter((id) => typeof id === 'string' && id) : []),
    ]))
  }
  function pullBatchAuditWithinFor({ tenantId, projectNo, sheetId, actor }) {
    if (!stockPreparationAudit || typeof stockPreparationAudit.appendWithin !== 'function') return null
    return (trx, entry) => stockPreparationAudit.appendWithin(trx, {
      tenantId,
      projectId: projectNo,
      action: STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION,
      subjectId: sheetId,
      mode: entry.mode,
      actor,
      detail: entry.detail,
    })
  }
  // The fenced band-cell patch (main): the host must honour the write fence (checked once, the writer's own assert), then
  // per patch the pre-write CAS and the host-write bracket; a host fence refusal becomes the guard's own fence error.
  function pullBatchFencedPatchFor(target, guard) {
    const recordsApi = getMultitableRecordsApi()
    if (guard) assertHostFencedWriteSupported(recordsApi, guard)
    return async ({ recordId, changes, expectedVersion }) => {
      if (!guard) return recordsApi.patchRecord({ sheetId: target.sheetId, recordId, changes, expectedVersion })
      await guard.beforeWrite({ operation: 'patchRecord', decision: 'pull_batch_install' })
      try {
        return await guard.withHostWrite(() => recordsApi.patchRecord({ sheetId: target.sheetId, recordId, changes, expectedVersion, writeFence: guard.hostWriteFence() }))
      } catch (error) {
        if (isHostWriteFenceError(error)) throw await guard.hostFenceRefused(error)
        throw error
      }
    }
  }
  function pullBatchInstallDepsFor({ tenantId, projectNo, action, actor, enabled, registry }) {
    const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    const target = action.target
    const band = pullBatchBandFor(tenantId, target)
    const lock = enabled ? stockPreparationProjectWriteLock : null
    const writeScope = sheetWriteScopeKey(target.sheetId)
    return {
      enabled,
      scope: { tenantId, sheetId: target.sheetId, projectNo },
      target,
      projectId,
      band,
      store: enabled ? stockPreparationPullBatchStore : null,
      provisioning,
      knownFieldIds: pullBatchKnownFieldIdsOf(target, action.extensionFieldIds),
      readRows: () => tableActionInternals.readExistingStockPreparationRows(getMultitableRecordsApi(), target, projectNo, { pullBatchBand: band }),
      parkedManualRowsOf: manualPrefixRowsOf,
      readPlmLock: () => readProjectSheetPlmSystemColumnLock({ provisioning, projectId, objectId: target.objectId }),
      bandDescriptors: pullBatchBandFieldDescriptors,
      bandPropertyOf: pullBatchBandProperty,
      isBandProperty: isPullBatchBandProperty,
      ensureFillView: ({ locale }) => ensureStockPreparationFillView({ provisioning, projectId, objectId: target.objectId, sheetId: target.sheetId, locale }),
      ensureTodoView: ({ locale }) => ensureStockPreparationTodoView({ provisioning, projectId, objectId: target.objectId, sheetId: target.sheetId, locale }),
      labelLocale: () => resolveTemplateLabelLocale(),
      readRecord: (recordId) => getMultitableRecordsApi().getRecord({ sheetId: target.sheetId, recordId }),
      patchBandCellsFor: (guard) => pullBatchFencedPatchFor(target, guard),
      withLease: lock ? (fn) => lock.withProjectWriteLease(writeScope, { purpose: pullBatchInstall.PULL_BATCH_INSTALL_LEASE_PURPOSE, runId: `pull-batch-install:${crypto.randomUUID()}`, tenantId }, fn) : undefined,
      holderWithinFor: pullBatchHolderWithinFor,
      bumpAfterRelease: lock ? () => lock.bumpGeneration(writeScope, { reason: 'pull_batch_install', tenantId }) : undefined,
      withRegistryLock: (fn) => registry.withActiveRowLocked({ tenantId, projectNo }, fn),
      auditWithin: enabled ? pullBatchAuditWithinFor({ tenantId, projectNo, sheetId: target.sheetId, actor }) : null,
      actor,
      logger: routeLogger,
      writeBudget: pullBatchInstall.PULL_BATCH_INSTALL_WRITE_BUDGET,
    }
  }
  // Born ready (design §9; P2-7): the switch is read FIRST and OFF answers null before any IO — the create route is then
  // IO-identical by construction. No lease: the sheet is not registered yet, so no pull lane can reach it.
  function pullBatchBirthDepsFor({ tenantId, projectNo, provisioned, createPlan, actor }) {
    if (!pullBatchLanes.stockPrepPullBatchEnabled() || !provisioned) return null
    const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    const target = { sheetId: provisioned.sheetId, objectId: provisioned.objectId, fieldIdMap: provisioned.fieldIdMap || {} }
    const band = pullBatchBandFor(tenantId, target)
    const packFieldIds = createPlan && Array.isArray(createPlan.packs)
      ? createPlan.packs.flatMap((pack) => (Array.isArray(pack.extensionFields) ? pack.extensionFields.map((field) => field && field.id) : []))
      : []
    return {
      enabled: true,
      scope: { tenantId, sheetId: target.sheetId, projectNo },
      target,
      projectId,
      band,
      store: stockPreparationPullBatchStore,
      provisioning,
      knownFieldIds: pullBatchKnownFieldIdsOf(target, packFieldIds),
      readRows: () => tableActionInternals.readExistingStockPreparationRows(getMultitableRecordsApi(), target, projectNo, { pullBatchBand: band }),
      parkedManualRowsOf: manualPrefixRowsOf,
      bandDescriptors: pullBatchBandFieldDescriptors,
      labelLocale: () => resolveTemplateLabelLocale(),
      auditWithin: pullBatchAuditWithinFor({ tenantId, projectNo, sheetId: target.sheetId, actor }),
      actor,
      logger: routeLogger,
    }
  }
  // The chunk's lane, re-bound INSIDE its lease (same switch reading as the probe fold before the lease).
  function pullBatchLaneInLease(lane, guard) {
    return Object.freeze({ ...lane, holderWithin: lane.enabled ? pullBatchHolderWithinFor(guard) : null })
  }
  function pullBatchContextFor(tenantId, target, { guard } = {}) {
    const enabled = pullBatchLanes.stockPrepPullBatchEnabled()
    return Object.freeze({
      band: pullBatchBandFor(tenantId, target),
      enabled,
      store: enabled ? stockPreparationPullBatchStore : null,
      tenantId,
      holderWithin: enabled ? pullBatchHolderWithinFor(guard) : null,
    })
  }

  // 批次标识 BI-7 (ruling C6): the settings routes exist only while BOTH switches are exactly 'true', each read PER
  // REQUEST by its one reader (the lanes helper / the project-targets module). Off => 404 SETTINGS_DISABLED, zero IO.
  function requireStockPreparationPullBatchSettingsEnabled() {
    pullBatchSettings.assertPullBatchSettingsEnabled({
      pullBatchEnabled: pullBatchLanes.stockPrepPullBatchEnabled(),
      projectSheetsEnabled: stockPreparationProjectSheetsEnabled(process.env),
    })
  }

  // ── Batch-refresh step 6d-2a (S6-6; design §6.6; register R-91) — THE DOUBLED-SHEET REPAIR's server-held wiring. The
  // library (lib/stock-preparation-sheet-repair.cjs) decides everything; these functions only bind it to this request.
  //
  // THE SWITCHES, each read PER REQUEST by its one reader: the project-sheets switch and the repair switch
  // (MULTITABLE_STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED, exact 'true', default OFF). Either off => 404 before any IO — the
  // whole repair surface (preview, fills report and run list included) is invisible.
  function requireStockPreparationSheetRepairEnabled() {
    requireProjectSheetsEnabled()
    if (!stockPreparationSheetRepair.stockPrepSheetRepairWriteEnabled()) {
      throw new HttpRouteError(404, stockPreparationSheetRepair.SHEET_REPAIR_ERROR_CODES.DISABLED, `the stock-preparation sheet repair is disabled on this deployment (${stockPreparationSheetRepair.STOCK_PREP_SHEET_REPAIR_WRITE_ENABLED_ENV} is not 'true')`)
    }
  }
  function requireStockPreparationSheetRepairStore() {
    const store = stockPreparationSheetRepairStore
    for (const method of ['probeReadable', 'listRunsOf', 'listRuns', 'readRun', 'readClaim', 'beginRun', 'finishRun', 'closeVerifiedRun']) {
      if (!store || typeof store[method] !== 'function') {
        throw new HttpRouteError(501, stockPreparationSheetRepair.SHEET_REPAIR_ERROR_CODES.UNAVAILABLE, 'the sheet-repair ledger is not wired on this server; nothing was done', { field: 'store', partial: false })
      }
    }
    return store
  }
  /**
   * The guard chain every repair route runs AFTER its gate, its switches and its closed input (all pure): the project
   * number (and, for the POST, its typed repetition) -> services, each refused 501 by name (the audit store with its
   * in-transaction append, the registry, the write lock with its holder assert, the refresh governance, the repair
   * ledger) -> the host-vouched operator scope (a tenantless platform admin is refused) -> the audit vocabulary -> the
   * registry row (ABSENT / ARCHIVED 409) -> the WRITE target, walled to the tenant, a project sheet and the registry's
   * own -> the ledger probe (503 without migration 108). Never echoes the project number.
   */
  async function stockPreparationSheetRepairContext(req, user, { confirmProjectNo = null } = {}) {
    const codes = stockPreparationSheetRepair.SHEET_REPAIR_ERROR_CODES
    const audits = stockPreparationSheetRepair.SHEET_REPAIR_AUDIT
    const projectNo = firstString(requestParams(req).projectNo)
    if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
      throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
    }
    if (confirmProjectNo !== null && confirmProjectNo !== projectNo) {
      throw new HttpRouteError(409, codes.CONFIRM_MISMATCH, 'confirmProjectNo must repeat the project number of the path exactly', { field: 'confirmProjectNo' })
    }
    const audit = requireStockPreparationAudit()
    if (typeof audit.appendWithin !== 'function') {
      throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store cannot write inside the repair transactions; nothing is repaired without its audit rows')
    }
    const registry = requireStockPreparationProjectTargets()
    const lock = requireStockPreparationProjectWriteLock()
    if (typeof lock.assertHolderWithin !== 'function') {
      throw new HttpRouteError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet write lock offers no in-transaction holder assert; nothing is repaired without it', { reason: 'holder_within' })
    }
    requireStockPreparationRefreshServices()
    const store = requireStockPreparationSheetRepairStore()
    const scope = await resolveOperatorValueScope({
      user,
      authenticatedTenantId: req.authenticatedTenantId,
      explicitTenantIds: collectExplicitTenantIds(req, {}),
      tenantPrincipalDirectory,
    })
    const tenantId = scope.tenantId
    await requireStockPreparationAuditVocabulary(audit, audits.readAction, audits.readMigration, tenantId)
    await requireStockPreparationAuditVocabulary(audit, audits.writeAction, audits.writeMigration, tenantId)
    const registryRow = await registry.get({ tenantId, projectNo })
    if (!registryRow) {
      throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'this project has no registered stock-preparation sheet in your tenant', { field: 'projectNo' })
    }
    if (registryRow.status === 'archived') {
      throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'this project\'s stock-preparation sheet is archived; restore it first', { field: 'projectNo' })
    }
    const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
      tenantId,
      workspaceId: null,
      actionId: PLM_STOCK_PREPARATION_ACTION_ID,
      projectNo,
      targetPurpose: 'write',
    }))
    await assertResolvedProjectTargetTenancy(action, tenantId)
    if (!action.target || action.target.objectId !== registryRow.objectId || action.target.sheetId !== registryRow.sheetId || !isPlmLockTargetObjectId(action.target.objectId)) {
      throw new HttpRouteError(409, codes.OBJECT_REFUSED, 'only this project\'s registered stock-preparation sheet can be repaired', { field: 'projectNo' })
    }
    await store.probeReadable()
    return { tenantId, projectNo, action, actor: user.id || user.email, tenantClaimVerified: scope.tenantClaimVerified === true }
  }
  // The project's rows as every reader reads them: the project-scoped read with the batch band stripped (a repair never
  // sees, hashes or writes a band cell — ruling C7).
  function sheetRepairRowsReaderFor({ tenantId, projectNo, action }) {
    const band = pullBatchBandFor(tenantId, action.target)
    return () => tableActionInternals.readExistingStockPreparationRows(getMultitableRecordsApi(), action.target, projectNo, { pullBatchBand: band })
  }
  function sheetRepairReadAuditFor({ tenantId, actor, tenantClaimVerified }) {
    const audit = requireStockPreparationAudit()
    return (entry) => audit.append({
      tenantId,
      action: stockPreparationSheetRepair.SHEET_REPAIR_AUDIT.readAction,
      actor,
      mode: entry.mode,
      detail: { ...entry.detail, tenantClaimVerified },
    })
  }
  // The fenced repair patch — the pull-batch install's `pullBatchFencedPatchFor` pattern (rebaseline B-18: no second
  // fenced-patch runner): the host must honour the write fence (checked once, the writer's own assert), then per patch
  // the pre-write holder CAS and the host-write bracket; a host fence refusal becomes the guard's own fence error. Unlike
  // the install's, it has NO unfenced branch and NO unversioned one: a repair patch always carries the lease's fence and
  // the version the row was planned at.
  function sheetRepairFencedPatchFor(target, guard) {
    const recordsApi = getMultitableRecordsApi()
    if (!guard || typeof guard.beforeWrite !== 'function') {
      throw new HttpRouteError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet repair requires the sheet write fence; nothing is written without it', { reason: 'write_fence_required' })
    }
    assertHostFencedWriteSupported(recordsApi, guard)
    return async ({ recordId, changes, expectedVersion }) => {
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
        throw new HttpRouteError(500, stockPreparationSheetRepair.SHEET_REPAIR_ERROR_CODES.UNAVAILABLE, 'a sheet-repair patch must name the version it was planned at; nothing was written', { field: 'expectedVersion', partial: false })
      }
      await guard.beforeWrite({ operation: 'patchRecord', decision: 'sheet_repair' })
      try {
        return await guard.withHostWrite(() => recordsApi.patchRecord({ sheetId: target.sheetId, recordId, changes, expectedVersion, writeFence: guard.hostWriteFence() }))
      } catch (error) {
        if (isHostWriteFenceError(error)) throw await guard.hostFenceRefused(error)
        throw error
      }
    }
  }
  // 批次标识 (rebaseline B-9; coordinator ruling C-2) — THE INSTALL STATE of the sheet as the repair's gate reads it: the
  // VALUES-FREE facts of the sheet's batch-ledger row (the library decides from them; this only reads). No row =>
  // `{ present: false }`; else the row's history status, whether it still carries a persisted install plan (the plan or
  // its digest — an aborted first install keeps both; the plan itself is never handed on) and whether its settings lock
  // is held. A read that fails, or answers something that is not the ledger's shape — a row object WITHOUT one of those
  // facts included — is 503 by name: never "no row", "no plan" or "not locked".
  async function sheetRepairInstallFactsOf(scope) {
    let state
    try {
      state = await stockPreparationPullBatchStore.readSheetState(scope)
    } catch (error) {
      if (error && Number.isInteger(error.status) && typeof error.code === 'string') throw error
      throw new HttpRouteError(503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED', 'the pull-batch ledger could not be read; a sheet is not repaired without knowing whether its batch columns are being installed', { operation: 'read_sheet', partial: false })
    }
    if (!isPlainObject(state) || !Object.prototype.hasOwnProperty.call(state, 'sheet') || (state.sheet !== null && !isPlainObject(state.sheet))) {
      throw new HttpRouteError(503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED', 'the pull-batch ledger answered no sheet state; a sheet is not repaired without knowing whether its batch columns are being installed', { operation: 'read_sheet_shape', partial: false })
    }
    if (state.sheet === null) return { present: false }
    const row = state.sheet
    if (['historyStatus', 'historyPlan', 'historyPlanDigest', 'settingsLockedAt'].some((key) => !Object.prototype.hasOwnProperty.call(row, key))) {
      throw new HttpRouteError(503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED', 'the pull-batch ledger answered a sheet row without its install facts; a sheet is not repaired without knowing whether its batch columns are being installed', { operation: 'read_sheet_facts', partial: false })
    }
    const held = (value) => value !== null && value !== undefined
    return { present: true, historyStatus: row.historyStatus, planPersisted: held(row.historyPlan) || held(row.historyPlanDigest), settingsLocked: held(row.settingsLockedAt) }
  }
  /**
   * The repair's server-held deps, built per request. Nothing guard-bound is built eagerly: the fenced patch, the holder
   * check, the holder assert and the in-lease source read are FACTORIES the library calls inside the lease. The source
   * read of a retire is the pull's own (B2a authorization, the source adapter, the governance consult) — for a preview
   * without a guard, for an execute inside the `sheet_repair` lease. 批次标识 (rebaseline B-9; ruling C-2): the install
   * gate reads the batch ledger's sheet row on EVERY preview and execute of a recipe, WHATEVER the batch switch says — a
   * production-write tool never assumes "not installing", and migration 105 is on every build that has 108. It is the
   * repair's ONLY statement on the batch ledger and it is a read; the fills report and the run list never make it. So
   * with the batch switch off nothing else of the deployment changes (rebaseline B-6 stands for every other surface).
   */
  function sheetRepairDepsFor(req, ctx) {
    const { tenantId, projectNo, action, actor, tenantClaimVerified } = ctx
    const lock = requireStockPreparationProjectWriteLock()
    const audit = requireStockPreparationAudit()
    const audits = stockPreparationSheetRepair.SHEET_REPAIR_AUDIT
    const target = action.target
    const scope = { tenantId, sheetId: target.sheetId, projectNo }
    const writeScope = sheetWriteScopeKey(target.sheetId)
    const parameters = { projectNo }
    // The install gate MUST be answerable, switch on or off: an unwired batch ledger refuses the request by name before
    // the sheet, the source, the sheet lease or a repair run is touched (never "not installing").
    if (!stockPreparationPullBatchStore || typeof stockPreparationPullBatchStore.readSheetState !== 'function') {
      throw new HttpRouteError(503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED', 'the pull-batch ledger is not wired on this server; a sheet is not repaired without knowing whether its batch columns are being installed', { operation: 'store_unwired', partial: false })
    }
    const readRows = sheetRepairRowsReaderFor(ctx)
    return {
      scope,
      actor,
      store: requireStockPreparationSheetRepairStore(),
      physicalFieldIds: Object.fromEntries(stockPreparationSheetRepair.SHEET_REPAIR_WRITE_FIELD_IDS.map((fieldId) => [fieldId, stockPreparationPhysicalFieldIdOf(fieldId, target.fieldIdMap)])),
      installStateOf: () => sheetRepairInstallFactsOf(scope),
      readForRetire: async ({ guard } = {}) => {
        const readRunId = b2aRunId('sheet-repair-read')
        const authorized = await assertB2aStockPreparationReadAuthorized(action, parameters, {
          req,
          tenantScope: tenantId,
          purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
          runId: readRunId,
        })
        const sourceAdapter = await loadTableActionSourceAdapter(req, action, { b2aAuthorization: authorized.authorization })
        return readStockPreparationSheetRepairSource({
          action,
          parameters,
          tenantId,
          sourceAdapter,
          recordsApi: getMultitableRecordsApi(),
          installedFieldProperties: await resolveInstalledFieldProperties(req, action),
          targetFieldExistence: targetFieldExistenceForTenant(tenantId),
          extFieldMapping: stockPreparationExtFieldMapping,
          policyStore: context.storage,
          b2aTrialRegistry,
          b2aClaimStore: context.storage,
          b2aOperationClaim,
          b2aRunId: readRunId,
          b2aSourceObjects: authorized.sourceObjects,
          now: Date.now(),
          refreshGovernance: refreshGovernanceFor(tenantId),
          ...(guard ? { projectWriteGuard: guard } : {}),
          // 批次标识 BI-1b: the band for the reader strip (the repair never stamps: no holder assert is bound here).
          pullBatch: pullBatchContextFor(tenantId, target),
        })
      },
      readForRestore: async () => {
        const consult = await refreshGovernanceFor(tenantId).consult({ projectNo, sheetId: target.sheetId })
        if (!isPlainObject(consult) || consult.ok !== true) {
          throw new HttpRouteError(503, 'STOCK_PREP_REFRESH_STORE_FAILED', 'the refresh governance could not be read; nothing was restored', { store: 'governance', operation: 'consult', partial: false })
        }
        return { governed: consult.governed === true, rows: await readRows() }
      },
      assertNoLiveWriter: () => lock.assertNoLiveWriter(writeScope),
      withLease: (runId, fn) => lock.withProjectWriteLease(writeScope, { purpose: stockPreparationSheetRepair.SHEET_REPAIR_LEASE_PURPOSE, runId, tenantId }, fn),
      // Ruling C-4: ONE holder CAS of the guard before the begin spends the one-shot claim — the guard's own pre-write
      // check, so a guard already lost (a failed heartbeat, a lapsed lease) refuses there and the approval is not burnt.
      assertHolder: (guard) => {
        if (!guard || typeof guard.beforeWrite !== 'function') {
          throw new HttpRouteError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet repair requires the sheet write fence; nothing is begun without it', { reason: 'write_fence_required' })
        }
        return guard.beforeWrite({ operation: 'sheetRepairBegin', decision: 'sheet_repair' })
      },
      holderWithinFor: (guard) => (trx) => lock.assertHolderWithin(trx, guard.scopeKey, { leaseId: guard.hostWriteFence().leaseId, fencingEpoch: guard.fencingEpoch, reason: 'sheet_repair' }),
      leaseOf: (guard) => ({ leaseId: guard.hostWriteFence().leaseId, fencingEpoch: guard.fencingEpoch }),
      patchFor: (guard) => sheetRepairFencedPatchFor(target, guard),
      bumpAfterRelease: () => lock.bumpGeneration(writeScope, { reason: stockPreparationSheetRepair.SHEET_REPAIR_GENERATION_REASON, tenantId }),
      auditWithin: (trx, entry) => audit.appendWithin(trx, {
        tenantId,
        projectId: projectNo,
        action: audits.writeAction,
        subjectId: entry.subjectId,
        mode: entry.mode,
        actor,
        detail: { ...entry.detail, tenantClaimVerified },
      }),
      auditRead: sheetRepairReadAuditFor(ctx),
      newRunId: () => `${stockPreparationSheetRepair.SHEET_REPAIR_RUN_ID_PREFIX}${crypto.randomUUID()}`,
      logger: routeLogger,
    }
  }

  // FRESHNESS-DIVERGENCE NOTICE for the large-BOM job family.
  //
  // The two small-BOM refresh routes apply the configured source->`ext_` mapping. The large-BOM
  // routes still do NOT: they expand into a stored job and plan out of that artifact, and no call in
  // this family supplies `extFieldMapping`. `installedFieldProperties` IS supplied now — the plan
  // route resolves it per request and the apply-job START route freezes it into the job — so the
  // two inputs no longer travel together on this path, which is exactly why the notice below is
  // still conditional on a configured MAPPING and only on that.
  //
  // The consequence is NOT "no `ext_` write", and for MAPPER-TERRITORY `ext_` ids it did not change
  // when the band arrived: with no mapping the expansion rows carry no mapper-filled `ext_` key, so
  // `pickFields` (which skips `row[field] === undefined`) leaves those ids out of the update patch.
  // What the band DID open on this path is the (<=5) F1c/F1c-b planner-derived pack columns, which
  // reach the patch only when the action declares them, the pack classifies them plm_system and
  // the incoming cell is blank — pinned by the installed-fields-wiring suite. A patch does not
  // blank what it omits. Any `ext_` value an earlier
  // SMALL-path refresh wrote therefore SURVIVES while every canonical column around it moves to
  // today's source. The row reads as fresh while its tenant columns sit at an older epoch, which in
  // a 备料 table is a worse failure than a missing value.
  //
  // Which path a project takes is not the operator's choice and is not monotonic either:
  // `read_time_limit_exceeded` is in LARGE_BOM_BOUNDED_ERROR_TYPES, so one unchanged project can go
  // small one day and large the next purely because the source was slow.
  //
  // So the divergence is ANNOUNCED rather than left silent, on every response in this family.
  // CONDITIONAL on purpose: with no mapping configured the payload is byte-identical to what it was
  // before this key existed, which is what keeps the inertness guarantee provable. Values-free — a
  // mappingId is a slug and a mappingVersion an integer, both schema, never a source cell.
  //
  // Deliberately NOT a 409. Refusing large BOMs whenever a mapping is configured would turn a
  // freshness divergence into "large projects cannot be refreshed at all" for a capability that is
  // dormant by default — a strictly worse trade than the one it would fix.
  function largeBomJobResponse(payload) {
    if (!stockPreparationExtFieldMapping) return payload
    return {
      ...payload,
      extFieldMappingConfiguredButNotAppliedOnThisPath: {
        mappingId: stockPreparationExtFieldMapping.mappingId,
        mappingVersion: stockPreparationExtFieldMapping.mappingVersion,
      },
    }
  }

  function stockPreparationSqlServerRunInput(req) {
    const body = requestBody(req)
    const query = requestQuery(req)
    const params = requestParams(req)
    if (
      !isPlainObject(body)
      || Object.keys(body).length !== 1
      || !Object.prototype.hasOwnProperty.call(body, 'operationId')
      || Object.keys(query).length !== 0
      || Object.keys(params).length !== 0
      || typeof body.operationId !== 'string'
      || body.operationId.length < 1
      || body.operationId.length > 128
      || body.operationId.trim() !== body.operationId
      || /[\u0000-\u001F\u007F]/.test(body.operationId)
    ) {
      throw new HttpRouteError(
        400,
        'STOCK_PREPARATION_SQLSERVER_SEALED_SNAPSHOT_REQUEST_INVALID',
        'request must contain only a valid operationId',
      )
    }
    return Object.freeze({ operationId: body.operationId })
  }

  async function loadStockPreparationReadonlySource(req, input, errorCode) {
    if (!input.readSourceConfigId) {
      throw new HttpRouteError(400, errorCode, 'readSourceConfigId is required', { field: 'readSourceConfigId' })
    }
    const configScope = {
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      id: input.readSourceConfigId,
    }
    let row
    try {
      row = await readSourceConfigs.getForRuntime(scopedInput(req, configScope))
    } catch (error) {
      throw mapReadSourceConfigError(error)
    }
    if (!firstString(row && row.systemId)) {
      throw new HttpRouteError(409, 'STOCK_PREPARATION_SOURCE_SYSTEM_UNAVAILABLE', 'approved source-run system is unavailable')
    }

    let preparedRead
    try {
      preparedRead = prepareConfiguredRead({ config: row.config, inputs: input.inputs })
    } catch (error) {
      throw new HttpRouteError(400, errorCode, 'approved source-run config is not executable', {
        reason: error && typeof error.reason === 'string' ? error.reason : 'invalid',
      })
    }

    const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
    let system
    try {
      system = await loadSystem(scopedAdapterInput(req, {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        id: row.systemId,
      }))
    } catch (error) {
      const status = /NotFound/.test(error && error.name ? String(error.name) : '') ? 409 : 503
      throw new HttpRouteError(status, 'STOCK_PREPARATION_SOURCE_SYSTEM_UNAVAILABLE', 'approved source-run system is unavailable')
    }
    if (!system || system.kind !== preparedRead.plan.requiredKind) {
      throw new HttpRouteError(409, 'STOCK_PREPARATION_SOURCE_KIND_MISMATCH', 'approved source-run system kind does not match its config')
    }
    return {
      preparedRead,
      system,
      // T3b-1c: the APPROVED config row itself, so the auto-persist path can run its pure structural
      // guard on it BEFORE any source-adapter creation. Additive — the read-only paths ignore it.
      config: row.config,
      createAdapter: (adapterSystem) => adapterRegistry.createAdapter(adapterSystem, {
        principal: requestPrincipal(req),
      }),
    }
  }

  // FOS-2: scoped multitable provisioning API for the generic field-option-sync route. Same dep the
  // stock-prep option-sync path uses (context.api.multitable.provisioning); we only need the
  // metadata-patch method here.
  function getFieldOptionSyncProvisioning() {
    const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
    if (!provisioning || typeof provisioning.patchObjectFieldProperty !== 'function') {
      throw new HttpRouteError(503, 'FIELD_OPTION_SYNC_API_UNAVAILABLE', 'field-option-sync requires multitable.provisioning patchObjectFieldProperty API', {
        requiredMethods: ['patchObjectFieldProperty'],
      })
    }
    return provisioning
  }

  /**
   * ENTRY POINT (2)/(3): the pipeline-shaped B2a guard.
   *
   * Both the C6 external-write dry-run/apply and the ordinary pipeline runner read a source that is
   * described by a PIPELINE row, so both fill the key the same way and share one helper. It is
   * called BEFORE the first credential reload (`getExternalSystemForAdapter` decrypts), which is
   * itself before adapter creation and long before any wire read.
   *
   * `pipeline.projectId` is NULLABLE. A pipeline with no project id cannot be B2a-authorized: the
   * guard refuses it with `missing_scope`. Deliberate — a null data scope is not a wildcard, and
   * treating it as one would let every project-less pipeline through the moment the gate is armed.
   */
  /**
   * R-02 (external review finding 3): a NON-DECRYPTING loader for one source system's stored config,
   * or `null` when the registry offers no such accessor.
   *
   * `getExternalSystemAdapterConfig` reads the row and returns its config WITHOUT touching the
   * credentials — see external-systems.cjs. That is what lets an object-scope check that must see a
   * private config subtree (`lookupProjection`) still sit ahead of every credential reload, which is
   * where §13 PR-C puts the fence. `null` here is not a pass: `resolveB2aSourceObjects` refuses
   * fail-closed for a kind that can hide an object.
   */
  function b2aSourceSystemConfigLoader(req, systemId, scope = {}) {
    if (typeof externalSystems.getExternalSystemAdapterConfig !== 'function') return null
    return () => externalSystems.getExternalSystemAdapterConfig(scopedInput(req, { ...scope, id: systemId }))
  }

  async function assertB2aPipelineReadAuthorized(req, pipeline, { tenantScope, purpose, runId }) {
    // DORMANT -> return before the metadata read below. Without this short-circuit an unarmed
    // deployment would make one EXTRA `getExternalSystem` call per C6 dry-run, which is a
    // behavioural difference — small, but exactly the kind the dormancy guarantee is supposed to
    // exclude, and the existing C6 route test counts those calls.
    if (!b2aTrialRegistry) return null
    // The system TYPE, resolved through the CREDENTIAL-STRIPPED accessor. This is a platform
    // metadata read, not a credential reload — `getExternalSystem` never decrypts — so the fence
    // still precedes everything the contract names, while the registration keeps its full key: a
    // binding repointed at a different adapter kind stops matching a registration written for the
    // old one. The adapter-capable accessor (which DOES decrypt) is still several lines away.
    const sourceSystem = await externalSystems.getExternalSystem(scopedInput(req, { id: pipeline.sourceSystemId }))
    // R-02 (finding 3): `pipeline.sourceObject` is what the pipeline NAMES; a `data-source:sql-readonly`
    // source with a configured `lookupProjection` also reads a second, distinct table. Adding it here
    // means a registration that does not enumerate it is refused rather than silently widened. The
    // config comes from the non-decrypting accessor, so this stays ahead of the credential reload.
    const sourceObjects = await resolveB2aSourceObjects({
      sourceObjects: [pipeline.sourceObject],
      sourceSystemType: sourceSystem && sourceSystem.kind,
      loadSourceSystemConfig: b2aSourceSystemConfigLoader(req, pipeline.sourceSystemId),
    })
    return assertB2aReadAuthorization({
      registry: b2aTrialRegistry,
      store: context.storage,
      operationClaim: b2aOperationClaim,
      // The PIPELINE ROW's own tenant, not a request carrier: `resolveTenantId` honours a
      // body/query tenant for a tenantless platform admin, and the tenant this read is authorized
      // against must be the one that owns the record.
      tenantScope: firstString(pipeline.tenantId) || tenantScope,
      sourceSystemType: sourceSystem && sourceSystem.kind,
      sourceBindingRef: pipeline.sourceSystemId,
      dataScopeRef: pipeline.projectId,
      sourceObjects,
      purpose,
      runId,
      now: Date.now(),
    })
  }

  /**
   * ENTRY POINT (3) + THE E3-01 SAFE-LIFECYCLE CLOSURE, for the ordinary pipeline runner.
   *
   * Both fences live here because both must land before `runner.runPipeline`, which resolves and
   * decrypts BOTH systems and creates BOTH adapters as its first act (`loadPipelineContext`).
   * Placing them at the route also covers dead-letter replay, which re-enters `runPipeline`.
   *
   * WHY THE ROUTE *AND* THE RUNNER, since W-2. This fence used to be the only one, and the note here
   * used to say every caller was a route. It was not: `index.cjs` also registers a cross-plugin
   * communication namespace whose `runPipeline` / `replayDeadLetter` enter the runner directly. The
   * B2a read guard is therefore ALSO inside `pipeline-runner.cjs` now (index.cjs gives the runner the
   * registry and the same claim store), and this route-level fence is KEPT as defence in depth —
   * it is what puts the refusal ahead of the E3-01 write fence and ahead of the dead-letter row read.
   *
   * The two never burn two claims: the run id generated by the caller of this helper is handed to the
   * runner under `B2A_AUTHORIZED_RUN_ID`, and the runner's guard continues that claim.
   *
   * E3-01: the ordinary non-dry `pipeline-runner -> metasheet:multitable upsert` path is a live,
   * token-less write to a MetaSheet target, outside the C6 dry-run -> token -> apply lifecycle. It
   * is reachable TODAY at all three layers — the route forwards no `dryRun`, `pipelines.cjs`
   * validates target ROLE but never target KIND, and the adapter's `upsert` has no lifecycle guard —
   * so "physically unreachable" is not an available claim and a real fence is required.
   *
   * The fence is scoped to an ARMED B2a deployment, matching the contract's own wording ("对部署
   * runtime 中可触达 B2a MetaSheet target 的…路径"). That keeps the dormancy guarantee the rest of
   * this change rests on: with the registry unset, every existing pipeline behaves exactly as before.
   * It is NOT the general closure of that bypass for non-B2a deployments — see the honest gap list.
   */
  async function assertPipelineRunAllowed(req, { pipelineId, dryRun, runId }) {
    // Dormant -> nothing to do, and not one extra platform read happens either.
    if (!b2aTrialRegistry) return null
    const scope = scopedInput(req, { id: pipelineId })
    const pipeline = await pipelineRegistry.getPipeline(scope)

    if (!dryRun) {
      // Credential-STRIPPED accessor: identifying the target kind must not itself reload secrets.
      const targetSystem = await externalSystems.getExternalSystem(scopedInput(req, { id: pipeline.targetSystemId }))
      if (targetSystem && targetSystem.kind === MULTITABLE_WRITE_TARGET_KIND) {
        throw new HttpRouteError(
          403,
          C6_SAFE_LIFECYCLE_REQUIRED,
          'a live MetaSheet multitable write must go through the C6 dry-run -> token -> apply lifecycle',
          { reason: 'ordinary_runner_multitable_write', pipelineId: pipeline.id, dryRun: false },
        )
      }
    }

    return assertB2aPipelineReadAuthorized(req, pipeline, {
      tenantScope: scope.tenantId,
      purpose: B2A_PURPOSE_PIPELINE_RUNNER_READ,
      runId,
    })
  }

  /**
   * ENTRY POINT (1): the stock-preparation BOM expansion, fenced AT THE ROUTE.
   *
   * WHY HERE AS WELL AS IN THE WRAPPER. The table-action wrappers guard before `computeDryRun`,
   * which is before any `sourceAdapter.read` — but `loadTableActionSourceAdapter` runs EARLIER, in
   * the route, and it calls `getExternalSystemForAdapter`, which DECRYPTS the source system's
   * credentials. The contract puts the fence before "任何外部/源数据库连接、credential reload、源查询
   * 或 sourceAdapter.read", so the wrapper alone is one step too late. This hoists it.
   *
   * THE TWO GUARDS SHARE A RUN. The route claims the operation and hands the SAME `runId` to the
   * wrapper, whose guard then CONTINUES on that claim rather than trying to take a second one — the
   * same "bounded paging inside one operation" rule the large-BOM job relies on. So the evidence
   * stanza a small-route dry-run carries reports `operationClaimed: false` / `operationContinued:
   * true`: the claim was taken a few lines earlier, in the same Run.
   *
   * The wrapper's guard is kept rather than replaced, deliberately: it is the only thing standing
   * between a FUTURE in-process caller of `dryRunStockPreparationAction` and an unfenced read.
   *
   * `parameters` is normalized here purely to resolve `projectNo` before the adapter load. The
   * wrapper normalizes again from the same raw body — `normalizeActionParameters` is pure and
   * idempotent, so the two cannot disagree.
   *
   * RETURNS `{ authorization, sourceObjects }` — the guard's stanza AND the resolved object list it
   * matched — rather than the stanza alone, because the SAME array must then reach the table-action
   * wrapper (`b2aSourceObjects`), where the schema contract pins it (R-02, contract half: the lookup
   * table's columns are digested only if the contract walks the list the guard authorized, and a
   * second resolution there would be a second list that could disagree). Both are `null` when
   * dormant, and every caller DESTRUCTURES: the envelope itself is truthy, so handing it whole to
   * `loadTableActionSourceAdapter` as `b2aAuthorization` would arm the W-5 floors on a dormant read.
   */
  const B2A_DORMANT_STOCK_PREPARATION_READ = Object.freeze({ authorization: null, sourceObjects: null })
  async function assertB2aStockPreparationReadAuthorized(action, rawParameters, { req, tenantScope, purpose, runId }) {
    if (!b2aTrialRegistry) return B2A_DORMANT_STOCK_PREPARATION_READ
    const parameters = normalizeActionParameters(rawParameters)
    // R-02 (finding 3): the read plan's own objects PLUS any the source system's server-side config
    // adds behind it. `req` is required only to scope that config read — armed-only, one extra
    // credential-free platform read, and a dormant deployment returns above without doing it.
    const sourceObjects = await b2aTableActionSourceObjects(req, action, { tenantId: tenantScope })
    const authorization = await assertB2aReadAuthorization({
      registry: b2aTrialRegistry,
      store: context.storage,
      operationClaim: b2aOperationClaim,
      tenantScope,
      sourceSystemType: action.source.kind,
      sourceBindingRef: action.source.externalSystemId,
      dataScopeRef: parameters.projectNo,
      sourceObjects,
      purpose,
      runId,
      now: Date.now(),
    })
    return { authorization, sourceObjects }
  }

  /**
   * The object list a stock-preparation table action's read WILL touch. See `resolveB2aSourceObjects`
   * — the plan's declarative objects, widened by a config-bound lookup object when the source kind
   * can carry one, and refused fail-closed when such a kind's config cannot be resolved.
   */
  async function b2aTableActionSourceObjects(req, action, scope = {}) {
    return resolveB2aSourceObjects({
      sourceObjects: readPlanSourceObjects(action.source.readPlan),
      sourceSystemType: action.source.kind,
      loadSourceSystemConfig: b2aSourceSystemConfigLoader(req, action.source.externalSystemId, {
        ...scope,
        ...(action.source.workspaceId ? { workspaceId: action.source.workspaceId } : {}),
      }),
    })
  }

  /**
   * WHOSE IDENTITY DOES THE SOURCE READ RUN AS — 一线自己拉数据's data-plane half.
   *
   * THE PROBLEM THE OPERATOR SPLIT CREATED. Moving the HTTP gate let a stock-prep operator reach
   * dry-run/apply, but the read underneath still ran as the REQUEST principal. On the DEFAULT source
   * kind (`data-source:sql-readonly`) the host facade authorizes by STRICT OWNER EQUALITY and has no
   * admin bypass on the data plane — `DataSourceManager.assertAccess` throws unless the connection's
   * `ownerId` IS the reading user. A floor operator is never the person who bound the connection, so
   * every operator pull came back `status:"failed"`, `canApply:false`, `dryRunToken:null`. The tier
   * was admitted to the route and refused the data, silently, forever. The picker comment further
   * down this file states the assumption that broke: "binding is upstream of a read that will run as
   * this same principal" — reader == binder, which the split made false.
   *
   * THE DELEGATION, and every bound on it:
   *   * it applies to ONE frozen action id, compared for EQUALITY — the same id the gate split is
   *     scoped to. No other table action's read identity changes by a byte.
   *   * the identity is the SERVER-HELD binding owner: `config.dataSourceOwnerId`, which the
   *     external-system registry stamps on the server for every dataSourceId-bearing upsert and
   *     explicitly discards from client payloads (SERVER_OWNED_CONFIG_KEYS). It cannot be steered
   *     from the request, because it never comes from the request.
   *   * it only ever REPLACES A GUARANTEED FAILURE. Where the caller already is the owner the value
   *     is identical; where no owner is stamped there is nothing to delegate to and the request
   *     principal stands. It cannot widen a read to a source the deployment did not bind to this
   *     action — the action's `source.externalSystemId` is deploy-time config, not a request input.
   *   * the ACTOR is never rewritten. Every audit row this pull writes still carries the requester
   *     (`actor: requestPrincipal(req)` / `user.id`), and the stored large-BOM job records its
   *     creator on both `actor` and `principal` at creation time; only the READ identity resolved
   *     here moves. "Who asked" and "whose credentials answered" stay two separate facts. (The
   *     dry-run and apply routes write no audit row of their own — see the delegation log below,
   *     which is the values-free record that a delegation happened at all.)
   *
   * WHAT IT IS NOT. It is not a grant to the operator: they never learn the owner's identity, cannot
   * name it, and cannot point it at anything else. A first-class share on the data source would be a
   * better long-term answer and needs a core change; this is the smallest thing that makes the
   * owner's own ruling — that a floor operator may self-serve the pull — actually true.
   *
   * ===========================================================================================
   * WHY THIS RESOLVES BEFORE THE SYSTEM IS LOADED — the defect that made all of the above INERT
   * ===========================================================================================
   *
   * The first cut of this delegation read `config.dataSourceOwnerId` off an ALREADY-LOADED system
   * and handed the result to `adapterRegistry.createAdapter`. On the DEFAULT source kind that is
   * one step too late to matter, and the step it misses is the one that refuses:
   * `getExternalSystemForAdapter` resolves the canonical/legacy Connection ITSELF, inside the load,
   * through `connection-resolver` -> the host facade -> `DataSourceManager.assertAccess`. Loading
   * with the requester's identity therefore threw `CONNECTION_CANONICAL_UNAVAILABLE` (or
   * `CONNECTION_LEGACY_UNAVAILABLE`) BEFORE any owner stamp was ever read — a 400 for every
   * non-owner, in BOTH binding shapes, with the delegated principal only ever reaching an adapter
   * that was never constructed. The suite missed it because its registry stub exposes only
   * `getExternalSystem` (no connection resolution at all), so it measured the hand-off to
   * `createAdapter` and nothing under it.
   *
   * So the identity is resolved FIRST, from a peek that decrypts nothing and resolves no connection
   * (`getExternalSystemAdapterConfig`), and then drives BOTH halves — the connection resolution
   * inside the load AND the adapter — as one value. The peek is scoped to the frozen action id, so
   * no other table action pays a second row read; it is wrapped fail-open to the request principal,
   * so a missing/unreadable row still surfaces the SAME error from the SAME load it always did.
   */
  async function resolveTableActionReadPrincipal(req, action, sourceScope, storedPrincipal) {
    // The fallback, in order of decreasing authority: an explicitly supplied principal (a STORED
    // job's, which is what keeps a background run from switching data-source scope to whoever
    // triggered it), then the requester.
    const fallback = firstString(storedPrincipal) || requestPrincipal(req)
    const actionId = action && action.actionId ? String(action.actionId) : ''
    if (actionId !== STOCK_PREP_OPERATOR_PULL_ACTION_ID) return fallback
    const binding = await peekTableActionSourceBinding(sourceScope)
    const config = binding && isPlainObject(binding.config) ? binding.config : {}
    const bindingOwner = firstString(config.dataSourceOwnerId)
    // The binding owner OVERRIDES even a stored principal, and that is the point: on this one action
    // the read must run as the identity the host will actually authorize, whoever queued the job.
    return bindingOwner || fallback
  }

  /**
   * The values-free, credential-free, connection-free look at ONE external system row.
   *
   * Preference order is deliberate: `getExternalSystemAdapterConfig` is the accessor built for
   * guards that must run before a credential reload, and it is the only one that returns the FULL
   * config without decrypting. `getExternalSystem` is the fallback because its public projection
   * deletes only each kind's private subtree (`lookupProjection` for `data-source:sql-readonly`)
   * and keeps the server-owned attribution stamp, so the answer is the same one.
   *
   * FAIL-OPEN, ON PURPOSE. Every refusal this can produce — missing row, wrong scope, a registry
   * that predates the accessor — is re-produced verbatim by the adapter load a few lines later,
   * under the SAME scope. Swallowing it here keeps the route's error surface byte-identical to
   * what it was; raising it would move a 404/422 to a new place for no gain.
   */
  async function peekTableActionSourceBinding(sourceScope) {
    const peek = typeof externalSystems.getExternalSystemAdapterConfig === 'function'
      ? externalSystems.getExternalSystemAdapterConfig.bind(externalSystems)
      : (typeof externalSystems.getExternalSystem === 'function'
        ? externalSystems.getExternalSystem.bind(externalSystems)
        : null)
    if (!peek) return null
    try {
      return await peek(sourceScope)
    } catch {
      return null
    }
  }

  /**
   * IS THE PULL'S READ-IDENTITY DELEGATION USABLE ON THIS BINDING — the preflight's input.
   *
   * A `data-source:*` binding is read through the host facade, which authorizes by strict owner
   * equality; without a server-held owner stamp there is nothing to delegate to, so every caller
   * who is not the binder gets a 400 and no message anywhere says why. This turns that into a
   * named, values-free finding. Every field is a boolean or a word from a closed vocabulary — no
   * id, no name, no principal.
   *
   * `null` means "not applicable": a source kind that carries no data-source binding has no owner
   * to delegate to and never needed one.
   */
  function describeTableActionReadDelegation(binding) {
    if (!binding || typeof binding.kind !== 'string') return null
    if (describeConnectorKind(binding.kind).connectionModel !== 'data-source') return null
    const config = isPlainObject(binding.config) ? binding.config : {}
    const bindingShape = firstString(binding.connectionId)
      ? 'canonical'
      : (firstString(config.dataSourceId) ? 'legacy' : 'unbound')
    if (firstString(config.dataSourceOwnerId)) return { available: true, bindingShape, reason: null }
    return { available: false, bindingShape, reason: 'binding_owner_unstamped' }
  }

  /**
   * WHO MAY RUN A STORED LARGE-BOM JOB: its creator, and nobody else.
   *
   * Jobs created before this field existed carry no `actor`; those fall back to the recorded
   * `principal`, which for every pre-existing job IS the creator (the two were the same value until
   * they were split apart). So an old job stays runnable by the person who made it and by no one new.
   */
  function assertLargeBomJobActor(job, caller) {
    const owner = firstString(job && job.actor) || firstString(job && job.principal)
    if (!owner) return
    if (firstString(caller) === owner) return
    throw new HttpRouteError(403, 'LARGE_BOM_JOB_ACTOR_MISMATCH', 'this large-BOM job belongs to another user')
  }

  /**
   * #6475 fix round 1 — STEP ④ ARCHIVES THE SOURCE STEP ③ WROTE FROM, OR NOTHING.
   *
   * `action` is what mvp-persist resolved on its own (no workspace hint — its steering guard refuses
   * every carrier). Runs BEFORE the B2a claim, the source-system load and any source read, so a refusal
   * spends nothing and an inactive stale source can no longer answer TABLE_ACTION_SOURCE_NOT_ACTIVE in
   * place of the real problem. Never widens anything: the source, tenant and workspace ④ reads are
   * unchanged, this only decides whether ④ may go on reading them.
   *
   *   * WITH the apply's digest (the project-sync panel): ④ goes on only if the digest of what IT
   *     resolved equals what ③ answered. Exact, whatever hint ① and ③ carried.
   *   * WITHOUT one (a caller that cannot say what its write read — a direct API call, a page loaded
   *     before this change): ④ goes on only if EVERY binding row of this (tenant, action), in every
   *     workspace and the null row, names the source ④ resolved — i.e. no binding disagrees with it.
   *     That refuses both shapes #6475's round-1 review executed: a null row and a workspace row naming
   *     different sources, and two workspace rows with no null row (where ④ falls to the deploy-time
   *     default). No store wired means no binding exists anywhere, so every caller resolves the same
   *     deploy-time default and there is nothing to disagree with. A store that cannot enumerate its
   *     rows, or a tenant with more rows than one page, cannot be vouched for and is refused.
   *     What this cannot see is a caller whose hint names a workspace with no row of its own while the
   *     only row sits under another workspace — only the digest can, which is why the panel sends it.
   */
  async function assertMvpPersistReadsTheWrittenSource(action, tenantId, expectedDigest) {
    const resolvedSystemId = action.source.externalSystemId
    if (expectedDigest !== null) {
      const actual = stockPreparationSourceScopeDigest({ tenantId, actionId: action.actionId, externalSystemId: resolvedSystemId })
      if (actual !== expectedDigest) throw mvpPersistSourceBindingSplit('not_the_written_source')
      return
    }
    // PR-3a: the no-digest leg is the lane module's ONE disagreement check (shared with the governed lanes'
    // unanimity check, R-1). Same answers, byte for byte: no store => go on; a store that cannot list or an
    // incomplete listing => unverifiable; any row naming another source => disagree; a listing throw propagates.
    const disagreement = await sourceBindingDisagreementOf({ sourceBindingStore: stockPreparationSourceBinding, tenantId, actionId: action.actionId, externalSystemId: resolvedSystemId })
    if (disagreement) throw mvpPersistSourceBindingSplit(disagreement)
  }

  /**
   * F3 — the scope-fallback's real consumer.
   *
   * `stock-preparation-source-binding-store.cjs`'s `get()` can resolve `action.source.externalSystemId`
   * via its null-workspace scope fallback: the caller passed NO workspace hint at all, the exact
   * `workspace_id IS NULL` binding row was absent, and exactly one OTHER workspace's binding row
   * existed, so that row's `externalSystemId` was used. Fine for the BINDING lookup — but the
   * external-SYSTEM row that id names can itself live at that other workspace, never at null. Load it
   * with the SAME null hint the caller carried and `external-systems.cjs`'s `selectScopedRow` will
   * not widen it — a null hint never falls back to anything (only a non-null hint that misses falls
   * back to the tenant-wide null row) — so the read 404s with `TABLE_ACTION_SOURCE_INVALID` even
   * though the binding step just found the source a moment ago.
   *
   * The fix: when this caller carries NO workspace hint of its own, ask the binding store again for
   * the SAME scope. If it says the SAME `externalSystemId` came from that fallback, use its
   * `matchedWorkspaceId` as the workspace hint for the external-system lookup instead of the caller's
   * (null) one. That succeeds whichever way the deployment provisioned the row: `selectScopedRow`
   * matches it directly if it lives at `matchedWorkspaceId`, or (a non-null hint that misses DOES
   * widen) falls back to the tenant-wide null row if it lives there instead.
   *
   * Re-querying the store here is a second read, not a shared one with `applyPersistedSourceBinding`
   * — deliberately: this function receives the already-resolved `action`, not the binding object, and
   * changing that contract would let the fallback's two annotation keys leak into
   * `stock-preparation-table-actions.cjs`'s R-05 "no key outside `source` moves" guarantee. The
   * `externalSystemId` equality check below guards the (narrow) race where the binding changed
   * between the two reads: on a mismatch this simply does nothing extra, which is exactly today's
   * (pre-F3) behaviour — no new failure mode, just the old one, in an already-rare window.
   */
  async function loadTableActionSourceAdapter(req, action, options = {}) {
    const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
    const sourceScope = { id: action.source.externalSystemId }
    if (options.tenantId) sourceScope.tenantId = options.tenantId
    if (action.source.workspaceId) {
      sourceScope.workspaceId = action.source.workspaceId
    } else if (stockPreparationSourceBinding && typeof stockPreparationSourceBinding.get === 'function' && !resolveWorkspaceId(req, {})) {
      const fallbackTenantId = options.tenantId || resolveTenantId(req, {})
      const binding = fallbackTenantId
        ? await stockPreparationSourceBinding.get({ tenantId: fallbackTenantId, workspaceId: null, actionId: action.actionId })
        : null
      if (
        binding
        && binding.scopeFallback === 'single_workspace_binding'
        && binding.externalSystemId === action.source.externalSystemId
      ) {
        sourceScope.workspaceId = binding.matchedWorkspaceId
      }
    }
    // ORDER, and all four steps matter: sourceScope -> F3 workspace hint (above) -> the delegated
    // identity (here) -> ONE real load (below). The peek must run AFTER the F3 hint is settled, so
    // that the row it reads the owner stamp off is the SAME row the load will resolve; and it must
    // run BEFORE the load, because `getExternalSystemForAdapter` resolves the bound Connection under
    // whatever principal it is handed — deciding the identity after the load would decide it after
    // the refusal. See resolveTableActionReadPrincipal.
    const principal = await resolveTableActionReadPrincipal(
      req,
      action,
      scopedInput(req, sourceScope),
      Object.prototype.hasOwnProperty.call(options, 'principal') ? options.principal : null,
    )
    const system = await loadSystem(scopedAdapterInput(req, sourceScope, principal))
    if (options.requireActive === true && (!system || system.status !== 'active')) {
      throw new HttpRouteError(409, 'TABLE_ACTION_SOURCE_NOT_ACTIVE', 'configured table action source is not active')
    }
    if (!system || system.kind !== action.source.kind) {
      throw new HttpRouteError(422, 'TABLE_ACTION_SOURCE_INVALID', `table action source must be ${action.source.kind}`, {
        actionId: action.actionId,
        sourceSystemId: action.source.externalSystemId,
        actualKind: system && system.kind,
      })
    }
    // The delegation, recorded. VALUES-FREE by construction: a boolean and the frozen action id,
    // never the operator's id and never the owner's — the point of the delegation is that the
    // caller does not learn who the owner is, and a log line that named them would undo it.
    if (principal !== requestPrincipal(req) && routeLogger && typeof routeLogger.info === 'function') {
      routeLogger.info('table action source read runs as the server-held binding owner', {
        actionId: action.actionId,
        delegated: true,
      })
    }
    // W-5: forwards the B2a authorization stanza the caller already computed (dormant/unauthorized
    // omits it entirely — no key at all, not even `undefined` — so a factory that doesn't know this
    // dep sees exactly the same `deps` object it always has). Only `data-source:sql-readonly`
    // interprets it (see its factory); every other adapter kind ignores the extra key.
    return adapterRegistry.createAdapter(system, {
      principal,
      ...(options.b2aAuthorization ? { b2aAuthorization: options.b2aAuthorization } : {}),
    })
  }

  /**
   * 工作台里选源 — the #5401 join, as a Map of externalSystemId -> boolean|undefined.
   *
   * `true`  — the host's `dataSources.describe` resolved it for THIS principal, i.e. they own it.
   * `false` — the facade refused. Owner mismatch and deleted row are indistinguishable by design
   *           (`assertAccess` throws the same wording for both), so this leaks no existence.
   * absent  — the question does not apply (a `self-contained` kind such as the legacy SQL bridge
   *           carries its own connection and no core data-source reference) OR the host predates the
   *           descriptor seam. Both mean "undecided", and `sourceBindingRefusalReason` treats only an
   *           explicit `false` as disqualifying — a host without the seam must not silently empty the
   *           picker, which would look exactly like "you own nothing".
   *
   * Why the DATA-PLANE check and not an admin one: `assertAccess` has no admin bypass on the data
   * plane, so being an integration admin does not make a colleague's connection yours. Binding is
   * upstream of a read that will run as this same principal, so admitting a source they cannot read
   * would only schedule a later refusal — the "visible but not actionable" failure again.
   */
  async function resolveDataSourceAccessibility(req, systems) {
    const directory = context && context.api && context.api.dataSources
    if (!directory || typeof directory.describe !== 'function') return null
    const principal = requestPrincipal(req)
    const rows = (Array.isArray(systems) ? systems : []).filter(isPlainObject)
    const accessibility = new Map()
    await Promise.all(rows.map(async (system) => {
      if (describeConnectorKind(system.kind).connectionModel !== 'data-source') return
      const dataSourceId = firstString(
        system.connectionId,
        isPlainObject(system.config) ? system.config.dataSourceId : null,
      )
      if (!dataSourceId) return
      try {
        const described = await directory.describe(dataSourceId, principal)
        accessibility.set(system.id, Boolean(described && typeof described === 'object'))
      } catch {
        // Uniform refusal — see the note above. Never re-thrown: one unreadable candidate must not
        // fail the whole picker.
        accessibility.set(system.id, false)
      }
    }))
    return accessibility
  }

  function applyPermissionForUser(user) {
    return isAdmin(user) ? 'admin' : 'write'
  }

  function getOptionalRunLogger() {
    if (
      typeof pipelineRegistry.createPipelineRun !== 'function' ||
      typeof pipelineRegistry.updatePipelineRun !== 'function'
    ) {
      return null
    }
    return createRunLogger({ pipelineRegistry })
  }

  function externalWriteApplyMetrics(result = {}) {
    const counts = result.counts || {}
    return {
      rowsRead: counts.sourceRows || 0,
      rowsCleaned: counts.planned || 0,
      rowsWritten: counts.written || 0,
      rowsFailed: counts.failed || 0,
    }
  }

  function externalWriteRunStatus(status) {
    if (status === 'succeeded') return 'succeeded'
    if (status === 'partial') return 'partial'
    return 'failed'
  }

  function publicExternalWriteApplyResult(result, run) {
    const { provenanceEvents: _provenanceEvents, ...safe } = result
    if (run) {
      safe.run = {
        id: run.id,
        status: run.status,
        provenanceEventsPersisted: Array.isArray(run.provenanceEvents) ? run.provenanceEvents.length : null,
      }
    }
    return safe
  }

  // R67 ④ — THE BACKGROUND DRY-RUN LANE (record + slot: stock-preparation-dry-run-jobs.cjs).
  //
  // `tableActionDryRunJobStart` marks its request here and hands it to `tableActionDryRun` ITSELF,
  // so the enqueue walks the synchronous route's guard chain line for line — gate, body, value
  // scope, lookup, tenant, the S1 tenant wall, the B2a fence, the adapter load — and diverges at
  // exactly two points inside that handler: the slot is claimed right after the tenant wall (a
  // second enqueue for the project costs no B2a claim and no credential load), and the plan +
  // stamping closure is launched detached instead of awaited. The closure captured the request, the
  // resolved action, the tenant and the adapter the guards produced, so the job reads, plans and
  // stamps as the SAME operator in the SAME tenant — there is no second identity to pick.
  const dryRunJobRequests = new WeakMap()

  /** Slot claim for a marked request; `null` (no-op) on the synchronous route. */
  function reserveDryRunJobForRequest(req, { actionId, body, tenantId, includeMissingComponents }) {
    // R-69 1b-i: `req` is the governed entry's principal context; the enqueue handler marked the HTTP
    // request it was built from. A context no request built (a governed in-process caller) has no
    // mark, so it is always the synchronous lane.
    const mark = dryRunJobRequests.get(req) || dryRunJobRequests.get(requestOfGovernedPrincipalContext(req))
    if (!mark) return null
    // A job names its target; the plan's own validator, so a malformed number is the same 400.
    const { projectNo } = normalizeActionParameters(body.parameters)
    // No workspace: it is a request query field with no registry behind it, so it may not split the
    // project's one slot (fix round 1). The tenant is the one the dry-run's own guards derived.
    mark.ticket = reserveDryRunJob({
      storage: context.storage,
      tenantId,
      actionId,
      projectNo,
      principal: requestPrincipal(req),
      valueBearing: includeMissingComponents === true,
    })
    return mark.ticket
  }

  function backgroundTrialCompletion(req) {
    const mark = dryRunJobRequests.get(req) || dryRunJobRequests.get(requestOfGovernedPrincipalContext(req))
    return mark.ticket.settled
  }

  /** Launch the guarded closure detached; the stored failure is the synchronous route's own answer. */
  function launchTableActionDryRunJob(ticket, run) {
    return launchDryRunJob({
      ticket,
      async run() {
        const plan = await run()
        logPullCounts(routeLogger, 'dry-run-jobs', plan)
        return plan
      },
      describeFailure(error) {
        const { status, error: body } = errorResponse(toValuesFreeStockPreparationRouteError(error))
        return { httpStatus: status, ...body }
      },
      onFailure(error) {
        // The route wrapper's warn, for a failure no request is left to carry: same condition, same
        // closed-list code, never a message or a value.
        if (routeLogger && typeof routeLogger.warn === 'function' && !(error instanceof HttpRouteError) && !routeFailureLoggedByHandler(error)) {
          routeLogger.warn('[plugin-integration-core] background dry-run failed: POST /api/integration/table-actions/:actionId/dry-run-jobs', {
            code: loggableRouteFailureCode(error),
          })
        }
      },
      onRecordWriteFailure() {
        if (routeLogger && typeof routeLogger.warn === 'function') {
          routeLogger.warn('[plugin-integration-core] background dry-run result could not be stored; the next poll reports it interrupted')
        }
      },
    })
  }

  /*
   * R-69 1b-i — THE REQUEST-FREE GOVERNED ENTRIES (design baseline v2.3 §10.2.4; ADR
   * adr-automation-pipeline-bridge-20261103.md §2 ③). ONE authorization chain, TWO callers: the HTTP
   * handlers above build the principal context from `req` (`governedPrincipalContextFromRequest`) and
   * call these; 1b-ii's core port will build it from a re-verified bound principal and call the SAME
   * functions. There is no "port version" of any check, and nothing here widens, defaults or re-reads a
   * permission: the chain is the handlers' chain, moved.
   *
   * THE PRINCIPAL CONTEXT is request-SHAPED but request-FREE: exactly the fields this file's governed
   * helpers read off a request (`user`, `authUser`, `authenticatedTenantId`, and the tenant-steering
   * carriers `query` / `params` / `body` that `resolveTenantId` / `collectExplicitTenantIds` consult) —
   * no Express object, no `res`, no header. Inside the entries it keeps the name `req` on purpose: the
   * moved lines are byte-identical to the handler they came from, so the move is reviewable as a move and
   * every source guard that pins them still reads them. __tests__/governed-entry-abort-checkpoints.test.cjs
   * pins that this file reads no other request field.
   *
   * THE THIRD ARGUMENT `{ signal, checkpoint }` is optional. Neither => `null` => the lib / runner get
   * the exact objects they got before 1b-i. Given => handed down; the table action and the runner check
   * the signal and then `await checkpoint()` before the source read, before each page and before planning.
   *
   * R-69 IS OPEN. Nothing calls these with a signal yet: no core action, no port, dry-run only (1b-ii).
   */
  function governedLibOptions(governedEntry) {
    if (!governedEntry) return {}
    return {
      ...(governedEntry.signal ? { signal: governedEntry.signal } : {}),
      ...(governedEntry.checkpoint ? { checkpoint: governedEntry.checkpoint } : {}),
    }
  }

  /** 拉取 dry run (the stock-prep pull), request-free. Returns the dry-run payload the route answers 200 with. */
  async function runGovernedStockPrepPull(principalContext, job, options) {
    const governedEntry = normalizeGovernedEntryOptions(options)
    const actionId = firstString(job && job.actionId) || PLM_STOCK_PREPARATION_ACTION_ID
    const { data } = await governedStockPrepPull(principalContext, { actionId }, governedEntry)
    return data
  }

  // The moved body of `tableActionDryRun`. `background` is true only for a request the R67 ④ enqueue
  // handler marked (the HTTP handler moves that mark onto the context); a governed caller never has one.
  async function governedStockPrepPull(principalContext, { actionId }, governedEntry) {
    const req = principalContext
    await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
    const body = normalizeTableActionBody(requestBody(req))
    /*
     * W3a — THE OPT-IN FOR THE MISSING-COMPONENT LIST, AND WHY IT NEEDS ITS OWN GATE.
     *
     * This route is a `read` route, and it must stay one: a supervisor holding `integration:read`
     * has always been able to run a trial and see the counts, and taking that away to ship a list
     * would be a worse trade than not shipping it. But the list carries REAL PART NUMBERS, and
     * `requireTableActionAccess`'s legacy branch RETURNS BEFORE the operator scope — a caller with
     * `integration:read` never meets `resolveOperatorValueScope` at all. On a deployment whose
     * tokens carry no tenant claim that branch's tenant comes from the `x-tenant-id` REQUEST
     * HEADER (see the function's header), and a tenantless platform admin may steer `?tenantId=`
     * across tenants outright. Handing either of them a part number would turn a values-free
     * header hole into a VALUE leak.
     *
     * So the flag — and only the flag — carries its own gate, the same one every other
     * value-bearing operator read in this plugin uses. Placed HERE: after the body is validated so
     * an unknown key still 400s first, and before the action lookup, the B2a claim, the credential
     * reload and the source read, so a refused caller costs none of them. A caller who does not
     * set the flag walks the identical path they always did — not one extra check, not one extra
     * key in the response.
     */
    let includeMissingComponents = false
    if ('includeMissingComponents' in body) {
      if (typeof body.includeMissingComponents !== 'boolean') {
        throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', 'includeMissingComponents must be a boolean', { field: 'includeMissingComponents' })
      }
      includeMissingComponents = body.includeMissingComponents
    }
    const valueScope = includeMissingComponents
      ? await resolveOperatorValueScope({
        user: getUser(req),
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      : null
    // The activity lock, target lookup, source read and job result must use the same tenant.
    const dryRunTenantId = valueScope ? valueScope.tenantId : resolveTenantId(req, {})
    const run = () => runAuthorizedStockPrepPull(req, actionId, governedEntry, body, dryRunTenantId, includeMissingComponents)
    if (!projectWriterActivityRequired()) return run()
    const { projectNo } = normalizeActionParameters(body.parameters)
    const scope = { tenantId: dryRunTenantId, projectNo }
    // The HTTP background route answers as soon as it has persisted the running job. Its DB
    // activity lock must outlive that response, including the final durable result write.
    return new Promise((resolve, reject) => {
      withProjectDeleteActivity(projectWriterActivity, scope, async () => {
        const answer = await run()
        if (answer.background) {
          resolve(answer)
          await backgroundTrialCompletion(req)
        }
        return answer
      }).then(resolve, reject)
    })
  }

  async function runAuthorizedStockPrepPull(req, actionId, governedEntry, body, dryRunTenantId, includeMissingComponents) {
    // S1: the project number rides into the lookup so the registry overlay can resolve THIS
    // project's sheet (switch on) — a pure read of the same body field `normalizeActionParameters`
    // validates a few lines down; with the switch off the registry ignores it.
    const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
      actionId,
      tenantId: dryRunTenantId,
      workspaceId: resolveWorkspaceId(req, {}),
      projectNo: firstString(isPlainObject(body.parameters) ? body.parameters.projectNo : undefined),
      targetPurpose: 'write',
    }))
    // S1 (ADR §3 「租户墙」): a resolved project sheet must be the caller's own — no-op otherwise.
    await assertResolvedProjectTargetTenancy(action, dryRunTenantId)
    // R67 ④: the background lane claims the project's one in-flight slot HERE — every guard above
    // has passed, and nothing below (B2a claim, credential load, source read) has started. No-op on
    // this synchronous route.
    const dryRunJob = reserveDryRunJobForRequest(req, { actionId, body, tenantId: dryRunTenantId, includeMissingComponents })
    // Batch-refresh phase 0 step 1 — PRECHECK: a preview of a sheet that another run is WRITING
    // right now is refused 409 STOCK_PREP_PROJECT_WRITE_LOCKED here, before the B2a claim, the
    // credential load and the PLM read (an applicable preview would supersede that run's plan, and the
    // bump below refuses the same way). Read-only; no lock service wired -> no precheck (the token is
    // then minted unbound, and apply refuses it). A malformed project number skips it: the plan
    // answers its own 400 below, exactly as before.
    let previewWriteScope = null
    let previewMayBind = false
    if (stockPreparationProjectWriteLock) {
      try {
        previewWriteScope = stockPreparationProjectWriteScope(action, body.parameters)
      } catch {
        previewWriteScope = null
      }
      if (previewWriteScope) {
        try {
          // Round 6 (N4): through the require helper, like the apply route — a partially wired lock service
          // is the same 501 everywhere, never a 500 from a missing method.
          await requireStockPreparationProjectWriteLock().assertNoLiveWriter(previewWriteScope)
        } catch (error) {
          await stampWriteLockRefusal(action, dryRunTenantId, error)
          throw error
        }
        // Only a caller who may APPLY binds (and so supersedes); see callerMayBindPlanGeneration.
        previewMayBind = await callerMayBindPlanGeneration(req, actionId)
      }
    }
    const dryRunB2aRunId = b2aRunId('table-action-dry-run')
    // B2a entry point (1), ahead of the credential reload inside the adapter load below. The
    // resolved object list rides along (R-02, contract half): the wrapper pins the SAME list.
    const {
      authorization: dryRunB2aAuthorization,
      sourceObjects: dryRunB2aSourceObjects,
    } = await assertB2aStockPreparationReadAuthorized(action, body.parameters, {
      req,
      tenantScope: dryRunTenantId,
      purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
      runId: dryRunB2aRunId,
    })
    // W-5: same stanza, forwarded so a `data-source:sql-readonly` source enforces its two SQL
    // Server read floors for this run (see loadTableActionSourceAdapter / the adapter's read()).
    const sourceAdapter = await loadTableActionSourceAdapter(req, action, { b2aAuthorization: dryRunB2aAuthorization })
    // S3 (ADR §5 「谁更新、什么时候更新」: dry-run 结束): the registry row the overlay resolved gets
    // `last_pull_*` stamped — `previewed` with the run's distinct missing-component count, or
    // `refused` with the typed code of a run that threw. A stamp that fails never fails the run.
    // R67 ④: ONE closure for both lanes — awaited here, or run detached by the background lane.
    const runDryRun = async () => {
      let dryRunResult
      try {
        dryRunResult = await dryRunStockPreparationAction({
          action,
          parameters: body.parameters,
          sourceAdapter,
          recordsApi: getMultitableRecordsApi(),
          tokenStore: context.storage,
          policyStore: context.storage,
          // 人工补充行 B1 (ADR §5.3): the last small-lane pull's reminder lands in the plugin's own durable storage
          // (one values-free record per sheet), best effort — logged, never the answer.
          manualRowsStore: context.storage,
          logger: routeLogger,
          conflictPolicyReview: body.conflictPolicyReview,
          // W3a. `false` for every caller who did not opt in — and it can only be `true` here if the
          // operator-scope gate above returned without throwing, which is what makes "operate ∧ proven
          // tenant" a property of the code rather than of the caller's good manners.
          includeMissingComponents,
          // Pack-aware bands, from the install ledger + a live per-field read. undefined (no ledger,
          // no pack, or a read failure) omits the parameter and the planner takes its legacy path.
          // The apply route below resolves it the SAME way so the two agree on the plan revision.
          installedFieldProperties: await resolveInstalledFieldProperties(req, action),
          // 目标表字段存在性 — server-held, from the same tenant this route's source read is scoped to.
          targetFieldExistence: targetFieldExistenceForTenant(dryRunTenantId),
          // Batch-refresh step 4 PR-3a: the governance handle, UNCONDITIONALLY (an unwired service is 501 at
          // consult time, before any source read), bound to this lane's own tenant.
          refreshGovernance: refreshGovernanceFor(dryRunTenantId),
          // 批次标识 BI-1b: the reader strip and, while the pull-batch switch is on, the band probe and the preview.
          // R-69 1b-i merge: ported from the old `tableActionDryRun` body into this governed entry, so the HTTP route
          // and the governed (automation) path run it identically (pinned by G-08).
          pullBatch: pullBatchContextFor(dryRunTenantId, action.target),
          // The source->`ext_` mapping, from server config. null when unconfigured, which
          // `computeDryRun` treats as absent — no `ext_` key is produced and the plan is what it was.
          // Configured: the SAME object the apply route passes, so both routes expand the same rows
          // and agree on the dry-run revision. It is never request-influenced.
          extFieldMapping: stockPreparationExtFieldMapping,
          // Confirmation-ledger readback (first cut). Server-resolved, see the factory above.
          confirmationDecisionResolver: confirmationDecisionResolverForRequest(req),
          // B2a. `tenantId` is resolved the SAME way `loadTableActionSourceAdapter` scoped the
          // external-system lookup a line above (`scopedInput` -> `resolveTenantId`), so the tenant the
          // gate checks and the tenant whose source is about to be read are one value, not two that
          // could disagree.
          b2aTrialRegistry,
          b2aClaimStore: context.storage,
          b2aOperationClaim,
          b2aRunId: dryRunB2aRunId,
          // R-02 (contract half): the list the guard above matched — plan objects plus the config-bound
          // lookup object — so the schema contract pins the lookup table's columns too. `null` dormant.
          b2aSourceObjects: dryRunB2aSourceObjects,
          tenantId: dryRunTenantId,
          now: Date.now(),
          // PR B (plan §5.1 / §9.4 L03): the small lane's over-cap rule for a PILOT project. Run by the lib
          // only when the expansion hit a small-lane cap, before the token block: pilot -> 409
          // STOCK_PREP_PILOT_SMALL_LANE_LIMIT_EXCEEDED (the panel never auto-starts the large lane);
          // unreadable -> 503; not pilot -> the `large_bom_bounded` answer, byte for byte.
          pilotLaneGuard: () => stockPreparationPilotGate.assertSmallLaneCapNotExceededForPilot({
            tenantId: dryRunTenantId,
            projectNo: firstString(isPlainObject(body.parameters) ? body.parameters.projectNo : undefined),
            sheetId: action.target.sheetId,
          }),
          // Batch-refresh phase 0 step 1 — PLAN GENERATION: an APPLICABLE preview by a caller who may
          // apply supersedes every earlier plan of this sheet. Called by the lib only when it is about to
          // mint a token; refused 409 while a live writer holds the sheet (no token is minted then). A
          // read-tier caller gets no binder: an unbound token that supersedes nothing (review round 1).
          projectWriteGenerationBinder: previewWriteScope && previewMayBind
            ? async () => writeBindingFromGeneration(await requireStockPreparationProjectWriteLock().bumpGeneration(previewWriteScope, { reason: 'small_preview', tenantId: dryRunTenantId }))
            : undefined,
          // R-69 1b-i: the governed entry's signal / checkpoint, ONLY when one was passed — an HTTP
          // request passes neither, so the lib receives the exact object it received before 1b-i.
          ...governedLibOptions(governedEntry),
        })
      } catch (error) {
        // Stamped `refused` (and the overview row follows; S3 fix round 1, R5) — except WRITE_LOCKED from
        // the generation bump (a live holder, or lock contention): that describes another run, which
        // stamps its own outcome, and a late `refused` could overwrite its `applied` (review round 2).
        await stampWriteLockRefusal(action, dryRunTenantId, error)
        throw error
      }
      // PR-3a (AMB-6): a SUSPENDED preview is stamped `previewed` WITH the suspension code, and (review round 1) a
      // preview awaiting RECOVERY with the recovery code (shape-only; no vocabulary migration); every other
      // preview's stamp is unchanged.
      await stampProjectPullOutcome(action, dryRunTenantId, { outcome: 'previewed', missingComponentsCount: distinctMissingComponentCount(dryRunResult), ...previewStampCode(dryRunResult.status) })
      if (isPlainObject(action.projectTarget)) await updateProjectOverviewRowBestEffort(dryRunTenantId, action.projectTarget.projectNo, { recount: true })
      return dryRunResult
    }
    if (dryRunJob) return { data: await launchTableActionDryRunJob(dryRunJob, runDryRun), background: true }
    return { data: await runDryRun(), background: false }
  }

  const GOVERNED_PIPELINE_TRIGGERS = new Set(['api', 'automation'])

  /** Pipeline run / dry run, request-free. Returns the runner's result the route answers with. */
  async function runGovernedPipeline(principalContext, job, options) {
    const governedEntry = normalizeGovernedEntryOptions(options)
    const pipelineId = job && job.pipelineId
    const dryRun = Boolean(job && job.dryRun === true)
    const triggeredBy = job && job.triggeredBy !== undefined ? job.triggeredBy : 'api'
    if (!GOVERNED_PIPELINE_TRIGGERS.has(triggeredBy)) {
      throw new TypeError('runGovernedPipeline: triggeredBy must be api or automation')
    }
    const req = principalContext
    requireAccess(req, 'write')
    const body = requestBody(req)
    if (!dryRun) {
      // B2a entry point (3) + E3-01. `pipelinesRun` never forwards `dryRun` (see `publicRunInput`),
      // so this route is unconditionally the non-dry one.
      const pipelineRunB2aRunId = b2aRunId('pipeline-run')
      await assertPipelineRunAllowed(req, {
        pipelineId,
        dryRun: false,
        runId: pipelineRunB2aRunId,
      })
      const pipelineRunInput = scopedInput(req, {
        ...publicRunInput(body),
        pipelineId,
        triggeredBy,
        runAs: 'user',
      })
      // W-2: hand the runner's own fence the run this route already claimed under, so the two guards
      // share ONE operation. Attached only when ARMED — a dormant deployment passes the runner the
      // exact object it passed before, with no extra key of any kind.
      if (b2aTrialRegistry) pipelineRunInput[B2A_AUTHORIZED_RUN_ID] = pipelineRunB2aRunId
      // R-wave (finding 4): THE GOVERNED WRITE SURFACE. This route is a live write, and the marker
      // says so with authority: it is attached only HERE, only after `requireAccess(req, 'write')`
      // and only after `assertPipelineRunAllowed` above ran the E3-01 write fence and the B2a read
      // authorization for this very pipeline. The runner refuses a markerless live write, which is
      // what closes the cross-plugin door (`index.cjs` strips the marker off that input).
      //
      // ARMED-ONLY, exactly like the run marker one line above and for the same reason: the fence it
      // feeds is armed-scoped, and a dormant deployment must hand the runner the object it always
      // handed it — no extra key, not even one that is ignored.
      if (b2aTrialRegistry) pipelineRunInput[C6_WRITE_LIFECYCLE_CONTEXT] = true
      return governedEntry ? runner.runPipeline(pipelineRunInput, governedEntry) : runner.runPipeline(pipelineRunInput)
    }
    // B2a entry point (3): a dry run still READS the source, so it is gated. The E3-01 write
    // fence does not apply — the dry path calls `previewUpsert`, never `upsert`.
    const pipelineDryRunB2aRunId = b2aRunId('pipeline-dry-run')
    await assertPipelineRunAllowed(req, {
      pipelineId,
      dryRun: true,
      runId: pipelineDryRunB2aRunId,
    })
    const pipelineDryRunInput = scopedInput(req, {
      ...publicRunInput(body),
      pipelineId,
      triggeredBy,
      dryRun: true,
      runAs: 'user',
    })
    // W-2: same shared-run marker as the live route above; armed-only, for the same reason.
    if (b2aTrialRegistry) pipelineDryRunInput[B2A_AUTHORIZED_RUN_ID] = pipelineDryRunB2aRunId
    return governedEntry ? runner.runPipeline(pipelineDryRunInput, governedEntry) : runner.runPipeline(pipelineDryRunInput)
  }

  const VALID_TABLE_ACTION_DRY_RUN_JOB_QUERY_KEYS = new Set(['tenantId', 'workspaceId', 'projectNo', 'includeMissingComponents'])

  const handlers = {
    ...createProjectDeleteHandlers({
      database: context.api?.database,
      authorizeWithin: services.stockPreparationProjectDeleteAuthority,
      service: services.stockPreparationProjectDelete,
      tenantPrincipalDirectory,
      requirePullAccess: req => requireAccess(req, STOCK_PREP_PULL),
      sharedBoundTarget: () => tableActions.getDeploymentTarget(),
      resolveBoundTarget: async tenantId => {
        try {
          const action = await tableActions.getTableAction({ tenantId, actionId: PLM_STOCK_PREPARATION_ACTION_ID, targetPurpose: 'readiness' })
          return action.target
        } catch (error) {
          if (error.code === 'TABLE_ACTION_NOT_CONFIGURED' || error.code === 'TABLE_ACTION_NOT_FOUND') return null
          throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS', 'The configured stock-preparation target could not be verified')
        }
      },
      sendOk,
    }),
    async status(req, res) {
      requireAccess(req, 'read')
      return sendOk(res, {
        adapters: adapterRegistry.listAdapterKinds(),
        routes: ROUTES.map(([method, path]) => ({ method, path })),
      })
    },

    async k3WiseCallAudit(req, res) {
      // Internal operational evidence only. The snapshot is process-local and
      // values-free, but still reveals connector activity, so keep it admin-only
      // and reuse the existing tenant boundary before selecting its partition.
      requireAccess(req, 'admin')
      const tenantId = resolveTenantId(req, requestQuery(req))
      return sendOk(res, getK3WiseCallAuditSnapshot({ tenantId }))
    },

    async adaptersList(req, res) {
      requireAccess(req, 'read')
      const describe = typeof adapterRegistry.getAdapterMetadata === 'function'
        ? (kind) => describeAdapterKind(kind, adapterRegistry.getAdapterMetadata(kind))
        : (kind) => describeAdapterKind(kind)
      return sendOk(res, adapterRegistry.listAdapterKinds().map(describe))
    },

    // ---------------------------------------------------------------------
    // 对接总览 (GET /api/integration/hub/overview)
    //
    // GATE: `requireAccess(req, 'read')` — the integration READ tier, which `hasPermission`
    // defines as `integration:read` OR `integration:write` OR (`role:admin` / `integration:admin`).
    // Note the tier is a UNION, not a ladder: a write-only principal is INSIDE it, so there is no
    // "writer below read" to refuse here. What is refused is a principal holding NONE of those four
    // codes — including a stock-prep principal, whose vocabulary owns its own namespace and never
    // falls through to integration:* (see the R-11 comment on `hasPermission`).
    //
    // Every underlying read is one this principal can already do individually at the read tier
    // (external-systems / pipelines / read-source-configs / read-source-compositions). This route
    // adds no authority; it adds the JOIN. It writes nothing, and it never constructs an adapter,
    // opens a connection, consumes a token or reloads a credential.
    // ---------------------------------------------------------------------
    async integrationHubOverview(req, res) {
      requireAccess(req, 'read')
      const scope = scopedInput(req, {})
      const listScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId }

      const [systems, pipelines, approvedReadSourceConfigs, approvedCompositions] = await Promise.all([
        externalSystems.listExternalSystems({ ...listScope, limit: HUB_OVERVIEW_SYSTEM_LIMIT }),
        pipelineRegistry.listPipelines({ ...listScope, limit: HUB_OVERVIEW_CONSUMER_LIMIT }),
        readSourceConfigs.list({ ...listScope, status: 'approved', limit: HUB_OVERVIEW_CONSUMER_LIMIT }),
        readSourceCompositions.list({ ...listScope, status: 'approved', limit: HUB_OVERVIEW_CONSUMER_LIMIT }),
      ])

      // The stock-prep table-action binding is SERVER-HELD — the deploy-time config plus, since
      // 工作台里选源, this scope's persisted override. Neither is a request input: the override is
      // looked up by the registry under the tenant/workspace the route already resolved, and the
      // body/query cannot name a source at all.
      //
      // SCOPED, deliberately. This used to pass only `{ actionId }`, which was harmless while the
      // source could only come from process env — there was one answer for the whole process. It is
      // no longer harmless: an unscoped lookup would make this card report the ENV DEFAULT while
      // every actual read used the tenant's bound source, i.e. the 对接总览 would quietly disagree
      // with the runtime about which system 备料 reads. `listScope` is the same tenant/workspace the
      // five reads above are already authorized under.
      //
      // An unconfigured deployment throws TABLE_ACTION_NOT_CONFIGURED — that is the "unplugged"
      // state, and it must render as "no consumer", not as a 5xx on the whole overview.
      const tableActionBindings = []
      try {
        // S1: SOURCE-only lookup — the overlay never applies (ADR §3 call-site guard).
        const action = await tableActions.getTableAction({ ...listScope, actionId: PLM_STOCK_PREPARATION_ACTION_ID, targetPurpose: 'source' })
        const externalSystemId = action && action.source ? action.source.externalSystemId : null
        if (typeof externalSystemId === 'string' && externalSystemId.trim()) {
          tableActionBindings.push({ actionId: action.actionId, externalSystemId: externalSystemId.trim() })
        }
      } catch {
        // Not configured / not resolvable -> the 备料 action simply does not appear as a consumer.
      }

      // The data_sources DISPLAY join. `context.api.dataSources.describe` is the host's narrow,
      // principal-gated descriptor seam: it returns {id,name,type,status} and NOTHING else, and it
      // neither connects nor decrypts. A deployment whose host predates the seam resolves nothing
      // and the screen says so honestly (directory_unavailable) instead of implying ownership.
      const dataSourceDirectory = context && context.api && context.api.dataSources
      const dataSourceDirectoryAvailable = Boolean(dataSourceDirectory && typeof dataSourceDirectory.describe === 'function')
      const dataSourceDescriptors = new Map()
      if (dataSourceDirectoryAvailable) {
        const principal = requestPrincipal(req)
        const pointers = collectDataSourcePointers(systems)
        await Promise.all(pointers.map(async (dataSourceId) => {
          try {
            const described = await dataSourceDirectory.describe(dataSourceId, principal)
            if (!described || typeof described !== 'object') return
            dataSourceDescriptors.set(dataSourceId, {
              resolved: true,
              name: described.name,
              type: described.type,
              status: described.status,
            })
          } catch {
            // Owner mismatch, deleted row, or any facade fault: indistinguishable ON PURPOSE (the
            // host's assertAccess refuses both with the same wording, so no existence leaks here
            // either). The card renders 连接:已配置(他人管理).
          }
        }))
      }

      return sendOk(res, buildIntegrationHubOverview({
        systems,
        pipelines,
        readSourceConfigs: approvedReadSourceConfigs,
        compositions: approvedCompositions,
        tableActionBindings,
        dataSourceDescriptors,
        dataSourceDirectoryAvailable,
      }))
    },

    async externalSystemsList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      return sendOk(res, await externalSystems.listExternalSystems(scopedInput(req, {
        kind: query.kind,
        status: query.status,
        limit: asListLimit(query.limit),
        offset: asListOffset(query.offset),
      })))
    },

    async externalSystemsUpsert(req, res) {
      requireAccess(req, 'write')
      const body = requestBody(req)
      // P2-A: the registry validates a config.dataSourceId binding against the AUTHENTICATED
      // principal (owner-only, same as every facade read) and stamps attribution server-side —
      // so the principal comes from the request user, never the body (spread order overrides).
      const withPrincipal = { ...body, principal: requestPrincipal(req), runAs: 'user' }
      if (hasPrivateConfigMutation(body.kind, body.config)) {
        requireAccess(req, 'admin')
        return sendOk(res, await externalSystems.upsertExternalSystem(scopedAuthenticatedWriteInput(req, withPrincipal)), 201)
      }
      // A canonical Connection reference does not reveal or mutate its credentials, so the existing
      // integration:write authoring tier remains sufficient. It is still a tenant-authority write:
      // derive tenant from the authenticated principal only, and reject request-body steering.
      if (body.kind === 'data-source:sql-readonly') {
        return sendOk(res, await externalSystems.upsertExternalSystem(scopedAuthenticatedWriteInput(req, withPrincipal)), 201)
      }
      return sendOk(res, await externalSystems.upsertExternalSystem(scopedInput(req, withPrincipal)), 201)
    },

    async externalSystemsGet(req, res) {
      requireAccess(req, 'read')
      return sendOk(res, await externalSystems.getExternalSystem(scopedInput(req, { id: requestParams(req).id })))
    },

    async externalSystemsDelete(req, res) {
      requireAccess(req, 'write')
      return sendOk(res, await externalSystems.deleteExternalSystem(scopedInput(req, { id: requestParams(req).id })))
    },

    async externalSystemsTest(req, res) {
      requireAccess(req, 'write')
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const system = await loadSystem(scopedAdapterInput(req, { id: requestParams(req).id }))
      const adapter = adapterRegistry.createAdapter(system, { principal: requestPrincipal(req) })
      let result
      try {
        result = normalizeTestConnectionResult(await adapter.testConnection(requestBody(req)))
      } catch (error) {
        result = testConnectionErrorResult(error)
      }
      const updatedSystem = await persistExternalSystemTestResult(externalSystems, req, system, result)
      return sendOk(res, {
        ...result,
        system: redactSystemForTest(updatedSystem),
      })
    },

    // #1709 follow-up: generic read-smoke preset route. Built-in preset catalog ONLY — no
    // user/request-supplied preset. Read-only: forced single-record detail read or the C3 customer-gated,
    // bounded LIST preset; no request-supplied pagination/filtering, no BOM/resolver, no Save/Submit/Audit,
    // no production write. Loads credentials via the backend getExternalSystemForAdapter context (never the
    // public, credential-stripped response) and never modifies the system's role/config. Evidence is
    // values-free.
    async externalSystemReadSmoke(req, res) {
      // Requires WRITE access: although the operation is read-only, this is an active credentialed outbound
      // probe of K3 and returns an existence signal (recordPresent) a read user could enumerate against keys.
      // Per the conservative discipline it is a connection/probe action → operator/integration-write only.
      requireAccess(req, 'write')
      // C2: normalize the contract via the C1 normalizer — accepts the shipped { presetId, key } subset AND
      // the forward { presetId, intent:{ object, mode, key } } shape, normalizing both to one output. The
      // normalizer is fail-closed + values-free: a raw path/method/payload/config can never ride in, and an
      // unknown preset/object/mode is rejected before any system load or adapter creation.
      let contract
      try {
        contract = normalizeReadSmokeContract(requestBody(req))
      } catch (error) {
        // Map to a 400 with a coarse, values-free reason only (never the key or submitted values).
        throw new HttpRouteError(400, 'READ_SMOKE_CONTRACT_INVALID', 'read-smoke contract is invalid', { reason: error && typeof error.reason === 'string' ? error.reason : 'invalid' })
      }
      const preset = getReadSmokePreset(contract.presetId)
      // Backend credential context — NOT the public, credential-stripped system response.
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const system = await loadSystem(scopedAdapterInput(req, { id: requestParams(req).id }))
      // Kind must match the preset (fail-closed). Read-only: the system role/config is never modified here.
      if (!system || system.kind !== preset.requiredKind) {
        throw new HttpRouteError(409, 'READ_SMOKE_KIND_MISMATCH', 'external system kind does not match the preset')
      }
      const adapterSystem = applyReadSmokePresetOverlay(system, preset)
      const adapter = adapterRegistry.createAdapter(adapterSystem, { principal: requestPrincipal(req) })
      // Preset-owned read only; values-free evidence on success or failure (never key/raw/values/credentials).
      try {
        const result = await adapter.read(buildReadSmokeRequest(preset, contract))
        return sendOk(res, readSmokeSuccessEvidence(preset, result, contract))
      } catch (error) {
        return sendOk(res, readSmokeErrorEvidence(preset, error, contract))
      }
    },

    // S2-b (#1709 self-service): fixed locate-container probe route — the line's first live outbound read.
    // S1-validated config ONLY (the S2-a normalizer fail-closes any raw path/method/response/credential),
    // registered-system resolution ONLY (backend getExternalSystemForAdapter credential context; the URL :id
    // must name the config's systemId), probe-time re-run of isSafeRelativeReadPath inside the runtime,
    // platform-fixed timeout/row-cap, and values-free S2-a evidence on success AND failure. No persistence,
    // no system mutation, no write path.
    async externalSystemReadSourceProbe(req, res) {
      // Same conservative tier as read-smoke (S2 design-lock lock 10): an active credentialed outbound
      // probe is a connection/probe action → operator/integration-write only, never end-user reachable.
      requireAccess(req, 'write')
      let probe
      try {
        probe = prepareReadSourceProbe(requestBody(req))
      } catch (error) {
        // Coarse, values-free reason only (never the submitted config, path, key, or values).
        throw new HttpRouteError(400, 'READ_SOURCE_PROBE_CONTRACT_INVALID', 'read-source probe contract is invalid', { reason: error && typeof error.reason === 'string' ? error.reason : 'invalid' })
      }
      // Fail-closed: the URL :id and the config's systemId must name the same registered system.
      if (requestParams(req).id !== probe.plan.systemId) {
        throw new HttpRouteError(409, 'READ_SOURCE_PROBE_SYSTEM_MISMATCH', 'probe config does not reference this external system')
      }
      // Backend credential context — NOT the public, credential-stripped system response.
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const system = await loadSystem(scopedAdapterInput(req, { id: requestParams(req).id }))
      if (!system || system.kind !== probe.plan.requiredKind) {
        throw new HttpRouteError(409, 'READ_SOURCE_PROBE_KIND_MISMATCH', 'external system kind does not match the probe config')
      }
      try {
        const evidence = await executeReadSourceProbe(probe, {
          system,
          createAdapter: (adapterSystem) => adapterRegistry.createAdapter(adapterSystem, { principal: requestPrincipal(req) }),
        })
        return sendOk(res, evidence)
      } catch (error) {
        if (error instanceof ReadSourceProbeRuntimeError) {
          throw new HttpRouteError(409, 'READ_SOURCE_PROBE_KIND_MISMATCH', 'external system kind does not match the probe config')
        }
        throw error
      }
    },

    // S2-c (#1709 self-service): consultant-tier persistence routes. Save is content-keyed idempotent
    // (identical config → the existing version, 200; new content → next version, 201). Status lifecycle
    // draft → approved → retired is fail-closed. Errors are values-free: the S1 validator's
    // { code, field, reason } tuples or a coarse status conflict — never the submitted config or a path.
    async readSourceConfigsSave(req, res) {
      // Consultant/admin tier (S2 design-lock lock 10): minting a persisted version is config-time
      // trust — integration write only, never end-user reachable.
      requireAccess(req, 'write')
      const body = requestBody(req)
      try {
        const saved = await readSourceConfigs.saveVersion(scopedInput(req, {
          config: body.config,
          actor: requestPrincipal(req),
        }))
        return sendOk(res, saved, saved.reused ? 200 : 201)
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
    },

    async readSourceConfigsList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      try {
        return sendOk(res, await readSourceConfigs.list(scopedInput(req, {
          systemId: query.systemId,
          status: query.status,
          limit: asListLimit(query.limit),
          offset: asListOffset(query.offset),
        })))
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
    },

    async readSourceConfigsGet(req, res) {
      requireAccess(req, 'read')
      try {
        return sendOk(res, await readSourceConfigs.get(scopedInput(req, { id: requestParams(req).id })))
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
    },

    async readSourceConfigsAudit(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      try {
        return sendOk(res, await readSourceConfigs.listAudit(scopedInput(req, {
          configId: requestParams(req).id,
          limit: asListLimit(query.limit),
          offset: asListOffset(query.offset),
        })))
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
    },

    async readSourceConfigsApprove(req, res) {
      requireAccess(req, 'write')
      try {
        return sendOk(res, await readSourceConfigs.approve(scopedInput(req, {
          id: requestParams(req).id,
          actor: requestPrincipal(req),
        })))
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
    },

    async readSourceConfigsRetire(req, res) {
      requireAccess(req, 'write')
      try {
        return sendOk(res, await readSourceConfigs.retire(scopedInput(req, {
          id: requestParams(req).id,
          actor: requestPrincipal(req),
        })))
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
    },

    // S3-2 (#1709 self-service): runtime-tier configured read — the end-user/cleansing tier consumes an
    // ALREADY-APPROVED read-source config version and supplies ONLY the preset-declared named key input.
    // No raw endpoint/filter/body/response-path can enter: the stored config is S1-normalized and the
    // request body is a strict {inputs} allowlist. The data plane (fieldMap-mapped values) flows to the
    // authorized caller under the S0 two-tier model; evidence stays values-free. requireAccess('read') IS
    // the designed runtime tier: config-time surfaces (save/approve/probe) stay write-tier, and an
    // approved preset + key-only body is exactly the end-user surface S0 defines.
    async readSourceConfigsRead(req, res) {
      requireAccess(req, 'read')
      const body = requestBody(req)
      // Strict body allowlist BEFORE anything else: only { inputs } may ride in from the runtime request.
      if (body !== undefined && body !== null) {
        if (typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpRouteError(400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'configured read request is invalid', { reason: 'not_object' })
        }
        const unexpected = Object.keys(body).filter((key) => key !== 'inputs' && key !== 'rowSource')
        if (unexpected.length > 0) {
          throw new HttpRouteError(400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'configured read request is invalid', { reason: 'unexpected_field' })
        }
      }
      // #3889: WHICH PLANE the approved config is mapped over. The stock-preparation feeder ingests the
      // adapter's own record plane (normalized, flattened, paged rows); this route — the only surface that
      // returns MAPPED VALUES for an approved config, and therefore the only way to see what a config
      // actually produces — used to be able to run the raw plane only. That made the config an operator
      // verifies and the config the feeder executes two different things: a fieldMap that resolves
      // perfectly here could resolve NOWHERE there (a BOM tree's flattened lines, a PLM alias the wrapper
      // normalizes away) and be written as null on every row. It also left data-source:sql-readonly with no
      // usable surface at all — that adapter emits no raw payload, so the raw plane can only ever answer
      // RESPONSE_UNRECOGNIZED. Same closed enum the runtime validates; the default is unchanged.
      const rowSource = body && body.rowSource !== undefined ? body.rowSource : undefined
      if (rowSource !== undefined && rowSource !== 'raw_containers' && rowSource !== 'adapter_records') {
        throw new HttpRouteError(400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'configured read request is invalid', { reason: 'execution_row_source_invalid' })
      }
      let row
      try {
        row = await readSourceConfigs.getForRuntime(scopedInput(req, { id: requestParams(req).id }))
      } catch (error) {
        throw mapReadSourceConfigError(error)
      }
      let prepared
      try {
        prepared = prepareConfiguredRead({ config: row.config, inputs: body ? body.inputs : undefined })
      } catch (error) {
        // Coarse, values-free reason only (never the stored config, key, or values).
        throw new HttpRouteError(400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'configured read request is invalid', { reason: error && typeof error.reason === 'string' ? error.reason : 'invalid' })
      }
      // Backend credential context via the stored systemId reference — resolution stays dynamic (lock 5).
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const system = await loadSystem(scopedAdapterInput(req, { id: row.systemId }))
      if (!system || system.kind !== prepared.plan.requiredKind) {
        throw new HttpRouteError(409, 'READ_SOURCE_READ_KIND_MISMATCH', 'external system kind does not match the approved config')
      }
      try {
        const { evidence, data } = await executeConfiguredRead(
          prepared,
          {
            system,
            createAdapter: (adapterSystem) => adapterRegistry.createAdapter(adapterSystem, { principal: requestPrincipal(req) }),
          },
          rowSource === undefined ? undefined : { rowSource },
        )
        return sendOk(res, { evidence, data })
      } catch (error) {
        // Defense-in-depth only: the route pre-checks kind above, so the executor's own kind re-check
        // (same guard, second layer) is unreachable here unless the runtime module changes.
        if (error instanceof ReadSourceProbeRuntimeError) {
          throw new HttpRouteError(409, 'READ_SOURCE_READ_KIND_MISMATCH', 'external system kind does not match the approved config')
        }
        // The record plane is one flat page of rows: it cannot express the header/lines split of
        // detail_with_lines, and resolver_lookup owns its own evaluator.
        if (error instanceof ReadSourceProbeContractError) {
          throw new HttpRouteError(400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'configured read request is invalid', {
            reason: typeof error.reason === 'string' ? error.reason : 'invalid',
          })
        }
        throw error
      }
    },

    // C-R4-1 (#1709 composition): the composition HTTP surface. Authoring routes (save/list/get/audit/
    // approve/retire) are config-time (write/read tier) mirrors of the read-source-config routes; the run
    // route is the runtime tier — approved-only, key-only, values-free, read-only.
    async readSourceCompositionsSave(req, res) {
      // Consultant/admin tier: minting a persisted composition version is config-time trust.
      requireAccess(req, 'write')
      const body = requestBody(req)
      try {
        const saved = await readSourceCompositions.saveVersion(scopedInput(req, {
          config: body.config,
          actor: requestPrincipal(req),
        }))
        return sendOk(res, saved, saved.reused ? 200 : 201)
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }
    },

    async readSourceCompositionsList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      try {
        return sendOk(res, await readSourceCompositions.list(scopedInput(req, {
          status: query.status,
          limit: asListLimit(query.limit),
          offset: asListOffset(query.offset),
        })))
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }
    },

    async readSourceCompositionsGet(req, res) {
      requireAccess(req, 'read')
      try {
        return sendOk(res, await readSourceCompositions.get(scopedInput(req, { id: requestParams(req).id })))
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }
    },

    async readSourceCompositionsAudit(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      try {
        return sendOk(res, await readSourceCompositions.listAudit(scopedInput(req, {
          configId: requestParams(req).id,
          limit: asListLimit(query.limit),
          offset: asListOffset(query.offset),
        })))
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }
    },

    async readSourceCompositionsApprove(req, res) {
      requireAccess(req, 'write')
      try {
        return sendOk(res, await readSourceCompositions.approve(scopedInput(req, {
          id: requestParams(req).id,
          actor: requestPrincipal(req),
        })))
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }
    },

    async readSourceCompositionsRetire(req, res) {
      requireAccess(req, 'write')
      try {
        return sendOk(res, await readSourceCompositions.retire(scopedInput(req, {
          id: requestParams(req).id,
          actor: requestPrincipal(req),
        })))
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }
    },

    // C-R4-1 run route: the runtime tier for an approved composition chain. read-tier + key-only body
    // ({ inputs: { key } }) — exactly the S3-2 single-read surface, extended to a chain. Approved-only is
    // a DOUBLE gate: the composition config AND each referenced step read config are loaded via their
    // stores' getForRuntime (throws NOT_APPROVED for a non-approved version), and the C-R2 planner
    // re-validates the bundle inside the executor. Intermediate keys are derived by the platform; no raw
    // endpoint/filter/body/response-path or per-hop key can enter. Evidence stays values-free; chain data
    // is only the last hop's single resolver output.
    async readSourceCompositionsRun(req, res) {
      requireAccess(req, 'read')
      const body = requestBody(req)
      // Strict body allowlist BEFORE any store access: only { inputs } may ride in (the deep
      // { inputs: { key } } bound is enforced by the executor's own normalizer below).
      if (body !== undefined && body !== null) {
        if (typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpRouteError(400, 'READ_SOURCE_COMPOSITION_RUN_CONTRACT_INVALID', 'composition run request is invalid', { reason: 'not_object' })
        }
        const unexpected = Object.keys(body).filter((key) => key !== 'inputs')
        if (unexpected.length > 0) {
          throw new HttpRouteError(400, 'READ_SOURCE_COMPOSITION_RUN_CONTRACT_INVALID', 'composition run request is invalid', { reason: 'unexpected_field' })
        }
      }

      // Load the approved composition config (approved-only gate #1).
      let composition
      try {
        composition = await readSourceCompositions.getForRuntime(scopedInput(req, { id: requestParams(req).id }))
      } catch (error) {
        throw mapReadSourceCompositionConfigError(error)
      }

      // Resolve each referenced step: its approved read config (approved-only gate #2 — getForRuntime
      // throws NOT_APPROVED) + its backend system (dynamic credential context via the stored systemId
      // reference). The bundle carries status:'approved' by construction (getForRuntime only returns
      // approved rows); the C-R2 planner re-validates it as defense-in-depth.
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const steps = composition && composition.config && Array.isArray(composition.config.steps)
        ? composition.config.steps
        : []
      const stepConfigsById = {}
      for (const step of steps) {
        if (!step || typeof step.readSourceConfigId !== 'string' || Object.prototype.hasOwnProperty.call(stepConfigsById, step.readSourceConfigId)) {
          continue
        }
        let row
        try {
          row = await readSourceConfigs.getForRuntime(scopedInput(req, { id: step.readSourceConfigId }))
        } catch (error) {
          throw mapReadSourceConfigError(error)
        }
        const system = await loadSystem(scopedAdapterInput(req, { id: row.systemId }))
        stepConfigsById[step.readSourceConfigId] = { status: 'approved', config: row.config, system }
      }

      try {
        const { evidence, data } = await executeReadSourceComposition(composition.config, body || {}, {
          stepConfigsById,
          createAdapter: (adapterSystem) => adapterRegistry.createAdapter(adapterSystem, { principal: requestPrincipal(req) }),
        })
        return sendOk(res, { evidence, data })
      } catch (error) {
        // Only a client-supplied runtime-request contract violation throws; coarse, values-free reason.
        if (error instanceof ReadSourceCompositionRuntimeError) {
          throw new HttpRouteError(400, 'READ_SOURCE_COMPOSITION_RUN_CONTRACT_INVALID', 'composition run request is invalid', { reason: error && typeof error.reason === 'string' ? error.reason : 'invalid' })
        }
        throw error
      }
    },

    // BA-APPLY-2a (design-lock docs/development/bridge-agent-controlled-apply-design-lock-20260708.md
    // §2 形态 B): consultant/operator-tier persistence for a submitted, values-free implementation
    // checklist (BA-APPLY-1's `{ schemaVersion, operations }` artifact). Save is content-keyed
    // idempotent (identical checklist -> the existing version, 200; new content -> next version,
    // 201). Status lifecycle draft -> approved -> retired is fail-closed. Errors are values-free: the
    // contract validator's { code, field, reason } tuples (field is always a structural path) or a
    // coarse status conflict — NEVER the submitted checklist content. This route (and every route
    // below) never contacts the Bridge Agent — there is no apply here.
    async bridgeAgentChecklistsSave(req, res) {
      // Config-time trust (mirrors read-source-config save, lock 10): integration write only, never
      // end-user reachable.
      requireAccess(req, 'write')
      const body = requestBody(req)
      try {
        const saved = await bridgeAgentChecklists.saveVersion(scopedInput(req, {
          checklist: body.checklist,
          actor: requestPrincipal(req),
        }))
        return sendOk(res, saved, saved.reused ? 200 : 201)
      } catch (error) {
        throw mapBridgeAgentChecklistError(error)
      }
    },

    // Approval gate (design-lock "审批门", hard lock): only an APPROVED checklist is fetchable here —
    // this IS the apply-consumer surface (a human/ops-script fetches the approved, values-free
    // checklist and applies it locally per the existing runbook; NOTHING here calls the Agent, writes
    // a local config file, or invokes scripts/ops/bridge-agent-readonly.ps1). Draft/retired fail
    // closed with a coarse status-only 409 — never the checklist content.
    async bridgeAgentChecklistsGet(req, res) {
      requireAccess(req, 'read')
      try {
        return sendOk(res, await bridgeAgentChecklists.getForApply(scopedInput(req, { id: requestParams(req).id })))
      } catch (error) {
        throw mapBridgeAgentChecklistError(error)
      }
    },

    async bridgeAgentChecklistsApprove(req, res) {
      requireAccess(req, 'write')
      try {
        return sendOk(res, await bridgeAgentChecklists.approve(scopedInput(req, {
          id: requestParams(req).id,
          actor: requestPrincipal(req),
        })))
      } catch (error) {
        throw mapBridgeAgentChecklistError(error)
      }
    },

    async bridgeAgentChecklistsRetire(req, res) {
      requireAccess(req, 'write')
      try {
        return sendOk(res, await bridgeAgentChecklists.retire(scopedInput(req, {
          id: requestParams(req).id,
          actor: requestPrincipal(req),
        })))
      } catch (error) {
        throw mapBridgeAgentChecklistError(error)
      }
    },

    async externalSystemObjects(req, res) {
      requireAccess(req, 'read')
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const system = await loadSystem(scopedAdapterInput(req, { id: requestParams(req).id }))
      const adapter = adapterRegistry.createAdapter(system, { principal: requestPrincipal(req) })
      const adapterObjects = typeof adapter.listObjects === 'function'
        ? await adapter.listObjects()
        : []
      const documentTemplateObjects = listDocumentTemplates(system)
      const objects = [
        ...(Array.isArray(adapterObjects) ? adapterObjects : []),
        ...documentTemplateObjects,
      ]
      return sendOk(res, sanitizeIntegrationPayload(objects, {
        maxArrayItems: EXTERNAL_SYSTEM_OBJECTS_MAX_ITEMS,
      }))
    },

    async externalSystemSchema(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      const object = firstString(query.object, query.name)
      if (!object) {
        throw new HttpRouteError(400, 'OBJECT_REQUIRED', 'object is required')
      }
      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const system = await loadSystem(scopedAdapterInput(req, { id: requestParams(req).id }))
      const template = findDocumentTemplate(system, object)
      if (template) {
        return sendOk(res, sanitizeIntegrationPayload({
          object: template.object,
          fields: template.schema,
          template: template.template,
        }))
      }
      const adapter = adapterRegistry.createAdapter(system, { principal: requestPrincipal(req) })
      const schema = typeof adapter.getSchema === 'function'
        ? await adapter.getSchema({ object })
        : { object, fields: [] }
      return sendOk(res, sanitizeIntegrationPayload(schema))
    },

    async pipelinesList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      return sendOk(res, await pipelineRegistry.listPipelines(scopedInput(req, {
        status: query.status,
        sourceSystemId: query.sourceSystemId,
        targetSystemId: query.targetSystemId,
        limit: asListLimit(query.limit),
        offset: asListOffset(query.offset),
      })))
    },

    async pipelinesUpsert(req, res) {
      requireAccess(req, 'write')
      const user = getUser(req)
      const body = requestBody(req)
      return sendOk(res, await pipelineRegistry.upsertPipeline(scopedInput(req, {
        ...body,
        createdBy: user && (user.id || user.email),
      })), 201)
    },

    async pipelinesGet(req, res) {
      requireAccess(req, 'read')
      const includeFieldMappings = requestQuery(req).includeFieldMappings !== 'false'
      return sendOk(res, await pipelineRegistry.getPipeline(scopedInput(req, {
        id: requestParams(req).id,
        includeFieldMappings,
      })))
    },

    // S3-1: first-class integration-template object CRUD (declarative; no instantiation).
    async templatesList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      return sendOk(res, await templateRegistry.listTemplates(scopedInput(req, {
        status: query.status,
        targetKind: query.targetKind,
        limit: asListLimit(query.limit),
        offset: asListOffset(query.offset),
      })))
    },

    // S3-3: read-only catalog of opt-in reference (example) templates. Values-free constants; the
    // operator copies a chosen one (with their scope) through POST /templates upsert — NOT auto-seeded.
    async templatesReferences(req, res) {
      requireAccess(req, 'read')
      return sendOk(res, listReferenceIntegrationTemplates())
    },

    async templatesUpsert(req, res) {
      requireAccess(req, 'write')
      const user = getUser(req)
      const body = requestBody(req)
      return sendOk(res, await templateRegistry.upsertTemplate(scopedInput(req, {
        ...body,
        createdBy: user && (user.id || user.email),
      })), 201)
    },

    async templatesGet(req, res) {
      requireAccess(req, 'read')
      return sendOk(res, await templateRegistry.getTemplate(scopedInput(req, {
        id: requestParams(req).id,
      })))
    },

    async templatesDelete(req, res) {
      requireAccess(req, 'write')
      return sendOk(res, await templateRegistry.deleteTemplate(scopedInput(req, {
        id: requestParams(req).id,
      })))
    },

    // S3-2: instantiate a template into a live pipeline, BINDING to caller-supplied source/target
    // systems (kind-validated, fail-closed). Body is a closed allowlist — credentials / write profile
    // are NEVER request-sourced. 404 (template) / 422 (bind) / 409 (name conflict) map via error.status.
    async templatesInstantiate(req, res) {
      requireAccess(req, 'write')
      const user = getUser(req)
      const body = normalizeTemplateInstantiateBody(requestBody(req))
      const created = await templateRegistry.instantiateTemplate(scopedInput(req, {
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
        templateId: requestParams(req).id,
        targetSystemId: body.targetSystemId,
        sourceSystemId: body.sourceSystemId,
        pipelineName: body.pipelineName,
        createdBy: user && (user.id || user.email),
      }))
      return sendOk(res, created, 201)
    },

    // R-69 1b-i: both pipeline routes are the request-free governed entry `runGovernedPipeline` (below
    // `createHandlers`' helpers); the handler builds the principal context from `req` and answers. No
    // signal, no checkpoint — the HTTP path is the one it always was.
    async pipelinesRun(req, res) {
      const result = await runGovernedPipeline(governedPrincipalContextFromRequest(req), {
        pipelineId: requestParams(req).id,
        dryRun: false,
        triggeredBy: 'api',
      })
      return sendOk(res, result, 202)
    },

    async pipelinesDryRun(req, res) {
      const result = await runGovernedPipeline(governedPrincipalContextFromRequest(req), {
        pipelineId: requestParams(req).id,
        dryRun: true,
        triggeredBy: 'api',
      })
      return sendOk(res, result, 200)
    },

    async pipelinesExternalWriteDryRun(req, res) {
      requireAccess(req, 'read')
      const body = normalizeC6WriteDryRunBody(requestBody(req))
      const scope = scopedInput(req, {
        id: requestParams(req).id,
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
        includeFieldMappings: true,
      })
      const pipeline = await pipelineRegistry.getPipeline(scope)
      if (pipeline.status && pipeline.status !== 'active') {
        throw new HttpRouteError(422, 'PIPELINE_INACTIVE', 'pipeline must be active for C6 external-write dry-run', {
          pipelineId: pipeline.id,
          status: pipeline.status,
        })
      }
      const ownerPrincipal = firstString(pipeline.createdBy)
      if (!ownerPrincipal) {
        throw new HttpRouteError(422, 'C6_WRITE_OWNER_PRINCIPAL_REQUIRED', 'pipeline.createdBy is required for C6 external-write dry-run', {
          pipelineId: pipeline.id,
        })
      }
      // B2a ENTRY POINT (2). Here, not lower: the very next statement decrypts the source system's
      // credentials, and the contract puts the fence before any external/source connect, credential
      // reload or source query. `sourceSystemKind` is deliberately null — it is not knowable until
      // after that decrypt, so a registration for this purpose may not pin an adapter kind. Stated
      // rather than faked.
      await assertB2aPipelineReadAuthorized(req, pipeline, {
        tenantScope: scope.tenantId,
        purpose: B2A_PURPOSE_C6_EXTERNAL_WRITE_DRY_RUN,
        runId: b2aRunId('c6-external-write-dry-run'),
      })
      const loadSourceSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const sourceSystem = await loadSourceSystem(scopedAdapterInput(req, {
        id: pipeline.sourceSystemId,
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
      }, ownerPrincipal))
      // `getExternalSystem` is the credential-STRIPPED public accessor. The SOURCE has always used
      // the adapter-capable one (a few lines above); the TARGET never did — so an adapter-backed
      // target (K3) arrived with NO credentials and the C6 dry-run died with
      // K3_WISE_CREDENTIALS_MISSING before a single wire call. Reproduced against the real
      // registry: flipping this one accessor makes the whole lifecycle pass.
      //
      // Peek first, then re-load WITH credentials only for kinds that actually build a target
      // adapter. Kinds served by dataSourceWrites keep the config-only load they were designed
      // for, so this does not widen credential exposure for them.
      const targetSystemScope = scopedInput(req, {
        id: pipeline.targetSystemId,
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
      })
      let targetSystem = await externalSystems.getExternalSystem(targetSystemScope)
      if (
        targetSystem
        && ADAPTER_BACKED_C6_TARGET_KINDS.has(targetSystem.kind)
      ) {
        targetSystem = await externalSystems.getExternalSystemForAdapter(targetSystemScope)
      }
      if (!sourceSystem) {
        throw new HttpRouteError(404, 'SOURCE_SYSTEM_NOT_FOUND', 'source external system not found')
      }
      if (!targetSystem) {
        throw new HttpRouteError(404, 'TARGET_SYSTEM_NOT_FOUND', 'target external system not found')
      }
      if (sourceSystem.status && sourceSystem.status !== 'active') {
        throw new HttpRouteError(422, 'SOURCE_SYSTEM_INACTIVE', 'source external system must be active', {
          sourceSystemId: sourceSystem.id,
          status: sourceSystem.status,
        })
      }
      if (targetSystem.status && targetSystem.status !== 'active') {
        throw new HttpRouteError(422, 'TARGET_SYSTEM_INACTIVE', 'target external system must be active', {
          targetSystemId: targetSystem.id,
          status: targetSystem.status,
        })
      }
      const sourceAdapter = adapterRegistry.createAdapter(sourceSystem, {
        role: 'source',
        principal: ownerPrincipal,
      })
      const c6 = resolveC6WritePlanInputs({ targetSystem, pipeline, context, adapterRegistry, ownerPrincipal, readSourceConfigs, governedSheetProbe: stockPreparationGovernedSheetProbe,
        getExternalSystem: (input) => externalSystems.getExternalSystem(input),
        instanceDigestOf: typeof externalSystems.getExternalSystemInstanceDigest === 'function'
          ? (input) => externalSystems.getExternalSystemInstanceDigest(input)
          : undefined })
      return sendOk(res, await dryRunExternalWrite({
        pipeline,
        sourceSystem,
        targetSystem: c6.planTargetSystem,
        sourceAdapter,
        dataSourceWrites: c6.dataSourceWrites,
        targetWriteProfile: c6.targetWriteProfile,
        tokenStore: context.storage,
        dryRunUser: requestPrincipal(req),
        dataSourceOwnerPrincipal: ownerPrincipal,
        // K3 targets (review #4761 P3): the profile's frozen cap is a CEILING — a caller may
        // narrow below it, never widen above it. The token stores the effective maxRows, and
        // the apply recompute reads it from the token, so the fence stays symmetric.
        maxRows: c6.enforcedMaxRows !== undefined
          ? (typeof body.maxRows === 'number' && body.maxRows >= 1 && body.maxRows < c6.enforcedMaxRows
            ? body.maxRows
            : c6.enforcedMaxRows)
          : body.maxRows,
        testFailureInjection: context && context.config && context.config.c6TestFailureInjection,
      }))
    },

    async pipelinesExternalWriteApply(req, res) {
      requireAccess(req, 'write')
      if (c6WriteApplyDisabled()) {
        throw new HttpRouteError(403, 'C6_WRITE_APPLY_DISABLED', 'C6 external-write Apply is disabled for this deployment')
      }
      resolveAuthenticatedWriteTenantId(req)
      const body = normalizeC6WriteApplyBody(requestBody(req))
      const scope = scopedAuthenticatedWriteInput(req, {
        id: requestParams(req).id,
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
        includeFieldMappings: true,
      })
      const pipeline = await pipelineRegistry.getPipeline(scope)
      if (pipeline.status && pipeline.status !== 'active') {
        throw new HttpRouteError(422, 'PIPELINE_INACTIVE', 'pipeline must be active for C6 external-write apply', {
          pipelineId: pipeline.id,
          status: pipeline.status,
        })
      }
      const ownerPrincipal = firstString(pipeline.createdBy)
      if (!ownerPrincipal) {
        throw new HttpRouteError(422, 'C6_WRITE_OWNER_PRINCIPAL_REQUIRED', 'pipeline.createdBy is required for C6 external-write apply', {
          pipelineId: pipeline.id,
        })
      }
      // `getExternalSystem` is the credential-STRIPPED public accessor. The SOURCE has always used
      // the adapter-capable one (below); the TARGET never did — so an adapter-backed target (K3)
      // arrived with NO credentials and the C6 dry-run died with K3_WISE_CREDENTIALS_MISSING
      // before a single wire call. Reproduced against the real registry: flipping this one
      // accessor makes the whole lifecycle pass.
      //
      // Peek first, then re-load WITH credentials only for kinds that actually build a target
      // adapter. Kinds served by dataSourceWrites keep the config-only load they were designed
      // for, so this does not widen credential exposure for them.
      const targetSystemScope = scopedAuthenticatedWriteInput(req, {
        id: pipeline.targetSystemId,
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
      })
      let targetSystem = await externalSystems.getExternalSystem(targetSystemScope)
      // ===== E4 LAYER 1 of FOUR — the outermost independent fence (HG v1.2 §10.2.1) =======
      // The credential-STRIPPED peek above is hoisted ahead of the source load ON PURPOSE: it is
      // the cheapest fact that identifies the target, and this refusal must land before the
      // request can cost anything. At this point NOTHING has happened yet — no source system has
      // been loaded with credentials, no adapter-backed credential RELOAD has run (that is the
      // block just below), no source adapter exists, no run has been opened in the run logger,
      // and `applyExternalWrite` — which is what consumes the single-use dry-run token — has not
      // been called. A refused apply therefore burns NOTHING: a token minted before this fence
      // shipped is still unconsumed after the refusal, and stays presentable until its own TTL
      // expires. That property is witnessed, not asserted, in the fence suite.
      //
      // The three deeper fences (layer 2 `applyExternalWrite`, layer 3 the K3 write source, layer 4
      // the K3 WebAPI adapter) do not depend on this one — a caller that skips HTTP entirely still
      // cannot reach a K3 Save. Acceptance E4-01.
      assertK3ExternalWriteRefused(
        (status, code, message, details) => new HttpRouteError(status, code, message, details),
        targetSystem,
      )
      // ===================================================================================
      // B2a ENTRY POINT (2), apply half — placed AFTER the E4 layer-1 fence ON PURPOSE:
      // a doomed K3 apply must not consume the registration's single-use operation claim. Apply RE-RUNS the planner and therefore RE-READS the
      // source, so it is a source-read Run in its own right and is gated in its own right — it does
      // not inherit the dry-run's authorization through the token.
      await assertB2aPipelineReadAuthorized(req, pipeline, {
        tenantScope: scope.tenantId,
        purpose: B2A_PURPOSE_C6_EXTERNAL_WRITE_DRY_RUN,
        runId: b2aRunId('c6-external-write-apply'),
      })
      const loadSourceSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      const sourceSystem = await loadSourceSystem(scopedAuthenticatedWriteInput(req, {
        id: pipeline.sourceSystemId,
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
        principal: ownerPrincipal,
        runAs: 'user',
      }))
      if (
        targetSystem
        && ADAPTER_BACKED_C6_TARGET_KINDS.has(targetSystem.kind)
      ) {
        targetSystem = await externalSystems.getExternalSystemForAdapter(targetSystemScope)
      }
      if (!sourceSystem) {
        throw new HttpRouteError(404, 'SOURCE_SYSTEM_NOT_FOUND', 'source external system not found')
      }
      if (!targetSystem) {
        throw new HttpRouteError(404, 'TARGET_SYSTEM_NOT_FOUND', 'target external system not found')
      }
      if (sourceSystem.status && sourceSystem.status !== 'active') {
        throw new HttpRouteError(422, 'SOURCE_SYSTEM_INACTIVE', 'source external system must be active', {
          sourceSystemId: sourceSystem.id,
          status: sourceSystem.status,
        })
      }
      if (targetSystem.status && targetSystem.status !== 'active') {
        throw new HttpRouteError(422, 'TARGET_SYSTEM_INACTIVE', 'target external system must be active', {
          targetSystemId: targetSystem.id,
          status: targetSystem.status,
        })
      }
      const sourceAdapter = adapterRegistry.createAdapter(sourceSystem, {
        role: 'source',
        principal: ownerPrincipal,
      })
      const runLogger = getOptionalRunLogger()
      let run = null
      if (runLogger) {
        run = await runLogger.startRun({
          tenantId: pipeline.tenantId,
          workspaceId: pipeline.workspaceId,
          pipelineId: pipeline.id,
          mode: 'manual',
          triggeredBy: 'api',
          details: {
            c6ExternalWrite: true,
            targetKind: targetSystem.kind,
          },
        })
      }
      try {
        // SAME resolution as dry-run (server-side, by target kind) so the apply recompute
        // reproduces the dry-run revision; the multitable write-source writes own sheets only.
        const c6 = resolveC6WritePlanInputs({ targetSystem, pipeline, context, adapterRegistry, ownerPrincipal, readSourceConfigs, governedSheetProbe: stockPreparationGovernedSheetProbe,
        getExternalSystem: (input) => externalSystems.getExternalSystem(input),
        instanceDigestOf: typeof externalSystems.getExternalSystemInstanceDigest === 'function'
          ? (input) => externalSystems.getExternalSystemInstanceDigest(input)
          : undefined })
        const result = await applyExternalWrite({
          pipeline,
          sourceSystem,
          targetSystem: c6.planTargetSystem,
          sourceAdapter,
          dataSourceWrites: c6.dataSourceWrites,
          targetWriteProfile: c6.targetWriteProfile,
          tokenStore: context.storage,
          deadLetterStore: deadLetters,
          dryRunToken: body.confirm.dryRunToken,
          applyUser: requestPrincipal(req),
          dataSourceOwnerPrincipal: ownerPrincipal,
          runId: run && run.id,
          testFailureInjection: context && context.config && context.config.c6TestFailureInjection,
        })
        if (runLogger && run) {
          run = await runLogger.finishRun(run, externalWriteApplyMetrics(result), externalWriteRunStatus(result.status), {
            provenanceEvents: result.provenanceEvents,
            details: {
              c6ExternalWrite: true,
              dryRunRevision: result.dryRunRevision,
              status: result.status,
              counts: result.counts,
              deadLetters: result.deadLetters,
            },
          })
        }
        return sendOk(res, publicExternalWriteApplyResult(result, run))
      } catch (error) {
        if (runLogger && run) {
          await runLogger.failRun(run, error, { rowsFailed: 1 }, {
            details: {
              c6ExternalWrite: true,
              status: 'failed',
              errorCode: error && (error.code || error.name) ? String(error.code || error.name) : 'C6_WRITE_APPLY_FAILED',
            },
          })
        }
        throw error
      }
    },

    async tableActionsList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      return sendOk(res, await tableActions.listTableActions(scopedInput(req, {
        actionId: query.actionId,
      })))
    },

    // 拉取人员拉数据 (R-33, 2026-10-08; was 一线自己拉数据): the legacy `integration:read` tier is
    // unchanged; a stock-prep PULLER (pull ∧ operate ∧ read) is additionally admitted, for the
    // pull-bom action id ONLY. Nothing below this line differs by which branch admitted the caller —
    // the tenant resolution, the B2a fence and the plan are identical, so a puller's dry run is the
    // same dry run it always was.
    async tableActionDryRun(req, res) {
      // The action id is read from the route params FIRST because the gate is scoped to it — but it
      // is a pure param read, so the 401/403 still precedes every other validation and every IO.
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      // R-69 1b-i: everything from the gate on is the request-free governed entry
      // `governedStockPrepPull`; this handler only builds the principal context from `req` and answers.
      // No signal, no checkpoint: the HTTP path is the one it always was. `background` is true only when
      // the R67 ④ enqueue handler marked this request and the entry launched the job (202).
      const { data, background } = await governedStockPrepPull(governedPrincipalContextFromRequest(req), { actionId }, null)
      if (background) return sendOk(res, data, 202)
      logPullCounts(routeLogger, 'dry-run', data)
      return sendOk(res, data)
    },

    // R67 ④ — 试算 in the background. NOT a second dry-run: it marks the request and runs the
    // synchronous handler above, so every guard is the same line, and the handler answers 202 with
    // the job once the guards (and the B2a fence and the adapter load) have passed. 409
    // STOCK_PREPARATION_DRY_RUN_JOB_IN_PROGRESS while this project already has one running.
    async tableActionDryRunJobStart(req, res) {
      const mark = { ticket: null }
      dryRunJobRequests.set(req, mark)
      try {
        return await handlers.tableActionDryRun(req, res)
      } finally {
        dryRunJobRequests.delete(req)
        // A guard that refused after the slot was claimed: nothing was launched, free the project.
        if (mark.ticket && !mark.ticket.detached) mark.ticket.release()
      }
    },

    // R67 ④ — the caller's background dry-run for ONE project: running / succeeded (the exact
    // dry-run payload, token included) / failed (the exact error the synchronous route would have
    // answered). Same gate as the dry-run; the record is keyed by the caller's own principal, so a
    // job is only ever read back by whoever started it. A value-bearing job (`includeMissingComponents`)
    // is a separate record that only a request proving the operator value scope can address — the
    // same proof, and the same tenant derivation, as the dry-run's own value path.
    async tableActionDryRunJobGet(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
      const query = requestQuery(req)
      for (const key of Object.keys(query)) {
        if (!VALID_TABLE_ACTION_DRY_RUN_JOB_QUERY_KEYS.has(key)) {
          throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', `unsupported query field: ${key}`, { field: key })
        }
      }
      const { projectNo } = normalizeActionParameters({ projectNo: query.projectNo })
      const flag = query.includeMissingComponents
      if (flag !== undefined && flag !== 'true' && flag !== 'false') {
        throw new HttpRouteError(400, 'TABLE_ACTION_REQUEST_INVALID', 'includeMissingComponents must be true or false', { field: 'includeMissingComponents' })
      }
      const includeMissingComponents = flag === 'true'
      const valueScope = includeMissingComponents
        ? await resolveOperatorValueScope({
          user: getUser(req),
          authenticatedTenantId: req.authenticatedTenantId,
          explicitTenantIds: collectExplicitTenantIds(req, {}),
          tenantPrincipalDirectory,
        })
        : null
      const dryRunTenantId = valueScope ? valueScope.tenantId : resolveTenantId(req, {})
      return sendOk(res, await readDryRunJob({
        storage: context.storage,
        tenantId: dryRunTenantId,
        actionId,
        projectNo,
        principal: requestPrincipal(req),
        valueBearing: includeMissingComponents,
      }))
    },

    // B-stage ledger WRITE: repeat the readonly table-action plan server-side and persist ONLY
    // values-free manual-confirm decision metadata (duplicate_expanded_key class, first cut). No
    // plan row is applied, no request-supplied plan/value payload is accepted, and the canonical
    // sheet is untouched by construction (the ledger module holds no capability toward it).
    // 拉取人员拉数据: reconcile is the step that puts HELD rows into the confirmation queue, so the
    // pull split had to include it — without it a plan with human-confirm rows left the puller
    // pointed at a queue that could never contain their work. Same frozen action id, same equality
    // comparison, legacy 'admin' checked first; the source read underneath runs under the server-held
    // binding owner, exactly as the dry-run's does. The tier is PULL since R-33 (2026-10-08).
    async tableActionConfirmationDecisionsReconcile(req, res) {
      const reconcileActionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      const user = await requireTableActionAccess(req, reconcileActionId, 'admin', tenantPrincipalDirectory)
      const audit = requireStockPreparationAudit()
      const reconcileLease = requireConfirmationDecisionReconcileLease()
      const body = normalizeTableActionBody(
        requestBody(req),
        VALID_TABLE_ACTION_CONFIRMATION_DECISION_RECONCILE_BODY_KEYS,
      )
      const tenantId = resolveAuthUserTenantId(req)
      // 对账不做按项目限制 — RECONCILE IS TENANT-SCOPED AND NOTHING FINER, BY DESIGN AS OF 2026-09-06.
      //
      // `requireTableActionAccess` above answers two questions and stops: does this principal hold
      // the tier, and (on the operator branch) is its tenant proven. Neither of them reads the body.
      // This route's `projectNo` comes FROM the body, and reconcile's orphan sweep supersedes the
      // PENDING ledger rows of whichever project it is pointed at — so inside one tenant the number a
      // floor operator types decides whose confirmation queue gets rewritten. That is stated plainly
      // rather than hidden, because it is the accepted boundary here, not an oversight.
      //
      // WHY THERE IS NO PROJECT GATE, since the paragraph above reads like one is missing. #5516
      // shipped one behind an env flag, default off; the owner ruled on 2026-09-06 to DELETE it
      // rather than leave a switch nobody would ever turn on. Two reasons, both structural. First,
      // the operator project directory is TENANT-WIDE by construction (see
      // `stock-preparation-operator-scope.cjs`: the scope "is NOT per-row"), so the strongest thing a
      // directory-based check can prove is 限本租户的项目 — two operators of one factory are
      // indistinguishable to it, and the complaint that motivated the gate was about colleagues.
      // Second, its only pass-through — "this tenant's project archive holds no row at all" — inverts
      // the moment a tenant archives anything: a never-archived project is then refused 403 on its
      // FIRST operator reconcile, and archiving is `mvp-persist` (platform-admin AND flag-gated),
      // which the operator's own four-step pull SKIPs. A real per-person answer needs a project-
      // OWNERSHIP store, which this data model does not have. Until one exists the answer to "who
      // reconciled someone else's project" is the AUDIT TRAIL, not a gate that cannot tell colleagues
      // apart. See docs/development/takeover-beiliao-20260821/design-project-ownership-20260906.md
      // §2 方案 B. Broadening the predicate to "the ledger has pending rows for this number" was
      // examined and rejected there too: pending rows are exactly what the orphan sweep supersedes,
      // so that admits precisely the case a gate would exist to refuse.
      //
      // WHAT DID NOT GO WITH THE GATE: THE MALFORMED-projectNo 400 BELOW. It was never part of the
      // narrowing and it is kept.
      //
      // A body with NO projectNo skips it and keeps its existing answer: the parameter validator
      // downstream already refuses that 400 with its own code, and answering it earlier here would
      // buy nothing.
      //
      // "NO projectNo" MEANS ABSENT, NOT "not a string". `firstString` accepts only
      // `typeof 'string'`, so `{"projectNo": 200000006}` — a shape this domain hands out constantly,
      // since project numbers look like integers — leaves `reconcileProjectNo` null and lets the
      // request run on to the action lookup, the B2a fence and the source adapter before the
      // downstream validator refuses it 400. The ledger is not actually reachable that way today,
      // but only because `normalizeActionParameters` happens to carry its OWN string-only normaliser;
      // the shared `stock-preparation-common.cjs#optionalString` next door coerces numbers, so one
      // ordinary de-duplication would turn a request that answers 400 late into one that reaches an
      // external system first. So PRESENT-BUT-NOT-A-USABLE-STRING is refused here, before any of
      // that, with the same 400 code and the same `details.field` the downstream validator would have
      // produced — no external read, no credential decrypt, no lease, no audit row.
      //
      // It is a MALFORMED-REQUEST answer, not a narrowing: no caller gains or loses a capability from
      // it, and the code and field are the ones the request was already going to get.
      //
      // WHY THE `!hasPermission(user, 'admin')` CONJUNCT BELOW IS LOAD-BEARING, and not the leftover
      // it now looks like. It is what scopes this 400 to the operator branch, and it is deliberately
      // the SAME EXPRESSION, with the same `legacyGate` value, that `requireTableActionAccess`
      // admits on FIRST — so the two cannot disagree about which branch a caller took. (That helper
      // RETURNS THE USER; it does not return from this route. Nothing else here excuses an admin.)
      // Delete the conjunct and a platform admin who sends `{"projectNo": 200000006}` stops getting
      // the late downstream 400 it gets today and starts getting an early one from here — a
      // behaviour change on the branch this whole route promises to leave byte-for-byte alone.
      const reconcileParameters = body.parameters
      const reconcileProjectNoRaw = reconcileParameters && typeof reconcileParameters === 'object' && !Array.isArray(reconcileParameters)
        ? reconcileParameters.projectNo
        : undefined
      const reconcileProjectNo = firstString(reconcileProjectNoRaw)
      const reconcileProjectNoPresent = reconcileProjectNoRaw !== undefined && reconcileProjectNoRaw !== null
      if (reconcileProjectNoPresent && !hasPermission(user, 'admin') && !reconcileProjectNo) {
        throw new HttpRouteError(
          400,
          'TABLE_ACTION_PARAMETERS_INVALID',
          'projectNo must be a non-empty string',
          { field: 'parameters.projectNo' },
        )
      }
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      // S1: the project number rides into the lookup (the overlay keys on it); `reconcileProjectNo`
      // above is the same body field, already shape-checked.
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
        tenantId,
        actionId,
        projectNo: reconcileProjectNo,
        targetPurpose: 'write',
      }))
      // S1 (ADR §3 「租户墙」): a resolved project sheet must be the caller's own — no-op otherwise.
      await assertResolvedProjectTargetTenancy(action, tenantId)
      // B2a entry point (1), RECONCILE half — the gap W-2 closes at this layer.
      //
      // This route re-runs the readonly table-action plan server-side, which means it expands the
      // customer's BOM off the external source exactly as the dry-run route does. Every other
      // stock-prep read entry got this fence in PR-C; this one was missed, and unlike the dry-run /
      // apply / MVP-persist paths its handoff (`prepareStockPreparationConfirmationDecisions`) carries
      // no wrapper-level guard either — so before this line the reconcile path reached
      // `loadTableActionSourceAdapter`, and therefore `getExternalSystemForAdapter`'s credential
      // DECRYPT, with nothing standing in the way on an armed deployment.
      //
      // Placed here for the same reason the other three are: `loadTableActionSourceAdapter` is the
      // credential reload, and §13 PR-C puts the fence ahead of it. Its purpose is the shared
      // `stock-preparation.table-action` one — reconcile reads the same source, for the same
      // customer-facing refresh line, as the dry-run it repeats; it is not a second consumer.
      //
      // NO DOUBLE BURN: the prepare handoff below holds no B2a guard of its own, so this route's
      // claim is the only one taken on the path.
      // R-02 (contract half): the resolved object list is NOT threaded here, deliberately — the
      // prepare handoff below plans through `computeDryRun` with no B2a inputs at all (no
      // registration, no contract), so there is no schema contract on this path to hand it to.
      // That is the pre-existing shape of the reconcile read, recorded rather than widened.
      const { authorization: reconcileB2aAuthorization } = await assertB2aStockPreparationReadAuthorized(action, body.parameters, {
        req,
        tenantScope: tenantId,
        purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
        runId: b2aRunId('table-action-confirmation-decisions-reconcile'),
      })
      // MERGE-TRAIN (W-2 x W-5). W-5 enforces the two armed SQL-Server read floors inside
      // `data-source:sql-readonly` ONLY when the caller forwards its authorization stanza — the
      // floors are opt-in, not fail-closed, so a source-read path that omits it reads with the floors
      // silently off. This route is a B2a-gated source read that W-5 could not forward from because
      // W-2 added it; without this line it would be the ONE armed stock-prep read escaping them.
      const sourceAdapter = await loadTableActionSourceAdapter(req, action, {
        tenantId,
        requireActive: true,
        b2aAuthorization: reconcileB2aAuthorization,
      })
      const prepared = await prepareStockPreparationConfirmationDecisions({
        action,
        parameters: body.parameters,
        conflictPolicyReview: body.conflictPolicyReview,
        sourceAdapter,
        recordsApi: getMultitableRecordsApi(),
        policyStore: context.storage,
        installedFieldProperties: await resolveInstalledFieldProperties(req, action),
        extFieldMapping: stockPreparationExtFieldMapping,
        targetFieldExistence: targetFieldExistenceForTenant(tenantId),
        // PR-3a: the governance handle (this lane's own tenant); a governed, complete computation reconciles its
        // holds inside the lib, before the audit intent and the ledger write below.
        refreshGovernance: refreshGovernanceFor(tenantId),
        // 批次标识 BI-1b: the reader strip only (this lane hashes rows).
        pullBatch: pullBatchContextFor(tenantId, action.target),
      })
      // The audit table's action vocabulary is migration-frozen (9 actions). Decision-candidate
      // generation is a generation run with a fixed operation subtype, not a new action. Audit the
      // intent BEFORE the multitable write so an audit-store refusal cannot leave a committed
      // ledger row behind a failed HTTP response.
      //
      // WHICH PROJECT — `project_id`, the nullable column migration 066 has carried since day one
      // (`066:22`), filled here with the projectNo the CALLER put in its own request body and this
      // route already resolved at the top of the handler for the malformed-request 400. Same calibre
      // as the `prep_line_export` append's `projectId: projectNo`, and as the `input.projectId` the
      // whole MVP mapping / unit / exception family already writes: a handle, not a value, and one
      // the caller supplied — writing it back tells nobody anything they did not just say.
      //
      // NOT in tension with the board's deliberate NULL. That rule is scoped, by its own migration
      // (086 — the number the `stockPreparationOperatorProjectBoard` comment below now also carries;
      // both said 083, the number that file was written under before the 084/085 renumber, and there
      // is no 083 in the tree), to the READ whose hit/miss would otherwise make the trail an existence
      // oracle for a project number the caller was guessing at.
      // Reconcile is a WRITE whose projectNo came from the request, so there is no oracle to build.
      // The audit store shape-gates neither this column nor `actor` on purpose
      // (stock-preparation-audit-store.cjs:20-22 — "their discipline lives at the ROUTES"), which is
      // exactly why the discipline is spelled out here.
      //
      // NO LINE NUMBERS INTO THIS FILE, deliberately: the ones an earlier draft carried (`:8509`,
      // `:9020`) were already wrong when they were written and were wrong again the moment this
      // comment block shifted the file. Handler names do not rot.
      //
      // WHAT IT BUYS: the audit list route (`stockPreparationAuditList`) already filters by
      // `project_id`, so with this row filled "who touched this project's QUEUE, and when" becomes
      // answerable — the gap was never the whole trail, it was these two writes: reconcile here and
      // the confirm below. Still NULL by design elsewhere: the board reads, `project_directory_read`,
      // and `source_binding_set`.
      await audit.append({
        tenantId,
        projectId: reconcileProjectNo,
        action: 'generation_run',
        subjectId: action.actionId,
        mode: 'confirmation_reconcile_requested',
        actor: user.id || user.email,
        detail: { operation: 'confirmation_decisions_reconcile' },
      })
      const result = await reconcileConfirmationDecisions({
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        permission: 'admin',
        projectNo: prepared.parameters.projectNo,
        plan: prepared.plan,
        sourceRevision: prepared.revision,
        reconcileLease,
      })
      return sendOk(res, result, result.counts.created > 0 ? 201 : 200)
    },

    // Re-run the approved readonly table action and commit its expansion directly
    // into the MetaSheet-internal MVP snapshot tables. Raw rows stay in-process;
    // this route never calls the table-action Apply writer or any external writer.
    async tableActionMvpPersist(req, res) {
      requireAccess(req, 'admin')
      if (!stockPreparationTableActionMvpPersistEnabled()) {
        throw new HttpRouteError(
          403,
          MVP_PERSIST_DISABLED_CODE,
          'table-action MVP persistence is disabled',
        )
      }
      assertStockPreparationTableActionMvpPersistNoSteering(req)
      const tenantId = resolveAuthUserTenantId(req)
      const body = normalizeTableActionBody(requestBody(req), VALID_TABLE_ACTION_MVP_PERSIST_BODY_KEYS)
      const parameters = normalizeActionParameters(body.parameters)
      const expectedSourceScopeDigest = readMvpPersistSourceScopeDigest(body)
      const writtenSourceContentDigest = readMvpPersistSourceContentDigest(body)
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      // S1: the validated project number rides into the lookup (the overlay keys on it).
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
        tenantId,
        actionId,
        projectNo: parameters.projectNo,
        targetPurpose: 'write',
      }))
      // S1 (ADR §3 「租户墙」): a resolved project sheet must be the caller's own — no-op otherwise.
      await assertResolvedProjectTargetTenancy(action, tenantId)
      // #6475: the source resolved above must be the one this sync's apply wrote from — before the B2a
      // claim, the source-system load (requireActive) and any source read. See the helper.
      await assertMvpPersistReadsTheWrittenSource(action, tenantId, expectedSourceScopeDigest)
      const mvpPersistB2aRunId = b2aRunId('table-action-mvp-persist')
      // B2a entry point (1), MVP-persist half — its OWN purpose, because committing a customer's BOM
      // into the internal snapshot tables is a different consumer from an interactive refresh.
      const {
        authorization: mvpPersistB2aAuthorization,
        sourceObjects: mvpPersistB2aSourceObjects,
      } = await assertB2aStockPreparationReadAuthorized(action, body.parameters, {
        req,
        tenantScope: tenantId,
        purpose: B2A_PURPOSE_STOCK_PREPARATION_MVP_PERSIST,
        runId: mvpPersistB2aRunId,
      })
      // W-5: same stanza, forwarded — see the dry-run route above for why.
      const sourceAdapter = await loadTableActionSourceAdapter(req, action, {
        tenantId,
        requireActive: true,
        b2aAuthorization: mvpPersistB2aAuthorization,
      })
      const prepared = await prepareStockPreparationMvpSnapshot({
        action,
        parameters,
        sourceAdapter,
        recordsApi: getMultitableRecordsApi(),
        targetFieldExistence: targetFieldExistenceForTenant(tenantId),
        // PR-3a (TD-22): the governance handle ONLY — a governed project gets the dry-run's strict band and
        // mapping through it; a not-governed archive is planned exactly as before.
        refreshGovernance: refreshGovernanceFor(tenantId),
        // 批次标识 BI-1b: the reader strip only (the archive revision hashes rows).
        pullBatch: pullBatchContextFor(tenantId, action.target),
        // B2a. `tenantId` here is the authenticated-user tenant this route already resolved and
        // already scoped the adapter load with — never a query/body carrier.
        b2aTrialRegistry,
        b2aClaimStore: context.storage,
        b2aOperationClaim,
        b2aRunId: mvpPersistB2aRunId,
        // R-02 (contract half): same list as the guard above — see the dry-run route.
        b2aSourceObjects: mvpPersistB2aSourceObjects,
        tenantId,
        now: Date.now(),
        // #6475 round 2: refusal-only — see prepareStockPreparationMvpSnapshot.
        writtenSourceContentDigest,
      })
      const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const stableScope = `${tenantId}\n${action.actionId}\n${prepared.parameters.projectNo}`
      const projectId = `stockprep_${crypto.createHash('sha256').update(stableScope).digest('hex').slice(0, 32)}`
      // #6475 round 2: the ARCHIVE revision — the dry-run revision with the columns people own taken
      // out of the sheet it hashes (see prepareStockPreparationMvpSnapshot). Since #6925 it also drops
      // the machine write-back column(s) (MACHINE_WRITEBACK_FIELD_IDS, today `issueConfirmDate`;
      // withoutPeopleOwnedColumns in stock-preparation-table-actions.cjs), so a YiDa issue-confirm date
      // never mints a new batch. Unchanged for a sheet nobody has typed into and nothing has written
      // back to, so no batch kept from such a sheet is re-keyed.
      const batchScope = `${stableScope}\n${prepared.archiveRevision}`
      const batchDigest = crypto.createHash('sha256').update(batchScope).digest('hex').slice(0, 32)
      // 备料 BATCH IDENTITY. The owner's rule is that the material CREATION HOUR separates a
      // project's batches; shipped code separated them by this content-revision digest plus the
      // persist-time monotonic `snapshotVersion`. The rule is now implemented, and DECLARED per
      // deployment on the read plan (batchIdentity.mode) rather than switched on for everyone —
      // the batch id is the persist idempotency key, so changing which pulls count as one batch is
      // a behaviour change a running install must opt into. Absent => `snapshot_<digest>`, exactly
      // as before. A deployment that asks for the hour rule but whose source carries no usable
      // creation time falls back to the same id and SAYS SO in the evidence below.
      //
      // `syncRunId` stays revision-derived on purpose: under the hour rule a second pull in the same
      // hour with CHANGED content then lands on the same batch id with a different run, which the
      // persist replay check refuses with a coded idempotency conflict — fail closed, never a silent
      // overwrite of a batch the operator believes is that hour's. #6475 round 2: a different run id
      // over UNCHANGED content is not that case; `replayKeptBatchUnderItsOwnRun` tells them apart.
      //
      // An UNKNOWN declared mode is a deploy-time typo. It refuses with a coded 422 rather than
      // quietly meaning "legacy", because a deployment that believes it turned the rule on and did
      // not would batch by the wrong rule with nothing on the response to show for it.
      let batchIdentityMode
      try {
        batchIdentityMode = readStockPreparationBatchIdentityMode(action.source.readPlan)
      } catch (error) {
        if (error instanceof StockPreparationBatchIdentityError) {
          throw new HttpRouteError(
            422,
            'STOCK_PREPARATION_BATCH_IDENTITY_MODE_INVALID',
            'source.readPlan.batchIdentity.mode is not a known batch-identity mode',
            { field: error.details && error.details.field },
          )
        }
        throw error
      }
      const batchIdentity = mintStockPreparationBatchIdentity({
        mode: batchIdentityMode,
        projectNo: prepared.parameters.projectNo,
        rows: prepared.expansionResult,
        legacyBatchId: `snapshot_${batchDigest}`,
      })
      const persistInput = {
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId,
        lockTenantId: tenantId,
        projectId,
        syncRunId: `sync_${batchDigest}`,
        snapshotBatchId: batchIdentity.batchId,
        allocateSnapshotVersion: true,
        sourceSystem: action.source.kind,
        sourceProjectNo: prepared.parameters.projectNo,
        expansionResult: prepared.expansionResult,
        readPlan: action.source.readPlan,
      }
      let result
      let replayedUnderKeptRun = false
      try {
        result = await persistStockPreparationSyncRun(persistInput)
      } catch (error) {
        // #6475 round 2: the kept batch's own run id, for unchanged content only — see the helper.
        if (!isKeptBatchRunConflict(error)) throw error
        result = await replayKeptBatchUnderItsOwnRun(persistInput, error)
        replayedUnderKeptRun = true
      }
      const status = result.persisted ? 201 : 200
      const response = sendOk(res, {
        status: result.persisted ? 'created' : 'skipped_existing',
        persisted: result.persisted === true,
        created: result.created,
        source: prepared.evidence,
        // Values-free: counts, the effective mode and a coded reason. A deployment that asked for
        // the hour rule and silently got the legacy id would be exactly the failure this reports.
        batchIdentity: batchIdentity.evidence,
        // Values-free boolean, present only on the round-2 path: this sync's content was proven to
        // be the project's newest kept batch under the run id it was kept with; nothing was written.
        ...(replayedUnderKeptRun && result.persisted === false ? { replayedUnderKeptRun: true } : {}),
        evidence: result.evidence,
      }, status)
      logMvpPersistOutcome(routeLogger, status)
      return response
    },

    // 拉取人员拉数据: same split as the dry run above — the legacy `integration:write` tier is
    // unchanged, and a stock-prep PULLER is additionally admitted for the pull-bom action ONLY.
    // The dry-run TOKEN is still the thing that authorizes what gets written, so a puller cannot
    // apply anything they did not just plan.
    async tableActionApply(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      const user = await requireTableActionAccess(req, actionId, 'write', tenantPrincipalDirectory)
      const body = normalizeTableActionBody(requestBody(req), VALID_TABLE_ACTION_APPLY_BODY_KEYS)
      // S1: same project-number ride-along as the dry run (the registry overlay keys on it).
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, {
        actionId,
        projectNo: firstString(isPlainObject(body.parameters) ? body.parameters.projectNo : undefined),
        targetPurpose: 'write',
      })))
      const applyTenantId = resolveTenantId(req, {})
      // S1 (ADR §3 「租户墙」): a resolved project sheet must be the caller's own — no-op otherwise.
      await assertResolvedProjectTargetTenancy(action, applyTenantId)
      // A pre-cleanup token is removed by the deletion transaction. A duplicate delivery must
      // stop before it acquires a new generation's write lease or publishes a refusal on its board.
      // A live token still has to be atomically claimed and validated under the ordinary lease.
      const replayProject = action.projectTarget?.projectNo || firstString(body.parameters?.projectNo)
      const replayToken = firstString(body.confirm?.dryRunToken)
      const cleanup = services.stockPreparationProjectDelete
      if (replayToken && replayProject && typeof cleanup?.wasDeleted === 'function'
        && !(await hasIssuedDryRunToken(context.storage, replayToken))
        && await cleanup.wasDeleted({ tenantId: applyTenantId, projectNo: replayProject })) {
        throw new HttpRouteError(409, 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID', 'dry-run token unavailable')
      }
      // Batch-refresh phase 0 step 1 — THE SHEET WRITE LEASE (S2/S3). One writer per target sheet (R-52)
      // across processes, held around everything below: the B2a claim, the credential load,
      // the token claim, the re-plan and every write. Acquired BEFORE all of them, so a busy refusal
      // (409 STOCK_PREP_PROJECT_WRITE_LOCKED) costs no B2a claim, no adapter load and no token; a lock
      // store that cannot be read or written refuses 503 (fail closed), and no lock service at all 501.
      const applyB2aRunId = b2aRunId('table-action-apply')
      // S3 (ADR §5: apply 结束): the registry row the overlay resolved gets `last_pull_*` stamped —
      // `applied` with the run's distinct missing-component count, or `refused` with the typed code.
      // The stamp runs AFTER the lease is released (S12), so a slow stamp never holds the sheet.
      let applyResult
      let applyFailure = null
      let leaseEntered = false
      try {
        const projectWriteLock = requireStockPreparationProjectWriteLock()
        const applyWriteScope = stockPreparationProjectWriteScope(action, body.parameters)
        await projectWriteLock.withProjectWriteLease(applyWriteScope, { purpose: 'small_apply', runId: applyB2aRunId, tenantId: applyTenantId }, async (projectWriteGuard) => {
          leaseEntered = true
          // B2a entry point (1), apply half — ahead of the credential reload AND of the token consume,
          // so a refusal never burns a single-use dry-run token.
          const {
            authorization: applyB2aAuthorization,
            sourceObjects: applyB2aSourceObjects,
          } = await assertB2aStockPreparationReadAuthorized(action, body.parameters, {
            req,
            tenantScope: applyTenantId,
            purpose: B2A_PURPOSE_STOCK_PREPARATION_TABLE_ACTION,
            runId: applyB2aRunId,
          })
          // W-5: same stanza, forwarded — see the dry-run route above for why.
          const sourceAdapter = await loadTableActionSourceAdapter(req, action, { b2aAuthorization: applyB2aAuthorization })
          const confirm = isPlainObject(body.confirm) ? body.confirm : {}
          try {
            applyResult = await applyStockPreparationAction({
              action,
              parameters: body.parameters,
              dryRunToken: confirm.dryRunToken,
              acceptManualConfirmHold: confirm.acceptManualConfirmHold === true,
              acceptDuplicateResolution: confirm.acceptDuplicateResolution === true,
              permission: applyPermissionForUser(user),
              sourceAdapter,
              // Same projection the dry-run route resolved, resolved the same way: apply recomputes the
              // plan and compares revisions, so the two routes must read the bands from one seam.
              installedFieldProperties: await resolveInstalledFieldProperties(req, action),
              // Same probe input the dry-run route threaded, from the same tenant derivation.
              targetFieldExistence: targetFieldExistenceForTenant(applyTenantId),
              // PR-3a: the governance handle (consulted under the lease), and the two server-held inputs the
              // execution ledger records: the principal and the run id this lease was acquired with.
              refreshGovernance: refreshGovernanceFor(applyTenantId),
              startedBy: requestPrincipal(req),
              projectWriteRunId: applyB2aRunId,
              logger: routeLogger,
              // Same mapping the dry-run route used, for the same reason: apply RE-EXPANDS the source and
              // compares its revision against the token. A mapping on one route and not the other would
              // make every apply fail TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH.
              extFieldMapping: stockPreparationExtFieldMapping,
              // Same ledger readback the dry-run route consulted, for the same token-parity reason. A
              // decision confirmed/superseded between dry-run and apply changes the recomputed revision
              // and fails the token check — fail-closed. Production Apply remains off this line entirely
              // (sandbox/production gates above are untouched).
              confirmationDecisionResolver: confirmationDecisionResolverForRequest(req),
              recordsApi: getMultitableRecordsApi(),
              tokenStore: context.storage,
              policyStore: context.storage,
              // 人工补充行 B1 (ADR §5.3): same store as the dry-run route — the apply's in-lease reminder, best effort.
              manualRowsStore: context.storage,
              // FOS-4b-3 P0 sandbox gate: explicit config OR env (STOCK_PREP_SANDBOX_MODE + allowlist).
              // Absent (e.g. prod default) → undefined → apply fail-closed.
              sandboxPolicy: resolveStockPrepApplySandboxPolicy(context.config),
              // FOS-4b-3-prod P2: production policy is SERVER-CONFIG-ONLY (dormant by default). Absent → undefined
              // → sandbox gate (canonical rejected). Request body never supplies it.
              productionPolicy: resolveStockPrepApplyProductionPolicy(context.config),
              // S1 (Q6): the project-sheet branch of the sandbox gate, built from the overlay marker and
              // nothing in the request; undefined when no overlay was applied.
              projectSheetGate: projectSheetGateFor(action),
              // B2a, on the same registry and the same tenant resolution the dry-run route used. Apply
              // RE-EXPANDS the source, so it is a source read in its own right and is gated in its own
              // right — it does not inherit the dry-run's authorization through the token.
              b2aTrialRegistry,
              b2aClaimStore: context.storage,
              b2aOperationClaim,
              b2aRunId: applyB2aRunId,
              // R-02 (contract half): same list as the guard above — see the dry-run route.
              b2aSourceObjects: applyB2aSourceObjects,
              tenantId: applyTenantId,
              now: Date.now(),
              // I1: the guard of the lease held around this call — one holder CAS before every write.
              projectWriteGuard,
              // 批次标识 BI-1b: band + switch + ledger + THIS lease's holder assert (built inside the lease callback).
              pullBatch: pullBatchContextFor(applyTenantId, action.target, { guard: projectWriteGuard }),
            })
          } catch (error) {
            applyFailure = error
          }
        })
      } catch (error) {
        // Refused before the lease was held (review round 1, item 8); B2a / adapter refusals inside the
        // lease keep their pre-existing (unstamped) behaviour.
        if (!leaseEntered) await stampWriteLockRefusal(action, applyTenantId, error)
        throw error
      }
      if (applyFailure) {
        // A run the fence STOPPED after some rows landed is a failed pull, not a refusal: rows are on
        // the sheet. Everything else that threw wrote nothing and keeps its `refused` stamp.
        const partial = Boolean(applyFailure.details && applyFailure.details.partial === true)
        await stampProjectPullOutcome(action, applyTenantId, { outcome: partial ? 'failed' : 'refused', code: applyFailure && applyFailure.code })
        // S3 fix round 1 (R5): the project's overview row follows its outcome; best-effort, never the answer.
        if (isPlainObject(action.projectTarget)) await updateProjectOverviewRowBestEffort(applyTenantId, action.projectTarget.projectNo, partial ? { recount: true } : undefined)
        throw applyFailure
      }
      // G1 field defect (R67): `applied` only when no row failed; otherwise `failed` + the dominant row code.
      // Either way the overview row is RECOUNTED, so its 「物料行数」 is what actually landed on the sheet.
      const applyOutcome = projectPullOutcomeForApply(applyResult)
      await stampProjectPullOutcome(action, applyTenantId, { outcome: applyOutcome.outcome, code: applyOutcome.code, missingComponentsCount: distinctMissingComponentCount(applyResult) })
      if (isPlainObject(action.projectTarget)) await updateProjectOverviewRowBestEffort(applyTenantId, action.projectTarget.projectNo, { recount: true })
      // #6475: WHICH source this write read — the tenant and source `action` was resolved under here,
      // with this request's workspace hint — as the values-free token mvp-persist checks itself
      // against. The panel hands it straight back to step ④; it selects nothing there.
      // #6475 round 2: and WHAT it read, as the content digest (the raw revision is not answered).
      const { sourceContentRevision: appliedSourceContentRevision, ...applyAnswer } = applyResult
      const response = sendOk(res, {
        ...applyAnswer,
        sourceScopeDigest: stockPreparationSourceScopeDigest({
          tenantId: applyTenantId,
          actionId: action.actionId,
          externalSystemId: action.source.externalSystemId,
        }),
        sourceContentDigest: stockPreparationSourceContentDigest(appliedSourceContentRevision),
      })
      if (applyResult.status === 'succeeded') logPullCounts(routeLogger, 'apply', applyResult)
      return response
    },

    async tableActionLargeBomExpansionJobStart(req, res) {
      // 一线自己拉数据 — the bounded background channel. The action id is read from the route params
      // FIRST because the gate is scoped to it, exactly as on the small dry-run route; it is a pure
      // param read, so the 401/403 still precedes every other validation and every IO.
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
      const body = normalizeTableActionBody(requestBody(req), VALID_TABLE_ACTION_LARGE_BOM_START_BODY_KEYS)
      const routeScope = largeBomJobScope(req, { actionId })
      // S1: the project number rides into the lookup; the resolved target then enters the job's
      // `actionSnapshot`, which plan / apply-start / apply-run reuse byte for byte (ADR §3).
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, {
        actionId,
        projectNo: firstString(isPlainObject(body.parameters) ? body.parameters.projectNo : undefined),
        targetPurpose: 'write',
      })))
      // S1 (ADR §3 「租户墙」): a resolved project sheet must be the caller's own — no-op otherwise.
      await assertResolvedProjectTargetTenancy(action, routeScope.tenantId)
      const parameters = normalizeActionParameters(body.parameters)
      // PR B (plan §9.4 L01): a pilot project never starts a large-BOM expansion — refused by project number
      // and by the resolved sheet, before the generation is observed and before any job exists.
      await assertLargeLaneAllowedForPilot({ tenantId: routeScope.tenantId, projectNo: parameters.projectNo, sheetId: action.target.sheetId }, 'large_expansion_start')
      // Batch-refresh step 4 PR-3b (design §7.1 row 7, D-7): a project GOVERNED by refresh rows (a relationship, a
      // hold, an execution, a state row), pilot or not, never starts one either — 409 LARGE_LANE_REFUSED; unreadable
      // 503, retargeted / tenant mismatch 409, unwired 501 — before the generation is observed and before any job exists.
      await consultLargeLane({ tenantId: routeScope.tenantId, projectNo: parameters.projectNo, sheetId: action.target.sheetId }, 'large_expansion_start')
      // P1-b (Codex review): the expansion records the target sheet's write generation it starts under
      // (refused 409 WRITE_LOCKED while a live writer holds the sheet — then no job exists). Plan and
      // approval require it unchanged. The observation never bumps or binds; the ONE lock write a read-tier
      // caller can cause here is the clear of an ABANDONED lease (expiry + grace passed; review round 5),
      // which only takes a dead holder's ability to resume — the same clear any preview or approval performs.
      // No lock service wired -> an unobserved job, exactly as the approval below creates an unbound one.
      const expansionWriteScope = stockPreparationProjectWriteLock ? sheetWriteScopeKey(action.target.sheetId) : null
      const job = await createLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        action,
        parameters,
        writeGenerationObserver: expansionWriteScope
          ? async () => writeObservationFromGeneration(await requireStockPreparationProjectWriteLock().observeGeneration(expansionWriteScope))
          : undefined,
        // The creator, recorded on both fields. The identity the READ runs under is NOT decided here
        // — it is resolved at run time from the action's bound source (see the run route), so this
        // route loads no external system and the durable-store check stays the first thing that can
        // fail. `actor` is what the run route compares the caller against.
        principal: requestPrincipal(req),
        actor: requestPrincipal(req),
      })
      return sendOk(res, largeBomJobResponse(publicBackgroundExpansionJob(job)), 202)
    },

    async tableActionLargeBomExpansionJobGet(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
      // S1: a READINESS probe only — the job's stored actionSnapshot is the target this route works
      // on, so the overlay is deliberately NOT applied here (ADR §3: plan / apply use the snapshot).
      assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, { actionId, targetPurpose: 'readiness' })))
      const routeScope = largeBomJobScope(req, { actionId })
      const job = await loadLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId: firstString(requestParams(req).jobId),
      })
      return sendOk(res, largeBomJobResponse(publicBackgroundExpansionJob(job)))
    },

    async tableActionLargeBomExpansionJobRun(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
      normalizeTableActionBody(requestBody(req), VALID_EMPTY_REQUEST_KEYS)
      const jobId = firstString(requestParams(req).jobId)
      const routeScope = largeBomJobScope(req, { actionId })
      const queuedJob = await loadLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
      })
      // A STORED JOB IS RUN BY ITS OWN CREATOR. Every other scope this route uses comes from the
      // stored artifact — including the identity its source read is performed under — so without
      // this a caller could drive somebody else's job, under somebody else's data-source ownership,
      // by naming its id. Harmless while only `integration:*` could reach the route; a real hole the
      // moment the operator split admitted a new tier to it.
      //
      // DECIDED HERE, before the B2a registration and before the adapter load, so a refusal costs
      // neither an operation claim nor a credential lookup.
      assertLargeBomJobActor(queuedJob, requestPrincipal(req))
      const action = assertStockPreparationTargetReady(queuedJob.actionSnapshot)
      // PR B (L01 / L02): BEFORE the B2a registration and the adapter load — a pilot project's queued
      // expansion never reads its source (by project number and by the snapshot's sheet).
      await assertLargeLaneAllowedForPilot({ tenantId: routeScope.tenantId, projectNo: queuedJob.parameters && queuedJob.parameters.projectNo, sheetId: action.target.sheetId }, 'large_expansion_run')
      // Batch-refresh step 4 PR-3b (§7.1 row 8): and a GOVERNED project's queued expansion — queued before its project
      // became governed included — never reads its source either: refused before the B2a claim and the adapter load.
      await consultLargeLane({ tenantId: routeScope.tenantId, projectNo: queuedJob.parameters && queuedJob.parameters.projectNo, sheetId: action.target.sheetId }, 'large_expansion_run')
      // B2a — the FOURTH and last call site of `loadTableActionSourceAdapter`, and the only one
      // gated at the route rather than inside a table-action wrapper. It has to be: this path does
      // not go through `dryRunStockPreparationAction`, it drives `runLargeBomBackgroundExpansionJob`
      // off a STORED job. Both halves of the scope come from that stored artifact — the action
      // snapshot's source binding and the `projectNo` that `normalizeActionParameters` validated
      // when the job was created — so the gate reads exactly what the expansion is about to read.
      //
      // Gated BEFORE the adapter is loaded, so a refusal on this path costs not even an
      // external-system registry lookup. Its own purpose: a large-BOM background expansion is a
      // different consumer from an interactive refresh, and a `forbidReuse` registration says so.
      const largeBomB2aAuthorization = await assertB2aReadAuthorization({
        registry: b2aTrialRegistry,
        store: context.storage,
        operationClaim: b2aOperationClaim,
        tenantScope: routeScope.tenantId,
        sourceSystemType: action.source.kind,
        sourceBindingRef: action.source.externalSystemId,
        dataScopeRef: queuedJob.parameters && queuedJob.parameters.projectNo,
        // R-02 (finding 3), same widening as the other four stock-prep entries — but computed under
        // an explicit ARMED test, because unlike them this call site has no dormant short-circuit
        // above it: `assertB2aReadAuthorization` returns null for a null registry only AFTER its
        // arguments are evaluated, and a dormant deployment must not spend even the one extra
        // credential-free platform read the resolver makes.
        sourceObjects: b2aTrialRegistry
          ? await b2aTableActionSourceObjects(req, action, { tenantId: routeScope.tenantId })
          : readPlanSourceObjects(action.source.readPlan),
        purpose: B2A_PURPOSE_STOCK_PREPARATION_LARGE_BOM,
        // The JOB ID is the Run identity here, deliberately: re-running the SAME stored job
        // continues on the claim it already holds (bounded paging inside one operation), while a
        // NEW job is a new Run and needs its own registration.
        runId: `large-bom:${jobId}`,
        now: Date.now(),
      })
      // W-5: same stanza, forwarded — see the dry-run route above for why.
      // The STORED job's principal, so a background run never switches data-source scope to whoever
      // triggered it — and, for the frozen stock-prep pull id, the server-held binding owner
      // overrides even that (see resolveTableActionReadPrincipal). `assertLargeBomJobActor` above
      // has already refused any caller who is not this job's creator.
      const sourceAdapter = await loadTableActionSourceAdapter(req, action, {
        principal: queuedJob.principal,
        b2aAuthorization: largeBomB2aAuthorization,
      })
      const job = await runLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
        sourceAdapter,
        // #5507 follow-up: a job that lands in `failed` is otherwise silent until an operator opens
        // it — this is the one values-free warn that shows up in pm2 logs at the moment it happens.
        // See `logLargeBomJobFailure` for the payload's allowed key set.
        logger: routeLogger,
        expansionOptions: {
          ...largeBomExpansionOptionsForAction(action),
          // E3-02's 断游标 half on the background path. ARMED ONLY: a page that reports `done: false`
          // and offers no cursor stops being a silent truncation and becomes a failed expansion —
          // which on THIS path already means `authoritative: false`, and therefore no plan, because
          // `tableActionLargeBomExpansionJobPlan` refuses a non-authoritative artifact before it
          // builds one. The other half of E3-02 (maxRows/maxPages/read_time_limit) needs no guard
          // here for the same reason: every bounded expansion sets `valid: false`.
          requireCompleteBatch: Boolean(largeBomB2aAuthorization),
        },
      })
      return sendOk(res, largeBomJobResponse(publicBackgroundExpansionJob(job)))
    },

    async tableActionLargeBomExpansionJobPlan(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
      const body = normalizeTableActionBody(requestBody(req), VALID_TABLE_ACTION_LARGE_BOM_PLAN_BODY_KEYS)
      const jobId = firstString(requestParams(req).jobId)
      const routeScope = largeBomJobScope(req, { actionId })
      const job = await loadLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
      })
      assertAuthoritativeLargeBomExpansion(job)
      const action = assertStockPreparationTargetReady(job.actionSnapshot)
      // R1: the plan reads existing rows FROM THE SNAPSHOT's sheet, so a snapshot that no longer names
      // the project's registered sheet is refused here, before that read. S4 (ADR §6, R-38): a WRITE
      // lookup — the plan is the large-BOM lane's preview of a write, exactly as the dry run is the
      // small lane's, and the §6 table puts 大 BOM with dry-run / apply: an archived project refuses
      // 409 STOCK_PREPARATION_PROJECT_ARCHIVED here, before the field probe and the existing-row read,
      // instead of planning a write that apply-start would then refuse. (Was 'read' in S1.)
      assertLargeBomJobTargetMatchesProjectTarget(
        action.target,
        await tableActions.getTableAction({
          ...routeScope,
          actionId,
          projectNo: job.parameters && job.parameters.projectNo,
          targetPurpose: 'write',
        }),
        'expansion',
      )
      // PR B (L01): a pilot project is refused here — after the staleness check, before the field probe and
      // the existing-row read — by project number and by the snapshot's sheet.
      await assertLargeLaneAllowedForPilot({ tenantId: routeScope.tenantId, projectNo: job.parameters && job.parameters.projectNo, sheetId: action.target.sheetId }, 'large_plan')
      // Batch-refresh step 4 PR-3b (§7.1 row 9, O-1): a GOVERNED project is refused here too, before the field probe and
      // the existing-row read (zero records IO); otherwise the not-governed verdict rides into the plan, which records it
      // beside its write observation (the approval requires it) and never hands the planner a `continuation`.
      const planGovernance = await consultLargeLane({ tenantId: routeScope.tenantId, projectNo: job.parameters && job.parameters.projectNo, sheetId: action.target.sheetId }, 'large_plan')
      // 目标表字段存在性探针, before the existing-row read below: a deleted column would otherwise
      // come back `undefined` and plan as lineage_mismatch (or not at all on the ADD branch).
      // 批次标识 BI-1b: the reader strip (always) and, while the pull-batch switch is on, the band ids as OPTIONAL probe ids.
      const planPullBatchLane = pullBatchContextFor(routeScope.tenantId, action.target)
      const planPullBatchProbe = pullBatchLanes.pullBatchProbeStanza(planPullBatchLane, await tableActionInternals.assertTargetFieldsExist(action, targetFieldExistenceForTenant(routeScope.tenantId), pullBatchLanes.pullBatchProbeOptions(planPullBatchLane)))
      const projectNo = job.parameters && job.parameters.projectNo
      const existingRows = await tableActionInternals.readExistingStockPreparationRows(
        getMultitableRecordsApi(),
        action.target,
        projectNo,
        { pullBatchBand: planPullBatchLane.band },
      )
      // #5860 one sheet = one project: the large-BOM lane never plans through `computeDryRun`, so the
      // table-level foreign-project guard is called here the same way the existence probe above is —
      // after the project-scoped read, before the plan. 409 TARGET_SHEET_FOREIGN_PROJECT, values-free.
      await tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows(getMultitableRecordsApi(), action.target, projectNo)
      // 批次标识 BI-1b (design §6.4): ON only — one preview evaluation over THIS request's Symbol-bearing rows; the job's
      // sibling pullBatchPlan is built by the planner after the revision. Fail-soft (a preview).
      const planPullBatch = await pullBatchLanes.prepareLargePlanPullBatch({ lane: planPullBatchLane, probe: planPullBatchProbe, sheetId: action.target.sheetId, projectNo, existingRows, keyField: action.target.keyField, actionId: action.actionId, canonicalRows: tableActionInternals.pullBatchCanonicalRows })
      const diagnostics = duplicateExpandedKeyDiagnosticsForRows(
        job.artifact && Array.isArray(job.artifact.rows) ? job.artifact.rows : [],
      )
      const conflictPolicyReview = buildConflictPolicyReview({
        diagnostics,
        runOnlyReview: normalizeRunOnlyConflictPolicyReview(body.conflictPolicyReview),
        tableScopeReview: await loadTableScopeConflictPolicies({
          action,
          policyStore: context.storage,
        }),
      })
      // P1-b: plan only while the sheet's write generation is still the one the expansion observed, for
      // exactly this snapshot's sheet (anything else is refused, never read).
      const planWriteScope = stockPreparationProjectWriteLock ? sheetWriteScopeKey(action.target.sheetId) : null
      const planned = await planLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
        existingRows,
        conflictPolicyReview,
        // PR-3b: the consulted not-governed verdict (values-free; not part of the plan revision).
        governanceVerdict: planGovernance,
        writeGenerationReader: planWriteScope
          ? async (observedScope) => {
            if (observedScope !== planWriteScope) {
              throw new StockPreparationProjectWriteLockError(409, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED, 'the expansion observed a different sheet than it plans for; expand again', { reason: 'scope_changed', partial: false })
            }
            return requireStockPreparationProjectWriteLock().readGeneration(planWriteScope)
          }
          : undefined,
        // The pack-aware ownership band, resolved against the STORED job's action snapshot
        // (`job.actionSnapshot.target.objectId` — the same sheet this plan will be applied to,
        // never the live binding, which may have been re-pointed since the expansion was sealed).
        // `undefined` => the frozen-template bands, i.e. byte-identical to the pre-wiring plan.
        //
        // WHAT IT COST BEFORE X6, AND WHY THAT COST IS GONE. Until #5686 (`caf8128ad`) this note
        // disclosed a real price in two halves: a pack's `ext_` plm_system column joins the
        // COMPARED band while this family still supplies no `extFieldMapping`, so the expansion
        // rows carry no such cell, and `changedFields` read an existing value against an ABSENT
        // incoming one as CHANGED. (a) On a deployment with a production policy the resulting
        // add+update count could push a one-row refresh past `maxCleanRows` and 403 it every round.
        // (b) On the DEFAULT deployment nothing refused it: every row already holding an `ext_`
        // value flipped from SKIP to a REAL patchRecord on every refresh, stamped
        // `lastPlmRefreshDecision: 'update'` and a `lastPlmConflictSummary` naming the `ext_`
        // column — a reason `pickFields` had left out of that very patch.
        //
        // X6 narrowed `changedFields` to cells the incoming row actually DEFINES
        // (`intakeProvidesField`, stock-preparation-conflict-planner.cjs), which is the same
        // predicate `pickFields` projects on. An absent incoming cell is no longer a change, so
        // BOTH (a) and (b) are eliminated at the root, for the small-BOM path as well as this one.
        // What remains on this path is the band itself: the human wall enforced BY NAME at write
        // time, and the planner-derived pack columns (F1c) reaching `pickFields` at all. Pinned by
        // `the default deployment only rewrites rows the intake really changed` and `the production
        // clean-row bound is not moved by the pack-aware band` in
        // __tests__/stock-preparation-large-bom-installed-fields-wiring.test.cjs.
        installedFieldProperties: await resolveInstalledFieldProperties(req, action),
        // 批次标识 BI-1b: present only while the switch is on and the sheet stamps (or pauses on gap rows).
        ...(planPullBatch && planPullBatch.pullBatchPlanFor ? { pullBatchPlanFor: planPullBatch.pullBatchPlanFor } : {}),
      })
      return sendOk(res, pullBatchLanes.withPullBatchStanza(largeBomJobResponse(publicBackgroundExpansionJob(planned)), planPullBatch && planPullBatch.preview))
    },

    async tableActionLargeBomApplyJobStart(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      // `applyPermissionForUser(user)` below still reads the SERVER-side capability from the real
      // principal, so an operator admitted here carries 'write', never 'admin' — the split adds an
      // admission, it does not promote anyone.
      const user = await requireTableActionAccess(req, actionId, 'write', tenantPrincipalDirectory)
      const body = normalizeTableActionBody(requestBody(req), VALID_TABLE_ACTION_LARGE_BOM_APPLY_START_BODY_KEYS)
      const jobId = firstString(requestParams(req).jobId)
      const routeScope = largeBomJobScope(req, { actionId })
      // S1: a READINESS probe only — the job's stored actionSnapshot is the target this route works
      // on, so the overlay is deliberately NOT applied here (ADR §3: plan / apply use the snapshot).
      assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, { actionId, targetPurpose: 'readiness' })))
      const confirm = isPlainObject(body.confirm) ? body.confirm : {}
      // THE BAND IS RESOLVED ONCE PER APPLY JOB, HERE — at the moment a human approves it — and is
      // then FROZEN INTO the stored job (same family as planRevision / targetRevision). A checkpoint
      // apply advances across MANY HTTP requests, so a live ledger read inside `.../run` would let
      // an install (or a column deleted in the UI) mid-run give two chunks of ONE approved job two
      // different writable bands. Chunks read the snapshot and nothing else.
      //
      // Resolved against the STORED expansion job's action snapshot, which is the same objectId
      // `tableActionLargeBomExpansionJobPlan` planned with and the same target
      // `createLargeBomCheckpointApplyJob` copies into `job.target` — plan band and write band
      // cannot address different sheets. Reading the LIVE binding here instead would resolve a band
      // for a sheet this job is not going to write to if the binding moved after the expansion.
      const expansionJob = await loadLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
      })
      const snapshotAction = assertStockPreparationTargetReady(expansionJob.actionSnapshot)
      // R1: approval is where a checkpoint apply job is MINTED from the snapshot, so the snapshot must
      // name the project's registered sheet here — a WRITE lookup (archived → 409 ARCHIVED, absent →
      // 409 ABSENT) — before the probes below touch the snapshot's sheet and before any job exists.
      assertLargeBomJobTargetMatchesProjectTarget(
        snapshotAction.target,
        await tableActions.getTableAction({
          ...routeScope,
          actionId,
          projectNo: expansionJob.parameters && expansionJob.parameters.projectNo,
          targetPurpose: 'write',
        }),
        'expansion',
      )
      // PR B (L01): refused after the staleness check, before the probes, before any checkpoint job exists —
      // and before the binder's bump, so a pilot project answers the pilot code, never PLAN_SUPERSEDED.
      await assertLargeLaneAllowedForPilot({ tenantId: routeScope.tenantId, projectNo: expansionJob.parameters && expansionJob.parameters.projectNo, sheetId: snapshotAction.target.sheetId }, 'large_approve')
      // Batch-refresh step 4 PR-3b (§7.1 row 10): a project that became GOVERNED after its expansion was planned is
      // refused here, before the probes, before the binder's bump (the refusal supersedes no puller's preview) and
      // before any checkpoint job exists. The lib then refuses a governed-shape plan or an unconsulted expansion itself.
      await consultLargeLane({ tenantId: routeScope.tenantId, projectNo: expansionJob.parameters && expansionJob.parameters.projectNo, sheetId: snapshotAction.target.sheetId }, 'large_approve')
      // 目标表字段存在性探针 at approval: a column deleted after the plan is refused here, before a
      // checkpoint job that would write to it exists.
      // 批次标识 BI-1b: while the pull-batch switch is on, the band ids ride this probe as OPTIONAL ids (never refusing).
      const approvePullBatchLane = pullBatchContextFor(routeScope.tenantId, snapshotAction.target)
      const approvePullBatchProbe = pullBatchLanes.pullBatchProbeStanza(approvePullBatchLane, await tableActionInternals.assertTargetFieldsExist(snapshotAction, targetFieldExistenceForTenant(routeScope.tenantId), pullBatchLanes.pullBatchProbeOptions(approvePullBatchLane)))
      // #5860 at approval as well: a foreign project's active rows that landed between plan and
      // approval refuse here, before a checkpoint job that would write next to them exists.
      await tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows(
        getMultitableRecordsApi(),
        snapshotAction.target,
        expansionJob.parameters && expansionJob.parameters.projectNo,
      )
      // 批次标识 BI-1b (P-4): BEFORE the binder's bump and before any checkpoint job exists — installing 409; a resolved
      // sheet refuses an expansion planned without its pull-batch plan (409 JOB_REPLAN_REQUIRED). Off => nothing.
      await pullBatchLanes.assertLargeApprovePullBatch({ lane: approvePullBatchLane, probe: approvePullBatchProbe, sheetId: snapshotAction.target.sheetId, projectNo: expansionJob.parameters && expansionJob.parameters.projectNo, expansionJob })
      // Batch-refresh phase 0 step 1 — PLAN GENERATION: approving supersedes every earlier plan of this
      // write scope (the snapshot's target sheet, R-52). The bump expects the row exactly as the expansion
      // observed it (token AND epoch), so a live writer — whose acquire moved the epoch — is answered 409
      // PLAN_SUPERSEDED `expansion_stale` first, not WRITE_LOCKED. No lock service wired -> the job is
      // created UNBOUND, and no chunk runs it.
      const approvalWriteScope = stockPreparationProjectWriteLock
        ? sheetWriteScopeKey(snapshotAction.target.sheetId)
        : null
      const job = await createLargeBomCheckpointApplyJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
        principal: requestPrincipal(req),
        permission: applyPermissionForUser(user),
        acceptManualConfirmHold: confirm.acceptManualConfirmHold === true,
        installedFieldProperties: await resolveInstalledFieldProperties(req, snapshotAction),
        // P1-b: the bump is CONDITIONAL on what the expansion observed and the plan re-checked (token AND
        // fencing epoch, pinned in the CAS): stale -> 409 PLAN_SUPERSEDED `expansion_stale`, no job.
        writeGenerationBinder: approvalWriteScope
          ? async (expect) => {
            if (!expect || expect.writeScope !== approvalWriteScope) {
              throw new StockPreparationProjectWriteLockError(409, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED, 'the expansion observed a different sheet than it approves for; expand again', { reason: 'scope_changed', partial: false })
            }
            return writeBindingFromGeneration(await requireStockPreparationProjectWriteLock().bumpGeneration(approvalWriteScope, {
              reason: 'large_approval',
              tenantId: routeScope.tenantId,
              // token + epoch, and the expired lease's id + seq when the expansion recorded one (round 4)
              expect: {
                generationToken: expect.generationToken,
                fencingEpoch: expect.fencingEpoch,
                ...(expect.leaseId ? { leaseId: expect.leaseId, leaseSeq: expect.leaseSeq } : {}),
              },
            }))
          }
          : undefined,
      })
      return sendOk(res, largeBomJobResponse(publicCheckpointApplyJob(job)), 202)
    },

    async tableActionLargeBomApplyJobGet(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'read', tenantPrincipalDirectory)
      const jobId = firstString(requestParams(req).jobId)
      const routeScope = largeBomJobScope(req, { actionId })
      // S1: a READINESS probe only — the job's stored actionSnapshot is the target this route works
      // on, so the overlay is deliberately NOT applied here (ADR §3: plan / apply use the snapshot).
      assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, { actionId, targetPurpose: 'readiness' })))
      const job = await loadLargeBomCheckpointApplyJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        applyJobId: firstString(requestParams(req).applyJobId),
      })
      assertApplyJobMatchesExpansion(job, jobId)
      return sendOk(res, largeBomJobResponse(publicCheckpointApplyJob(job)))
    },

    async tableActionLargeBomApplyJobRun(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'write', tenantPrincipalDirectory)
      normalizeTableActionBody(requestBody(req), VALID_EMPTY_REQUEST_KEYS)
      const jobId = firstString(requestParams(req).jobId)
      const routeScope = largeBomJobScope(req, { actionId })
      // S1: a READINESS probe only — the job's stored actionSnapshot is the target this route works
      // on, so the overlay is deliberately NOT applied here (ADR §3: plan / apply use the snapshot).
      assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, { actionId, targetPurpose: 'readiness' })))
      const pendingJob = await loadLargeBomCheckpointApplyJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        applyJobId: firstString(requestParams(req).applyJobId),
      })
      assertApplyJobMatchesExpansion(pendingJob, jobId)
      // 目标表字段存在性探针 per chunk, against the STORED expansion job's snapshot (the target this
      // checkpoint job writes — `pendingJob.target` is copied from it). A chunk runs as its own HTTP
      // request, so a column deleted mid-run stops the next chunk instead of writing around it.
      const runExpansionJob = await loadLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId,
      })
      const runSnapshotAction = assertStockPreparationTargetReady(runExpansionJob.actionSnapshot)
      // S1 (ADR §3 大 BOM apply-run row): the registry row is RE-CHECKED per chunk — an archived
      // project refuses 409 here, before the gate and before the chunk write — and the gate's
      // project-sheet input is built from THAT re-read, never from the stored snapshot alone. With
      // the switch off the overlay answers nothing and `runProjectAction.projectTarget` is absent.
      const runProjectAction = await tableActions.getTableAction({
        ...routeScope,
        actionId,
        projectNo: runExpansionJob.parameters && runExpansionJob.parameters.projectNo,
        targetPurpose: 'write',
      })
      // R1: BOTH stored targets — the expansion snapshot the probes below read, and the apply job's
      // own `target` the chunk writer uses — must name the registered sheet, before any IO on them.
      assertLargeBomJobTargetMatchesProjectTarget(runSnapshotAction.target, runProjectAction, 'expansion')
      assertLargeBomJobTargetMatchesProjectTarget(pendingJob.target, runProjectAction, 'apply')
      // PR B (L02): a pilot project's approved job — approved before OR after the enablement — is refused
      // here, after the staleness checks and before the probes, the gate and the lease; and AGAIN inside the
      // lease by the lib (`largeLanePilotCheck` below), before the binding compare and before `running`.
      const chunkPilotInput = { tenantId: routeScope.tenantId, projectNo: runExpansionJob.parameters && runExpansionJob.parameters.projectNo, sheetId: pendingJob.target && pendingJob.target.sheetId }
      await assertLargeLaneAllowedForPilot(chunkPilotInput, 'large_apply_chunk')
      // 批次标识 BI-1b: while the pull-batch switch is on, the band ids ride this per-chunk probe (never refusing); the
      // ledger read happens in the chunk's gate, inside the lease.
      const chunkPullBatchLane = pullBatchContextFor(routeScope.tenantId, pendingJob.target)
      const chunkPullBatchProbe = pullBatchLanes.pullBatchProbeStanza(chunkPullBatchLane, await tableActionInternals.assertTargetFieldsExist(
        runSnapshotAction,
        targetFieldExistenceForTenant(routeScope.tenantId),
        pullBatchLanes.pullBatchProbeOptions(chunkPullBatchLane),
      ))
      // #5860 per chunk as well. RUN is also the resume path of a failed/paused job, so another
      // project's rows can land between START and a later chunk; a chunk that would write next to
      // them refuses here (409, values-free), before the apply gate and before the chunk write — the
      // job is left exactly as it was (its stored state is not advanced by a refused request).
      await tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows(
        getMultitableRecordsApi(),
        runSnapshotAction.target,
        runExpansionJob.parameters && runExpansionJob.parameters.projectNo,
      )
      // FOS-4b-3-prod P2: the large-BOM checkpoint apply funnels through here. Shared apply gate before any
      // write — no production policy → sandbox gate (canonical rejected, fail-closed); a configured
      // production policy may authorize the canonical (large route) per the controlled exception.
      const applyGate = assertStockPrepApplyAllowed(pendingJob.target, {
        sandboxPolicy: resolveStockPrepApplySandboxPolicy(context.config),
        productionPolicy: resolveStockPrepApplyProductionPolicy(context.config),
        now: Date.now(),
        route: 'large',
        actionId,
        projectSheetGate: projectSheetGateFor(runProjectAction),
      })
      // FOS-4b-3-prod P2: post-plan production bound. The plan's clean (add/update) row count is fixed across
      // chunked runs, so checking it on each chunk consistently rejects an over-bound run before any write.
      //
      // WHAT THE PACK-AWARE BAND DOES TO THIS NUMBER — disclosed here because this is where it is
      // consumed. The answer since #5686 (`caf8128ad`) is NOTHING. Before it, the plan route's
      // `installedFieldProperties` put a customer pack's `ext_` plm_system columns into the COMPARED
      // band while this family supplied (and still supplies) no `extFieldMapping`, so its expansion
      // rows carried no `ext_` key and an existing value against an absent incoming one read as
      // CHANGED: a row that used to be SKIPped became an UPDATE and was counted here, which on a
      // deployment with a configured production policy could push a refresh past `maxCleanRows` and
      // 403 it every round. X6 narrowed `changedFields` to cells the incoming row actually DEFINES
      // (`intakeProvidesField`), which is `pickFields`'s own predicate, so that flip no longer
      // happens and this count is the same with the band as without it.
      //
      // THE BOUND ITSELF IS UNCHANGED and still bites on a genuine delta: the refusal is fail-closed
      // and lands BEFORE any write, so an over-bound refresh costs a refresh and never a row. Both
      // halves are pinned by `the production clean-row bound is not moved by the pack-aware band` in
      // __tests__/stock-preparation-large-bom-installed-fields-wiring.test.cjs — one arm for band ==
      // no band, one arm for two genuinely changed rows against a one-row window still taking the
      // 403, so a green here can never mean the gate went dormant.
      const planDecisions = (pendingJob && pendingJob.plan && Array.isArray(pendingJob.plan.decisions)) ? pendingJob.plan.decisions : []
      const largeBomCleanRowCount = planDecisions.filter((d) => d && (d.decision === 'add' || d.decision === 'update')).length
      assertProductionCleanRowsWithinBound(applyGate, largeBomCleanRowCount)
      // C4 large-BOM apply: same pre-mapped contract as the small route — the apply writer maps payload
      // keys through the operator-configured target.fieldIdMap, so the scoped API must not remap (#4160).
      const scopedRecordsApi = await createTargetScopedRecordsApi(getMultitableRecordsApi(), pendingJob.target, { fieldIdTranslation: 'pre_mapped' })
      // Batch-refresh phase 0 step 1 — the SAME sheet write lease the small lane takes, held per chunk,
      // after every staleness check, the gate and the bound above (a refusal there costs no lock IO):
      // one writer per target sheet across lanes and processes; busy -> 409, lock store down -> 503,
      // no lock service -> 501. The chunk refuses a job whose approval binding is no longer current.
      const chunkWriteLock = requireStockPreparationProjectWriteLock()
      const chunkWriteScope = sheetWriteScopeKey(pendingJob.target && pendingJob.target.sheetId)
      const job = await chunkWriteLock.withProjectWriteLease(chunkWriteScope, { purpose: 'large_apply_chunk', runId: pendingJob.jobId, tenantId: routeScope.tenantId }, (projectWriteGuard) => runLargeBomCheckpointApplyJobChunk({
        storage: context.storage,
        ...routeScope,
        actionId,
        applyJobId: pendingJob.jobId,
        recordsApi: scopedRecordsApi,
        largeLanePilotCheck: ({ target }) => assertLargeLaneAllowedForPilot({ ...chunkPilotInput, sheetId: target && target.sheetId }, 'large_apply_chunk'),
        refreshGovernanceGate: ({ target }) => consultLargeLane({ ...chunkPilotInput, sheetId: target && target.sheetId }, 'large_apply_chunk'),
        // 批次标识 BI-1b (design §6.4): inside the lease, before `running` (see largeChunkPullBatchGate).
        pullBatchGate: ({ job: chunkJob }) => pullBatchLanes.largeChunkPullBatchGate({ lane: pullBatchLaneInLease(chunkPullBatchLane, projectWriteGuard), probe: chunkPullBatchProbe, job: chunkJob, projectNo: chunkPilotInput.projectNo, writeFence: projectWriteGuard, logger: routeLogger }),
        projectWriteGuard,
      }))
      return sendOk(res, pullBatchLanes.withPullBatchStanza(largeBomJobResponse(publicCheckpointApplyJob(job)), pullBatchLanes.largeChunkAnswerOf(chunkPullBatchLane, job)))
    },

    async tableActionLargeBomExpansionJobCancel(req, res) {
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      await requireTableActionAccess(req, actionId, 'write', tenantPrincipalDirectory)
      normalizeTableActionBody(requestBody(req), VALID_EMPTY_REQUEST_KEYS)
      // S1: a READINESS probe only — the job's stored actionSnapshot is the target this route works
      // on, so the overlay is deliberately NOT applied here (ADR §3: plan / apply use the snapshot).
      assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, { actionId, targetPurpose: 'readiness' })))
      const routeScope = largeBomJobScope(req, { actionId })
      const job = await cancelLargeBomBackgroundExpansionJob({
        storage: context.storage,
        ...routeScope,
        actionId,
        jobId: firstString(requestParams(req).jobId),
        principal: requestPrincipal(req),
      })
      return sendOk(res, largeBomJobResponse(publicBackgroundExpansionJob(job)))
    },

    // S1 (ADR §3, Q3): the three conflict-policy routes take `?projectNo=`. Policies are keyed by the
    // TARGET (conflict-policies.cjs), so with the switch on they are per project sheet; a request
    // without the number is refused 400 STOCK_PREPARATION_PROJECT_NO_REQUIRED by the overlay rather
    // than routed at the old mixed sheet. With the switch off the query key is ignored exactly as
    // every unknown query key on these routes always was.
    async tableActionConflictPoliciesList(req, res) {
      requireAccess(req, 'read')
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, {
        actionId,
        projectNo: firstString(requestQuery(req).projectNo),
        targetPurpose: 'read',
      })))
      await assertResolvedProjectTargetTenancy(action, resolveTenantId(req, {}))
      return sendOk(res, await loadTableScopeConflictPolicies({
        action,
        policyStore: context.storage,
      }))
    },

    async tableActionConflictPoliciesSave(req, res) {
      requireAccess(req, 'admin')
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, {
        actionId,
        projectNo: firstString(requestQuery(req).projectNo),
        targetPurpose: 'write',
      })))
      await assertResolvedProjectTargetTenancy(action, resolveTenantId(req, {}))
      return sendOk(res, await saveTableScopeConflictPolicies({
        action,
        policyStore: context.storage,
        request: requestBody(req),
        approver: requestPrincipal(req),
      }))
    },

    async tableActionConflictPoliciesDelete(req, res) {
      requireAccess(req, 'admin')
      const actionId = firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction(scopedInput(req, {
        actionId,
        projectNo: firstString(requestQuery(req).projectNo),
        targetPurpose: 'write',
      })))
      await assertResolvedProjectTargetTenancy(action, resolveTenantId(req, {}))
      return sendOk(res, await deleteTableScopeConflictPolicies({
        action,
        policyStore: context.storage,
        request: requestBody(req),
      }))
    },

    // DEPLOYMENT PREFLIGHT — the one call that replaces four readiness polls plus the tribal
    // knowledge none of them carried.
    //
    // Two real incidents on the first customer deployment are the reason it exists: an operator
    // inventing a sandbox objectId and being refused without being told the namespace, and two
    // people configuring the same instance in parallel onto DIFFERENT sandbox objectIds so the
    // installed pack declared one target while the table that existed carried another. The second
    // is why the declared-target check reads `targetObjectId` off the pack and quotes it in the fix.
    //
    // READ TIER, on purpose. The response is values-free evidence and fix INSTRUCTIONS; running any
    // of them still needs the admin gate the ensure/install routes already carry. Handing the
    // diagnosis to the operator who has to act on it is the whole deliverable.
    //
    // ZERO WRITES: every check delegates to an inspection function (findObjectSheet /
    // resolveFieldIds) or reads server config. Nothing here ensures, installs or provisions.
    async stockPreparationPreflight(req, res) {
      requireAccess(req, STOCK_PREP_READ)
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PREFLIGHT_QUERY_KEYS,
        'STOCK_PREPARATION_PREFLIGHT_REQUEST_INVALID',
      )
      const tenantId = resolveTenantId(req, input)
      return sendOk(res, await computeStockPreparationPreflight({
        context,
        projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        // The SAME server-held objects the pack/refresh routes were handed at registration, so what
        // the preflight reports and what those routes actually do cannot drift.
        packCatalog: customerPackCatalog,
        extFieldMapping: stockPreparationExtFieldMapping,
        config: context && context.config,
        b2aTrialRegistry,
        // The SAME registry the carry/apply/dry-run routes resolve their bound target through, so
        // the binding this reports on and the binding those routes actually write through are one
        // object, not two readings of a config file.
        tableActions,
        tenantId,
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        env: process.env,
        // S1: the registry, so the preflight can report the switch state and the registered row
        // count (archived included) — values-free, informational, never a blocker.
        projectTargetStore: stockPreparationProjectTargets,
      }))
    },

    // 源就绪预检 + 拓扑自测 — SOURCE PREFLIGHT.
    //
    // The deployment preflight above and this one are the two halves of "can we run": that one
    // inspects OUR managed tables, packs and env allowlists; this one MEASURES the customer's source.
    // It exists because the first live customer session lost a day to two failures nothing detected:
    // a read plan that ASSUMED the order-module bridge against a catalog whose real BOM lived
    // elsewhere (so the expansion returned zero rows and reported success), and a test catalog with
    // no business rows in it at all that nobody noticed for many steps.
    //
    // WHAT THIS HANDLER DOES, AND DELIBERATELY DOES NOT DO. It resolves two server-held things — the
    // configured read plan and a registered external system — hands the probe ONE capability
    // (`adapter.read`, the same seam the BOM expansion itself reads through), and returns what the
    // probe measured. It builds no SQL, opens no second connection path, persists nothing, and holds
    // nothing it could write with. The `externalSystemId` query key SELECTS a registered row inside
    // the caller's own tenant scope; it is never a connection, and the row's credentials are resolved
    // server-side by the same `getExternalSystemForAdapter` every other route uses.
    //
    // The read plan is taken from the CONFIGURED table action when there is one, because the whole
    // point of check 7 is to compare the source against what this deployment will actually run. An
    // unconfigured deployment falls back to the shipped default plan and still gets a useful answer —
    // reachability, data presence and detected shape do not depend on the comparison.
    //
    // TENANT: PROVEN, RESOLVED ONCE, BEFORE ANYTHING IS LOOKED AT.
    //
    // The lookup below used to be `getTableAction({ actionId })` — no tenant. With the persisted
    // binding store wired (index.cjs wires it wherever there is a SQL db) the registry refuses a
    // tenant-less lookup, the blanket `catch` that stood here turned that refusal into "not
    // configured", and because neither web entry point sends `externalSystemId` the route answered
    // 409 SOURCE_PREFLIGHT_NO_SOURCE to the binding owner and to everyone else, before it loaded
    // anything.
    //
    // Giving the lookup a tenant means choosing which one, and the one this route already used for
    // its load — `resolveTenantId`, through `scopedAdapterInput` — is not good enough for what this
    // route returns. The report is NOT values-free: `checks.projectData.livenessSamples` carries up
    // to two observed project numbers. `resolveTenantId` accepts `user.tenantId`, which the host
    // fills from the `x-tenant-id` REQUEST HEADER for a claimless token, and it lets a tenantless
    // platform admin name `?tenantId=`. Resolving the BOUND source under that tenant would have
    // turned "you must already know another tenant's source id" into "you need only name the
    // tenant".
    //
    // So the tenant is PROVEN, with the proof every value-bearing stock-prep read already uses:
    // `resolveProvenOwnTenant` (stock-preparation-operator-scope.cjs, the tenant half of
    // `resolveOperatorValueScope`, without its stock-prep tier). It prefers the verified token claim
    // and refuses a carried tenant that contradicts it; a principal with no tenant of its own is
    // refused; a tenant named in the request that is not the principal's is refused; and the HOST
    // must vouch, through its membership directory, that this principal belongs to that tenant.
    // A claimless token whose header names a tenant is therefore served only for a tenant the host
    // says the principal is a member of, and refused for any other — before any lookup, with a
    // refusal that does not depend on whether the named tenant has a source, has nothing, or does
    // not exist. With no directory wired the route refuses (501); it never falls back to the header.
    //
    // WHY THE PROOF AND NOT THE SCOPE. The scope's first check is a stock-prep tier, and this route
    // is deliberately NOT in that namespace (see the route table): the tier check would refuse the
    // `integration:read` holders the route exists for. `requireAccess(req, 'read')` stays the only
    // permission gate; the proof grants nothing and only decides WHICH tenant.
    //
    // THE STAGED CLAIM DOOR (MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED, default off) is checked
    // right after the proof. It is a no-op while the flag is off. With it on, the load below would
    // already refuse a claimless caller through `resolveTenantId`; checking it here moves that
    // refusal in front of the lookup instead of after it, so no refusal on this route costs a lookup.
    //
    // ONE VALUE. The lookup, the binding peek and the load all take `tenantId` from here. The scoped
    // helpers below still run their own resolver, but they are handed this value first, so they can
    // agree with it or refuse — never pick another.
    async stockPreparationSourcePreflight(req, res) {
      requireAccess(req, 'read')
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_SOURCE_PREFLIGHT_QUERY_KEYS,
        'STOCK_PREPARATION_SOURCE_PREFLIGHT_REQUEST_INVALID',
      )
      const { tenantId } = await resolveProvenOwnTenant({
        user: getUser(req),
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      assertVerifiedTenantClaim(req, tenantId)
      const workspaceId = resolveWorkspaceId(req, input)

      // Server config plus this tenant's persisted binding, never a request input. An unconfigured
      // deployment throws TABLE_ACTION_NOT_CONFIGURED — that is the "not plugged in yet" state, and
      // it must degrade to the default plan rather than 5xx the whole check.
      //
      // ONLY that state degrades. Anything else — the binding store could not answer, a stored
      // binding did not normalize — used to be swallowed here too, which is how the tenant-less
      // lookup went unnoticed, and which would measure a source against the DEFAULT plan while the
      // pull runs the configured one. It is refused instead, with one fixed sentence: the store's
      // own text can name a host or a login, so it goes nowhere, and the log gets one closed word.
      let action = null
      try {
        // S1: SOURCE-only lookup — the overlay never applies (ADR §3 call-site guard).
        action = await tableActions.getTableAction({ tenantId, workspaceId, actionId: PLM_STOCK_PREPARATION_ACTION_ID, targetPurpose: 'source' })
      } catch (error) {
        const notConfigured = error instanceof StockPreparationTableActionError
          && error.code === 'TABLE_ACTION_NOT_CONFIGURED'
        if (!notConfigured) {
          if (routeLogger && typeof routeLogger.warn === 'function') {
            try {
              routeLogger.warn(
                '[plugin-integration-core] stock-prep source preflight could not resolve its source binding',
                {
                  reason: error instanceof StockPreparationTableActionError
                    ? error.code
                    : loggableRouteFailureCode(error),
                },
              )
            } catch {
              // A broken logger must not change the refusal.
            }
          }
          throw new HttpRouteError(
            503,
            'SOURCE_PREFLIGHT_BINDING_UNAVAILABLE',
            'the source this deployment is bound to could not be resolved, so nothing was checked',
          )
        }
        action = null
      }
      const configuredSystemId = action && action.source ? firstString(action.source.externalSystemId) : undefined
      const externalSystemId = firstString(input.externalSystemId) || configuredSystemId
      if (!externalSystemId) {
        throw new HttpRouteError(
          409,
          'SOURCE_PREFLIGHT_NO_SOURCE',
          'no data source to check: name one with externalSystemId, or configure the stock-preparation table action',
        )
      }

      // Closed vocabulary, refused AT THE EDGE rather than quietly ignored downstream: an operator who
      // mistypes the bridge must be told, not handed a report that silently measured instead.
      // `firstString` yields null for an absent OR blank key, so "not supplied" and "supplied as
      // whitespace" collapse here — both mean no declaration, and neither is an error.
      const declaredBridge = firstString(input.declaredBridge)
      const declarationSupplied = Object.prototype.hasOwnProperty.call(input, 'declaredBridge')
      if (declarationSupplied && !DECLARABLE_BRIDGES.includes(declaredBridge)) {
        throw new HttpRouteError(
          400,
          'STOCK_PREPARATION_SOURCE_PREFLIGHT_REQUEST_INVALID',
          // DERIVED from the vocabulary, never restated. The text used to hardcode "one of the two
          // bridge candidates" beside an `allowed` list built from `DECLARABLE_BRIDGES`; the moment
          // that list grew a third declarable topology the sentence an operator reads became false
          // while the machine-readable half stayed right. One source, both halves.
          `declaredBridge must name one of: ${DECLARABLE_BRIDGES.join(', ')}`,
          { field: 'declaredBridge', allowed: [...DECLARABLE_BRIDGES] },
        )
      }

      const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
      // The REQUESTER's identity, as before: this route borrows nobody's. Whether a non-owner may
      // read through the binding owner is an open owner decision and is not taken here.
      const system = await loadSystem(scopedAdapterInput(req, { id: externalSystemId, tenantId }))
      const adapter = adapterRegistry.createAdapter(system, { principal: requestPrincipal(req) })
      if (!adapter || typeof adapter.read !== 'function') {
        throw new HttpRouteError(422, 'SOURCE_PREFLIGHT_KIND_UNSUPPORTED', 'this data source kind cannot be read', {
          externalSystemId,
        })
      }
      // THE BINDING HALF, computed here because only this layer can: the probe module holds no
      // registry capability by design. Read off the SAME row the adapter was built from, through
      // the guard accessor that decrypts nothing, and reduced to a boolean plus two closed
      // vocabulary words before it goes anywhere near the report.
      const pullDelegation = describeTableActionReadDelegation(
        await peekTableActionSourceBinding(scopedInput(req, { id: externalSystemId, tenantId })),
      )

      try {
        return sendOk(res, await runStockPreparationSourcePreflight({
          // The ONE capability the probe is handed. Bounded per call by the probe's own constant.
          readObject: (request) => adapter.read(request),
          readPlan: action && action.source ? action.source.readPlan : undefined,
          externalSystemId,
          declaredBridge,
          ...(pullDelegation ? { pullDelegation } : {}),
        }))
      } catch (error) {
        if (error instanceof SourcePreflightError) {
          // 222 2026-09-08: this refusal reached a real customer as `SOURCE_PREFLIGHT_FAILED` with
          // `details: { reason: 'SOURCE_PREFLIGHT_VALUES_FREE_SELF_CHECK_FAILED' }` and NOTHING else
          // anywhere — the self-check's own `path`/`kind`/`length`/`masked` (see `refuse` in
          // stock-preparation-source-preflight.cjs) stayed on `error.details` and never reached pm2,
          // so nobody on site could tell which report leaf the self-check refused. This is the one
          // values-free view onto that: `describeValuesFreeRefusal` hands back at MOST those four
          // keys (never `error.details` spread, so a future detail field is refused-by-default here
          // too, same as at the self-check itself), already narrowed for the fact that THIS is the
          // first thing that carries the mask out of the process — short values and the `secret`
          // class publish no first/last characters — and `null` for every other `SourcePreflightError`.
          if (routeLogger && typeof routeLogger.warn === 'function') {
            const valuesFreeRefusal = describeValuesFreeRefusal(error)
            if (valuesFreeRefusal) {
              try {
                routeLogger.warn(
                  '[plugin-integration-core] stock-prep source preflight values-free self-check refused a report leaf',
                  { externalSystemId, ...valuesFreeRefusal },
                )
              } catch {
                // A broken logger must not turn a diagnostic attempt into the reason the request fails.
              }
            }
          }
          // Coarse and values-free. `error.details` on the values-free self-check carries a path, a
          // length and a mask by construction — never the value that tripped it — but the refusal is
          // still reported as a REASON CODE only, so a future detail field cannot become an exfil
          // channel just by existing.
          throw new HttpRouteError(500, 'SOURCE_PREFLIGHT_FAILED', 'source preflight could not complete', {
            reason: error.message,
          })
        }
        throw error
      }
    },

    async stockPreparationTargetReadiness(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationTargetInput(req, requestQuery(req))
      const result = await inspectStockPreparationCanonicalTarget({
        context,
        projectId: input.projectId,
        permission: 'admin',
      })
      return sendOk(res, publicStockPreparationTargetResult(result))
    },

    async stockPreparationTargetEnsure(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationTargetWriteInput(req, requestBody(req))
      const result = await ensureStockPreparationCanonicalTarget({
        context,
        projectId: input.projectId,
        baseId: input.baseId,
        permission: 'admin',
        // B3: the own-base opt-in, and the ONLY tenant the derivation may eat — the authenticated
        // principal's (`stockPreparationTargetWriteInput` -> `resolveAuthUserTenantId`), never a
        // body/query/projectId value. `assertNoRequestBaseId` above is untouched.
        tenantId: input.tenantId,
        resolveOwnBase: true,
      })
      return sendOk(res, publicStockPreparationTargetResult(result), result.mode === 'canonical_create' ? 201 : 200)
    },

    async stockPreparationSandboxTargetReadiness(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationSandboxTargetInput(req, requestQuery(req))
      try {
        const result = await inspectStockPreparationSandboxTarget({
          context,
          projectId: input.projectId,
          objectId: input.objectId,
          label: input.label,
          permission: 'admin',
        })
        return sendOk(res, publicStockPreparationSandboxTargetResult(result))
      } catch (error) {
        throw sandboxTargetRouteError(error)
      }
    },

    async stockPreparationSandboxTargetEnsure(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationSandboxTargetWriteInput(req, requestBody(req))
      try {
        // Ordering rationale: validate (alias + sandbox objectId + option key/source) catches bad inputs
        // BEFORE ensure, so no provisioning happens on bad input. A sync failure AFTER ensure leaves a
        // structure-only sandbox target, which is acceptable: this is sandbox-only and ensure+sync is
        // idempotent on retry.
        validateStockPreparationSandboxOptionSeedInput(input)
        const result = await ensureStockPreparationSandboxTarget({
          context,
          projectId: input.projectId,
          baseId: input.baseId,
          objectId: input.objectId,
          label: input.label,
          permission: 'admin',
        })
        const optionSync = await syncStockPreparationSandboxOptions({
          context,
          projectId: input.projectId,
          objectId: input.objectId,
          label: input.label,
          permission: 'admin',
          optionSets: input.optionSets,
        })
        result.optionSync = {
          ok: optionSync.ok === true,
          target: optionSync.target,
          evidence: optionSync.evidence,
        }
        return sendOk(res, publicStockPreparationSandboxTargetResult(result), result.mode === 'sandbox_create' ? 201 : 200)
      } catch (error) {
        throw sandboxTargetRouteError(error)
      }
    },

    // 「把系统表的英文表头改成中文」(客户反馈 2026-09-24 #4a). DRY RUN unless the body says
    // `apply: true` AND carries the `planDigest` of the preview being confirmed; the apply recomputes
    // the plan and refuses (409 MANAGED_TABLE_RELABEL_PLAN_CHANGED) if it moved. The write leg is
    // DEFAULT OFF behind MULTITABLE_MANAGED_TABLE_RELABEL_ENABLED (exactly 'true'); off, it answers
    // 409 MANAGED_TABLE_RELABEL_APPLY_DISABLED before asking the host anything, and the dry run keeps
    // working and says `applyEnabled: false`. Every rename writes one config-history row: FIELD
    // renames are revertible there, SHEET renames are recorded but not revertible there.
    //
    // GATE: stock-prep:admin — the workbench-scoped ceiling the 数据来源与体检 page this control
    // lives on is already gated on (canOpenStockPrepInstallView); platform admin passes inside that
    // decision. What it opens is narrow by construction: no table, no name and no project comes from
    // the request, and a column a person already renamed is never touched.
    //
    // TENANT: the VERIFIED token claim only (`resolveVerifiedClaimTenantId`), never `user.tenantId`,
    // which the host fills from the `x-tenant-id` header for a claimless token — a header must not
    // choose whose tables get renamed. The dry run uses the same resolver so it rehearses exactly the
    // tables the apply would act on.
    async stockPreparationManagedTableRelabel(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      const input = normalizeManagedTableRelabelRequest(req)
      const tenantId = resolveVerifiedClaimTenantId(req, {})
      const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const provisioning = context && context.api && context.api.multitable ? context.api.multitable.provisioning : null
      // The sandbox write allowlist (server config, else env) names sandbox tables too — server-held,
      // never request-supplied, and namespace-filtered again inside the module.
      const sandboxPolicy = resolveStockPrepApplySandboxPolicy(context && context.config)
      const result = await runStockPreparationManagedTableRelabel({
        provisioning,
        projectId,
        packCatalog: customerPackCatalog,
        sandboxObjectIds: sandboxPolicy && Array.isArray(sandboxPolicy.allowedTargetObjectIds) ? sandboxPolicy.allowedTargetObjectIds : [],
        apply: input.apply,
        planDigest: input.planDigest,
        env: process.env,
        // Attribution for the config-history rows (who pressed 确认). Stringified: an auth provider may
        // carry a numeric id, and dropping it to null would lose the actor on every revision.
        actorId: user && user.id !== undefined && user.id !== null && String(user.id).trim() ? String(user.id) : null,
      })
      if (input.apply && routeLogger && typeof routeLogger.info === 'function') {
        // Counts only — never a project id, a sheet id or a name.
        routeLogger.info('[plugin-integration-core] stock-preparation managed-table relabel applied', {
          tableCount: result.tables.length,
          renamed: result.totals.renamed,
          skippedNameChanged: result.totals.skipped_name_changed,
          skippedNameTaken: result.totals.skipped_name_taken,
          revisionCount: result.revisionCount,
        })
      }
      return sendOk(res, result)
    },

    async stockPreparationOptionsSync(req, res) {
      requireAccess(req, 'admin')
      // G1 field defect (R67), review LOW-1: the repair leg is chosen by the JSON BODY only. A `projectNo` in
      // the QUERY STRING (any spelling of its case) is refused before any IO, whatever the body says —
      // otherwise `?projectNo=…` with an empty body answered 200 after syncing the DEPLOYMENT object, so a
      // mistyped repair call looked like success while the project sheet stayed broken. A request without
      // `projectNo` anywhere is unaffected.
      if (Object.keys(requestQuery(req)).some((key) => key.toLowerCase() === 'projectno')) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID', 'projectNo must be sent in the JSON body, not in the query string', { field: 'projectNo' })
      }
      // G1 field defect (R67): a body that NAMES `projectNo` is the project-sheet repair leg (see
      // `repairProjectSheetContractOptions`). Without the key nothing below changed — the same normalizer,
      // the same deployment-target sync, the same answer.
      if (Object.prototype.hasOwnProperty.call(requestBody(req), 'projectNo')) {
        return repairProjectSheetContractOptions(req, res)
      }
      const input = stockPreparationOptionSyncInput(req, requestBody(req))
      const result = await syncStockPreparationOptions({
        context,
        projectId: input.projectId,
        permission: 'admin',
        optionSets: input.optionSets,
      })
      return sendOk(res, result)
    },

    // ---------------------------------------------------------------------------------------
    // CUSTOMER PACK — the executable surface. Four routes, one authorization posture:
    //   admin gate (requireAccess 'admin', mirroring plugin-after-sales' hasInstallAdminAccess)
    // + SERVER-HELD pack allowlist (mirroring ALLOWED_TEMPLATE_IDS; the pack is never in the body).
    // The tenant project is derived from the VERIFIED TOKEN CLAIM
    // (resolveVerifiedClaimTenantId -> staging project id) on the dry-run and the install, so
    // neither a request field nor an `x-tenant-id` header can steer them at another tenant's sheet.
    // The two read routes above keep resolveTenantId: they are values-free and cross-tenant reads
    // are a deliberate platform-admin capability there.
    // ---------------------------------------------------------------------------------------

    // What this server is allowed to install. Values-free evidence summaries (ids, types, ownership
    // tokens, counts) — never an option value or a label.
    async stockPreparationCustomerPackList(req, res) {
      requireAccess(req, 'admin')
      return sendOk(res, {
        packCount: customerPackCatalog.size,
        packs: customerPackCatalog.list(),
      })
    },

    // The ledger read. Answers "what is installed on this sheet, by which pack, in which band".
    async stockPreparationCustomerPackInstallList(req, res) {
      requireAccess(req, 'admin')
      const store = requireStockPreparationPackInstalls()
      const query = requestQuery(req)
      const tenantId = resolveTenantId(req, {})
      const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const objectId = firstString(query.objectId) || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId
      const result = await store.listInstalls({
        tenantId,
        projectId,
        objectId,
        limit: asListLimit(query.limit),
      })
      return sendOk(res, {
        projectId,
        objectId,
        rowCount: result.rowCount,
        // Explicit projection rather than the raw row: it keeps a future ledger column from
        // reaching a response by accident, and everything here is an id, a token or a count.
        installs: result.entries.map((entry) => ({
          packId: entry.packId,
          packVersion: entry.packVersion,
          mode: entry.mode,
          status: entry.status,
          installedFields: entry.installedFields,
          fieldCount: Array.isArray(entry.installedFields) ? entry.installedFields.length : 0,
          summary: entry.summary,
          warnings: entry.warnings,
          lastInstallAt: entry.lastInstallAt,
        })),
      })
    },

    // DRY RUN — ZERO writes. It reuses the installer's own read-only pre-scan, so "what it reports"
    // and "what install does" cannot drift. It reports ownership conflicts instead of throwing on
    // them, because reviewing the conflict before it lands is the point (rehearsal report F5).
    async stockPreparationCustomerPackDryRun(req, res) {
      requireAccess(req, 'admin')
      normalizeCustomerPackBody(requestBody(req))
      const pack = customerPackCatalog.get(firstString(requestParams(req).packId))
      // The VERIFIED CLAIM, never `user.tenantId` — the dry-run must rehearse the same sheet the
      // install will act on, and the install's tenant may not be header-steerable.
      const tenantId = resolveVerifiedClaimTenantId(req, {})
      const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const plan = await planCustomerPackInstall({
        provisioning: getCustomerPackProvisioning(),
        projectId,
        pack,
        // The SAME capability the install below is given. Without it a dry-run could say nothing at
        // all about the permission rows an install would write — the one step with no undo would be
        // the one step with no rehearsal. The port is used READ-ONLY here (the census + the role
        // pre-flight question); planCustomerPackInstall never reaches its write half.
        fieldPermissions: stockPreparationFieldPermissions,
        // THE SAME LEDGER THE INSTALL CONSULTS, read-only. `legacyAdoptable` — may this pack adopt
        // the pack-less write-scope rows on this sheet — is derived from it, and a rehearsal that
        // guessed differently from the install would rehearse the wrong verdict. Unlike the install
        // this does NOT require the store: absent, the dry-run reports basis 'no_ledger' and
        // `canInstall: false` on a sheet that has such rows, which is the same answer the install
        // would give.
        packInstallStore: stockPreparationPackInstalls,
        tenantId,
      })
      return sendOk(res, { projectId, ...plan })
    },

    // INSTALL — additive only (the installer never calls ensureObject) and idempotent. The ledger is
    // REQUIRED here: an install nobody can enumerate afterwards is the gap this line closes.
    async stockPreparationCustomerPackInstall(req, res) {
      requireAccess(req, 'admin')
      const body = normalizeCustomerPackBody(requestBody(req), VALID_CUSTOMER_PACK_INSTALL_BODY_KEYS)
      const pack = customerPackCatalog.get(firstString(requestParams(req).packId))
      const store = requireStockPreparationPackInstalls()
      // THE VERIFIED TOKEN CLAIM, never `user.tenantId`. This route issues a bounded DELETE against
      // `field_permissions`, and the sheet it is aimed at is a pure function of the tenant — so a
      // claimless admin plus an `x-tenant-id` header must not be able to choose whose enforced write
      // denials get retired. Refuses a claimless principal (403) rather than falling back to it.
      const tenantId = resolveVerifiedClaimTenantId(req, {})
      const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const result = await installCustomerPack({
        provisioning: getCustomerPackProvisioning(),
        projectId,
        pack,
        logger: routeLogger || undefined,
        packInstallStore: store,
        tenantId,
        workspaceId: resolveWorkspaceId(req, {}),
        mode: body.mode === 'reinstall' ? 'reinstall' : 'install',
        fieldPermissions: stockPreparationFieldPermissions,
      })
      const created = Array.isArray(result.createdFields) ? result.createdFields.length : 0
      return sendOk(res, { projectId, ...result }, created > 0 ? 201 : 200)
    },

    // #3751 MVP: readiness of the 9 frozen MVP tables (or the objectIds subset). Admin-gated;
    // metadata-only inspection; values-free evidence. Delegates to the MVP provisioning module.
    async stockPreparationMvpReadiness(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationMvpTargetInput(req, requestQuery(req))
      const result = await inspectStockPreparationMvpTargets({
        context,
        projectId: input.projectId,
        permission: 'admin',
        objectIds: input.objectIds,
      })
      return sendOk(res, result)
    },

    // #3751 MVP: ensure (create) the MVP tables as MetaSheet-internal structure-only tables
    // (rows always []). No external/PLM/K3 write. 201 when any table was created, else 200.
    async stockPreparationMvpEnsure(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationMvpTargetWriteInput(req, requestBody(req))
      const result = await ensureStockPreparationMvpTargets({
        context,
        projectId: input.projectId,
        baseId: input.baseId,
        permission: 'admin',
        objectIds: input.objectIds,
      })
      const created = result.tables.some((table) => table.created)
      return sendOk(res, result, created ? 201 : 200)
    },

    // #5721 终审 / W2 repair: the production entry of repairStockPreparationMvpTargets — until now the
    // verb had no route and no script, so the 422 TARGET_SCHEMA_INCOMPLETE the mvp-persist probe
    // raises pointed at a dead end. ADDITIVE-ONLY: inside ONE host transaction the verb adds exactly
    // the template fields the DB read says are missing (ensureMissingObjectFields, ON CONFLICT DO
    // NOTHING), re-verifies completeness and proves every existing column byte-unchanged. It never
    // creates a table (409 MVP_REPAIR_TARGET_ABSENT), never touches a row, never takes a field list
    // from the request. Always 200 (nothing is created); the response names, per objectId, the
    // LOGICAL field ids added — no sheet/physical ids, no values.
    async stockPreparationMvpRepair(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationMvpRepairInput(req, requestBody(req))
      let result
      try {
        result = await repairStockPreparationMvpTargets({
          context,
          projectId: input.projectId,
          permission: 'admin',
          objectIds: input.objectIds,
        })
      } catch (error) {
        throw mvpRepairRouteError(error)
      }
      if (routeLogger && typeof routeLogger.info === 'function') {
        // Counts only — never a project id, a sheet id or a field value.
        routeLogger.info('[plugin-integration-core] stock-preparation MVP repair completed', {
          tableCount: result.tables.length,
          repairedTableCount: result.evidence.repairedTableCount,
          addedFieldCount: result.tables.reduce((sum, table) => sum + table.addedFieldCount, 0),
        })
      }
      return sendOk(res, result)
    },

    // #3751 MVP: sync caller-supplied option sets onto the MVP tables' select fields (field
    // metadata only). Values-free evidence; a table with no option fields is a no-op.
    async stockPreparationMvpOptionsSync(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationMvpOptionSyncInput(req, requestBody(req))
      const result = await syncStockPreparationMvpOptions({
        context,
        projectId: input.projectId,
        permission: 'admin',
        objectIds: input.objectIds,
        optionSets: input.optionSets,
      })
      return sendOk(res, result)
    },

    // #3751 MVP: readonly BOM-snapshot sync-RUN PLAN. Admin-gated; composes the landed mapper + diff
    // engines into a values-free plan (batch + lines + run + diff + flags) from an already-produced
    // expansion result + optional prior batch. Persists NOTHING and touches NO records / write API —
    // structurally read-only. Returns 200 with the computed plan + values-free evidence.
    async stockPreparationMvpSyncPlan(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationMvpSyncPlanInput(requestBody(req))
      const result = planBomSnapshotSyncRun({
        permission: 'admin',
        projectId: input.projectId,
        syncRunId: input.syncRunId,
        snapshotBatchId: input.snapshotBatchId,
        snapshotVersion: input.snapshotVersion,
        sourceSystem: input.sourceSystem,
        expansionResult: input.expansionResult,
        previousSnapshotBatchId: input.previousSnapshotBatchId,
        previousLines: input.previousLines,
        readPlan: input.readPlan,
        defaultDesignUnit: input.defaultDesignUnit,
      })
      return sendOk(res, result)
    },

    // #3751 MVP: COMMIT a previewed BOM-snapshot sync-run PLAN — the FIRST slice that writes business
    // rows. Admin-gated; recomputes the SAME deterministic plan the admin previewed with /plan, then
    // persists the batch + line + run rows into the internal MVP tables through a TARGET-SCOPED records
    // API (createTargetScopedRecordsApi) bound to each resolved MVP sheet, so a write can never leave an
    // MVP sheet. Idempotent (an existing snapshotBatchId skips the whole commit) + immutable (createRecord
    // only; old snapshots are never overwritten). Values-free evidence. 201 when it actually created,
    // else 200 (skipped an already-persisted batch).
    async stockPreparationMvpSyncPersist(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationMvpSyncPersistInput(requestBody(req))
      // The MVP tables were provisioned under the INTERNAL staging project (the same derivation the
      // readiness/ensure routes use); the business `projectId` stays on the plan rows. Derive the staging
      // targetProjectId server-side from the auth tenant — never from the request body.
      const tenantId = resolveAuthUserTenantId(req)
      const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const result = await persistStockPreparationSyncRun({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId,
        lockTenantId: tenantId,
        projectId: input.projectId,
        syncRunId: input.syncRunId,
        snapshotBatchId: input.snapshotBatchId,
        snapshotVersion: input.snapshotVersion,
        sourceSystem: input.sourceSystem,
        sourceProjectNo: input.sourceProjectNo,
        projectName: input.projectName,
        expansionResult: input.expansionResult,
        previousSnapshotBatchId: input.previousSnapshotBatchId,
        previousLines: input.previousLines,
        readPlan: input.readPlan,
        defaultDesignUnit: input.defaultDesignUnit,
      })
      return sendOk(res, result, result.persisted ? 201 : 200)
    },

    // #3889: execute an approved PLM readonly config and feed its mapped rows through the existing
    // pure intake contract. Dry-run/read only by default: no business-row write and no raw/value-
    // bearing result. T3b-1c: with MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED the SAME request
    // feeds the server-side intake through the pure bridge into the existing sync-run persist —
    // the business rows still never cross HTTP.
    async stockPreparationPlmBomSourceRun(req, res) {
      const user = requireAccess(req, 'admin')
      // T3b OD-2: with auto-persist ON the read gains a write side-effect, so tenant steering (and the
      // ambiguous query/params projectId carriers) are rejected with the DEDICATED code BEFORE the body
      // allowlist AND any I/O. The BODY projectId stays allowed — it is the required business project
      // key on the written rows, never a physical-target selector. Flag OFF never engages the guard.
      const autoPersistEnabled = stockPreparationPlmAutoPersistEnabled()
      if (autoPersistEnabled) assertStockPreparationPlmAutoPersistNoSteering(req)
      const input = normalizeStockPreparationSourceRunBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_PLM_SOURCE_RUN_REQUEST_KEYS,
        'STOCK_PREPARATION_PLM_SOURCE_RUN_REQUEST_INVALID',
      )
      // OD-2: ON derives the tenant from the AUTHENTICATED principal only (resolveTenantId would honor
      // a request tenantId for admins); OFF keeps today's read-only resolution byte-for-byte.
      const tenantId = autoPersistEnabled ? resolveAuthUserTenantId(req) : resolveTenantId(req, input)
      const run = async () => {
        const sourceRuntime = await loadStockPreparationReadonlySource(
          req,
          { ...input, tenantId },
          'STOCK_PREPARATION_PLM_SOURCE_RUN_REQUEST_INVALID',
        )
        // T3b OD-3 amendment (owner P2): the value-level status vocabulary cannot catch a COMBINED
        // mapping bypass (a config that maps some column onto the internal `missingChildBom` marker
        // while also mapping an explicit lineStatus), so the approved CONFIG itself is structurally
        // guarded here — after the config-store read that produced it, but BEFORE any source-adapter
        // creation/read, provisioning, or persist I/O. Only the auto-persist path engages it: flag OFF
        // keeps the read-only route byte-for-byte, including for configs this guard would reject.
        if (autoPersistEnabled) assertPlmAutoPersistSourceConfigSafe(sourceRuntime.config)
        const actor = user.id || user.email
        const result = await runPlmBomReadonlySource({
          permission: 'admin',
          projectId: input.projectId,
          sourceProjectNo: input.sourceProjectNo,
          projectName: input.projectName,
          syncRunId: input.syncRunId,
          snapshotBatchId: input.snapshotBatchId,
          snapshotVersion: input.snapshotVersion,
          actor,
          ...sourceRuntime,
        })
        const readProjection = publicReadonlySourceRunResult(result)
        if (!autoPersistEnabled) {
          // Flag OFF: the response is BYTE-FOR-BYTE today's read-only projection — no autoPersist field.
          return readProjection
        }
        // Flag ON: bridge the server-side intake into the EXISTING sync-run persist within this request
        // (OD-3 — the pure bridge is the only intake→persist projection; no direct cast/spread). The
        // physical target derives from the auth tenant's staging project exactly like the sibling MVP
        // persist route — the body projectId rides on the rows as a business key only (OD-2).
        const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
        const persistInput = buildPlmSourcePersistInput({
          request: {
            projectId: input.projectId,
            sourceProjectNo: input.sourceProjectNo,
            syncRunId: input.syncRunId,
            snapshotBatchId: input.snapshotBatchId,
            snapshotVersion: input.snapshotVersion,
          },
          intake: result.intake,
        })
        const autoPersist = await persistStockPreparationSyncRun({
          context,
          permission: 'admin',
          recordsApi: getMultitableRecordsApi(),
          provisioning: getMultitableProvisioning(),
          targetProjectId,
          lockTenantId: tenantId,
          ...persistInput,
        })
        // OD-5: created overrides the read-only projector's fixed mode:'dry_run' / internalWriteExecuted:
        // false (a real write happened — the response may never report "not written"); an exact replay is
        // an internal NOOP and must say so (never a hard-coded internal-write claim just because the flag
        // is ON). `autoPersist` is the persist's existing values-free evidence. 201 iff a row landed.
        return {
          ...readProjection,
          mode: autoPersist.persisted ? 'internal_persist' : 'internal_noop',
          evidence: { ...readProjection.evidence, internalWriteExecuted: autoPersist.persisted },
          autoPersist,
        }
      }
      const result = autoPersistEnabled ? await withProjectWriterActivity(tenantId, null, run) : await run()
      return sendOk(res, result, result.autoPersist?.persisted ? 201 : 200)
    },

    // #3889: approved ERP/K3 readonly config -> pure material-cache intake shape summary. There is no
    // internal or external write and no K3 Save/Submit/Audit path.
    async stockPreparationErpMaterialSourceRun(req, res) {
      const user = requireAccess(req, 'admin')
      // T3a OD-2: OFF stays readonly, but the shared resolver still confines a tenant-bound principal
      // to its authenticated tenant. ON gains a write side effect and therefore uses the stricter
      // request-independent resolver even for a tenantless platform admin.
      const autoPersistEnabled = stockPreparationErpAutoPersistEnabled()
      // Reject an explicit request tenant/projectId FAIL-CLOSED BEFORE the body allowlist AND any I/O, so a
      // steering attempt always gets the DEDICATED steering code — projectId is not in the source-run
      // allowlist, so if this ran after normalize a body projectId would 400 with the generic invalid-key
      // code instead of the steering code.
      if (autoPersistEnabled) assertStockPreparationErpAutoPersistNoSteering(req)
      const input = normalizeStockPreparationSourceRunBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_KEYS,
        'STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_INVALID',
      )
      const tenantId = autoPersistEnabled ? resolveAuthUserTenantId(req) : resolveTenantId(req, input)
      const sourceRuntime = await loadStockPreparationReadonlySource(
        req,
        { ...input, tenantId },
        'STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_INVALID',
      )
      const actor = user.id || user.email
      // An empty intake (zero mapped rows) already threw SOURCE_RUN_EMPTY (422) inside here via
      // assertIntakeReady — so past this line there is always >= 1 mapped row.
      const result = await runErpMaterialReadonlySource({
        permission: 'admin',
        syncRunId: input.syncRunId,
        actor,
        ...sourceRuntime,
      })
      const readProjection = publicReadonlySourceRunResult(result)
      if (!autoPersistEnabled) {
        // Flag OFF: the response is BYTE-FOR-BYTE today's read-only projection — no autoPersist field added.
        return sendOk(res, readProjection)
      }
      // Flag ON (OD-1): feed the source-run's INTERNAL intake.erpMaterials straight into T2's persist WITHIN
      // THIS REQUEST — the normalized business rows never cross HTTP. Boundary: internal MVP tables via T2's
      // scoped records API only; externalWrite stays false; targetProjectId from the auth tenant, no request
      // projectId (identical to the T2 route).
      const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const autoPersist = await persistStockPreparationErpMaterialSync({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId,
        syncRunId: input.syncRunId,
        erpMaterials: result.intake.erpMaterials,
      })
      // The read-only projector fixes mode:'dry_run' + evidence.internalWriteExecuted:false — BOTH false now
      // that a real internal write happened. Override them so the response can never report "not written".
      // `autoPersist` is T2's values-free evidence (persisted/mode/created/patched/skipped/runStatus/
      // evidence.targets — counts/modes/statuses/objectIds only, no raw rows). 201 iff a row actually landed.
      return sendOk(res, {
        ...readProjection,
        mode: 'internal_persist',
        evidence: { ...readProjection.evidence, internalWriteExecuted: true },
        autoPersist,
      }, autoPersist.persisted ? 201 : 200)
    },

    // T2: COMMIT already-normalized ERP/K3 material-master rows into the internal erp_material_master
    // CACHE (upsert by the frozen template's own key field; every field is plm_system, so a re-sync
    // fully refreshes a row). NOT project-scoped — targetProjectId is the tenant-level STAGING project,
    // derived server-side exactly like every sibling MVP route (never request-sourced). Own
    // 'erp_material_sync' run record (create-if-absent / patch-status-if-changed). Internal-only,
    // admin-gated, values-free; no audit-trail requirement (this is a system cache-refresh commit, the
    // same category as /mvp/sync/persist — parity with that route, which likewise does not audit;
    // audit coverage is reserved for the human confirm/generation/resolve write family, #3890).
    async stockPreparationErpMaterialSync(req, res) {
      requireAccess(req, 'admin')
      const input = normalizeStockPreparationConfirmBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_KEYS,
        'STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_INVALID',
      )
      // Tenant is derived from the AUTHENTICATED user only (not resolveTenantId, which would honor a
      // request tenantId for admins) — the write cannot be steered to another tenant's staging project.
      const tenantId = resolveAuthUserTenantId(req)
      const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      const result = await persistStockPreparationErpMaterialSync({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId,
        syncRunId: input.syncRunId,
        erpMaterials: input.erpMaterials,
      })
      return sendOk(res, result, result.persisted ? 201 : 200)
    },

    // #4163 T1: values-free project LIST — backs FE view 1 (project workspace / selector), the
    // deep-link entry point into views 2-6. read-gated (broader than the rest of this admin-only
    // module — the project selector is meant for any integration:read/write/admin caller to light up
    // the in-UI chain, not just admins). queryRecords-only; projectName / sourceProjectNo NEVER cross
    // (OWNER-GATED OD-W3-1, not opened by this slice).
    async stockPreparationProjectList(req, res) {
      requireAccess(req, 'read')
      const input = stockPreparationProjectListInput(req, requestQuery(req))
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'PROJECT_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listStockPreparationProjects({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        permission: 'read',
      })
      return sendOk(res, result)
    },

    // #3751 MVP view 2: readonly LIST of the immutable BOM snapshot batches for a business project.
    // Admin-gated; queryRecords-only (never a write); values-free. Uses the TWO-project split:
    // findObjectSheet under the STAGING targetProjectId, row filter by the business projectId.
    async stockPreparationSnapshotBatchList(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationSnapshotBatchListInput(req, requestQuery(req))
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'SNAPSHOT_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listSnapshotBatches({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        businessProjectId: input.businessProjectId,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP view 2: readonly values-free DIFF of a snapshot batch vs its immutable predecessor.
    // Admin-gated; queryRecords-only; the batch id comes from the PATH. Predecessor + business project
    // are derived from the batch row; sheets located under the STAGING targetProjectId.
    async stockPreparationSnapshotDiff(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationSnapshotDiffInput(req, requestQuery(req))
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'SNAPSHOT_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await getSnapshotDiff({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        businessProjectId: input.businessProjectId,
        snapshotBatchId: input.snapshotBatchId,
        baseSnapshotBatchId: input.baseSnapshotBatchId,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: values-free PER-ROW diff browse (view 2 rows: diffType / changeTypes /
    // reviewStatus per row). Same read flow + base semantics as the counts diff; closed 11-key
    // projection; optional enum filters; capped fail-closed.
    async stockPreparationSnapshotDiffRows(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationSnapshotDiffRowsInput(req, requestQuery(req))
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'SNAPSHOT_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listSnapshotDiffRows({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        businessProjectId: input.businessProjectId,
        snapshotBatchId: input.snapshotBatchId,
        baseSnapshotBatchId: input.baseSnapshotBatchId,
        reviewStatus: input.reviewStatus,
        diffType: input.diffType,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: values-free material-mapping confirmation summary (FE view 3 header).
    async stockPreparationMaterialMappingSummary(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationConfirmReadInput(req, requestQuery(req), VALID_STOCK_PREPARATION_MAPPING_SUMMARY_QUERY_KEYS, 'STOCK_PREPARATION_MAPPING_SUMMARY_REQUEST_INVALID')
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'CONFIRM_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await getMaterialMappingSummary({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: values-free mapping review queue (handle + enums + booleans + confidence only).
    async stockPreparationMaterialMappingCandidates(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationConfirmReadInput(req, requestQuery(req), VALID_STOCK_PREPARATION_MAPPING_CANDIDATES_QUERY_KEYS, 'STOCK_PREPARATION_MAPPING_CANDIDATES_REQUEST_INVALID')
      if (input.matchStatus && !Object.values(STOCK_PREPARATION_MATCH_STATUSES).includes(input.matchStatus)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_MAPPING_CANDIDATES_REQUEST_INVALID', 'matchStatus must be one of the match-status vocabulary', { field: 'matchStatus' })
      }
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'CONFIRM_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listMaterialMappingCandidates({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        matchStatus: input.matchStatus,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: values-free unit-conversion confirmation summary (FE view 4 header). The pending
    // unit-line count is COMPUTED over the latest complete batch of the business project.
    async stockPreparationUnitConversionSummary(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationConfirmReadInput(req, requestQuery(req), VALID_STOCK_PREPARATION_UNIT_SUMMARY_QUERY_KEYS, 'STOCK_PREPARATION_UNIT_SUMMARY_REQUEST_INVALID')
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'CONFIRM_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await getUnitConversionSummary({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        projectId: input.projectId,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: COMPUTED unit-rule candidate list (values stripped — only hasCandidate crosses;
    // a candidate is confirmable via the unit-conversions/confirm fingerprint mode).
    async stockPreparationUnitConversionCandidates(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationConfirmReadInput(req, requestQuery(req), VALID_STOCK_PREPARATION_UNIT_CANDIDATES_QUERY_KEYS, 'STOCK_PREPARATION_UNIT_CANDIDATES_REQUEST_INVALID')
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'CONFIRM_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listUnitConversionCandidates({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        projectId: input.projectId,
        snapshotBatchId: input.snapshotBatchId,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: run the landed candidate ladder over a COMPLETE snapshot batch and CREATE-ONLY
    // persist the NEW pending mapping rows (existing ids skipped; human_preserved fields structurally
    // stripped). Admin-gated; staging targetProjectId is server-derived, never request-trusted;
    // defaultVersionPolicy is REQUIRED per request (OD2: no server default). 201 only when it created.
    async stockPreparationMaterialMappingCandidatesSync(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_MAPPING_CANDIDATES_SYNC_REQUEST_KEYS, 'STOCK_PREPARATION_MAPPING_CANDIDATES_SYNC_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await syncMaterialMappingCandidates({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        projectId: input.projectId,
        snapshotBatchId: input.snapshotBatchId,
        defaultVersionPolicy: input.defaultVersionPolicy,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'mapping_candidates_sync',
        subjectId: result.snapshotBatchId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: { created: result.created.mappings, skippedExisting: result.skipped.existing, skippedMatched: result.skipped.matched, status: result.status },
      })
      return sendOk(res, result, result.persisted ? 201 : 200)
    },

    // #3751 MVP W3: human mapping confirm — XOR body modes (mappingId = stamp an existing candidate
    // matched / mapping = create a fully operator-specified confirmed row). confirmedBy is the ROUTE
    // user identity; confirmedAt is stamped in the module — the body can carry neither.
    async stockPreparationMaterialMappingConfirm(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_MAPPING_CONFIRM_REQUEST_KEYS, 'STOCK_PREPARATION_MAPPING_CONFIRM_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await confirmMaterialMapping({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        mappingId: input.mappingId,
        mapping: input.mapping,
        notes: input.notes,
        confirmedBy: user.id || user.email,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'mapping_confirm',
        subjectId: result.mappingId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: { persisted: result.persisted },
      })
      return sendOk(res, result, result.mode === 'created' ? 201 : 200)
    },

    // #3751 MVP W3: retire a mapping (patch EXACTLY isActive:false) — the recovery path for a wrong
    // confirm. Audit-trail coverage is the Wave-5 role/audit slice.
    async stockPreparationMaterialMappingRetire(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_MAPPING_RETIRE_REQUEST_KEYS, 'STOCK_PREPARATION_MAPPING_RETIRE_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await retireMaterialMapping({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        mappingId: input.mappingId,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'mapping_retire',
        subjectId: result.mappingId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: { persisted: result.persisted },
      })
      return sendOk(res, result)
    },

    // #3751 MVP W3: human unit-rule confirm — tri-XOR body modes (conversionRuleId = stamp an existing
    // manual rule / contextFingerprint = persist the server-derived 1:1 candidate / rule = fully
    // user-entered values per OD3/OD4). Same server-stamp discipline as the mapping confirm.
    async stockPreparationUnitConversionConfirm(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_UNIT_CONFIRM_REQUEST_KEYS, 'STOCK_PREPARATION_UNIT_CONFIRM_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await confirmUnitConversionRule({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        projectId: input.projectId,
        conversionRuleId: input.conversionRuleId,
        contextFingerprint: input.contextFingerprint,
        snapshotBatchId: input.snapshotBatchId,
        rule: input.rule,
        confirmedBy: user.id || user.email,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'unit_confirm',
        subjectId: result.conversionRuleId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: { persisted: result.persisted },
      })
      return sendOk(res, result, result.mode === 'created' ? 201 : 200)
    },

    // #3751 MVP W3: retire a unit rule (patch EXACTLY isActive:false) — required before re-creating a
    // same-scope rule with a different factor (two active same-scope rules fail closed as a conflict).
    async stockPreparationUnitConversionRetire(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_UNIT_RETIRE_REQUEST_KEYS, 'STOCK_PREPARATION_UNIT_RETIRE_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await retireUnitConversionRule({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        conversionRuleId: input.conversionRuleId,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'unit_retire',
        subjectId: result.conversionRuleId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: { persisted: result.persisted },
      })
      return sendOk(res, result)
    },

    // W4b (execution-plan W4a/W4b; adjudication Layer 3): the K2 carry confirm — mirror of
    // stockPreparationMaterialMappingConfirm. The human confirms a CARRY_VIA_CONFIRM proposal;
    // the carry EXECUTOR (confirm-writes.applyCarryViaConfirm) copies the inactive predecessor's
    // human fields — and the machine write-back date, into an empty successor cell only (owner ruling
    // 2026-11-17 「按建议」) — onto the re-keyed row IN THE BOUND TARGET TABLE (see the target resolution in
    // the handler): admin-gated, closed body allowlist (the body can carry NO stamp and NO table —
    // carriedBy is the route identity, carriedAt is module-stamped, the sheet is the bound action's),
    // no-overwrite, values-free audit. When the body names the matching carry LEDGER row
    // (decisionId + inputFingerprint, both or neither), the row is closed with the reserved
    // carry token AFTER the apply; a ledger-close refusal is reported honestly beside the
    // applied carry instead of faking either a clean success or a failed carry.
    async stockPreparationCarryConfirm(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_CARRY_CONFIRM_REQUEST_KEYS, 'STOCK_PREPARATION_CARRY_CONFIRM_REQUEST_INVALID')
      const decisionId = firstString(input.decisionId)
      const inputFingerprint = firstString(input.inputFingerprint)
      if (Boolean(decisionId) !== Boolean(inputFingerprint)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_CARRY_CONFIRM_REQUEST_INVALID', 'decisionId and inputFingerprint must be provided together', { fields: ['decisionId', 'inputFingerprint'] })
      }
      // WHOSE CARRY IS THIS — established before anything else, from the AUTHENTICATED principal.
      //
      // Deliberately NOT `resolveAuthUserTenantId`: that helper reads `user.tenantId`, which the host
      // auth middleware fills from the `x-tenant-id` REQUEST HEADER whenever the token carries no
      // tenant claim (packages/core-backend/src/auth/jwt-middleware.ts hydrateAuthenticatedUser). For
      // a write whose destination sheet is decided by the tenant string, a header-fillable tenant is
      // a steering vector. `resolveOperatorValueScope` (#5445) prefers the VERIFIED claim, refuses a
      // carried tenant that contradicts it, refuses a principal with no tenant of its own, refuses
      // any request-carried tenant that tries to steer, and makes the HOST vouch for the (principal,
      // tenant) pairing. Every refusal it raises is decided from the principal plus the request's own
      // tenant carriers, so all of them cost ZERO records and ZERO provisioning work.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const targetProjectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      // WRITE THE TABLE APPLY WROTE. Resolved through the SAME seam every other stock-prep route
      // uses to reach its target — getTableAction + assertStockPreparationTargetReady — so the carry
      // cannot pick a different sheet from the writer and the export. The first cut hardcoded the
      // canonical objectId inside the executor and resolved it through provisioning, which is empty
      // on every default install: apply is sandbox-only unless an owner configured a production
      // policy, so the operator's rows are in the sandbox twin and the carry either refused or wrote
      // a table nobody reads. See stock-preparation-confirm-writes.cjs's carry header, and #5446 for
      // the same fix on the export (read) side.
      //
      // DERIVED SERVER-SIDE, exactly as the export route derives it: the actionId is the module
      // constant, the tenant comes from the authenticated principal, and the body allowlist below is
      // UNCHANGED — the client still cannot name a table, an action, or a sheet.
      //
      // Resolved BEFORE the ledger pre-flight so a deployment with no configured stock-prep action
      // refuses ahead of any host IO rather than after a read.
      // S1: the project number is read off the decision's idempotencyKey (the same parse
      // confirm-writes.cjs re-asserts at write time) so the overlay resolves THIS project's sheet;
      // an archived project refuses 409 here, before the ledger pre-flight and before any write.
      const carryAction = assertStockPreparationTargetReady(
        await tableActions.getTableAction({
          tenantId,
          actionId: PLM_STOCK_PREPARATION_ACTION_ID,
          projectNo: projectNoFromCarryDecision(input.decision),
          targetPurpose: 'write',
        }),
      )
      // ...AND IT MUST BE THE SHEET OF THE CALLER'S OWN TENANT.
      //
      // The binding above answers "which sheet does this DEPLOYMENT write". It cannot answer "is that
      // sheet the caller's", because `getTableAction` is keyed by actionId ALONE — the config map is
      // deploy-global (stock-preparation-table-actions.cjs) and `applyPersistedSourceBinding`
      // overrides only `externalSystemId`, never `target`. So the binding on its own hands EVERY
      // tenant the same sheet. Before this check a foreign-tenant admin's carry returned 200 and
      // patched it, where the earlier canonical-objectId version had refused precisely because it
      // resolved the sheet under the CALLER's staging project.
      //
      // This restores that wall without giving the executor a way to resolve a sheet of its own: the
      // bound sheet must be the one provisioning holds for the caller's `${tenantId}:integration-core`
      // project under the target's own objectId. That is exactly how a correctly-derived binding is
      // produced — scripts/ops/stock-preparation-derive-target-binding.mjs computes
      // sheet_ + sha1(`${tenantId}:integration-core:${objectId}`), canonical and sandbox twin alike —
      // so a sanctioned config passes and a config pointing anywhere else is refused rather than
      // written to. One provisioning read, no records IO, and it runs BEFORE the ledger pre-flight so
      // approval bookkeeping in the caller's project is never consulted for a write into another
      // tenant's sheet.
      await assertCarryTargetBelongsToTenant({
        // The RAW host surface, not `getMultitableProvisioning()`: that helper throws its own generic
        // 503 when provisioning is absent or lacks `findObjectSheet`, which would mask this check's
        // own typed 501 about the ownership port it actually needs.
        provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
        targetProjectId,
        target: carryAction.target,
      })
      // Batch-refresh phase 2 step 4, PR-0 (plan §5.1 / G5): THE SHEET WRITE LEASE around the carry.
      // The carry patches HUMAN cells of the canonical sheet — a machine write of the sheet every
      // other structural writer serialises on — so it holds the same per-sheet lease (R-52) as the
      // small apply and the large chunk, purpose `carry_confirm`: acquired HERE, after the tenant
      // wall (provisioning only, zero records IO) and BEFORE the ledger pre-flight, so a busy
      // refusal (409 STOCK_PREP_PROJECT_WRITE_LOCKED) costs no ledger read; no lock service is 501
      // and a lock store that cannot be read is 503, both before any records IO. Inside the lease the
      // executor takes the guard as its write fence (one holder CAS before the patch, the host fence
      // on the patch), so a lease lost to a takeover writes nothing. Released right after the patch;
      // the ledger close and the audit below run unleased (they write the ledger sheet, not this one).
      const projectWriteLock = requireStockPreparationProjectWriteLock()
      const carryWriteScope = sheetWriteScopeKey(carryAction.target.sheetId)
      let result
      await projectWriteLock.withProjectWriteLease(carryWriteScope, { purpose: 'carry_confirm', runId: b2aRunId('stock-preparation-carry-confirm'), tenantId }, async (projectWriteGuard) => {
        // Batch-refresh step 4 PR-3a (TD-5 as amended by TD-25 / TD-26, refuter R-7): THE CARRY CONSULTS, inside
        // its lease, before the ledger pre-flight — its fail-closed legs refuse (503 unreadable, 409 retargeted /
        // tenant mismatch, 501 unwired, 422 a decision without a project). On a GOVERNED project two rows-based
        // refusals follow (no new IO): an earlier execution that did not finish cleanly (O-22; this carry's own
        // lease never masks it) and an open runbook-only hold (O-15: an escalated relationship is specialist
        // territory). It NEVER refuses on ordinary holds or a suspended pull — a person filling human columns
        // keeps working (plan §5.1 「普通人工填写可继续」). The consult writes nothing.
        const carryConsult = await refreshGovernanceFor(tenantId).consult({ projectNo: projectNoFromCarryDecision(input.decision), sheetId: carryAction.target.sheetId })
        if (carryConsult.governed === true) {
          assertNoUnfinishedExecution(carryConsult, projectWriteGuard)
          assertNoRunbookOnlyHold(carryConsult)
        }
        // PRE-FLIGHT BIND, BEFORE the carry write (the P1 fix). `decision`, `decisionId` and
        // `inputFingerprint` arrive as three independent client fields; until they are proven to be
        // ONE approved pair, nothing may be written. Refusing only at the ledger close would leave the
        // carried row written with no approval record — the same defect wearing a different mask.
        if (decisionId) {
          await assertCarryConfirmDecisionBinding({
            recordsApi: getMultitableRecordsApi(),
            provisioning: getMultitableProvisioning(),
            targetProjectId,
            permission: 'admin',
            decisionId,
            inputFingerprint,
            decision: input.decision,
          })
        }
        // No provisioning and no targetProjectId: the executor has no way to resolve a sheet of its
        // own, and the bound target is the only thing that tells it where to write.
        result = await applyCarryViaConfirm({
          permission: 'admin',
          recordsApi: getMultitableRecordsApi(),
          target: carryAction.target,
          decision: input.decision,
          // The SAME principal handle the scope was resolved under, so the row stamp, the audit actor
          // and the tenant wall all name one identity rather than three independently-derived ones.
          confirmedBy: scope.actorId,
          // I1 / I5: the guard of the lease held around this call — the holder CAS before the patch and
          // the host fence on it; required, so a carry can never run unfenced from this route.
          writeFence: projectWriteGuard,
          writeFenceRequired: true,
        })
      })
      // AFTER RELEASE: the plan generation moves (reason `carry_confirm`), so a dry-run token minted
      // before the carry is refused PLAN_SUPERSEDED at its apply (the token's `existingRows` revision
      // refuses it as well; this is the lease-level statement of the same fact, E01). Only a carry
      // that WROTE bumps: a `skipped_already_carried` replay changed no row, and superseding a
      // puller's pending token for nothing is a cost without a protection. The bump is best effort
      // HERE and only here — the carry already landed, so a bump refused by the lock (a writer took the
      // sheet meanwhile: WRITE_LOCKED; a store fault: STORE_FAILED) is logged values-free and never
      // masks the carry's own result; the revision chain still refuses the stale token.
      let generationBumped = false
      if (result.persisted === true) {
        try {
          await projectWriteLock.bumpGeneration(carryWriteScope, { reason: 'carry_confirm', tenantId })
          generationBumped = true
        } catch (error) {
          if (routeLogger) {
            routeLogger.warn('[plugin-integration-core] stock-prep carry confirm: the generation bump after release was refused; the carry stands', {
              code: error && error.code,
              ...(error && error.details && error.details.reason ? { reason: error.details.reason } : {}),
            })
          }
        }
      }
      // Ledger close, AFTER the apply: the carry is the substantive act; the ledger row is its
      // bookkeeping. A typed ledger refusal (e.g. the row was superseded by a newer reconcile)
      // travels beside the applied result as a closed code — never silently swallowed, never
      // allowed to misreport the carry itself as failed.
      const CARRY_APPLIED_MODES = ['carried', 'skipped_already_carried']
      let ledger
      if (decisionId) {
        if (!CARRY_APPLIED_MODES.includes(result.mode)) {
          // Defence in depth: only an actually-applied (or already-applied) carry may close a hold.
          // The executor throws on every other path today, so this is unreachable — which is the
          // point: if a future mode is added, it closes nothing until someone decides it should.
          ledger = { ok: false, code: 'CARRY_NOT_APPLIED' }
        } else {
          try {
            ledger = await confirmCarryConfirmationDecision({
              recordsApi: getMultitableRecordsApi(),
              provisioning: getMultitableProvisioning(),
              targetProjectId,
              permission: 'admin',
              decisionId,
              inputFingerprint,
              // The bind is re-asserted inside the close, over the SAME decision that was applied.
              decision: input.decision,
              confirmedBy: user.id || user.email,
            })
          } catch (error) {
            if (!(error instanceof StockPreparationConfirmationDecisionError)) throw error
            ledger = { ok: false, code: error.code }
          }
        }
      }
      // The audit vocabulary is migration-frozen; a carry confirm resolves a planner exception, so
      // it rides exception_resolve with a fixed operation subtype — the same precedent the
      // confirmation-decision confirm route set. Values-free: counts, mode tokens, booleans.
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'exception_resolve',
        subjectId: decisionId || undefined,
        mode: result.mode,
        actor: user.id || user.email,
        detail: {
          operation: 'stock_preparation_carry_confirm',
          persisted: result.persisted,
          carriedFieldCount: result.carriedFields.length,
          alreadyCarriedFieldCount: result.alreadyCarriedFields.length,
          // The machine write-back column(s) the carry copied / kept (counts only, values-free).
          machineCarriedFieldCount: result.machineCarriedFields.length,
          machineKeptExistingCount: result.machineKeptExistingFields.length,
          ...(ledger ? { ledgerConfirmed: ledger.ok === true } : {}),
          // PR-0: whether the post-release generation bump landed (a written carry only; boolean).
          ...(result.persisted === true ? { generationBumped } : {}),
        },
      })
      return sendOk(res, { ...result, ...(ledger ? { ledger } : {}) })
    },

    // #3751 MVP W4: generation run — engine over confirmed inputs; draft prep lines UPSERT; blocking
    // exceptions create-only (human resolution preserved); run record create-only. `ready` is the
    // server-computed invariant verdict (engine ready AND zero unresolved blocking exceptions).
    async stockPreparationGenerationRun(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_GENERATION_RUN_REQUEST_KEYS, 'STOCK_PREPARATION_GENERATION_RUN_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await runStockPreparationGeneration({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        projectId: input.projectId,
        snapshotBatchId: input.snapshotBatchId,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'generation_run',
        subjectId: result.snapshotBatchId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: {
          status: result.status,
          ready: result.ready,
          unresolvedBlocking: result.unresolvedBlockingExceptionCount,
          linesCreated: result.created.lines,
          linesPatched: result.patched.lines,
          exceptionsCreated: result.created.exceptions,
        },
      })
      return sendOk(res, result, result.created && (result.created.lines + result.created.exceptions + result.created.run) > 0 ? 201 : 200)
    },

    // #3751 MVP W4: single exception resolve — patch EXACTLY the resolution quartet, server-stamped.
    async stockPreparationExceptionResolve(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_EXCEPTION_RESOLVE_REQUEST_KEYS, 'STOCK_PREPARATION_EXCEPTION_RESOLVE_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await resolveStockPreparationException({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        exceptionId: input.exceptionId,
        resolutionAction: input.resolutionAction,
        resolvedBy: user.id || user.email,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'exception_resolve',
        subjectId: result.exceptionId,
        mode: result.mode,
        actor: user.id || user.email,
        detail: { resolutionAction: input.resolutionAction, persisted: result.persisted },
      })
      return sendOk(res, result)
    },

    // #3751 MVP W4: bulk exception resolve — SAME-REASON gate (#3890) refuses mixed exceptionTypes
    // before any patch; bounded id list.
    async stockPreparationExceptionBulkResolve(req, res) {
      const user = requireAccess(req, 'admin')
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_EXCEPTION_BULK_RESOLVE_REQUEST_KEYS, 'STOCK_PREPARATION_EXCEPTION_BULK_RESOLVE_REQUEST_INVALID')
      const tenantId = resolveAuthUserTenantId(req)
      const result = await bulkResolveStockPreparationExceptions({
        context,
        permission: 'admin',
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        exceptionIds: input.exceptionIds,
        resolutionAction: input.resolutionAction,
        resolvedBy: user.id || user.email,
      })
      await audit.append({
        tenantId,
        projectId: input.projectId,
        action: 'exception_bulk_resolve',
        mode: result.mode,
        actor: user.id || user.email,
        detail: { resolutionAction: input.resolutionAction, resolved: result.resolved, skipped: result.skipped, exceptionType: result.exceptionType },
      })
      return sendOk(res, result)
    },

    // #3751 MVP W5: values-free exception queue for view 6 (message text never crosses).
    async stockPreparationExceptionList(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationConfirmReadInput(req, requestQuery(req), VALID_STOCK_PREPARATION_EXCEPTION_LIST_QUERY_KEYS, 'STOCK_PREPARATION_EXCEPTION_LIST_REQUEST_INVALID')
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'CONFIRM_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listStockPreparationExceptions({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        projectId: input.projectId,
        snapshotBatchId: input.snapshotBatchId,
        status: input.status,
        exceptionType: input.exceptionType,
        severity: input.severity,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // #3751 MVP W5: values-free prep-line summary for view 5 (value-bearing detail stays owner-gated).
    async stockPreparationPrepLineList(req, res) {
      requireAccess(req, 'admin')
      const input = stockPreparationConfirmReadInput(req, requestQuery(req), VALID_STOCK_PREPARATION_PREP_LINE_LIST_QUERY_KEYS, 'STOCK_PREPARATION_PREP_LINE_LIST_REQUEST_INVALID')
      const provisioning = context && context.api && context.api.multitable
        ? context.api.multitable.provisioning
        : undefined
      if (!provisioning) {
        throw new HttpRouteError(501, 'CONFIRM_READS_PROVISIONING_API_UNAVAILABLE', 'multitable provisioning API is not available')
      }
      const result = await listStockPreparationPrepLines({
        recordsApi: getMultitableRecordsApi(),
        provisioning,
        targetProjectId: input.targetProjectId,
        projectId: input.projectId,
        snapshotBatchId: input.snapshotBatchId,
        prepStatus: input.prepStatus,
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    // ── 一个项目一张备料表 (S1, ADR adr-stock-prep-project-sheets-20261008 §2 / §4) ─────────────────
    //
    // ORDER: THE PERMISSION GATE FIRST, THEN THE SWITCH, THEN ANY IO. `requireAccess` is a pure read
    // of the authenticated principal, so a caller below the tier is answered 401 / 403 exactly as on
    // every other stock-prep route — the switch never turns a permission refusal into a 404, and the
    // 404 is therefore only ever seen by someone who could use the route if it were on. With the
    // switch off the routes then stop before any IO (404 STOCK_PREPARATION_PROJECT_SHEETS_DISABLED,
    // closed code), which is what makes S1 shippable in a release that leaves the switch off (§8
    // R63). The call-site guard pins this order (gate → switch → first await).
    //
    // TENANT DERIVATION is the board's: the host-vouched operator scope, never `resolveTenantId`.
    // The registry is keyed by that tenant, so ABSENT / ACTIVE / ARCHIVED is only ever a fact about
    // the caller's own tenant.

    async stockPreparationProjectTargetGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      requireProjectSheetsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const projectNo = firstString(requestParams(req).projectNo)
      if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
      }
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const store = requireStockPreparationProjectTargets()
      const canPull = satisfiesStockPrepAccess(listUserPermissions(user), STOCK_PREP_PULL)
      const row = await store.get({ tenantId: scope.tenantId, projectNo })
      if (!row) {
        return sendOk(res, {
          projectNo,
          status: 'absent',
          sheetId: null,
          viewId: null,
          todoViewId: null,
          rowCount: null,
          activeRowCount: null,
          rowCountBounded: null,
          lastPulledAt: null,
          lastPullOutcome: null,
          archivedAt: null,
          may: { create: canPull, archive: false, restore: false },
        })
      }
      const provisioning = getMultitableProvisioning()
      const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
      const handles = projectSheetViewHandles({ provisioning, projectId: targetProjectId, objectId: row.objectId })
      // Row facts counted IN THIS PROJECT'S SHEET (pull-target-scan.cjs), through the binding the
      // overlay would resolve — bounded like the board's count, `null` when the scan cannot run.
      let rowFacts = null
      try {
        const binding = await buildProjectTargetBinding({ provisioning, projectId: targetProjectId, target: row })
        const scan = await scanPullTargetProjects(getMultitableRecordsApi(), { sheetId: row.sheetId, objectId: row.objectId }, binding, projectNo, { cache: (await projectDirectoryScanContext(scope.tenantId)).cache })
        rowFacts = scan && scan.ready ? scan : null
      } catch (error) {
        rowFacts = null
      }
      return sendOk(res, {
        projectNo,
        status: row.status,
        sheetId: row.sheetId,
        viewId: handles.viewId,
        todoViewId: handles.todoViewId,
        rowCount: rowFacts ? rowFacts.rowCount : null,
        activeRowCount: rowFacts ? rowFacts.activeRowCount : null,
        rowCountBounded: rowFacts ? rowFacts.bounded === true : null,
        lastPulledAt: row.lastPullAt,
        lastPullOutcome: row.lastPullOutcome,
        archivedAt: row.archivedAt,
        may: {
          create: false,
          archive: canPull && row.status === 'active',
          restore: canPull && row.status === 'archived',
        },
      })
    },

    // CREATE + REGISTER + GRANT. R-35's named exception to R-11: a PULLER provisions ONE sheet, from
    // the frozen template, with every identifier derived server-side and an EMPTY request body.
    // Ordering: switch → gate → body/number shape → scope → audit vocabulary probe (migration 088)
    // → registry read, then ONE of two legs:
    //   create — customer-pack PLAN + PRE-FLIGHT + tenant-claim door (S2, reads only; every refusal
    //            decidable without the sheet) → cap (pre-count, so nothing is provisioned past it) →
    //            provision → customer-pack INSTALL (S2) → register (E1: the store re-checks the cap
    //            under a per-tenant advisory lock, in the same transaction as its insert) → audit →
    //            grant → audit;
    //   replay — grant → audit FIRST (healed whatever the packs do), then the pack heal → audit.
    // A race partner's insert is arbitrated by the registry's unique index (the store maps 23505
    // to 409).
    //
    // S2 (ADR §2 「客户包」, register R-36): the deployment's customer pack is installed onto the new
    // sheet BEFORE the registry row is written, and every refusal decidable without the sheet is
    // asked BEFORE the sheet is provisioned. So a repeating refusal (no field-permission port, a
    // role deleted on the host, a claimless login for a write-scope pack, a band no pack covers)
    // provisions nothing; only a genuine mid-install host failure can leave a provisioned,
    // unregistered sheet — at most ONE per project number (ensure-if-absent by the derived objectId),
    // reused by the retry, which is the same POST, and not counted by the 200 cap until registered.
    // The 200 replay heals an already registered sheet the same way.
    async stockPreparationProjectTargetCreate(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      normalizeStockPreparationConfirmBody(requestBody(req), VALID_EMPTY_REQUEST_KEYS, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID')
      const projectNo = firstString(requestParams(req).projectNo)
      if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
      }
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const store = requireStockPreparationProjectTargets()
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION, '088', tenantId)
      // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
      const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
      const actor = user.id || user.email
      const existing = await store.get({ tenantId, projectNo })
      if (existing && existing.status === 'archived') {
        throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'this project\'s stock-preparation sheet is archived; restore it instead of creating a second one', { field: 'projectNo' })
      }
      const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
      // G1 — the host grant is ON CONFLICT DO NOTHING, so running it again heals a grant that failed
      // after the row was registered and never adds a second permission row. Server-configured roles
      // only; a refusal from the host propagates.
      const healGrant = async (target) => {
        const outcome = await grantProjectSheetRoles({
          provisioning,
          projectId: targetProjectId,
          sheetId: target.sheetId,
          objectId: target.objectId,
          roleIds: resolveProjectSheetGrantRoleIds(process.env),
          actorId: actor,
        })
        if (outcome.attempted) {
          await audit.append({
            tenantId,
            projectId: projectNo,
            action: STOCK_PREPARATION_PROJECT_TARGET_GRANT_AUDIT_ACTION,
            subjectId: target.sheetId,
            mode: outcome.granted > 0 ? 'granted' : 'already_granted',
            actor,
            detail: { roleCount: outcome.roleCount, granted: outcome.granted, alreadyGranted: outcome.alreadyGranted },
          })
        }
        return outcome
      }
      // S2 — WHICH CUSTOMER PACKS THE SHEET MUST CARRY. The DEPLOYMENT's own action, read as an
      // env-binding probe ('readiness' is never overlaid by the registry): its env target objectId
      // keys the install ledger, its declared `extensionFieldIds` is the band the packs must cover.
      // A deployment without the pull action configured has no band and no env object, so there is
      // nothing to carry over; any OTHER lookup failure propagates before anything is provisioned.
      // Server config only — the request body is the empty allowlist above.
      const planPacks = async () => {
        let deploymentAction = null
        try {
          deploymentAction = await tableActions.getTableAction({
            actionId: PLM_STOCK_PREPARATION_ACTION_ID,
            tenantId,
            targetPurpose: 'readiness',
          })
        } catch (error) {
          const code = error && error.code
          if (code !== 'TABLE_ACTION_NOT_CONFIGURED' && code !== 'TABLE_ACTION_NOT_FOUND') throw error
          deploymentAction = null
        }
        return planProjectSheetCustomerPacks({
          tenantId,
          projectId: targetProjectId,
          deploymentObjectId: deploymentAction && deploymentAction.target ? deploymentAction.target.objectId : null,
          extensionFieldIds: deploymentAction ? deploymentAction.extensionFieldIds : undefined,
          packCatalog: customerPackCatalog,
          packInstallStore: stockPreparationPackInstalls,
        })
      }
      const installPacks = (plan, objectId) => installProjectSheetCustomerPacks({
        plan,
        provisioning,
        projectId: targetProjectId,
        tenantId,
        projectNo,
        objectId,
        packInstallStore: stockPreparationPackInstalls,
        fieldPermissions: stockPreparationFieldPermissions,
        tenantClaimVerified: scope.tenantClaimVerified === true,
        logger: routeLogger,
      })
      let registered = existing
      let created = false
      let provisioned = null
      let packs = null
      let grant = null
      if (registered) {
        // THE 200 REPLAY. The G1 grant heal runs FIRST and on its own (S2 fix round 1): a pack plan
        // or install refusal below must not leave the role grant unhealed. Then the pack heal — a
        // pack missing from the sheet's own ledger, at an older version, or whose `ext_` columns the
        // field-existence probe no longer finds is (re)installed; one already in place costs no
        // host write.
        //
        // S4 fix round 1 (R-38): the `existing` read above is OUTSIDE the tenant lock, and an archive
        // can commit after it. So the heal runs inside `withActiveRowLocked`: the registry row is
        // re-read under the SAME per-tenant advisory lock archive / restore take, an archived row
        // refuses 409 STOCK_PREPARATION_PROJECT_ARCHIVED before any grant or pack write, and the lock
        // is held across the heal so an archive arriving meanwhile waits for it.
        if (typeof store.withActiveRowLocked !== 'function') {
          throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot re-check a registered sheet under its lock here')
        }
        const healed = await store.withActiveRowLocked({ tenantId, projectNo }, async (locked) => {
          const lockedGrant = await healGrant(locked)
          const replayPlan = await planPacks()
          const lockedPacks = await installPacks(replayPlan, locked.objectId)
          return { row: locked, grant: lockedGrant, packs: lockedPacks }
        })
        registered = healed.row
        grant = healed.grant
        packs = healed.packs
      } else {
        // THE CREATE. Every refusal decidable without the sheet comes BEFORE provisioning (S2 fix
        // round 1, the cap boundary): band coverage, the installer's own sheet-independent
        // pre-flight per pack, and the tenant-claim door for write-scope packs. See the ordering
        // note above this handler.
        const createPlan = await planPacks()
        await preflightProjectSheetCustomerPacks({
          plan: createPlan,
          provisioning,
          fieldPermissions: stockPreparationFieldPermissions,
          tenantClaimVerified: scope.tenantClaimVerified === true,
        })
        // THE CAP counts archived rows too (§6: an archived sheet is a live sheet).
        const registeredCount = await store.count({ tenantId })
        if (registeredCount >= MAX_PROJECT_TARGETS_PER_TENANT) {
          throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_TARGET_LIMIT', `this tenant already has ${MAX_PROJECT_TARGETS_PER_TENANT} registered stock-preparation project sheets (archived included)`, { limit: MAX_PROJECT_TARGETS_PER_TENANT })
        }
        // Ensure-if-absent by the DERIVED objectId: a retry after a mid-install failure reuses this
        // one table, so a project number can never own two.
        provisioned = await provisionProjectSheet({
          context,
          projectId: targetProjectId,
          tenantId,
          projectNo,
          env: process.env,
        })
        // S2: INSTALL BEFORE REGISTER — see the ordering note above this handler.
        packs = await installPacks(createPlan, provisioned.objectId)
        provisioned = { ...provisioned, pullBatchBand: await pullBatchInstall.bornReadyBestEffort(pullBatchBirthDepsFor({ tenantId, projectNo, provisioned, createPlan, actor })) }
        registered = await store.create({
          tenantId,
          projectNo,
          sheetId: provisioned.sheetId,
          objectId: provisioned.objectId,
          createdBy: actor,
          // E1: the cap is enforced by the store under its lock; this pre-count above only keeps a
          // sheet from being provisioned for a tenant that is visibly at the cap.
          maxPerTenant: MAX_PROJECT_TARGETS_PER_TENANT,
        })
        created = true
        await audit.append({
          tenantId,
          projectId: projectNo,
          action: STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION,
          subjectId: registered.sheetId,
          mode: provisioned.created ? 'sheet_created' : 'sheet_adopted',
          actor,
          detail: {
            fillViewCreated: Boolean(provisioned.fillView && provisioned.fillView.created === true),
            todoViewCreated: provisioned.todoView.created === true,
            ownBaseSource: provisioned.ownBaseSource || 'unknown',
            // B (awaiting owner): the PLM columns marked read-only for people at create (counts only).
            plmLockMarkedFieldCount: provisioned.plmColumnLock.marked,
            plmLockAlreadyMarkedFieldCount: provisioned.plmColumnLock.alreadyMarked,
            plmLockMissingFieldCount: provisioned.plmColumnLock.missing,
          },
        })
      }
      // S2: the pack install is audited under the EXISTING `project_target_create` action (it is
      // the part of creating the sheet that makes it usable), with its own closed mode — no new
      // vocabulary migration. Written only when a pack actually landed (installed or reinstalled);
      // values-free: counts, and the pack ids (deployment slugs) as a version count map.
      const landedPackCount = packs ? packs.installedPackCount + packs.reinstalledPackCount : 0
      if (landedPackCount > 0) {
        const packVersions = {}
        for (const entry of packs.packs) {
          if (entry.outcome === 'installed' || entry.outcome === 'reinstalled') packVersions[entry.packId] = entry.packVersion
        }
        await audit.append({
          tenantId,
          projectId: projectNo,
          action: STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION,
          subjectId: registered.sheetId,
          mode: 'customer_pack_installed',
          actor,
          detail: {
            installedPackCount: packs.installedPackCount,
            reinstalledPackCount: packs.reinstalledPackCount,
            alreadyInstalledPackCount: packs.alreadyInstalledPackCount,
            notInCatalogPackCount: packs.notInCatalogPackCount,
            declaredExtensionFieldCount: packs.declaredExtensionFieldCount,
            createdFieldCount: packs.packs.reduce((total, entry) => total + entry.createdFieldCount, 0),
            stampedFieldCount: packs.packs.reduce((total, entry) => total + entry.stampedFieldCount, 0),
            packVersions,
          },
        })
      }
      // G1 on the CREATE leg — after the registry row exists (the replay leg healed it above).
      if (!grant) grant = await healGrant(registered)
      // S3 fix round 1 (R6 / R1 / R5): with a project registered, the PULL tier provisions the read-only
      // overview if it is absent (+ its G1 READ grant), then this project's overview row is written. Both
      // best-effort and AFTER every registry lock is released — the create's answer is the project sheet.
      const overviewOutcome = await ensureProjectOverviewBestEffort({ audit, tenantId, projectId: targetProjectId, actor })
      await updateProjectOverviewRowBestEffort(tenantId, projectNo, { recount: true })
      const handles = projectSheetViewHandles({ provisioning, projectId: targetProjectId, objectId: registered.objectId })
      return sendOk(res, {
        projectNo,
        status: registered.status,
        created,
        sheetId: registered.sheetId,
        objectId: registered.objectId,
        viewId: handles.viewId,
        todoViewId: handles.todoViewId,
        grant: {
          attempted: grant.attempted,
          skipped: grant.skipped,
          roleCount: grant.roleCount,
          granted: grant.granted,
          alreadyGranted: grant.alreadyGranted,
        },
        // S2: what the customer-pack carry-over did, as counts (values-free).
        customerPacks: {
          planned: packs ? packs.packs.length : 0,
          installed: packs ? packs.installedPackCount : 0,
          reinstalled: packs ? packs.reinstalledPackCount : 0,
          alreadyInstalled: packs ? packs.alreadyInstalledPackCount : 0,
          notInCatalog: packs ? packs.notInCatalogPackCount : 0,
        },
        ...(provisioned ? { todoView: { created: provisioned.todoView.created === true, skipped: provisioned.todoView.skipped || null } } : {}),
        // G1 field defect (R67): the contract option sets the create leg wrote onto the sheet (counts only).
        ...(provisioned ? { options: { synced: provisioned.options.synced, skipped: provisioned.options.skipped } } : {}),
        // B (awaiting owner): the PLM columns the create leg marked read-only for people (counts only).
        ...(provisioned ? { plmColumnLock: { marked: provisioned.plmColumnLock.marked, alreadyMarked: provisioned.plmColumnLock.alreadyMarked, missing: provisioned.plmColumnLock.missing } } : {}),
        ...(provisioned && provisioned.pullBatchBand ? { pullBatchBand: provisioned.pullBatchBand } : {}),
        // S3 fix round 1 (R6): what the overview leg did, values-free (`code` is a closed error code).
        overview: { ensured: overviewOutcome.ensured, created: overviewOutcome.created, code: overviewOutcome.code },
      }, created ? 201 : 200)
    },

    // ── 一个项目一张备料表 S4 (ADR §6, register R-38): ARCHIVE AND RESTORE ───────────────────────────
    //
    // 归档代替删除 (Q2). Both routes change ONE registry row (status + its outcome columns) and append
    // ONE audit row — nothing else. The sheet is never soft- or hard-deleted, renamed or re-granted;
    // its rows, the confirmation ledger and the handoff cursor are untouched; so neither route makes a
    // single host call (no provisioning, no records, no grant port). What archiving DOES change is how
    // every OTHER route resolves this project: the overlay answers 409 ARCHIVED to every write-purpose
    // lookup and keeps serving reads (§6 route table), and the scheduled pull skips it.
    //
    // ORDER, pinned by the call-site guard exactly as for the S1 routes: the PULL gate (S0's tier;
    // `stock-prep:admin` and the platform admin pass through the ladder) → the switch → the request
    // (pure: body allowlist + `confirmProjectNo` must repeat the path number) → the host-vouched
    // scope → the store → the audit vocabulary probe → the transition (one transaction, the tenant's
    // advisory lock, the row FOR UPDATE, a typed 409 when the precondition fails) → the audit row.
    //
    // KNOWN LIMIT, the same as the create's (R-35 (a)): the audit append runs after the transition's
    // transaction has committed; an append that fails leaves the transition in place, unaudited, and
    // the request answers the append's error.
    async stockPreparationProjectTargetArchive(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      const projectNo = stockPreparationProjectTargetLifecycleRequest(req)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const store = requireStockPreparationProjectTargetLifecycle()
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_TARGET_ARCHIVE_AUDIT_ACTION, '088', tenantId)
      const actor = user.id || user.email
      const archived = await store.archive({ tenantId, projectNo, actorId: actor })
      await audit.append({
        tenantId,
        projectId: projectNo,
        action: STOCK_PREPARATION_PROJECT_TARGET_ARCHIVE_AUDIT_ACTION,
        subjectId: archived.sheetId,
        mode: 'archived',
        actor,
        detail: { fromStatus: 'active', toStatus: 'archived' },
      })
      // S3 fix round 1 (R5): the overview row moves to 「已归档」 now, not on the next refresh. Best-effort.
      await updateProjectOverviewRowBestEffort(tenantId, projectNo)
      return sendOk(res, stockPreparationProjectTargetLifecycleResponse(projectNo, archived))
    },

    // RESTORE. archived → active, then the web runs the ordinary re-pull flow (ADR §4: 「恢复并重新拉取」).
    // No second sheet can appear: the sheet id is derived and archiving never touched the sheet. The
    // 200 cap is not re-checked — the row was counted while archived (§6).
    async stockPreparationProjectTargetRestore(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      const projectNo = stockPreparationProjectTargetLifecycleRequest(req)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const store = requireStockPreparationProjectTargetLifecycle()
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_TARGET_RESTORE_AUDIT_ACTION, '088', tenantId)
      const actor = user.id || user.email
      const restored = await store.restore({ tenantId, projectNo, actorId: actor })
      await audit.append({
        tenantId,
        projectId: projectNo,
        action: STOCK_PREPARATION_PROJECT_TARGET_RESTORE_AUDIT_ACTION,
        subjectId: restored.sheetId,
        mode: 'restored',
        actor,
        detail: { fromStatus: 'archived', toStatus: 'active' },
      })
      // S3 fix round 1 (R5): the overview row leaves 「已归档」 now. Best-effort.
      await updateProjectOverviewRowBestEffort(tenantId, projectNo)
      return sendOk(res, stockPreparationProjectTargetLifecycleResponse(projectNo, restored))
    },

    // ── 备料分批拉取第一期 step 3 PR B — THE PILOT MARKER (plan §5.1, §7 G5 / G7, §9.4, §9.5 U05) ───────
    //
    // GET: the project's pilot state and its values-free readiness (check ids + booleans), so an admin
    // sees WHICH condition is still missing before pressing anything. stock-prep:admin (R-53 ②), the
    // switch (404 DISABLED, zero IO), the query allowlist, the host-vouched scope, the registry, then the
    // registry read (ABSENT answers 200 absent) and — for an ACTIVE row only — the readiness probes
    // (reads only: no host write, no lock write, no audit row).
    async stockPreparationProjectPilotGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const projectNo = firstString(requestParams(req).projectNo)
      if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
      }
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const store = requireStockPreparationProjectPilot()
      const pilotRow = await readStockPreparationProjectPilotRow(store, { tenantId, projectNo })
      if (!pilotRow) {
        return sendOk(res, { projectNo, status: 'absent', pilot: null, readiness: null, may: { enable: false } })
      }
      if (pilotRow.status !== 'active') {
        return sendOk(res, { projectNo, status: pilotRow.status, pilot: publicStockPreparationPilot(pilotRow), readiness: null, may: { enable: false } })
      }
      const { readiness } = await evaluateStockPreparationProjectPilotReadiness({
        tenantId,
        workspaceId: firstString(input.workspaceId),
        projectNo,
        pilotRow,
        store,
      })
      return sendOk(res, {
        projectNo,
        status: pilotRow.status,
        pilot: publicStockPreparationPilot(pilotRow),
        readiness,
        may: { enable: readiness.ready && pilotRow.pilot !== true },
      })
    },

    // 批次标识 BI-1b (design §8.7; register R-65) — THE PULL-BATCH STATUS (its own handler; P-6). Guard chain = the pilot
    // GET: stock-prep:admin -> the project-sheets switch (404, zero IO) -> the closed query keys -> the project number ->
    // the host-vouched scope (a tenantless platform admin is refused) -> the registry row (ABSENT / ARCHIVED answer 200
    // with `ready: false`) -> the READ target walled to the tenant -> reads only. Echoes only the caller's own projectNo.
    async stockPreparationProjectPullBatchGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const projectNo = firstString(requestParams(req).projectNo)
      if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
      }
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const enabled = pullBatchLanes.stockPrepPullBatchEnabled()
      const store = requireStockPreparationProjectPilot()
      const row = await readStockPreparationProjectPilotRow(store, { tenantId, projectNo })
      if (!row || row.status !== 'active') {
        return sendOk(res, { projectNo, status: row ? row.status : 'absent', switchOn: enabled, ready: false, reasons: [] })
      }
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
        tenantId,
        workspaceId: firstString(input.workspaceId),
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        projectNo,
        targetPurpose: 'read',
      }))
      await assertResolvedProjectTargetTenancy(action, tenantId)
      const status = await pullBatchStatus.readPullBatchStatus(pullBatchStatusDepsFor({ tenantId, projectNo, target: action.target, enabled }))
      return sendOk(res, { projectNo, status: 'active', ...status })
    },

    // ── Batch-refresh step 6d-1b (S6-5; step-6 design §6.5 as rebaselined; register R-91) — THE CENSUS AND THE REMNANT
    // ACKNOWLEDGEMENT. Guard chain for all four: stock-prep:admin -> the project-sheets switch (404, zero IO) -> the closed
    // keys and every pure check -> the host-vouched scope (ADMIN tier; a tenantless platform admin is refused) -> the audit
    // vocabulary probe -> reads / the one transaction.
    //
    // The tenant-wide census: the registry in creation order, one page (ordinals stable across pages), each row through
    // the walled project read; the audit row (counts only) before the answer.
    async stockPreparationSheetCensusList(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const audits = stockPreparationRemnantAcknowledgement.SHEET_CENSUS_AUDIT
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_SHEET_CENSUS_QUERY_KEYS, stockPreparationRemnantAcknowledgement.REMNANT_ACKNOWLEDGEMENT_ERROR_CODES.REQUEST_INVALID)
      const page = stockPreparationRemnantAcknowledgement.normalizeCensusQuery(input)
      const audit = requireStockPreparationAudit()
      const registry = requireStockPreparationProjectTargets()
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
        requiredTier: STOCK_PREP_ADMIN,
      })
      await requireStockPreparationAuditVocabulary(audit, audits.readAction, audits.readMigration, scope.tenantId)
      const registryRows = await registry.list({ tenantId: scope.tenantId })
      const rows = Array.isArray(registryRows) ? registryRows.filter((row) => row && row.tenantId === scope.tenantId) : []
      const items = []
      for (const [index, registryRow] of rows.slice(page.cursor, page.cursor + page.limit).entries()) {
        items.push(await stockPreparationCensusRowOf(scope.tenantId, registryRow, page.cursor + index + 1))
      }
      const answer = stockPreparationRemnantAcknowledgement.censusPageAnswer({ items, total: rows.length, cursor: page.cursor, limit: page.limit })
      await audit.append({
        tenantId: scope.tenantId,
        action: audits.readAction,
        actor: scope.actorId,
        mode: audits.modes.censusRead,
        detail: { ...stockPreparationRemnantAcknowledgement.censusListAuditDetail(answer), tenantClaimVerified: scope.tenantClaimVerified === true },
      })
      return sendOk(res, answer)
    },

    // One project: the READ target (an archived project answers too), the tenant wall, the walled project read, the
    // strict pack read, the census with its private handles, the governed token and the rulings; audited before the answer.
    async stockPreparationProjectSheetCensusGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const audits = stockPreparationRemnantAcknowledgement.SHEET_CENSUS_AUDIT
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID')
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      const audit = requireStockPreparationAudit()
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
        requiredTier: STOCK_PREP_ADMIN,
      })
      const tenantId = scope.tenantId
      await requireStockPreparationAuditVocabulary(audit, audits.readAction, audits.readMigration, tenantId)
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
        tenantId,
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        projectNo,
        targetPurpose: 'read',
      }))
      await assertResolvedProjectTargetTenancy(action, tenantId)
      // S6-5b: the key columns, after the wall and before the rows; refused BEFORE the audit row (no census answered).
      const rows = await readStockPreparationCensusRows(tenantId, action, projectNo, {}, stockPreparationCensusKeyFieldsGuard(tenantId, action))
      let humanFieldIds
      try {
        humanFieldIds = await readStockPreparationCensusHumanFieldIds(tenantId, action)
      } catch (error) {
        throw new HttpRouteError(503, stockPreparationRemnantAcknowledgement.REMNANT_ACKNOWLEDGEMENT_ERROR_CODES.PACK_UNREADABLE, 'the pack columns of this sheet could not be read; the census is not answered from the template alone', { reason: 'pack_unreadable', partial: false })
      }
      const census = stockPreparationRemnantAcknowledgement.projectCensusOf(rows, { tenantId, projectNo, humanFieldIds })
      const sheetId = action.target.sheetId
      const answer = stockPreparationRemnantAcknowledgement.projectCensusAnswer({
        projectNo,
        registryStatus: action.projectTarget && typeof action.projectTarget.status === 'string' ? action.projectTarget.status : 'active',
        census,
        governed: await readStockPreparationCensusGoverned(tenantId, projectNo, sheetId),
        rulings: await readStockPreparationCensusRulings({ tenantId, sheetId, projectNo }),
      })
      await audit.append({
        tenantId,
        action: audits.readAction,
        actor: scope.actorId,
        mode: audits.modes.censusRead,
        detail: { ...stockPreparationRemnantAcknowledgement.projectCensusAuditDetail(answer), tenantClaimVerified: scope.tenantClaimVerified === true },
      })
      return sendOk(res, answer)
    },

    // RECORD one acknowledgement: every pure check (the closed keys, the typed number, the body) first; the ledger and the
    // in-transaction audit (501 by name); the scope; the 066 probe; the WRITE target (an archived project is 409); the
    // tenant wall; the RE-PROOF on a fresh project read (409 NOT_PRESENT); then the store's ONE transaction (row + audit).
    async stockPreparationProjectRemnantAcknowledge(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const audits = stockPreparationRemnantAcknowledgement.SHEET_CENSUS_AUDIT
      const invalid = stockPreparationRemnantAcknowledgement.REMNANT_ACKNOWLEDGEMENT_ERROR_CODES.REQUEST_INVALID
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REMNANT_ACKNOWLEDGEMENT_KEYS, invalid)
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      if (firstString(input.confirmProjectNo) !== projectNo) {
        throw new HttpRouteError(400, invalid, 'confirmProjectNo must repeat the project number of the path', { field: 'confirmProjectNo' })
      }
      const body = stockPreparationRemnantAcknowledgement.normalizeAcknowledgementBody(input)
      const store = requireStockPreparationComponentRulingStore()
      const audit = requireStockPreparationAuditWithin()
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
        requiredTier: STOCK_PREP_ADMIN,
      })
      const tenantId = scope.tenantId
      const row = await withProjectWriterActivity(tenantId, projectNo, async () => {
        await requireStockPreparationAuditVocabulary(audit, audits.decisionAction, audits.decisionMigration, tenantId)
        const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
          tenantId,
          actionId: PLM_STOCK_PREPARATION_ACTION_ID,
          projectNo,
          targetPurpose: 'write',
        }))
        await assertResolvedProjectTargetTenancy(action, tenantId)
        // S6-5b (review of #6886): the re-proof runs behind the same key-column guard — a sheet that lost a key column is
        // refused before its rows are read and before anything is recorded.
        const rows = await readStockPreparationCensusRows(tenantId, action, projectNo, {}, stockPreparationCensusKeyFieldsGuard(tenantId, action))
        const census = stockPreparationRemnantAcknowledgement.projectCensusOf(rows, { tenantId, projectNo })
        stockPreparationRemnantAcknowledgement.assertRemnantPresent(census, body.componentHandle)
        return store.recordRemnantAcknowledgement({
          tenantId,
          sheetId: action.target.sheetId,
          projectNo,
          componentDigest: body.componentHandle,
          basis: body.basis,
          runbookRef: body.runbookRef,
          recordedBy: scope.actorId,
          auditWithin: remnantAcknowledgementAuditWithin(audit, scope),
        })
      })
      return sendOk(res, stockPreparationRemnantAcknowledgement.acknowledgementAnswer(row, { created: true }), 201)
    },

    // REVOKE one acknowledgement: the pure checks, the ledger and the in-transaction audit, the scope, the 066 probe, the
    // WRITE target and the tenant wall, then the store's ONE transaction (row FOR UPDATE, compare-and-set, audit).
    async stockPreparationProjectRemnantAcknowledgementRevoke(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const audits = stockPreparationRemnantAcknowledgement.SHEET_CENSUS_AUDIT
      const invalid = stockPreparationRemnantAcknowledgement.REMNANT_ACKNOWLEDGEMENT_ERROR_CODES.REQUEST_INVALID
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REMNANT_REVOKE_KEYS, invalid)
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      if (firstString(input.confirmProjectNo) !== projectNo) {
        throw new HttpRouteError(400, invalid, 'confirmProjectNo must repeat the project number of the path', { field: 'confirmProjectNo' })
      }
      const body = stockPreparationRemnantAcknowledgement.normalizeRevokeBody(input, firstString(requestParams(req).acknowledgementId))
      const store = requireStockPreparationComponentRulingStore()
      const audit = requireStockPreparationAuditWithin()
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
        requiredTier: STOCK_PREP_ADMIN,
      })
      const tenantId = scope.tenantId
      const row = await withProjectWriterActivity(tenantId, projectNo, async () => {
        await requireStockPreparationAuditVocabulary(audit, audits.decisionAction, audits.decisionMigration, tenantId)
        const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
          tenantId,
          actionId: PLM_STOCK_PREPARATION_ACTION_ID,
          projectNo,
          targetPurpose: 'write',
        }))
        await assertResolvedProjectTargetTenancy(action, tenantId)
        return store.revokeRemnantAcknowledgement({
          tenantId,
          sheetId: action.target.sheetId,
          projectNo,
          rulingId: body.acknowledgementId,
          runbookRef: body.runbookRef,
          revokedBy: scope.actorId,
          auditWithin: remnantAcknowledgementAuditWithin(audit, scope),
        })
      })
      return sendOk(res, stockPreparationRemnantAcknowledgement.acknowledgementAnswer(row, { created: false }))
    },

    // ── 批次标识 BI-7 — THE PULL-BATCH SETTINGS (design §5.5 / §7.1 / §11; rulings C2 / C6 / C8 / C10 / C12; register
    // R-65). Three handlers of their own; the bodies, answers and the audit adapter live in
    // lib/stock-preparation-pull-batch-settings.cjs. Every one: stock-prep:admin -> both switches (404 SETTINGS_DISABLED,
    // zero IO) -> … -> the host-vouched operator scope (a tenantless platform admin is refused) -> the ledger store.
    //
    // GET: the query allowlist, the ledger store (501 unwired), the registry, the scope; then three reads (the tenant
    // default, the tenant's captured sheet rows, the registry) and no audit row.
    async stockPreparationPullBatchSettingsGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireStockPreparationPullBatchSettingsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const ledger = pullBatchSettings.requirePullBatchSettingsStore(stockPreparationPullBatchStore)
      const projectTargets = requireStockPreparationProjectTargets()
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const tenant = await ledger.readTenantSettings({ tenantId })
      const ledgerRows = await ledger.listSheetSettings({ tenantId })
      const registryRows = await projectTargets.list({ tenantId })
      return sendOk(res, pullBatchSettings.pullBatchSettingsAnswer({ tenant, ledgerRows, registryRows }))
    },

    // POST (the tenant default): the audit store with its in-transaction append (501 without one), the ledger store
    // (501), the closed body (pure: 400 CONFIG_INVALID naming the field), the scope, the 088 vocabulary probe; a no-op
    // (same version, same values) answers written:false with no write and no audit; otherwise the store's
    // compare-and-set write with its audit row on the same transaction (409 SETTINGS_VERSION_CONFLICT on a stale read).
    async stockPreparationPullBatchSettingsSet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireStockPreparationPullBatchSettingsEnabled()
      const audit = requireStockPreparationAudit()
      if (typeof audit.appendWithin !== 'function') {
        throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store cannot write inside the pull-batch settings transaction; the settings are not changed without their audit row')
      }
      const ledger = pullBatchSettings.requirePullBatchSettingsStore(stockPreparationPullBatchStore)
      const { expectedVersion, patch } = pullBatchSettings.parseTenantSettingsRequest(requestBody(req))
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      await requireStockPreparationAuditVocabulary(audit, pullBatchSettings.PULL_BATCH_SETTINGS_AUDIT.settingsAction, pullBatchSettings.PULL_BATCH_SETTINGS_AUDIT.settingsMigration, tenantId)
      const current = await ledger.readTenantSettings({ tenantId })
      if (pullBatchSettings.tenantSettingsEditIsNoop(current, expectedVersion, patch)) {
        return sendOk(res, { tenant: pullBatchSettings.publicTenantSettings(current), written: false, changedKeys: [] })
      }
      const auditWithin = pullBatchSettings.pullBatchSettingsAuditWithin({ audit, tenantId, actor: user.id || user.email })
      const written = await ledger.writeTenantSettings({ tenantId, expectedVersion, patch, auditWithin })
      pullBatchSettings.assertSettingsAudited(auditWithin)
      return sendOk(res, {
        tenant: pullBatchSettings.publicTenantSettings(written),
        written: true,
        changedKeys: pullBatchSettings.changedSettingKeys(current.settings, patch),
      })
    },

    // POST (one captured sheet): the audit store (501), the ledger store (501), the path's project number and the closed
    // body with its typed confirmation (pure: 400 CONFIRM_MISMATCH / CONFIG_INVALID; landing / placement are refused —
    // install-time values), the scope, the registry (501 without its lock), the 088 vocabulary probe, ABSENT / ARCHIVED
    // (409); then UNDER the registry's per-tenant row lock (an archive committing meanwhile is the same 409) the sheet's
    // ledger row is read (the no-op check) and the store's edit runs: no ledger row 409 SETTINGS_NOT_CAPTURED, a sheet
    // that carries a batch label 409 CONFIG_LOCKED { locked }, a stale read 409 SETTINGS_VERSION_CONFLICT; the audit row
    // (project_id = the path's project number, never in the detail) commits with the edit.
    async stockPreparationProjectPullBatchSettingsSet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireStockPreparationPullBatchSettingsEnabled()
      const audit = requireStockPreparationAudit()
      if (typeof audit.appendWithin !== 'function') {
        throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store cannot write inside the pull-batch settings transaction; the settings are not changed without their audit row')
      }
      const ledger = pullBatchSettings.requirePullBatchSettingsStore(stockPreparationPullBatchStore)
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      const { expectedVersion, patch } = pullBatchSettings.parseSheetSettingsRequest(requestBody(req), projectNo)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const projectTargets = requireStockPreparationProjectTargets()
      if (typeof projectTargets.withActiveRowLocked !== 'function') {
        throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot re-check a registered sheet under its lock here')
      }
      await requireStockPreparationAuditVocabulary(audit, pullBatchSettings.PULL_BATCH_SETTINGS_AUDIT.settingsAction, pullBatchSettings.PULL_BATCH_SETTINGS_AUDIT.settingsMigration, tenantId)
      const archivedRefusal = () => new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'this project\'s stock-preparation sheet is archived; restore it before changing its pull-batch settings', { field: 'projectNo' })
      const registered = await projectTargets.get({ tenantId, projectNo })
      if (!registered) {
        throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'this project has no registered stock-preparation sheet in your tenant', { field: 'projectNo' })
      }
      if (registered.status !== 'active') throw archivedRefusal()
      const auditWithin = pullBatchSettings.pullBatchSettingsAuditWithin({ audit, tenantId, actor: user.id || user.email, projectNo })
      let outcome
      try {
        outcome = await projectTargets.withActiveRowLocked({ tenantId, projectNo }, async (locked) => {
          const state = await ledger.readSheetState({ tenantId, sheetId: locked.sheetId, projectNo })
          if (pullBatchSettings.sheetSettingsEditIsNoop(state.sheet, expectedVersion, patch)) {
            return { row: locked, sheet: pullBatchSettings.ledgerRowOfSheetState(state.sheet), written: false }
          }
          const sheet = await ledger.setSheetSettings({ tenantId, sheetId: locked.sheetId, projectNo, expectedVersion, patch, auditWithin })
          return { row: locked, sheet, written: true }
        })
      } catch (error) {
        // An archive that committed after the read above: the lock's re-read refuses it — in this route's words.
        if (error && error.code === 'STOCK_PREPARATION_PROJECT_ARCHIVED') throw archivedRefusal()
        throw error
      }
      if (outcome.written) pullBatchSettings.assertSettingsAudited(auditWithin)
      return sendOk(res, { sheet: pullBatchSettings.pullBatchSheetAnswer(outcome.sheet, outcome.row), written: outcome.written })
    },

    // 批次标识 BI-2 (design §8.1-§8.6; register R-65) — THE PER-SHEET INSTALL (its own handler; the logic is the install
    // library's). Guard chain: stock-prep:admin -> the project-sheets switch (404, zero IO) -> the closed body (pure) -> the
    // pull-batch switch for install / abort (409 DISABLED, zero IO; dry_run then reads the host only) -> the project number
    // and its typed repetition -> services -> the host-vouched scope (a tenantless platform admin is refused) -> the 088
    // audit vocabulary (install / abort) -> the registry row (ABSENT / ARCHIVED 409) -> the WRITE target walled to the
    // tenant, a project sheet and the registry's own -> the ledger probe (switch on). Never echoes the project number.
    async stockPreparationProjectPullBatchInstall(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const body = pullBatchInstall.normalizePullBatchInstallBody(requestBody(req))
      const enabled = pullBatchLanes.stockPrepPullBatchEnabled()
      const writes = body.mode !== 'dry_run'
      if (writes && !enabled) {
        throw new HttpRouteError(409, 'STOCK_PREP_PULL_BATCH_DISABLED', 'the pull-batch switch is off; nothing was installed or aborted', { partial: false })
      }
      const projectNo = firstString(requestParams(req).projectNo)
      if (!projectNo || !isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID', 'projectNo is required and must be a plain project number', { field: 'projectNo' })
      }
      if (body.confirmProjectNo !== projectNo) {
        throw new HttpRouteError(409, 'STOCK_PREP_PULL_BATCH_INSTALL_CONFIRM_MISMATCH', 'confirmProjectNo must repeat the project number of the path exactly', { field: 'confirmProjectNo' })
      }
      const audit = writes ? requireStockPreparationAudit() : null
      if (writes && typeof audit.appendWithin !== 'function') {
        throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store cannot write inside the install transactions; nothing is installed without its audit rows')
      }
      const registry = requireStockPreparationProjectTargets()
      if (typeof registry.withActiveRowLocked !== 'function') {
        throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot hold its lock for the install here')
      }
      if (enabled && (!stockPreparationPullBatchStore || typeof stockPreparationPullBatchStore.probeReadable !== 'function' || typeof stockPreparationPullBatchStore.beginInstall !== 'function')) {
        throw new HttpRouteError(503, 'STOCK_PREP_PULL_BATCH_STORE_FAILED', 'the pull-batch ledger is not wired on this server; nothing was done', { operation: 'store_unwired', partial: false })
      }
      if (writes) requireStockPreparationProjectWriteLock()
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      if (writes) await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_TARGET_CREATE_AUDIT_ACTION, '088', tenantId)
      const registryRow = await registry.get({ tenantId, projectNo })
      if (!registryRow) {
        throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'this project has no registered stock-preparation sheet in your tenant', { field: 'projectNo' })
      }
      if (registryRow.status === 'archived') {
        throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'this project\'s stock-preparation sheet is archived; restore it first', { field: 'projectNo' })
      }
      const action = assertStockPreparationTargetReady(await tableActions.getTableAction({
        tenantId,
        workspaceId: null,
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        projectNo,
        targetPurpose: 'write',
      }))
      await assertResolvedProjectTargetTenancy(action, tenantId)
      if (!action.target || action.target.objectId !== registryRow.objectId || action.target.sheetId !== registryRow.sheetId || !isPlmLockTargetObjectId(action.target.objectId)) {
        throw new HttpRouteError(409, 'STOCK_PREP_PULL_BATCH_INSTALL_OBJECT_REFUSED', 'only this project\'s registered stock-preparation sheet carries the batch columns', { field: 'projectNo' })
      }
      if (enabled) await stockPreparationPullBatchStore.probeReadable()
      return sendOk(res, await pullBatchInstall.runPullBatchInstallRequest(pullBatchInstallDepsFor({ tenantId, projectNo, action, actor: user.id || user.email, enabled, registry }), requestBody(req)))
    },

    // Batch-refresh step 6d-2a (S6-6; design §6.6; register R-91) — THE DOUBLED-SHEET REPAIR (three handlers of their own;
    // the logic is the repair library's). Every one: stock-prep:admin -> the project-sheets switch and the repair switch
    // (404, zero IO) -> its closed input (pure) -> the shared guard chain (stockPreparationSheetRepairContext). A real run
    // (`mode: execute`) is owner gate ② per sheet: the switch, the typed project, the echoed preview digest, an
    // approvalRef and the one-shot claim; it is refused while the sheet's batch columns are being installed (or an
    // aborted install still holds its plan), read from the batch ledger whatever the batch switch says. The
    // continuation `verify_and_close_run` (its own digest and approvalRef) writes no row.
    async stockPreparationProjectSheetRepair(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireStockPreparationSheetRepairEnabled()
      const body = stockPreparationSheetRepair.normalizeSheetRepairBody(requestBody(req))
      const ctx = await stockPreparationSheetRepairContext(req, user, { confirmProjectNo: body.confirmProjectNo })
      return sendOk(res, await stockPreparationSheetRepair.runSheetRepairRequest(sheetRepairDepsFor(req, ctx), requestBody(req)))
    },
    // The fills report: the sheet only (no source read, no lease, no write), audited `project_board_read` /
    // `sheet_fills_report_read` before the answer. Values-free: handles, closed tokens, booleans and counts.
    async stockPreparationProjectSheetRepairFillsReport(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireStockPreparationSheetRepairEnabled()
      const query = stockPreparationSheetRepair.normalizeFillsReportQuery(requestQuery(req))
      const ctx = await stockPreparationSheetRepairContext(req, user)
      return sendOk(res, await stockPreparationSheetRepair.readFillsReport({
        scope: { tenantId: ctx.tenantId, sheetId: ctx.action.target.sheetId, projectNo: ctx.projectNo },
        template: ctx.action.template,
        installedFieldProperties: await resolveInstalledFieldProperties(req, ctx.action),
        readRows: sheetRepairRowsReaderFor(ctx),
        auditRead: sheetRepairReadAuditFor(ctx),
      }, query))
    },
    // The run list: the ledger only, audited `project_board_read` / `sheet_repair_runs_read` before the answer.
    async stockPreparationProjectSheetRepairRuns(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireStockPreparationSheetRepairEnabled()
      stockPreparationSheetRepair.normalizeRunsQuery(requestQuery(req))
      const ctx = await stockPreparationSheetRepairContext(req, user)
      return sendOk(res, await stockPreparationSheetRepair.readRepairRuns({
        scope: { tenantId: ctx.tenantId, sheetId: ctx.action.target.sheetId, projectNo: ctx.projectNo },
        store: requireStockPreparationSheetRepairStore(),
        auditRead: sheetRepairReadAuditFor(ctx),
      }))
    },

    // ENABLE — set-once (NO unset: R-53 ②; a mistaken enable is an owner-approved runbook UPDATE, see
    // migration 101). THE SEQUENCE, pinned by the pilot route suite:
    //   1. gate (stock-prep:admin) → switch (404, zero IO) → body (`{ confirmProjectNo }` must repeat the
    //      path number, pure) → the host-vouched operator scope (never `user.tenantId`);
    //   2. services: the audit store (501), the registry's pilot surface (501), the write lock (501),
    //      the 101 audit vocabulary probe (503 until migration 101 has run);
    //   3. the registry row (ABSENT → 409), then the project's sheet through the overlay (WRITE lookup:
    //      archived → 409 ARCHIVED) and the tenant wall (C-01 / C-04);
    //   4. READINESS, in full → 409 STOCK_PREP_PILOT_NOT_READY with the failing check ids (nothing done);
    //   5. bumpGeneration(reason pilot_enable): every plan made before the pilot — small tokens and
    //      approved large jobs alike — is superseded; refused 409 WRITE_LOCKED while a writer holds the sheet;
    //   6. inside withProjectWriteLease(purpose pilot_enable): the open-large-job scan AGAIN (F-3: no chunk ran
    //      between readiness and the bump — else 409 NOT_READY `no_open_large_job`, nothing done); then the HOST
    //      STAMP first (closeSheetGridExport — set-once, idempotent; it can only take export away), then the
    //      REGISTRY MARK (one transaction, the
    //      tenant lock, the row FOR UPDATE, CAS pilot_enabled_at IS NULL). The stamp comes first so a mark
    //      that fails leaves a sheet that is closed but not pilot — which the re-POST completes — and never
    //      a pilot sheet that still exports;
    //   7. ONE audit row `project_pilot_enable`, written INSIDE the mark's transaction (pre-enable hardening
    //      F-4(c)), only when the mark lands now: the mark and its row commit or roll back together, so a
    //      crash between them leaves NEITHER (closed but not pilot, no row) and the re-POST that completes
    //      the enable writes the one row; a re-POST on an already-pilot row (stamp repair only) writes none.
    //      An audit store without the in-transaction append is refused 501 in step 2, before any IO.
    async stockPreparationProjectPilotEnable(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const projectNo = stockPreparationProjectTargetLifecycleRequest(req)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const audit = requireStockPreparationAudit()
      if (typeof audit.appendWithin !== 'function') {
        throw new HttpRouteError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store cannot write inside the pilot mark transaction; the pilot is not enabled without its audit row')
      }
      const store = requireStockPreparationProjectPilot()
      const projectWriteLock = requireStockPreparationProjectWriteLock()
      const result = await withProjectWriterActivity(tenantId, projectNo, async () => {
        await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_PILOT_ENABLE_AUDIT_ACTION, '101', tenantId)
        const actor = user.id || user.email
        const pilotRow = await readStockPreparationProjectPilotRow(store, { tenantId, projectNo })
        if (!pilotRow) {
          throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'this project has no registered stock-preparation sheet in your tenant', { field: 'projectNo' })
        }
        const { action, projectId, writeScope, readiness } = await evaluateStockPreparationProjectPilotReadiness({
          tenantId,
          workspaceId: null,
          projectNo,
          pilotRow,
          store,
        })
        if (!readiness.ready) {
          throw new StockPreparationPilotError(
            409,
            STOCK_PREP_PILOT_ERROR_CODES.NOT_READY,
            'this project is not ready for the batch-refresh pilot; every listed check must pass before it can be enabled',
            { version: readiness.version, failing: [...readiness.failing], partial: false },
          )
        }
        const provisioning = getMultitableProvisioning()
        await projectWriteLock.bumpGeneration(writeScope, { reason: 'pilot_enable', tenantId })
        const outcome = await projectWriteLock.withProjectWriteLease(writeScope, { purpose: 'pilot_enable', runId: `pilot-enable:${crypto.randomUUID()}`, tenantId }, async () => {
          // F-3, closed under the lease: readiness scanned the job store BEFORE the bump, so a checkpoint chunk
          // that ran in between (it runs inside this same sheet lease, and persists its status before release)
          // would be missed. Asked again HERE — no chunk can run while this lease is held, and an approval made
          // before the bump can no longer run one (its binding is stale). Nothing is stamped or marked on a refusal.
          const openScan = await countOpenLargeBomCheckpointApplyJobsForSheet({ storage: context.storage, sheetId: action.target.sheetId })
          if (openScan.open !== 0 || openScan.unattributed !== 0) {
            throw new StockPreparationPilotError(
              409,
              STOCK_PREP_PILOT_ERROR_CODES.NOT_READY,
              'this project is not ready for the batch-refresh pilot; every listed check must pass before it can be enabled',
              { version: readiness.version, failing: ['no_open_large_job'], partial: false },
            )
          }
          // S6-5b (readiness v7), closed under the lease the same way: a repair run begins only inside this sheet's
          // lease, so one that began (and was left open) between the readiness read and this lease is seen HERE; while
          // the lease is held none can begin. A store failure refuses too.
          let noOpenRepairRun = false
          try {
            noOpenRepairRun = (await readStockPrepNoOpenSheetRepairRun({ sheetRepairStore: stockPreparationSheetRepairStore, tenantId, sheetId: action.target.sheetId, projectNo })) === true
          } catch (error) {
            noOpenRepairRun = false
          }
          if (!noOpenRepairRun) {
            throw new StockPreparationPilotError(
              409,
              STOCK_PREP_PILOT_ERROR_CODES.NOT_READY,
              'this project is not ready for the batch-refresh pilot; every listed check must pass before it can be enabled',
              { version: readiness.version, failing: ['no_open_sheet_repair_run'], partial: false },
            )
          }
          const stamp = await provisioning.closeSheetGridExport({ projectId, sheetId: action.target.sheetId, objectId: action.target.objectId, actorId: actor })
          let audited = false
          const mark = await store.markPilotEnabled({
            tenantId,
            projectNo,
            actorId: actor,
            readinessVersion: readiness.version,
            // F-4(c): the audit row on the mark's own transaction handle — committed with the mark or not at all.
            onMarked: async (trx) => {
              await audit.appendWithin(trx, {
                tenantId,
                projectId: projectNo,
                action: STOCK_PREPARATION_PROJECT_PILOT_ENABLE_AUDIT_ACTION,
                subjectId: action.target.sheetId,
                mode: 'enabled',
                actor,
                detail: {
                  objectId: action.target.objectId,
                  readinessVersion: readiness.version,
                  exportClosureAlreadyClosed: stamp && stamp.alreadyClosed === true,
                  generationBumped: true,
                },
              })
              audited = true
            },
          })
          // A mark that landed without its row means the store skipped the hook — a wiring defect, said loudly.
          if (mark.enabled === true && audited !== true) {
            throw new HttpRouteError(500, 'AUDIT_STORE_UNAVAILABLE', 'the pilot mark landed without its in-transaction audit row')
          }
          return { stamp, mark }
        })
        return {
          projectNo,
          status: outcome.mark.pilot.status,
          pilot: publicStockPreparationPilot(outcome.mark.pilot),
          enabled: outcome.mark.enabled === true,
          alreadyEnabled: outcome.mark.alreadyEnabled === true,
          exportClosure: { closed: true, alreadyClosed: Boolean(outcome.stamp && outcome.stamp.alreadyClosed === true) },
          readiness,
        }
      })
      return sendOk(res, result)
    },

    // ── 人工补充行 B4 — THE PER-SHEET SWITCH 「允许人工补充行」 (ADR adr-stock-prep-manual-rows-20261030 §4 / §5.3 / §8
    // 「B4」; OQ6; register R-68) ─────────────────────────────────────────────────────────────────────────────────────
    //
    // GET: the switch of one project sheet and the last small-lane pull's persisted reminder. The PULL tier (OQ4: the
    // reminder is on the project sync panel for the people who pull — ADR 「客户会看到什么 / 拉取」 and §8 「B4」 6;
    // stock-prep:admin and the platform admin through the ladder); `may.set` additionally needs the ADMIN tier the POST
    // gate admits (OQ6 governs who FLIPS it). The project-sheets switch (404 DISABLED, zero IO — the host refuses a
    // manual-row create then too, ADR §3.2 condition 5), the query allowlist, the host-vouched scope (never a header),
    // the registry (ABSENT answers 200 absent), then two reads only: the key column through the host's provisioning
    // port and B1's plugin_kv record (`readManualRowsLastPull`: no record = all zeros, an unreadable store =
    // 'unavailable', never zeros). No write, no audit row. Answers an ARCHIVED project as well. Values-free: states,
    // counts and record handles only.
    async stockPreparationProjectManualRowsGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      requireProjectSheetsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const store = requireStockPreparationProjectTargets()
      const row = await store.get({ tenantId: scope.tenantId, projectNo })
      if (!row) return sendOk(res, stockPreparationManualRowsAbsentResponse(projectNo))
      const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
      // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
      const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
      const key = await readManualRowsKeyColumn({ provisioning, projectId: targetProjectId, objectId: row.objectId })
      const lastPull = await readManualRowsLastPull({ store: context.storage, sheetId: row.sheetId })
      const handles = projectSheetViewHandles({ provisioning, projectId: targetProjectId, objectId: row.objectId })
      return sendOk(res, stockPreparationManualRowsResponse({
        projectNo, row, key, lastPull, viewId: handles.viewId, callerMaySet: hasPermission(user, STOCK_PREP_ADMIN),
      }))
    },

    // POST: SET the switch. THE SEQUENCE, pinned by the switch route suite and the call-site guard (C-14):
    //   1. gate (stock-prep:admin) → the project-sheets switch (404, zero IO) → the audit store (501 without one: a
    //      switch nobody can audit is refused before anything) → the request, PURE (`{ confirmProjectNo, policy }`,
    //      the typed number must repeat the path's, the policy one of the two closed values);
    //   2. the host-vouched operator scope (never `user.tenantId`), the registry (501 without its lock), the 088
    //      vocabulary probe;
    //   3. the registry row: ABSENT → 409, ARCHIVED → 409 STOCK_PREPARATION_PROJECT_ARCHIVED, a sheet the host never
    //      offers manual rows on (an adopted older sandbox sheet: not the registered project-sheet object-id shape) →
    //      409 STOCK_PREP_MANUAL_ROWS_NOT_SUPPORTED (nothing read or written on the sheet);
    //   4. under the registry's per-tenant lock with the row re-read ACTIVE (an archive that commits meanwhile → the
    //      same 409): `setManualRowsPolicy` — the key column read, ONE field property patched through the host's
    //      provisioning port (`patchObjectFieldProperty`: the host's sanitizer and per-key merge; never a raw SQL
    //      write, never the lock or the key stanza), then READ BACK: the switch must hold the value asked for, the
    //      column still locked (or unlocked) as before and its key stanza unchanged. A column already holding the value
    //      is not written again;
    //   5. ONE audit row `project_fields_update`, mode manual_rows_allowed / manual_rows_disabled, for EVERY write that
    //      landed — confirmed or not (`detail.confirmed`, with the read-back's value): values-free (the objectId handle,
    //      closed tokens, a boolean). An unconfirmed write then answers 500 SWITCH_UNCONFIRMED naming the failed check.
    //      Known limit, as on archive / restore: the append runs after the write; an append that fails leaves the
    //      switch set, unaudited, and answers its error.
    async stockPreparationProjectManualRowsSet(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      const { projectNo, policy, setting } = stockPreparationManualRowsSwitchRequest(req)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const store = requireStockPreparationProjectTargets()
      if (typeof store.withActiveRowLocked !== 'function') {
        throw new HttpRouteError(501, 'STOCK_PREPARATION_PROJECT_TARGET_STORE_UNAVAILABLE', 'the project-sheet registry cannot re-check a registered sheet under its lock here')
      }
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_FIELDS_UPDATE_AUDIT_ACTION, '088', tenantId)
      const archivedRefusal = () => new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'this project\'s stock-preparation sheet is archived; restore it before changing its manual-rows switch', { field: 'projectNo' })
      const registered = await store.get({ tenantId, projectNo })
      if (!registered) {
        throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'this project has no registered stock-preparation sheet in your tenant', { field: 'projectNo' })
      }
      if (registered.status !== 'active') throw archivedRefusal()
      // An adopted older sandbox sheet: the host answers every manual-row route `not_project_sheet` there, so a switch
      // on it would change nothing the host reads — refused before the sheet is touched (B4 fix round 1).
      if (!manualRowsSupportedOnObject(registered.objectId)) {
        throw new HttpRouteError(409, 'STOCK_PREP_MANUAL_ROWS_NOT_SUPPORTED', 'manual supplementary rows are not offered on this project sheet (an adopted older sandbox sheet), so its switch cannot be set', { reason: 'not_project_sheet' })
      }
      const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
      // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
      const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
      const actor = user.id || user.email
      let outcome
      try {
        outcome = await store.withActiveRowLocked({ tenantId, projectNo }, async (locked) => ({
          row: locked,
          change: await setManualRowsPolicy({ provisioning, projectId: targetProjectId, objectId: locked.objectId, policy, setting }),
        }))
      } catch (error) {
        // An archive that committed after the read above: the lock's re-read refuses it — in this route's words.
        if (error && error.code === 'STOCK_PREPARATION_PROJECT_ARCHIVED') throw archivedRefusal()
        throw error
      }
      const { row, change } = outcome
      if (change.written) {
        await audit.append({
          tenantId,
          projectId: projectNo,
          action: STOCK_PREPARATION_PROJECT_FIELDS_UPDATE_AUDIT_ACTION,
          subjectId: row.sheetId,
          mode: setting === 'unnumberedParents' ? 'manual_unnumbered_parents' : STOCK_PREPARATION_MANUAL_ROWS_AUDIT_MODES[policy],
          actor,
          detail: {
            objectId: row.objectId,
            ...(setting === 'unnumberedParents' ? { previouslyAllowed: change.before.allowUnnumberedParents === true,
              requestedAllowed: policy === 'allowed' } : {}),
            fromPolicy: change.before.policy,
            fromSource: change.before.source,
            // What the READ-BACK shows (`unreadable` when the column could not be read back at all), and whether it
            // confirmed the write: an unconfirmed write has landed too, so it is audited before the 500 below.
            toPolicy: change.after && change.after.present ? change.after.policy : 'unreadable',
            confirmed: change.unconfirmed === null,
          },
        })
      }
      if (change.unconfirmed) throw manualRowsSwitchUnconfirmedError(change.unconfirmed)
      const lastPull = await readManualRowsLastPull({ store: context.storage, sheetId: row.sheetId })
      const handles = projectSheetViewHandles({ provisioning, projectId: targetProjectId, objectId: row.objectId })
      return sendOk(res, {
        // The caller passed the ADMIN gate, so `may.set` is the state alone here.
        ...stockPreparationManualRowsResponse({ projectNo, row, key: change.after, lastPull, viewId: handles.viewId, callerMaySet: true }),
        written: change.written === true,
        changed: setting === 'unnumberedParents'
          ? change.before.allowUnnumberedParents !== change.after.allowUnnumberedParents
          : change.before.policy !== change.after.policy,
      })
    },

    async stockPreparationProjectTargetList(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      requireProjectSheetsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const store = requireStockPreparationProjectTargets()
      const rows = await store.list({ tenantId: scope.tenantId })
      // S3: the overview's handles for the home page. Fix round 1 (R8b): a handle is issued ONLY for a
      // sheet the host reports as the STAMPED overview — never for whatever sits at the derived id — so the
      // home can never open somebody's writable sheet as "the overview". `status` says why there is none:
      // `absent` (not created yet), `not_stamped` (a sheet the plugin refuses sits at its id),
      // `unavailable` (an older host, or the lookup failed). One read-only lookup, values-free.
      let overview = { status: 'unavailable', sheetId: null, activeViewId: null, archivedViewId: null }
      try {
        const found = await findProjectOverviewSheet({
          provisioning: getMultitableProvisioning(),
          projectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        })
        overview = found
          ? { status: 'ready', sheetId: found.sheetId, activeViewId: found.activeViewId, archivedViewId: found.archivedViewId }
          : { status: 'absent', sheetId: null, activeViewId: null, archivedViewId: null }
      } catch (error) {
        const notStamped = error && error.code === 'STOCK_PREPARATION_PROJECT_OVERVIEW_NOT_STAMPED'
        overview = { status: notStamped ? 'not_stamped' : 'unavailable', sheetId: null, activeViewId: null, archivedViewId: null }
      }
      return sendOk(res, {
        count: rows.length,
        limit: MAX_PROJECT_TARGETS_PER_TENANT,
        overview,
        items: rows.map((row) => ({
          projectNo: row.projectNo,
          status: row.status,
          sheetId: row.sheetId,
          objectId: row.objectId,
          createdAt: row.createdAt,
          archivedAt: row.archivedAt,
          lastPullAt: row.lastPullAt,
          lastPullOutcome: row.lastPullOutcome,
          lastPullCode: row.lastPullCode,
          rowCount: row.rowCount,
          activeRowCount: row.activeRowCount,
          countsBounded: row.countsBounded,
          // S3: the three remaining bounded counts the overview projects.
          missingComponentsCount: row.missingComponentsCount,
          procurementOpenCount: row.procurementOpenCount,
          warehouseOpenCount: row.warehouseOpenCount,
          countsAt: row.countsAt,
        })),
      })
    },

    // ── S3 (ADR §5, register R-37): THE O2(a) PROJECT-LEVEL COLUMNS ───────────────────────────────
    //
    // 负责人 / 备注 / 计划完成 live in the REGISTRY ROW (migration 087), are read and written ONLY here,
    // and are projected into the read-only overview on its next refresh. They do not sync to the
    // material rows and `responsibleLabel` is free text, never a user id and never an authorization
    // input (ADR §9). ORDER as on every S1/S4 route: gate → switch → pure request checks → scope →
    // store → (write: audit vocabulary → transition under the tenant lock → ONE audit row that names
    // the columns changed, never a value).
    async stockPreparationProjectFieldsGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      requireProjectSheetsEnabled()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PROJECT_TARGET_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const store = requireStockPreparationProjectFields()
      const fields = await store.getProjectFields({ tenantId: scope.tenantId, projectNo })
      return sendOk(res, stockPreparationProjectFieldsResponse(projectNo, fields))
    },

    async stockPreparationProjectFieldsUpdate(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      const body = normalizeStockPreparationConfirmBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_PROJECT_FIELDS_BODY_KEYS,
        'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID',
      )
      const projectNo = stockPreparationProjectFieldsProjectNo(req)
      // PURE, before any IO: the whitelist, the caps and the calendar-day shape (422 names the FIELD).
      normalizeProjectFieldsPatch(body)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const store = requireStockPreparationProjectFields()
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_FIELDS_UPDATE_AUDIT_ACTION, '088', tenantId)
      const actor = user.id || user.email
      const updated = await store.updateProjectFields({ tenantId, projectNo, actorId: actor, fields: body })
      const fields = {}
      for (const key of updated.changed) fields[key] = 1
      await audit.append({
        tenantId,
        projectId: projectNo,
        action: STOCK_PREPARATION_PROJECT_FIELDS_UPDATE_AUDIT_ACTION,
        subjectId: updated.fields.sheetId,
        mode: 'updated',
        actor,
        // WHICH columns changed, as a count map keyed by column name — never a value.
        detail: { updatedFieldCount: updated.changed.length, fields },
      })
      // S3 fix round 1 (R5): the overview row carries the new texts now. Best-effort.
      await updateProjectOverviewRowBestEffort(tenantId, projectNo)
      return sendOk(res, { ...stockPreparationProjectFieldsResponse(projectNo, updated.fields), changed: updated.changed })
    },

    // ── S3 (ADR §5, register R-37): THE PROJECT OVERVIEW REFRESH (Q5) ─────────────────────────────
    //
    // Rebuilds the host-level read-only overview sheet from the registry + the project sheets within
    // bounds (stock-preparation-project-overview.cjs holds the projection and its bounds). OPERATE (ADR
    // §5 「OPERATE 档」). Fix round 1 (R6): it NEVER provisions — an absent overview is 409
    // STOCK_PREPARATION_PROJECT_OVERVIEW_ABSENT (the PULL tier creates it: the project-target create route
    // and `ensure` below); it runs under the tenant's overview lock (R3) and a per-tenant cooldown: within
    // PROJECT_OVERVIEW_REFRESH_COOLDOWN_MS of a refresh that started, a call answers 200 `fresh: false` with
    // no refresh IO (past the operator-scope resolution that names the tenant). Fix round 2 (F4): the lock is
    // a TRY-lock — another overview writer of the tenant running (in this process, or holding the database
    // lock in another) answers 409 STOCK_PREPARATION_PROJECT_OVERVIEW_BUSY at once, nothing done, and the
    // cooldown stamp is cleared like any refresh that did not complete — except (follow-ups 2, item 1) a refresh that
    // RAN and answered 503 REFRESH_INCOMPLETE: it keeps the SHORTER PROJECT_OVERVIEW_REFRESH_INCOMPLETE_COOLDOWN_MS from
    // when it ended, and a click inside it answers `fresh: false` with `incomplete: true`. Follow-ups 2, fix round 1: a
    // click while THIS process's refresh of the tenant is still running answers 409 BUSY (nothing done, its stamp kept) —
    // never `fresh: false`, since that run's outcome is not known yet. Audited `project_overview_refresh` with counts only.
    async stockPreparationProjectOverviewRefresh(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      normalizeStockPreparationConfirmBody(requestBody(req), VALID_EMPTY_REQUEST_KEYS, 'STOCK_PREPARATION_PROJECT_OVERVIEW_REQUEST_INVALID')
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      const stamp = projectOverviewRefreshStartedAt.get(tenantId)
      const nowMs = Date.now()
      if (stamp && nowMs - stamp.atMs < stamp.cooldownMs) {
        // Follow-ups 2, fix round 1: this process's refresh of the tenant is still running — its outcome is not known
        // yet, so this click is BUSY (nothing done, that run's stamp left as it is), never "fresh: false" (current).
        if (stamp.running === true) throw projectOverviewBusyError()
        return sendOk(res, {
          fresh: false,
          cooldownSeconds: Math.round(stamp.cooldownMs / 1000),
          retryAfterSeconds: Math.max(1, Math.ceil((stamp.cooldownMs - (nowMs - stamp.atMs)) / 1000)),
          // Follow-ups 2 (item 1): the run this cooldown follows did not write every project — never "current".
          ...(stamp.incomplete === true ? { incomplete: true } : {}),
        })
      }
      projectOverviewRefreshStartedAt.set(tenantId, { atMs: nowMs, cooldownMs: PROJECT_OVERVIEW_REFRESH_COOLDOWN_MS, incomplete: false, running: true })
      const actor = user.id || user.email
      try {
        const store = requireStockPreparationProjectOverview()
        await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_AUDIT_ACTION, '088', tenantId)
        // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
        const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
        const result = await refreshProjectOverview({
          provisioning: getMultitableProvisioning(),
          recordsApi: getMultitableRecordsApi(),
          store,
          tenantId,
          projectId: targetProjectId,
          // PR-5: one consult per project — 「可以导出」 is never written over an unfinished or unreadable state.
          readRefreshState: refreshStateReaderOrNull(tenantId),
        })
        await audit.append({
          tenantId,
          action: STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_AUDIT_ACTION,
          subjectId: result.sheetId,
          mode: 'refreshed',
          actor,
          detail: projectOverviewRefreshAuditDetail(result),
        })
        // Follow-ups 2, fix round 1: the run is over and fresh — the cooldown from its start stays, no longer running.
        projectOverviewRefreshStartedAt.set(tenantId, { atMs: nowMs, cooldownMs: PROJECT_OVERVIEW_REFRESH_COOLDOWN_MS, incomplete: false })
        return sendOk(res, { fresh: true, ...result })
      } catch (error) {
        if (error && error.code === STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE_CODE) {
          // Follow-ups 2 (item 1): this refresh RAN (a full rebuild) and some project could not be written. Under a
          // persistent failure clearing the stamp would let an OPERATE caller rerun that rebuild back to back, so
          // it keeps the SHORTER cooldown, from now (when the run ended).
          projectOverviewRefreshStartedAt.set(tenantId, { atMs: Date.now(), cooldownMs: PROJECT_OVERVIEW_REFRESH_INCOMPLETE_COOLDOWN_MS, incomplete: true })
        } else {
          // Any other refresh that did not complete leaves no cooldown, as before: the next click may try again at
          // once — BUSY (nothing ran: another writer held the lock, here or in another process) included.
          projectOverviewRefreshStartedAt.delete(tenantId)
        }
        // S3 follow-up C: some projects could not be written. The run is audited as `incomplete` with its counts
        // and the failed count (never a value), one values-free warn names the CODE of the last failure that still
        // stands (follow-ups 2, item 4), and the typed 503 is the answer — never `fresh: true`.
        if (error && error.code === STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_INCOMPLETE_CODE && error.summary) {
          const failedProjectCount = error.details && Number.isInteger(error.details.failedProjectCount) ? error.details.failedProjectCount : 0
          await audit.append({
            tenantId,
            action: STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_AUDIT_ACTION,
            subjectId: error.summary.sheetId,
            mode: 'incomplete',
            actor,
            detail: { ...projectOverviewRefreshAuditDetail(error.summary), failedProjectCount },
          })
          if (routeLogger && typeof routeLogger.warn === 'function') {
            routeLogger.warn('[plugin-integration-core] stock-prep project overview refresh could not write every project; those stay marked for the next update', {
              code: loggableOverviewUpdateCode(error.cause),
              failedProjectCount,
            })
            // Fix round 1: this typed line IS the log of this answer — the wrapper adds no generic UNLISTED line.
            markRouteFailureLoggedByHandler(error)
          }
        }
        throw error
      }
    },

    // ── S3 fix round 1 (R6 / R1): ENSURE THE PROJECT OVERVIEW (PULL) ──────────────────────────────
    //
    // The PULL tier's explicit provisioning of the read-only overview (the project-target create route
    // does the same best-effort): ensure-if-absent of the host-stamped sheet with its two views — refused
    // BEFORE any write on a host that does not declare the stamp (503) or when an unstamped sheet sits at
    // its derived id (409 NOT_STAMPED, nothing created) — then the G1 READ grant for the configured roles.
    // ORDER as on every S1/S4 PULL route: gate → switch → empty body → host-vouched scope → store → audit
    // vocabulary → ensure → audit → grant → audit. It projects nothing: the OPERATE refresh fills the rows.
    async stockPreparationProjectOverviewEnsure(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      requireProjectSheetsEnabled()
      const audit = requireStockPreparationAudit()
      normalizeStockPreparationConfirmBody(requestBody(req), VALID_EMPTY_REQUEST_KEYS, 'STOCK_PREPARATION_PROJECT_OVERVIEW_REQUEST_INVALID')
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, {}),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      requireStockPreparationProjectOverview()
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_OVERVIEW_REFRESH_AUDIT_ACTION, '088', tenantId)
      // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
      const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
      const actor = user.id || user.email
      const { sheet, grant } = await ensureProjectOverviewAndGrant({ audit, tenantId, projectId: targetProjectId, actor })
      return sendOk(res, {
        sheetId: sheet.sheetId,
        created: sheet.created === true,
        activeViewId: sheet.activeViewId,
        archivedViewId: sheet.archivedViewId,
        grant: {
          attempted: grant.attempted,
          skipped: grant.skipped,
          roleCount: grant.roleCount,
          granted: grant.granted,
          alreadyGranted: grant.alreadyGranted,
        },
      })
    },

    // #3751 MVP W5b (#3890): values-free audit trail read — entries are values-free BY CONSTRUCTION
    // (the store's structural gate refused anything else at append time).
    async stockPreparationAuditList(req, res) {
      requireAccess(req, 'admin')
      const rawQuery = requestQuery(req)
      if (!isPlainObject(rawQuery)) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_AUDIT_LIST_REQUEST_INVALID', 'request must be an object')
      }
      for (const key of Object.keys(rawQuery)) {
        if (!VALID_STOCK_PREPARATION_AUDIT_LIST_QUERY_KEYS.has(key)) {
          throw new HttpRouteError(400, 'STOCK_PREPARATION_AUDIT_LIST_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
        }
      }
      const tenantId = resolveTenantId(req, { tenantId: firstString(rawQuery.tenantId) })
      const audit = requireStockPreparationAudit()
      const result = await audit.list({
        tenantId,
        workspaceId: firstString(rawQuery.workspaceId),
        projectId: firstString(rawQuery.projectId),
        action: firstString(rawQuery.action),
        limit: firstString(rawQuery.limit),
      })
      return sendOk(res, result)
    },

    // -------------------------------------------------------------------
    // 工作台里选源 — GET/POST /api/integration/stock-preparation/source-binding
    //
    // THE COST THESE TWO ROUTES REMOVE. `source.externalSystemId` was pinned in
    // INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON and read once at plugin activation, so
    // "read the customer's PLM instead of the demo source" meant an implementer with a shell editing
    // a deploy file and restarting the backend. It is now a name in a dropdown, it persists, and it
    // is resolved per request — the next dry-run reads the new source with no restart.
    //
    // GATE: `requireAccess(req, 'admin')` on BOTH legs — the integration ADMIN tier, which
    // `hasPermission` satisfies only from `role:admin` / `integration:admin` (an integration WRITER
    // is refused; line 661 returns false for every other code). The GET is at the same tier as the
    // POST on purpose: it does not merely report the current binding, it enumerates exactly the
    // choices whose Save would succeed, which is the POST's own authority stated in advance. Gating
    // it at the wider read tier would hand a read-only principal a list they cannot act on — R-11's
    // "visible but not actionable" — and the front end mirrors this by rendering the picker only for
    // an admin and giving everyone else the read-only explanation without calling either route.
    //
    // TENANT: the GET resolves through `scopedInput` (a read; a tenantless platform admin keeps its
    // existing cross-tenant capability). The POST is a WRITE and therefore uses
    // `scopedAuthenticatedWriteInput`, which derives the tenant from the authenticated principal
    // ONLY and refuses any mismatched carrier — a request-supplied tenant on this route would be a
    // steering vector at another tenant's source.
    //
    // VALUES-FREE: ids, connector kinds, status/role enums, operator-authored system names, and the
    // 对接总览's own plain-language kind labels. No config subtree (the public projection has already
    // deleted every private per-kind key), no credential, no fingerprint, no host, no business value.
    // -------------------------------------------------------------------

    /**
     * The eligible-source candidates, resolved against the caller's own visibility.
     *
     * TWO FILTERS, and both matter. `listExternalSystems` is already tenant/workspace scoped, and
     * `listEligibleSources` then keeps only the two BOM read kinds, active, non-target — so a write
     * connector (K3 WebAPI included) is not in the list because its kind is not on the allowlist,
     * not because a fence was consulted here.
     *
     * The #5401 join is the second filter. A `data-source:*` system carries only a REFERENCE to a
     * core data source, and the right to use that source belongs to its OWNER — `assertAccess` has
     * no admin bypass on the data plane, so being an integration admin does not make someone else's
     * connection yours. `dataSources.describe` is the host's narrow principal-gated seam (it returns
     * {id,name,type,status} and neither connects nor decrypts), and a refusal is deliberately
     * indistinguishable from a deleted row, so this leaks no existence either. A host that predates
     * the seam resolves nothing and every candidate stays undecided rather than being wrongly
     * dropped — the same honest degrade the 对接总览 card makes.
     */
    async stockPreparationSourceBindingGet(req, res) {
      requireAccess(req, 'admin')
      const scope = scopedInput(req, {})
      const listScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId }
      const store = requireStockPreparationSourceBinding()

      const [rawBinding, systems] = await Promise.all([
        store.get({ ...listScope, actionId: PLM_STOCK_PREPARATION_ACTION_ID }),
        externalSystems.listExternalSystems({ ...listScope, limit: SOURCE_BINDING_CANDIDATE_LIMIT }),
      ])
      // `store.get()` may annotate a non-null return with `matchedWorkspaceId` / `scopeFallback`,
      // internal resolution metadata for the null-workspace scope-fallback. TWO DIFFERENT things
      // benefit from it, and they are not the same call sites:
      //   * BINDING RESOLUTION — `getTableAction`/`store.get()` resolving the right `externalSystemId`
      //     at all. reconcile, mvp-persist, carry, export, handoff and the project board all call the
      //     registry with no workspace hint, so all six read the fallback-resolved binding.
      //   * SOURCE LOADING (F3) — `loadTableActionSourceAdapter`'s OWN re-query, which uses
      //     `matchedWorkspaceId` as the external-SYSTEM lookup hint so the row that id names is
      //     actually reachable. Only the FIVE call sites of `loadTableActionSourceAdapter` benefit
      //     from this half: dry-run, reconcile, mvp-persist, apply, and the large-BOM background run.
      //     carry/export/handoff/the project board never call `loadTableActionSourceAdapter` at all —
      //     they stop at knowing WHICH id is bound, never load it, so F3 is not theirs to benefit
      //     from.
      // (`stockPreparationSourcePreflight` benefits from NEITHER half: it calls
      // `getTableAction({ actionId })` with no `tenantId` either, at :6163, so
      // `applyPersistedSourceBinding` throws and the route's own `catch` swallows it before either
      // fallback path is ever reached; that is a separate, pre-existing bug this line does not fix.)
      // The picker's own wire contract is the 7-field shape the web client already types as
      // StockPreparationPersistedBinding; strip the two extra keys here so that contract stays
      // exactly what it always was rather than growing as a side effect of a store-internal
      // resolution detail nothing on this screen renders.
      const binding = publicPersistedBinding(rawBinding)

      const dataSourceAccessibility = await resolveDataSourceAccessibility(req, systems)
      // S1: SOURCE-only lookup — the overlay never applies (ADR §3 call-site guard).
      const effective = await tableActions
        .getTableAction({ ...listScope, actionId: PLM_STOCK_PREPARATION_ACTION_ID, targetPurpose: 'source' })
        .then((action) => action.source, () => null)

      // THE ACTION'S OWN KIND IS THE PICKER'S FILTER, and this is the fix for the
      // accepted-yet-unreadable cross-kind bind. `source.kind` is frozen deploy-time config that the
      // binding deliberately does not move, and `loadTableActionSourceAdapter` refuses any system
      // whose kind differs. So a candidate of the other BOM read kind would save fine and then break
      // every read. Narrowing the list here means such a candidate is never offered at all; the POST
      // re-checks it anyway, because the picker is a convenience and the POST is the authority.
      //
      // No action resolvable -> no kind to require -> nothing is offered. That is honest: an
      // unconfigured action has no target, template or read plan either, so binding a source to it
      // could not make it work.
      const requiredKind = effective ? effective.kind : null
      const eligibleSources = requiredKind
        ? listEligibleSources(systems, { dataSourceAccessibility, requiredKind })
        : []

      // Is what the action reads TODAY actually usable? A deployment can arrive here with a broken
      // effective source in two ways this screen did not cause: an env default naming a system that
      // was deleted or deactivated, or a cross-kind row persisted before this check existed. Saying
      // "takes effect without a restart" over either would be a promise the next refresh breaks.
      const effectiveSystem = effective
        ? systems.find((system) => isPlainObject(system) && system.id === effective.externalSystemId) || null
        : null
      const effectiveSourceProblem = effective
        ? sourceBindingRefusalReason(effectiveSystem, {
            requiredKind,
            dataSourceAccessible: dataSourceAccessibility
              ? dataSourceAccessibility.get(effective.externalSystemId)
              : undefined,
          })
        : 'not_found'

      return sendOk(res, {
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        // WHAT THE ACTION WILL ACTUALLY READ on the next request, resolved through the very same
        // registry seam a dry-run goes through — not recomputed here. `origin` is the whole point of
        // the screen: `persisted` means an admin chose it and it is live; `deploy_default` means
        // nothing is bound and the env value stands; `unconfigured` means neither exists.
        effectiveExternalSystemId: effective ? effective.externalSystemId : null,
        effectiveSourceKind: effective ? effective.kind : null,
        origin: binding ? 'persisted' : (effective ? 'deploy_default' : 'unconfigured'),
        persistedBinding: binding,
        // `null` when the current source is readable; otherwise the closed reason token saying why it
        // is not, so the screen can name the problem instead of leaving the admin to discover it on
        // the next failed refresh.
        effectiveSourceProblem,
        // COMPUTED, not fixed. The mechanism never needs a restart, but this flag is what the UI
        // renders as "saved and already live", so it must mean "a change made here will actually
        // work" — which is false while the current source cannot be read.
        takesEffectWithoutRestart: effectiveSourceProblem === null,
        eligibleSources,
      })
    },

    /**
     * Bind this scope's source. Validate FIRST, persist SECOND, audit THIRD — in that order and all
     * of it before any adapter, credential or connection is touched. Nothing here reads a source.
     */
    async stockPreparationSourceBindingSet(req, res) {
      requireAccess(req, 'admin')
      const rawBody = requestBody(req)
      if (!isPlainObject(rawBody)) {
        throw new HttpRouteError(400, 'SOURCE_BINDING_REQUEST_INVALID', 'request must be an object')
      }
      for (const key of Object.keys(rawBody)) {
        if (!VALID_SOURCE_BINDING_BODY_KEYS.has(key)) {
          throw new HttpRouteError(400, 'SOURCE_BINDING_REQUEST_INVALID', `unsupported request field: ${key}`, { field: key })
        }
      }
      // The body may name a SOURCE and nothing else. It cannot name a kind, a read plan, a target, a
      // workspace or an action — so a click in the workbench can move WHERE the action reads and
      // never WHAT it reads or HOW, and it cannot reach the B2a registration's matching inputs.
      const externalSystemId = firstString(rawBody.externalSystemId)
      if (!externalSystemId) {
        throw new HttpRouteError(400, 'SOURCE_BINDING_REQUEST_INVALID', 'externalSystemId is required', { field: 'externalSystemId' })
      }

      const scope = scopedAuthenticatedWriteInput(req, {})
      const listScope = { tenantId: scope.tenantId, workspaceId: scope.workspaceId }
      const store = requireStockPreparationSourceBinding()
      const audit = requireStockPreparationAudit()

      // THE ACTION'S FROZEN KIND — resolved BEFORE the candidate is judged, because it is part of
      // what "eligible" means. The binding moves `externalSystemId` only, so `source.kind` stays at
      // its deploy-time value and `loadTableActionSourceAdapter` will refuse any system that does not
      // match it. Accepting a cross-kind bind here would persist a source that is unreadable by
      // construction: Save succeeds, the screen says "live", and every refresh afterwards fails with
      // an opaque TABLE_ACTION_SOURCE_INVALID the admin cannot connect to anything they did.
      //
      // An unresolvable action is REFUSED rather than bound blind: without a kind there is nothing to
      // check against, and binding into that gap is precisely how the footgun above is loaded.
      let requiredKind = null
      try {
        // S1: SOURCE-only lookup — the overlay never applies (ADR §3 call-site guard).
        const action = await tableActions.getTableAction({ ...listScope, actionId: PLM_STOCK_PREPARATION_ACTION_ID, targetPurpose: 'source' })
        requiredKind = action.source.kind
      } catch (error) {
        if (error instanceof StockPreparationTableActionError) {
          throw new HttpRouteError(
            409,
            'SOURCE_BINDING_ACTION_UNRESOLVED',
            'the stock-preparation table action is not configured on this deployment, so a source cannot be bound to it',
            { actionId: PLM_STOCK_PREPARATION_ACTION_ID, reason: error.code },
          )
        }
        throw error
      }

      // Load through the caller's own tenant scope: an id in another tenant simply is not found, and
      // `assertBindableSource` reports that as a 404 identical to a typo's.
      const candidate = await externalSystems.getExternalSystem({ ...listScope, id: externalSystemId })
      const accessibility = await resolveDataSourceAccessibility(req, candidate ? [candidate] : [])
      assertBindableSource(candidate, {
        dataSourceAccessible: accessibility ? accessibility.get(externalSystemId) : undefined,
        requiredKind,
      })

      const { binding, previousExternalSystemId, changed } = await store.set({
        ...listScope,
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        externalSystemId,
        actor: requestPrincipal(req),
      })

      // ACTOR + OLD/NEW, inside the closed values-free vocabulary (migration 080). `subject_id` is
      // the newly bound system — an internal row id, the same class of handle the existing nine
      // actions carry — and the id it replaced rides `detail`, where the store's structural gate
      // admits it as an enum-shaped handle. A rebind to the SAME source is still recorded, as
      // `mode: 'rebound'` with `changed: false`: someone re-confirmed the source, and that is a fact
      // a reviewer asking "who touched this" wants to see.
      await audit.append({
        tenantId: scope.tenantId,
        action: 'source_binding_set',
        subjectId: binding.externalSystemId,
        mode: previousExternalSystemId ? 'rebound' : 'bound',
        actor: requestPrincipal(req),
        detail: {
          changed,
          ...(previousExternalSystemId ? { previousExternalSystemId } : {}),
          sourceKind: candidate.kind,
        },
      })

      return sendOk(res, {
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        binding,
        changed,
        // Not decoration: the caller is told the change is live so the UI can say so without the
        // front end asserting a backend property on its own authority.
        takesEffectWithoutRestart: true,
      })
    },

    // ── 备料「成员与权限」 S5b (ADR adr-stock-prep-project-sheets-20261008 §11.4–11.6, register R-39) ───
    //
    // ORDER, pinned by the members route suite exactly as for the S1/S4 routes: THE WORKBENCH_ADMIN GATE
    // (a pure read of the principal) → THE SWITCH (404 STOCK_PREP_MEMBERS_PAGE_DISABLED) → the closed
    // request (pure) → the host's narrow members port, which re-derives the caller from the database
    // (platform admin, or the admitted `stock-prep` delegated admin with a stock-prep scope) before it
    // reads or writes anything. The plugin gate is therefore necessary and never sufficient: a
    // `stock-prep:admin` code holder who is not the delegated admin passes here and is refused there.
    //
    // NO TENANT on three of the four: roles and memberships are platform-global, and the port decides
    // its own visibility (the delegated scope). The project-sheet add DOES resolve the caller's tenant
    // (the host-vouched operator scope, like every project-target route) because it names project
    // sheets, and only the caller's OWN tenant's registered, active sheets can be named.

    async stockPreparationMembersRead(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireMembersPageEnabled()
      return withMembersFailures(async () => {
        normalizeStockPreparationConfirmBody(requestQuery(req), VALID_EMPTY_REQUEST_KEYS, STOCK_PREP_MEMBERS_REQUEST_INVALID_CODE)
        const members = requireStockPreparationMembers()
        return sendOk(res, await members.describe({ actorId: user.id }))
      })
    },

    async stockPreparationMembersCustomRoleCreate(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireMembersPageEnabled()
      return withMembersFailures(async () => {
        const body = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREP_MEMBERS_CUSTOM_ROLE_CREATE_KEYS, STOCK_PREP_MEMBERS_REQUEST_INVALID_CODE)
        const members = requireStockPreparationMembers()
        const created = await members.createCustomRole({ actorId: user.id, name: body.name, permissionCodes: body.permissionCodes })
        return sendOk(res, created, 201)
      })
    },

    async stockPreparationMembersCustomRoleUpdate(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireMembersPageEnabled()
      return withMembersFailures(async () => {
        const body = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREP_MEMBERS_CUSTOM_ROLE_UPDATE_KEYS, STOCK_PREP_MEMBERS_REQUEST_INVALID_CODE)
        const roleId = firstString(requestParams(req).roleId)
        const members = requireStockPreparationMembers()
        const updated = await members.updateCustomRole({
          actorId: user.id,
          roleId,
          ...(Object.prototype.hasOwnProperty.call(body, 'name') ? { name: body.name } : {}),
          ...(Object.prototype.hasOwnProperty.call(body, 'permissionCodes') ? { permissionCodes: body.permissionCodes } : {}),
        })
        return sendOk(res, updated)
      })
    },

    // ADD project sheets to a custom role's scope (§11.5). Add-only: there is no remove route (ADR
    // §11.7 — a table comes off a role only through the platform's own sheet permissions, G2). Both
    // switches must be on: this page's, and the project-sheets switch whose registry names the sheets.
    // The port runs the caller tier and the role checks BEFORE it asks for the targets, so the
    // registry is read only for an admitted caller and an existing custom role; it then requires every
    // sheet to be WRITABLE by the grantor, and runs each target's G1 call — the SAME host port the
    // create route uses (`grantSheetRoleWrite` through plugin-scope: plugin-owned project sheets only,
    // role subjects only, `spreadsheet:write`, ON CONFLICT DO NOTHING). Each landed call also appends
    // the plugin audit row `project_target_grant` (mode custom_role_granted / _already_granted) —
    // BEST-EFFORT (fix round 1, S9): the G1 grant has committed by then, and the host port writes its
    // own audit row once this call returns, so a failed plugin append is logged (code only) and never
    // turns a landed grant into a 500 that skips the host's row.
    async stockPreparationMembersCustomRoleProjectTargets(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      requireMembersPageEnabled()
      requireProjectSheetsEnabled()
      return withMembersFailures(async () => {
        const body = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREP_MEMBERS_PROJECT_TARGETS_KEYS, STOCK_PREP_MEMBERS_REQUEST_INVALID_CODE)
        let projectNos
        try {
          projectNos = normalizeStockPrepMembersProjectNos(body.projectNos)
        } catch (error) {
          if (error instanceof StockPrepMembersRequestError) throw new HttpRouteError(400, error.code, error.message, error.details)
          throw error
        }
        const roleId = firstString(requestParams(req).roleId)
        const members = requireStockPreparationMembers()
        const actor = user.id
        const result = await members.grantCustomRoleProjectSheets({
          actorId: actor,
          roleId,
          resolveTargets: async () => {
            const scope = await resolveOperatorValueScope({
              user,
              authenticatedTenantId: req.authenticatedTenantId,
              explicitTenantIds: collectExplicitTenantIds(req, {}),
              tenantPrincipalDirectory,
            })
            const tenantId = scope.tenantId
            const store = requireStockPreparationProjectTargets()
            const audit = requireStockPreparationAudit()
            await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_TARGET_GRANT_AUDIT_ACTION, '088', tenantId)
            const provisioning = context && context.api && context.api.multitable && context.api.multitable.provisioning
            // Derived from the VERIFIED scope, never from the request (the write-guard suite pins this form).
            const targetProjectId = resolveIntegrationStagingProjectId(scope.tenantId, undefined)
            const rows = []
            // Only the CALLER's tenant's registry rows can be named (`store.get` is keyed by the
            // host-vouched tenant), and only active ones — a write to an archived project's table is a
            // §6 write-purpose action and refuses like the others.
            for (const projectNo of projectNos) {
              const row = await store.get({ tenantId, projectNo })
              if (!row) {
                throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ABSENT', 'a named project has no registered stock-preparation sheet in your tenant', { field: 'projectNos' })
              }
              if (row.status !== 'active') {
                throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'a named project\'s stock-preparation sheet is archived; restore it first', { field: 'projectNos' })
              }
              rows.push({ projectNo, row })
            }
            return rows.map(({ projectNo, row }) => ({
              sheetId: row.sheetId,
              grant: async () => {
                const outcome = await grantProjectSheetRoles({
                  provisioning,
                  projectId: targetProjectId,
                  sheetId: row.sheetId,
                  objectId: row.objectId,
                  roleIds: [roleId],
                  actorId: actor,
                })
                if (!outcome.attempted) {
                  throw new HttpRouteError(501, 'STOCK_PREP_MEMBERS_GRANT_PORT_UNAVAILABLE', 'the host does not expose the project-sheet grant port here')
                }
                try {
                  await audit.append({
                    tenantId,
                    projectId: projectNo,
                    action: STOCK_PREPARATION_PROJECT_TARGET_GRANT_AUDIT_ACTION,
                    subjectId: row.sheetId,
                    mode: outcome.granted > 0 ? 'custom_role_granted' : 'custom_role_already_granted',
                    actor,
                    detail: { roleId, granted: outcome.granted, alreadyGranted: outcome.alreadyGranted },
                  })
                } catch (auditError) {
                  if (routeLogger && typeof routeLogger.warn === 'function') {
                    routeLogger.warn('[plugin-integration-core] stock-prep members grant: plugin audit append failed after the grant landed', {
                      code: loggableRouteFailureCode(auditError),
                    })
                  }
                }
                return { granted: outcome.granted > 0 }
              },
            }))
          },
        })
        return sendOk(res, result)
      })
    },

    // B-stage confirmation-decision LEDGER surfaces (first cut) — all admin-gated; the staging
    // project is auth-derived and never request-steered on the write routes.

    async stockPreparationConfirmationDecisionsReadiness(req, res) {
      // O2 / R-11: queue READ tier. Values-free — provisioning state of the ledger target, no row
      // content. `permission: 'admin'` below is UNRELATED: it is the SERVER's own capability toward
      // the managed internal table (assertAdminPermission), not the caller's tier, and it stays.
      requireAccess(req, STOCK_PREP_READ)
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_READINESS_QUERY_KEYS,
        'CONFIRMATION_DECISION_READINESS_REQUEST_INVALID',
      )
      const tenantId = resolveTenantId(req, input)
      const result = await inspectConfirmationDecisionTarget({
        context,
        projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        permission: 'admin',
      })
      return sendOk(res, result)
    },

    async stockPreparationConfirmationDecisionsEnsure(req, res) {
      requireAccess(req, 'admin')
      normalizeStockPreparationConfirmBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_ENSURE_BODY_KEYS,
        'CONFIRMATION_DECISION_ENSURE_REQUEST_INVALID',
      )
      const tenantId = resolveAuthUserTenantId(req)
      const result = await ensureConfirmationDecisionTarget({
        context,
        projectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        permission: 'admin',
        // B3: same opt-in and same tenant source as the main table's ensure route, so the ledger
        // resolves to the main table's base (anchor) or to the same derived id.
        tenantId,
        resolveOwnBase: true,
      })
      return sendOk(res, result, result.created ? 201 : 200)
    },

    // THE authoritative exception queue (converged ruling): pending decisions with counts, ids,
    // hashes and status enums — NEVER a source cell value. Canonical filter views stay auxiliary.
    async stockPreparationConfirmationDecisionsList(req, res) {
      // O2 / R-11: queue READ tier — THE operator surface. Counts, ids, hashes and status enums
      // only (G8 leak canary), so it carries no value content and rides the broad read code.
      requireAccess(req, STOCK_PREP_READ)
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_LIST_QUERY_KEYS,
        'CONFIRMATION_DECISION_LIST_REQUEST_INVALID',
      )
      const projectNo = firstString(input.projectNo)
      if (!projectNo) {
        throw new HttpRouteError(400, 'CONFIRMATION_DECISION_LIST_REQUEST_INVALID', 'projectNo is required', { field: 'projectNo' })
      }
      const tenantId = resolveTenantId(req, input)
      const result = await listConfirmationDecisions({
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(tenantId, undefined),
        permission: 'admin',
        projectNo,
        status: firstString(input.status),
      })
      return sendOk(res, result)
    },

    // O1' value unlock: the dedicated per-decision operator read — the ONLY surface where entered
    // resolvedValue/resolvedAuxValue/notes CONTENTS cross (the queue and all evidence stay
    // values-free). Admin-gated read; the module refuses a decisionId that does not resolve to
    // exactly one ledger row.
    async stockPreparationConfirmationDecisionsValueEntry(req, res) {
      // O2 / R-11 — the ONE content-bearing surface, deliberately placed on OPERATE, not READ.
      //
      // It rides the write code because it is the author's own readback: Q1-A/Q2-A give the human
      // direct authorship of these values, and withholding the readback from the principal who
      // entered them is incoherent. It must NOT ride READ, because READ is the broad queue-watcher
      // tier (supervisor, auditor, dashboard) and the O1' ruling re-drew the values-free boundary
      // around exactly this content: everyone who is not an author keeps seeing counts, fingerprints
      // and status enums, never a value. One notch tighter than the queue, one notch looser than
      // platform admin — which is what makes the workbench usable without widening the value face.
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_VALUE_ENTRY_QUERY_KEYS,
        'CONFIRMATION_DECISION_VALUE_ENTRY_REQUEST_INVALID',
      )
      const decisionId = firstString(input.decisionId)
      if (!decisionId) {
        throw new HttpRouteError(400, 'CONFIRMATION_DECISION_VALUE_ENTRY_REQUEST_INVALID', 'decisionId is required', { field: 'decisionId' })
      }
      // WHOSE VALUES ARE THESE — resolved by the operator value scope, NOT by `resolveTenantId`.
      //
      // This route was left on `resolveTenantId` when the operator project directory introduced the
      // scope module, even though the module's own header names this read as the same tier. That was
      // a real hole, not a stylistic gap: `auth/jwt-middleware.ts` copies the `x-tenant-id` REQUEST
      // HEADER onto `user.tenantId` when the verified token carries no tenant claim, and
      // `resolveTenantId` then compares the request's tenant against that same header-filled field —
      // header against header. A tenant-A operator sending `x-tenant-id: tenant-b` was served tenant
      // B's ENTERED VALUES with a 200. The scope below prefers the verified claim, refuses a carried
      // tenant that contradicts it, refuses a principal with no tenant of its own (the tenantless
      // platform admin `resolveTenantId` would have let steer), and makes the HOST vouch for the
      // (user, tenant) pairing — which is the only thing that can decide the claimless case.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const result = await readConfirmationDecisionValueEntry({
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        permission: 'admin',
        decisionId,
      })
      return sendOk(res, result)
    },

    async stockPreparationConfirmationDecisionsConfirm(req, res) {
      // O2 / R-11: the OPERATE tier — the whole point of the operator role. Covers the frozen action
      // vocabulary (keep_multiple_rows / accept_current / manual_hold) and the O1'-A value-entry
      // fields. The audit append below still stamps the real principal, so a customer operator's
      // confirmations are attributable exactly as an admin's were.
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_CONFIRMATION_DECISION_CONFIRM_BODY_KEYS,
        'CONFIRMATION_DECISION_CONFIRM_REQUEST_INVALID',
      )
      // WHOSE QUEUE IS THIS — the same host-vouched operator scope the value-entry read (two
      // handlers up) and the export (one handler down) resolve, and for a stronger reason than
      // either: this one WRITES. It was left on `resolveAuthUserTenantId` when #5445 converted its
      // two siblings, which made this the odd member of a family of three — the read of a value was
      // proven, the write of that same value was not. `resolveAuthUserTenantId` reads
      // `user.tenantId`, and the auth middleware fills that field from the `x-tenant-id` REQUEST
      // HEADER whenever the verified token carries no tenant claim, so on a claimless deployment a
      // header was choosing which tenant's ledger row got confirmed and which tenant's audit trail
      // recorded it. The scope prefers the verified claim, refuses a carrier that contradicts it,
      // refuses a principal with no tenant of its own, and makes the host vouch for the pairing.
      //
      // It resolves BEFORE the audit append below, so a refused caller writes no audit row — the
      // refusal costs nothing and leaves no trace claiming an attempt was legitimate enough to log.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      // WHICH PROJECT — resolved BEFORE the intent row below, because that row is the only one this
      // route writes and a decisionId alone does not say which project's queue is being closed.
      //
      // SOFT ON EVERY AXIS, and it has to be: the intent append below is deliberately the FIRST
      // effect of this handler (see its comment), and a lookup that could refuse, throw or 404 ahead
      // of it would quietly convert today's "audit row + error" into "no audit row + error" — the
      // same invariant the `resolutionAction` spread three lines down exists to protect. So:
      //   * no decisionId in the request at all => no lookup, `projectId` stays null, and the
      //     module's own named validation error still reaches the caller from the write below;
      //   * 0 rows or >1 rows => the module answers `projectNo: null` rather than throwing, and the
      //     404/409 that shape deserves still comes from `confirmConfirmationDecision`, unchanged;
      //   * the lookup ITSELF THROWING (no ledger sheet, a records API that rejects) => swallowed
      //     here. The request then behaves exactly as it does on main: intent row first, then the
      //     real failure.
      // Nothing about the request's status code, error code or ordering changes; the only difference
      // is whether one nullable audit column is filled.
      //
      // WHAT THE CATCH DOES NOT COVER, stated plainly because it is the honest limit of the claim
      // above: a records service that HANGS rather than throws. `catch` cannot shorten a wait, so a
      // stuck multitable now delays the intent append by however long the driver takes to give up —
      // and a client that disconnects first leaves no audit row at all, where on main the append was
      // this handler's first IO and could not be delayed by anything. There is no timeout here today.
      // If that window ever matters, the fix is a short deadline around this call, not moving it.
      //
      // WHAT IT COSTS, also stated: this is a second trip to the same ledger row that
      // `confirmConfirmationDecision` looks up a moment later — one `findObjectSheet` plus one
      // `queryRecords`, measured as 4 -> 7 host calls per confirm on the permission-matrix harness. It
      // is paid on EVERY confirm that carries a decisionId, including the ones destined for 404/409,
      // and it runs ahead of the module's own required-field validation, so a request with a
      // decisionId but no `inputFingerprint` now does ledger IO where main did none. The caller is
      // already past STOCK_PREP_OPERATE and the operator-scope wall, so this is cost, not exposure;
      // sharing one read between the two would need `confirmConfirmationDecision` to hand its row
      // back, which is a bigger change than the column is worth today.
      //
      // The staging derivation is written in the ONE reviewed form
      // (`resolveIntegrationStagingProjectId(scope.tenantId, undefined)`) that
      // stock-preparation-tenant-scoped-write-guard.test.cjs pins for every inline-staging member of
      // the value-bearing set — the project comes from the RESOLVED SCOPE, never from the request.
      const confirmDecisionId = firstString(input.decisionId)
      let confirmProjectNo = null
      if (confirmDecisionId) {
        try {
          const located = await readConfirmationDecisionProjectNo({
            recordsApi: getMultitableRecordsApi(),
            provisioning: getMultitableProvisioning(),
            targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
            permission: 'admin',
            decisionId: confirmDecisionId,
          })
          confirmProjectNo = located && located.projectNo ? located.projectNo : null
        } catch {
          // FAIL-OPEN, on purpose. See above: this is a nullable audit column, not a gate.
          //
          // It swallows PROGRAMMING errors too — rename the export and every confirm silently files
          // a NULL instead of crashing. That is the right trade here (a broken audit column must not
          // break confirms) and it is not unwatched: the happy-path case in
          // stock-preparation-permission-matrix.test.cjs asserts the column equals the ledger's
          // projectNo, so a degraded-to-always-NULL lookup goes red there.
          confirmProjectNo = null
        }
      }
      // A confirmation resolves a planner exception, so it rides the existing exception_resolve
      // audit action with a fixed operation subtype (the audit vocabulary is migration-frozen).
      // Record intent FIRST: if the SQL audit store is unavailable or refuses the payload, no
      // multitable patch may occur.
      await audit.append({
        tenantId,
        // The ledger row's own project handle — same calibre as the export's and reconcile's. NULL
        // whenever the lookup could not name exactly one row, whenever that row's cell is empty or
        // is not handle-shaped (the export applies a length / control-character floor, because unlike
        // reconcile's this string comes out of a cell a person can type into), and whenever the
        // lookup itself threw.
        projectId: confirmProjectNo,
        action: 'exception_resolve',
        subjectId: confirmDecisionId,
        mode: 'confirmation_decision_requested',
        actor: user.id || user.email,
        detail: {
          operation: 'confirmation_decision_confirm',
          // Enum-shaped when present; omitted (not undefined) when the request is malformed so the
          // audit row still lands and the module's own named validation error reaches the caller.
          ...(firstString(input.resolutionAction) ? { resolutionAction: firstString(input.resolutionAction) } : {}),
        },
      })
      // S4 (ADR §6 「confirm 裁决 … 同一个 409（不改账本，不发钉钉）」, register R-38). With the
      // project-sheets switch on, a decision whose LEDGER ROW names an archived project is refused
      // 409 STOCK_PREPARATION_PROJECT_ARCHIVED and the ledger is not patched. The check runs INSIDE
      // the write, on the one row the write itself located and is about to patch — keyed by that
      // row's own project cell and the VERIFIED tenant, never by anything the caller sent — so it
      // cannot be skipped by a soft lookup that failed or by a project number the audit column's
      // shape floor drops. The intent row above still lands first, exactly as for every other refusal
      // of this route ("audit row + error"). A registry read that fails PROPAGATES: with the switch on,
      // "could not tell whether the project is archived" is not "it is not archived". A row naming no
      // project, or a project the registry does not hold, is unchanged. Switch off: no hook at all,
      // so the write is byte-identical to before S4.
      const assertProjectWritable = stockPreparationProjectSheetsEnabled(process.env)
        ? async (ledgerProjectNo) => {
          if (!ledgerProjectNo) return
          const registered = await requireStockPreparationProjectTargets().get({ tenantId, projectNo: ledgerProjectNo })
          if (registered && registered.status === 'archived') {
            throw new HttpRouteError(409, 'STOCK_PREPARATION_PROJECT_ARCHIVED', 'this project\'s stock-preparation sheet is archived; restore it before confirming its decisions', { field: 'projectNo' })
          }
        }
        : undefined
      const result = await confirmConfirmationDecision({
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        permission: 'admin',
        decisionId: input.decisionId,
        inputFingerprint: input.inputFingerprint,
        resolutionAction: input.resolutionAction,
        resolvedValue: input.resolvedValue,
        resolvedAuxValue: input.resolvedAuxValue,
        notes: input.notes,
        confirmedBy: user.id || user.email,
        ...(assertProjectWritable ? { assertProjectWritable } : {}),
      })
      // S3 fix round 1 (R5): a confirmation changes the project's 「等您拿主意」 count; its overview row
      // follows (switch on, project known). Best-effort — the confirmation already happened.
      if (confirmProjectNo) await updateProjectOverviewRowBestEffort(tenantId, confirmProjectNo)
      return sendOk(res, result)
    },

    // 按项目导出物料 Excel — 仓库/采购 take THIS PROJECT's material list after the approval chain
    // completes ("导出涉及的物料信息为 excel 到本地处理"). See the ROUTES-array comment and
    // stock-preparation-prep-line-export.cjs's header for the read-side contract (unknown project vs.
    // zero-active-rows, the column projection's source).
    //
    // GATE CHOICE: requireAccess(req, STOCK_PREP_OPERATE) — the SAME code that gates the ONE other
    // value-bearing stock-prep read in this file, stockPreparationConfirmationDecisionsValueEntry (the
    // per-decision value readback, O1' ruling). Every OTHER stock-prep GET in this family is
    // deliberately values-free (stock-prep:read queue-watcher tier: counts, enums, handles); this
    // route is the second, deliberate exception — it carries customer VALUES (material names,
    // quantities) — so it rides the SAME notch-tighter OPERATE tier rather than the broad READ tier,
    // for the identical reason the value-entry read does: the queue-watcher tier (supervisor, auditor,
    // dashboard) must keep seeing counts/enums only, never a value. See the PR body for the full
    // justification (including the alternatives considered and rejected).
    async stockPreparationPrepLineExport(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_PREP_LINE_EXPORT_QUERY_KEYS,
        'STOCK_PREPARATION_PREP_LINE_EXPORT_REQUEST_INVALID',
      )
      const projectNo = firstString(input.projectNo)
      if (!projectNo) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_PREP_LINE_EXPORT_REQUEST_INVALID', 'projectNo is required', { field: 'projectNo' })
      }
      // WHOSE MATERIALS ARE THESE — the same operator value scope the per-decision readback and the
      // project directory use, for the same reason and closing the same pre-existing hole: on a
      // deployment whose tokens carry no tenant claim, `resolveTenantId` compared the request's
      // tenant against a `user.tenantId` the auth middleware had filled from the `x-tenant-id`
      // HEADER, so a tenant-A operator sending `x-tenant-id: tenant-b` was served tenant B's
      // MATERIAL NAMES AND QUANTITIES with a 200. See the scope module's header for the whole
      // posture; the short version is that a value-bearing read must derive its tenant from the
      // AUTHENTICATED principal with the host vouching for the pairing, never from anything the
      // caller can set. Resolved BEFORE the table action below, so an unauthorized or cross-tenant
      // caller costs no action lookup either.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      const tenantId = scope.tenantId
      // READ THE TABLE APPLY WRITES. Resolved through the SAME seam every other stock-prep route
      // uses to reach its target — getTableAction + assertStockPreparationTargetReady — so the read
      // side cannot pick a different sheet from the write side. The first cut hardcoded the
      // canonical objectId and resolved it through provisioning, which is empty on every default
      // install: apply is sandbox-only unless an owner configured a production policy, so the rows
      // are in the sandbox twin and every project answered 404.
      //
      // WHAT THE VERIFIED TENANT DECIDES HERE. It keys the ACTION LOOKUP — and so the persisted
      // per-tenant SOURCE binding — and it keys the audit row, so a header-spoofed tenant can no
      // longer steer either of those. It does NOT pick the SHEET: `action.target` is DEPLOY-TIME
      // configuration shared by every tenant on the deployment (`getTableAction` is keyed by
      // actionId alone, and the persisted source binding overrides only the source, never the
      // target), and the only row-level scoping inside it is `projectNo`.
      // S1: a READ purpose — an archived project's sheet still exports (ADR §6 read-only); the wall
      // below then runs on the resolved project sheet exactly as it ran on the env target.
      const action = assertStockPreparationTargetReady(
        await tableActions.getTableAction({ tenantId, actionId: PLM_STOCK_PREPARATION_ACTION_ID, projectNo, targetPurpose: 'read' }),
      )
      // ...SO THE SHEET MUST BE PROVEN TO BE THE CALLER'S OWN before a single row is read — the SAME
      // wall the 结转 write runs (assertStockPreparationTargetBelongsToTenant, above), answering in
      // this route's own vocabulary (PREP_LINE_EXPORT_TARGET_*).
      //
      // Without it the binding on its own handed EVERY tenant on the deployment the same sheet: a
      // tenant-B operator whose scope resolved cleanly to tenant B was served tenant A's material
      // names and quantities by naming one of tenant A's project numbers, 200, because nothing
      // between the verified tenant and the records read ever asked whose sheet it was. The carry
      // route closed exactly this on its write side; the read side of the same sheet stayed open.
      //
      // The sheet is the caller's when the ownership registry says so (the 222 shape: a sheet the
      // tenant's own ensure provisioned, bound by hand, whose id is not the one derived for the
      // action's objectId), or — only when the registry has no row — when its id is the one derived
      // for (this tenant's staging project, target.objectId) (a pre-registry install). Anything else
      // is refused 409 with ZERO records IO, no audit row and no workbook. The staging project is
      // derived from the RESOLVED scope and nothing in the request; one registry read, no records.
      await assertPrepLineExportTargetBelongsToTenant({
        // The RAW host surface, as on the carry route: `getMultitableProvisioning()` would throw its
        // own generic 503 for a host lacking `findObjectSheet`, masking this check's typed 501 about
        // the ownership port it actually needs.
        provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
        targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        target: action.target,
      })
      // PR-5 — THE FORMAL-EXPORT GATE (stock-preparation-export-gate.cjs; design §11, §23.7 O-21 as replaced;
      // plan §5.3 「第一期启用项目存在上述任一未完成状态，或状态无法可靠读取时，服务端拒绝正式导出」). The fixed
      // order, every read FRESH and awaited: G0 (lock generation) -> C1 (derived state) -> the rows, then the
      // settlement's own digest read, then the workbook IN MEMORY -> C2 (derived state + the settled machine
      // digest) -> G1 (lock generation: same token AND epoch, no lease). A governed project exports only when it
      // is complete AND settled and nothing moved in between; a not-governed project keeps today's rows, audit
      // row and workbook bytes (C09) under the same G0 lease refusal and G0/G1 bracket (O-9). Every refusal
      // streams nothing and audits `export_refused` with the code and tokens only. The governance service and
      // the lock are REQUIRED here (501 by name when unwired, like every lane): a formal surface never
      // falls back to "not governed".
      const refreshServices = requireStockPreparationRefreshServices()
      const exportLock = requireStockPreparationProjectWriteLock()
      const refreshHandle = refreshGovernanceFor(tenantId)
      const exportScope = { tenantId, projectNo, sheetId: action.target.sheetId }
      if (!stockPreparationXlsxExport || typeof stockPreparationXlsxExport.buildWorkbookBuffer !== 'function') {
        throw new HttpRouteError(501, 'PREP_LINE_EXPORT_XLSX_UNAVAILABLE', 'xlsx export capability is not available')
      }
      // The records surface is looked up HERE, with the other unwired-capability 501s and before the gate's try: an
      // unwired host answers its 501 with no audit row, like an unwired governance / lock / xlsx (XR-07). An object
      // lookup, not a read — G0 still precedes every read.
      const exportRecordsApi = getMultitableRecordsApi()
      let gate
      try {
        gate = await runFormalExportGate({
          readGeneration: () => exportLock.readGeneration(sheetWriteScopeKey(action.target.sheetId)),
          readRefreshState: () => refreshServices.governance.readRefreshState(exportScope),
          readData: async (read, { governed }) => {
            // The export rows FIRST (today's read, byte for byte for a not-governed project)...
            const exportResult = await exportStockPreparationPrepLines({
              recordsApi: exportRecordsApi,
              target: action.target,
              projectNo,
              permission: 'admin',
              ...(governed ? { continuation: continuationExportInputOf(read.consult) } : {}),
            })
            if (!governed) return { exportResult, sheetMachineDigest: null }
            // ...THEN the settlement's own projection: the planner's reader, the strict pack band (TD-22) and the
            // ONE shared digest — never the export's own column projection (design §9.2). A host-side machine
            // write landing between the two reads moves this digest away from the settlement (409).
            const existingRows = await tableActionInternals.readExistingStockPreparationRows(exportRecordsApi, action.target, projectNo, { pullBatchBand: pullBatchBandFor(tenantId, action.target) })
            const planningInputs = planningInputsOrRefuse(await refreshHandle.planningInputs(action))
            const machineFieldIds = machineBandFieldIds({ template: action.template, installedFieldProperties: planningInputs.installedFieldProperties })
            return { exportResult, sheetMachineDigest: sheetMachineDigest(existingRows, { machineFieldIds }) }
          },
          buildFile: ({ exportResult }) => stockPreparationXlsxExport.buildWorkbookBuffer({
            sheetName: stockPreparationExportSheetName(projectNo),
            headers: exportResult.headers,
            rows: exportResult.rows,
          }),
        })
      } catch (error) {
        // EVERY failure of the gate call leaves ONE values-free `export_refused` row (step-4 review follow-ups,
        // item 2, #6566 N2): a refusal of the gate or of the reader (409 RETARGETED / TENANT_MISMATCH, 503
        // unreadable), a lane-class refusal inside R (the pack-install ledger read), a host read failure, a
        // failing build — the code and the closed reason / status / store tokens, never a message or a value.
        await audit.append({
          tenantId,
          projectId: projectNo,
          action: 'prep_line_export',
          actor: user.id || user.email,
          mode: 'export_refused',
          detail: stockPreparationExportRefusalAuditDetail(error),
        })
        throw error
      }
      const exportResult = gate.data.exportResult
      // Record intent FIRST — the same "audit before the effect is observable" discipline the write
      // routes use: if the audit store is unavailable or refuses the payload, no workbook may be
      // streamed. Values-free: counts only, never a material name/quantity.
      await audit.append({
        tenantId,
        projectId: projectNo,
        action: 'prep_line_export',
        actor: user.id || user.email,
        mode: exportResult.activeRowCount > 0 ? 'export' : 'export_empty',
        detail: {
          operation: 'prep_line_export',
          totalRowCount: exportResult.totalRowCount,
          activeRowCount: exportResult.activeRowCount,
          columnCount: exportResult.headers.length,
          // PR-5, GOVERNED projects only (a not-governed row is byte-identical to before this change): the state
          // the gate passed on, the live relationships and the rows the 沿用说明 column names — counts and tokens.
          ...(gate.governed ? {
            refreshState: gate.state.status,
            continuationCount: gate.state.counts ? gate.state.counts.continuations : 0,
            continuedRowCount: Number.isInteger(exportResult.continuedRowCount) ? exportResult.continuedRowCount : 0,
          } : {}),
        },
      })
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      res.setHeader('Content-Disposition', `attachment; filename="${stockPreparationExportFilename(projectNo)}"`)
      // Lets the front end tell "downloaded, but this project has zero active material rows right now"
      // apart from a normally populated export, without parsing the binary body — see the UI notice.
      res.setHeader('X-Stock-Prep-Export-Row-Count', String(exportResult.activeRowCount))
      return res.send(gate.file)
    },

    // 一线看得见自己工厂的项目 — THE OPERATOR PROJECT DIRECTORY / WORKLIST.
    //
    // WHAT CHANGED, AND WHAT DID NOT. The values-free project list
    // (GET /stock-preparation/projects, `requireAccess(req, 'read')`) is UNTOUCHED — same gate, same
    // module, same byte-identical projection, still serving the platform/admin workspace with handles,
    // a closed enum and counts. This is a SIBLING route with its own manifest row, and it is the only
    // one that carries `projectNo` / `projectName`.
    //
    // THE POSTURE, ruled by the owner: the boundary is "WHOSE DATA IS IT", not "which screen is it".
    // The values-free stance exists to keep the PLATFORM/CONSULTANT side out of customer values — the
    // original design of this line said so in as many words ("The live UI may show business values to
    // authorized operators because the operator is working inside the tenant workspace. Issue/customer
    // evidence must remain values-free", data-factory-plm-project-bom-stock-preparation-design-
    // 20260604.md:282-284). A factory operator seeing their OWN tenant's project numbers and names is
    // that live UI, not the evidence channel.
    //
    // THE THREE GATES the H0 plane-boundary lock requires of any value-bearing read (三重门,缺一不可),
    // all present here:
    //   1. RBAC — `stock-prep:operate`, an independent value-read permission that is NOT
    //      `integration:read` (R-11's mapping is zero-automatic), and the SAME tier already carrying
    //      the only two other value-bearing stock-prep reads (value-entry, and the materials export
    //      which already ships material names and quantities).
    //   2. SERVER-SIDE FIELD WHITELIST — the projection is fixed in
    //      stock-preparation-operator-project-directory.cjs. Two value fields, named in code; the row
    //      is never spread into the response.
    //   3. AUDIT — appended below, and appended BEFORE the values reach the caller, so an audit store
    //      that refuses the row means no value-bearing body is ever sent (H3-0 ③, fail-closed).
    //
    // AND THE SCOPE, which is what makes gate 1 mean "their own": `resolveOperatorValueScope` derives
    // the tenant from the AUTHENTICATED principal, prefers the VERIFIED token claim over the
    // header-fillable `user.tenantId`, refuses any request-carried tenant that disagrees, refuses a
    // principal with no tenant of its own (which is where a tenantless platform admin lands — us), and
    // makes the host vouch for the (user, tenant) pairing. Deliberately NOT `resolveTenantId`: that
    // helper lets a tenantless platform admin steer `tenantId` from the request, which is exactly the
    // cross-tenant capability a value-bearing read must not inherit.
    async stockPreparationOperatorProjectDirectory(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_OPERATOR_PROJECT_DIRECTORY_QUERY_KEYS,
        'STOCK_PREPARATION_OPERATOR_PROJECT_DIRECTORY_REQUEST_INVALID',
      )
      // Establish WHOSE data may be shown before any IO. Every refusal this can raise is decided from
      // the principal plus the request's own tenant carriers, so an under-privileged, tenantless or
      // cross-tenant caller costs zero records/provisioning work.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      // H13 — same probe, same reason, for `project_directory_read` (migration 082). This route's
      // append is fail-closed and precedes the response too, so without it a deployment on an older
      // schema answered the directory read with a raw CHECK violation rather than with the 503 that
      // says which migration to run. After the scope, before any records IO.
      await requireStockPreparationAuditVocabulary(audit, 'project_directory_read', '082', scope.tenantId)
      // THE UNION IS OPT-IN, AND THIS IS THE WHOLE SWITCH (核验裁决 r3). `false` here means this
      // handler behaves exactly as it did before 设计稿 N1: no table-action lookup, no bound-sheet
      // scan, no audit window, and a response and audit row whose key sets are unchanged. See the
      // query-key allowlist above for the cost argument the owner ruled on.
      const includePullTargets = firstString(input.includePullTargets) === '1'
      let recent = []
      if (input.recentProjectNos !== undefined) {
        if (!includePullTargets || typeof input.recentProjectNos !== 'string') {
          throw new HttpRouteError(400, 'STOCK_PREPARATION_OPERATOR_PROJECT_DIRECTORY_REQUEST_INVALID', 'Invalid recent projects')
        }
        recent = input.recentProjectNos.split(',')
        if (recent.length > 30 || !recent.every(isValidStockPrepProjectNo)) {
          throw new HttpRouteError(400, 'STOCK_PREPARATION_OPERATOR_PROJECT_DIRECTORY_REQUEST_INVALID', 'Invalid recent projects')
        }
      }
      // THE BOUND TABLE-ACTION TARGET — the sheet `apply` actually writes to, and the SECOND store
      // this directory is a union over (设计稿 N1). Without it the directory reads only the MVP
      // project ledger, which `mvp-persist` writes and `mvp-persist` is platform-admin: a project a
      // floor operator pulled themselves was never in this response at all.
      //
      // AN UNREADABLE ACTION IS A DEPLOYMENT STATE, NOT A FAILURE OF THE DIRECTORY, so ANY refusal
      // from the registry becomes "no bound target": the response comes back with
      // `pullTargetReady: false`, the page renders 「表还没建好」, and the archive half of the union
      // still answers.
      //
      // WHY ANY, AND NOT THE TWO NAMED CODES 项目备料页 CATCHES. This lookup is not just a config
      // read — `getTableAction` resolves the PERSISTED source binding on the way out, and the
      // registry deliberately lets that store's exceptions PROPAGATE (see the note at the registry's
      // own construction), so `TABLE_ACTION_SOURCE_BINDING_SCOPE_REQUIRED`, a normalize refusal, or a
      // plain "relation does not exist" on a half-migrated upgrade all reach here. Every one of them
      // would have turned the operator's LANDING PAGE into a 500 over a table this route can simply
      // report as unbound — while every other failure path in this feature degrades. 项目备料页 keeps
      // the narrow catch because it is a single-project page a reader arrives at deliberately; the
      // landing page is where the whole tier starts, and it must open.
      let boundTarget = null
      // S1 (ADR §3.1 Q3): with the switch on the directory's union scan must NOT read the old mixed
      // sheet, so no bound target is resolved at all — the directory then carries the MVP ledger
      // projects only, until S2/S3 enumerate the registry rows here. With the switch off this is the
      // readiness probe it always was (the env target, no overlay).
      if (includePullTargets && !stockPreparationProjectSheetsEnabled(process.env)) {
        try {
          const boundAction = await tableActions.getTableAction({
            tenantId: scope.tenantId,
            actionId: PLM_STOCK_PREPARATION_ACTION_ID,
            targetPurpose: 'readiness',
          })
          boundTarget = boundAction && boundAction.target ? boundAction.target : null
        } catch {
          boundTarget = null
        }
      }
      // S3 (ADR §5 「首页与项目查询」): with the switch ON the floor's projects are enumerated from the
      // project-sheet REGISTRY (one row per registered project, archived flag and bounded counts),
      // under the same union opt-in the bound-sheet scan rides. Keyed by the VERIFIED tenant. A
      // registry that cannot be read degrades to "not enumerated" — the landing page must open.
      let projectTargetRows = null
      if (includePullTargets && stockPreparationProjectSheetsEnabled(process.env)
        && stockPreparationProjectTargets && typeof stockPreparationProjectTargets.list === 'function') {
        try {
          projectTargetRows = await stockPreparationProjectTargets.list({ tenantId: scope.tenantId })
        } catch {
          projectTargetRows = null
        }
      }
      const scanContext = includePullTargets && (boundTarget || recent.length)
        ? await projectDirectoryScanContext(scope.tenantId, recent, boundTarget)
        : { cache: pullTargetScanCache, deleted: [] }
      const result = await listOperatorProjectDirectory({
        recordsApi: getMultitableRecordsApi(),
        provisioning: getMultitableProvisioning(),
        // Derived from the VERIFIED scope, never from the request — there is no reachable input by
        // which tenant A's caller addresses tenant B's staging project.
        targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        scope,
        projectTargets: projectTargetRows,
        // 设计稿 N1, BEHIND THE OPT-IN. The module reads `boundTarget` and `audit` only under this
        // flag, so opting out is one decision here rather than four conditionals spread downstream.
        includePullTargets,
        boundTarget,
        // ONE FULL-SHEET SCAN PER WINDOW, NOT PER CLICK — and only on the opt-in path, which is the
        // only path that scans. The refresh button on the surfaces that DO opt in is replayable by
        // anyone holding the operate grant, so the union scan is memoized for a few seconds per
        // proved-own sheet; concurrent refreshes share one in-flight scan instead of starting one
        // each. The window lowers FREQUENCY only — it does not make a single scan cheaper, and it
        // does not lift the 50,000-row cap.
        pullTargetScanCache: scanContext.cache,
        // For `lastExportAt` only, and read through ONE bounded descending window rather than one
        // query per project — see `lastExportAtByProjectNo`. This route's own audit APPEND below is
        // unrelated and unchanged.
        audit,
        // N2 — OPT-IN, and off by default. The index's KEYS are customer project numbers, and this
        // route's top-level key set is frozen and asserted (S-02a), so it is served only to a caller
        // that asked for it in as many words.
        includePendingCounts: firstString(input.includePendingCounts) === '1',
        // PR-5 (design §11): `pendingDecisionCount` is the UNION of the confirmation ledger and the open refresh
        // holds; an unreadable hold table makes `ledgerReady` false, never "zero holds".
        refreshHoldCounts: await openHoldCountsFor(scope.tenantId),
        // Pre-pilot fix batch 8(c) (R-91): per registry row, the hold count, the pending reviews and the blocked token.
        refreshFacts: await directoryRefreshFactsFor(scope.tenantId, projectTargetRows),
      })
      // VALUES-FREE AUDIT over a value-bearing response. Counts, booleans and handles only: no
      // projectNo, no projectName, and no `projects` array — the row records THAT a directory read
      // happened and how big the answer was, never what was in it. Appended before the response so a
      // refusing audit store blocks the values (H3-0 ③).
      await audit.append({
        tenantId: scope.tenantId,
        action: 'project_directory_read',
        actor: scope.actorId,
        mode: result.pendingProjectCount > 0 ? 'operator_directory' : 'operator_directory_idle',
        detail: {
          operation: 'operator_project_directory',
          projectCount: result.projectCount,
          pendingProjectCount: result.pendingProjectCount,
          directoryReady: result.directoryReady,
          ledgerReady: result.ledgerReady,
          // WHICH STORES ANSWERED, and whether the answer was whole. Booleans only — the trail must
          // be able to tell 「目录是空的」 from 「拉取目标没绑好」 from 「扫描被上限截断了」 from
          // 「读挂了」 when an operator says their project is missing, and none of those four is
          // inferable from `projectCount` alone. `pullTargetScanCapped` is what splits the last two:
          // the scan hitting PULL_TARGET_MAX_PAGES and the scan breaking mid-flight both raise
          // `directoryMayBeIncomplete`, and they are a config decision and an incident respectively.
          //
          // PRESENT ONLY ON THE OPT-IN PATH, exactly like the response keys they mirror. A read that
          // did not scan has nothing to report about the scan, and three booleans that were really
          // "nobody asked" would make the trail read as a deployment with a broken binding on every
          // ordinary home-page open — which is how a trail stops being evidence.
          ...(includePullTargets ? {
            pullTargetReady: result.pullTargetReady,
            directoryMayBeIncomplete: result.directoryMayBeIncomplete,
            pullTargetScanCapped: result.pullTargetScanCapped,
          } : {}),
          tenantClaimVerified: scope.tenantClaimVerified,
        },
      })
      if (recent.length) {
        res.setHeader?.('Cache-Control', 'private, no-store')
        return sendOk(res, { ...result, deletedRecentProjectNos: scanContext.deleted })
      }
      return sendOk(res, result)
    },

    // 通知下一步 —— WHOSE TURN IS IT. The read half of the 备料 handoff.
    //
    // GATE CHOICE: requireAccess(req, STOCK_PREP_READ) — the broad queue-watcher tier, same as the
    // confirmation-decision queue beside it, because everything this returns is values-free: step
    // keys drawn from the closed handoff vocabulary, cursor integers, booleans, and handler COUNTS.
    // Handler IDENTITIES are deliberately NOT returned (projectHandoffSteps projects them to a
    // count): a supervisor watching the queue has no need for the personnel roster, and a values-free
    // surface that leaks a staff list is still a leak. The ONE identity-derived fact that does cross
    // is `isCurrentHandler` — a boolean about the CALLER's own turn, computed server-side so the
    // front end never has to hold a roster to decide whether to show the button.
    async stockPreparationHandoffStatus(req, res) {
      const user = requireAccess(req, STOCK_PREP_READ)
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_HANDOFF_STATUS_QUERY_KEYS,
        'STOCK_PREPARATION_HANDOFF_REQUEST_INVALID',
      )
      const projectNo = firstString(input.projectNo)
      if (!projectNo) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_HANDOFF_REQUEST_INVALID', 'projectNo is required', { field: 'projectNo' })
      }
      // Same shape rule as the advance route below — see there for why a projectNo is a HANDLE. The
      // read has a smaller blast radius (it writes nothing and composes no message body, it only
      // echoes the handle back), but one route accepting a shape its sibling refuses is how the two
      // drift apart, and the echo is itself a reflection surface.
      if (!isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(
          400,
          'STOCK_PREPARATION_HANDOFF_PROJECT_NO_INVALID',
          'projectNo must be a business project handle: alphanumeric, then alphanumerics and . _ - / only, at most 80 characters',
          { field: 'projectNo' },
        )
      }
      // RC2 — THE TENANT COMES FROM THE PRINCIPAL THE HOST VOUCHES FOR, NEVER FROM A HEADER.
      //
      // This read used to call `resolveTenantId(req, input)`, i.e. `user.tenantId` — and
      // `hydrateAuthenticatedUser` copies the x-tenant-id REQUEST HEADER onto that field whenever the
      // verified token carries no tenant claim (a perfectly ordinary state: `resolveSessionTenantId`
      // omits the claim for any account with zero or two-plus org memberships). One header therefore
      // decided whose cursor this route reported.
      //
      // It now goes through the SAME #5445 resolver the value-bearing reads use, at its OWN tier: the
      // payload here is values-free (step keys, cursor integers, booleans, handler counts), so it
      // stays on the broad queue-watcher READ tier — a supervisor is meant to see whose turn it is —
      // while the tenant is still derived from the verified claim, refused when a carried tenant
      // contradicts it, refused for a principal with no tenant of its own, and vouched for by the host.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
        requiredTier: STOCK_PREP_READ,
      })
      const tenantId = scope.tenantId
      const chain = loadStockPreparationHandoffChain()
      // RC7: a chain bound to ANOTHER tenant is, from here, no chain at all — the workbench renders
      // nothing rather than a turn signal this tenant may not act on.
      if (!chain.configured || (chain.tenantId && chain.tenantId !== tenantId)) {
        // NOT an error. An unconfigured deployment asking "whose turn is it" gets a truthful "there
        // is no chain here", 200, so the workbench can render nothing without treating the absence of
        // an optional feature as a failure of the page it lives on.
        return sendOk(res, {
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
          // J5: every key the configured branch returns appears here too, at its inert value. The TS
          // interface declares them required, and a client reading `undefined` where the type promises
          // `false` is a bug waiting for its first reader — the two branches drifted once already,
          // which is why the suite pins this literal field-for-field.
          notificationsConfigured: false,
          resendableStepKey: null,
          lostStepKeys: [],
        })
      }
      const store = requireStockPreparationHandoffStore()
      // RC3: no `workspaceId`. The turn is a fact about a PROJECT, and the scope key that used to
      // carry a caller-supplied workspace is the same key the at-most-once notification claim rides —
      // see the store and migration 084. `workspaceId` stays in the query allowlist for shape
      // compatibility with the rest of this family (the workbench spreads one scope object into every
      // call) and is deliberately NOT read here.
      const persisted = await store.get({ tenantId, projectNo })
      // No row == never handed off == the chain is at step 0. Absence and zero are the same state.
      const stepIndex = persisted ? persisted.stepIndex : 0
      const completed = stepIndex >= chain.steps.length
      const currentStep = completed ? null : chain.steps[stepIndex]
      const notified = persisted ? persisted.notifiedStepIndex : null
      const notificationsConfigured = chainHasDestinationForHop(chain, false) || chainHasDestinationForHop(chain, true)

      // J1(a) — IS THE TAIL HOP STILL RESENDABLE, BY THIS CALLER? Four conditions, each load-bearing:
      //   * there IS a tail hop (`stepIndex >= 1`) — at step 0 nothing has been handed off yet;
      //   * it is unclaimed. `notified === null` means nothing was ever claimed, which leaves the tail
      //     resendable only when the tail IS hop 0; otherwise the tail is unclaimed exactly when the
      //     max sits one below it (`notified === stepIndex - 2`);
      //   * the chain actually sends something for that hop — otherwise there is nothing to resend;
      //   * and the caller is its configured handler, because `planStockPreparationHandoffAdvance`
      //     checks the roster of the step being REPLAYED. Inviting anybody else to click would be
      //     inviting them into a 403.
      const tailStepIndex = stepIndex - 1
      const tailUnclaimed = notified === null ? stepIndex === 1 : notified === stepIndex - 2
      const resendableStepKey = (
        tailStepIndex >= 0
        && tailUnclaimed
        && chainHasDestinationForHop(chain, tailStepIndex === chain.steps.length - 1)
        && isHandlerOfStep(chain, tailStepIndex, scope.actorId)
      )
        ? chain.steps[tailStepIndex].key
        : null

      // J1(b) — WHICH HOPS ARE GONE FOR GOOD. Read from the trail, not inferred from the cursor: the
      // advance route writes one `notification_lost` row per hop at the moment it becomes
      // irreversible, and that row is the ONLY representation of an interior gap that exists.
      //
      // Fail-soft on purpose: this is a display hint on a values-free read, so a missing or unhappy
      // audit store costs the banner, never the turn signal. Bounded, and scoped to this project.
      let lostStepKeys = []
      const auditForLost = (services && services.stockPreparationAuditStore) || null
      if (notificationsConfigured && auditForLost && typeof auditForLost.list === 'function') {
        try {
          const trail = await auditForLost.list({
            tenantId,
            projectId: projectNo,
            action: 'handoff_advance',
            limit: STOCK_PREPARATION_HANDOFF_LOST_LOOKBACK,
          })
          const seen = new Set()
          for (const entry of (trail && trail.entries) || []) {
            if (!entry || entry.mode !== 'notification_lost') continue
            const lost = entry.detail && Number(entry.detail.lostStepIndex)
            if (!Number.isInteger(lost) || lost < 0 || lost >= chain.steps.length) continue
            if (seen.has(lost)) continue
            seen.add(lost)
            lostStepKeys.push(chain.steps[lost].key)
          }
        } catch (error) {
          if (routeLogger && typeof routeLogger.warn === 'function') {
            routeLogger.warn('[plugin-integration-core] stock-prep handoff: could not read the lost-notification trail; the turn signal is unaffected')
          }
          lostStepKeys = []
        }
      }
      return sendOk(res, {
        configured: true,
        projectNo,
        steps: projectHandoffSteps(chain),
        stepCount: chain.steps.length,
        stepIndex,
        currentStepKey: currentStep ? currentStep.key : null,
        terminal: !completed && stepIndex === chain.steps.length - 1,
        completed,
        isCurrentHandler: !completed && isHandlerOfStep(chain, stepIndex, scope.actorId),
        notifiedStepIndex: notified,
        // G6: whether this chain notifies at all. Without it the workbench cannot tell a hop whose
        // notice was LOST from a turn-state-only deployment, whose `notifiedStepIndex` is null
        // forever and correctly so.
        notificationsConfigured,
        // J1 — THE TWO STATES, CARRIED SEPARATELY, BECAUSE THE COLUMN CANNOT TELL THEM APART.
        //
        // `notified_step_index` is a monotonic MAX. From it alone exactly one thing is derivable:
        // whether the TAIL hop (the one just completed, `stepIndex - 1`) has been claimed. An
        // INTERIOR unclaimed hop — one below the max — is not representable at all, because a later
        // claim raises the max straight past it.
        //
        // G6 read that column and got both answers backwards. Its predicate fired on the tail hop,
        // which is precisely the hop RC1 makes RECOVERABLE by the same handler's next click, and told
        // the operator it could never be resent — copy that discourages the one action that fixes it.
        // And it stayed silent for the superseded hop, which really is gone. So:
        //
        //   resendableStepKey — the tail hop, unclaimed, and YOU are its handler: press again.
        //   lostStepKeys      — read back from the `notification_lost` audit rows the advance route
        //                       writes, because that trail is the only place an interior gap exists.
        resendableStepKey,
        lostStepKeys,
      })
    },

    // 通知下一步 —— I'M DONE, TELL THE NEXT ONE. The write half.
    //
    // GATE CHOICE: requireAccess(req, STOCK_PREP_OPERATE) — the same notch as
    // stockPreparationConfirmationDecisionsConfirm, and for the same reason: this mutates durable
    // state AND has an effect outside the system (a DingTalk message that makes someone's phone
    // buzz). It must not ride the broad READ tier that the status read above uses, because that tier
    // is the queue-WATCHER tier (supervisor, auditor, dashboard) and a watcher must not be able to
    // move somebody else's work along.
    //
    // The permission is necessary but NOT sufficient: planStockPreparationHandoffAdvance additionally
    // requires the caller to be a configured handler of the step being handed off. Platform admins
    // are NOT exempted from that — an admin advancing someone else's step would make the audit trail
    // say a person handed off when they did not.
    //
    // ORDER OF OPERATIONS, chosen deliberately and pinned by the suite:
    //   1. gate, parse, VALIDATE the projectNo's shape, load the chain — nothing observable yet
    //   2. resolve the tenant from the VERIFIED principal, host-vouched  — RC2
    //   2b. probe the audit vocabulary, under that tenant                — F2 (a write; never before 2)
    //   3. plan the advance against the persisted cursor                 — the handler gate, RC6
    //   4. prove the project EXISTS in the bound target                  — a 404 before any write
    //   5. COMMIT the turn (compare-and-set, cursor only)
    //   6. AUDIT what actually happened
    //   7. CLAIM the notification (its own compare-and-set)              — RC1
    //   8. SEND it, best effort
    //
    // STEP 3 IS BEFORE STEP 4, and that is RC6. The existence probe used to run first, so a caller the
    // route was about to refuse could still tell 404 (that project number is real) from 403 (it is
    // not) — a project-number oracle for anyone holding stock-prep:operate, costing a records query
    // per guess and leaving no audit row behind. Planning first refuses a non-handler with ONE answer
    // for every project number, real or invented, before any records IO. The handler's own 404 is
    // unchanged: the check did not go away, it moved behind the gate.
    //
    // STEPS 5-7 ARE THREE WRITES, NOT ONE, and that is RC1. See the store's `claimNotification`.
    //
    // STEP 6 IS AFTER STEP 5, and that is a correction rather than the original design. The first cut
    // audited the INTENT first — the same "record intent FIRST" discipline the rest of this family
    // uses — and it was wrong HERE for a reason specific to this route: the store's compare-and-set
    // can REFUSE (a concurrent advance won the row), and the pre-written row said `mode: 'advanced'`
    // for a handoff that never happened. An append-only trail cannot take that back. So the trail
    // now records outcomes it has SEEN: a refusal from the planner or the store leaves NO row, and
    // every row on this trail describes a cursor move that really landed.
    //
    // THAT FIX HAD A MIRROR IMAGE, AND STEP 7 IS WHERE IT IS ANSWERED (RC1). While the notification
    // claim was stamped inside step 5's transaction, an audit append that FAILED left a hop whose
    // cursor had moved and whose claim was already spent — the next click is a replay, a replay could
    // not re-claim, and nobody was ever told. So the claim is now its own compare-and-set, taken
    // AFTER the trail row lands. Every one of the three writes is idempotent and the next click
    // resumes whichever of them did not happen; the CAS is what keeps "resumable" from meaning
    // "twice".
    //
    // What the old ordering bought is kept by other means: `requireStockPreparationAudit()` still
    // runs FIRST, so an unavailable audit store is a 501 before anything is read or written — and
    // `requireStockPreparationAuditVocabulary`, once the tenant is known, additionally refuses by name
    // and with the migration number a database whose CHECK constraint does not yet know this action.
    //
    // Step 6 is AFTER step 4 on purpose, and a failure there does NOT roll anything back. The turn is
    // the durable business fact — 张三 really did finish — and a DingTalk outage must not silently
    // un-finish it, leaving the workbench claiming it is still his step. The caller is told the truth
    // instead (`notified: false`, `notifyOutcome: 'failed'`) and the UI says so in words, so a human
    // can go and tell the next person. See the store for why this is at-most-once rather than
    // at-least-once.
    async stockPreparationHandoffAdvance(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      // F2: the audit STORE is required here — a wiring check, no IO — but the VOCABULARY PROBE is
      // not. The probe is a real write-transaction (INSERT into the audit table, then roll back), and
      // running it before the tenant is established meant every refused tenant-steering caller caused
      // one. It now runs immediately after the scope resolves, still before any write it is meant to
      // protect. See requireStockPreparationAuditVocabulary.
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(
        requestBody(req),
        VALID_STOCK_PREPARATION_HANDOFF_ADVANCE_BODY_KEYS,
        'STOCK_PREPARATION_HANDOFF_REQUEST_INVALID',
      )
      const projectNo = firstString(input.projectNo)
      if (!projectNo) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_HANDOFF_REQUEST_INVALID', 'projectNo is required', { field: 'projectNo' })
      }
      // THE SHAPE CHECK, and it is not decoration. This string is about to be written verbatim into
      // an append-only audit row's `project_id`, into a durable cursor row, and — uniquely on this
      // route — INTERPOLATED INTO A DINGTALK MARKDOWN BODY that a person reads on their phone
      // (`项目 ${project} …`). Free text there is an injection surface and an unbounded-write
      // surface at once. The refusal names the field and NEVER echoes the value, so a hostile
      // projectNo cannot even reach the caller by way of the error it caused.
      if (!isValidStockPrepProjectNo(projectNo)) {
        throw new HttpRouteError(
          400,
          'STOCK_PREPARATION_HANDOFF_PROJECT_NO_INVALID',
          'projectNo must be a business project handle: alphanumeric, then alphanumerics and . _ - / only, at most 80 characters',
          { field: 'projectNo' },
        )
      }
      const fromStepKey = firstString(input.fromStepKey)
      if (!fromStepKey) {
        throw new HttpRouteError(400, 'STOCK_PREPARATION_HANDOFF_REQUEST_INVALID', 'fromStepKey is required', { field: 'fromStepKey' })
      }
      // J4 — SCOPE BEFORE CHAIN, SO BOTH ROUTES REFUSE IN THE SAME ORDER.
      //
      // The chain check used to run first here while the status route resolved the scope first, and
      // the two therefore disagreed for every caller whose scope cannot resolve: a tenantless admin
      // got 501 NOT_CONFIGURED on a deployment with no chain and 403 TENANT_REQUIRED on one that has
      // one — telling them, by the difference alone, that a 备料 chain exists here. Same one-bit
      // disclosure G7 closed on the binding, reached by ordering instead. The refusal a caller is not
      // entitled to pass now comes first on both routes.
      // RC2 — A WRITE DERIVES ITS TENANT FROM THE PRINCIPAL THE HOST VOUCHES FOR.
      //
      // This used to be `resolveAuthUserTenantId(req)`, i.e. `user.tenantId` — which the auth
      // middleware fills from the x-tenant-id REQUEST HEADER whenever the verified token carries no
      // tenant claim. One header therefore decided whose cursor was advanced, whose audit row was
      // written, and which project number went into which DingTalk group. It is the same hole #5445
      // closed for the value-bearing reads three routes above, and this route — which writes AND
      // speaks outside the system — has strictly more reason to close it.
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
        requiredTier: STOCK_PREP_OPERATE,
      })
      const tenantId = scope.tenantId
      const actor = scope.actorId
      // Chain BEFORE store: an unconfigured deployment must refuse without ever reaching the database,
      // which is what makes "absent config = byte-identical behaviour" true rather than merely likely.
      const chain = requireConfiguredStockPreparationHandoffChain()
      const store = requireStockPreparationHandoffStore()
      // Refuse to write or announce on behalf of a tenant this deployment's chain is not for.
      requireStockPreparationHandoffChainForTenant(chain, tenantId)
      // F2 — THE VOCABULARY PROBE, NOW THAT WE KNOW WHOSE WRITE THIS IS. Still before every write it
      // exists to protect, and now probing under the RESOLVED tenant rather than a '__probe__'
      // placeholder, so the row it inserts and rolls back belongs to the tenant being cleared.
      await requireStockPreparationAuditVocabulary(audit, 'handoff_advance', '085', tenantId)

      // RC6 — THE HANDLER GATE COMES FIRST, BEFORE ANY RECORDS IO. `store.get` is a single indexed
      // read on a tenant-scoped table; the planner then refuses a non-handler with one 403 that is
      // identical for a real project number and an invented one. Only a caller who has passed that
      // gate gets to learn whether the project exists.
      // RC3: no `workspaceId` in the scope — the turn is a project-level fact; see the store.
      const persisted = await store.get({ tenantId, projectNo })
      const plan = planStockPreparationHandoffAdvance({
        chain,
        currentStepIndex: persisted ? persisted.stepIndex : 0,
        fromStepKey,
        actorId: actor,
      })
      const fromStepIndex = plan.fromStepIndex
      const terminal = fromStepIndex === chain.steps.length - 1

      // THE PROJECT MUST EXIST BEFORE ANYTHING IS WRITTEN. A well-shaped handle for a project nobody
      // has is still not a project, and starting a handoff chain on a typo would put a permanent row
      // in the audit trail, a permanent row in the cursor table, and a DingTalk ping about a project
      // the recipients cannot find. Resolved through the SAME seam the export read uses
      // (getTableAction + assertStockPreparationTargetReady), so this route cannot come to a
      // different opinion about where stock-prep rows live than the writer does.
      // S1: a WRITE purpose — an archived project refuses 409 here, before the probe, the cursor,
      // the audit row and the DingTalk ping (ADR §6).
      const action = assertStockPreparationTargetReady(
        await tableActions.getTableAction({ tenantId, actionId: PLM_STOCK_PREPARATION_ACTION_ID, projectNo, targetPurpose: 'write' }),
      )
      // ...BUT THAT SHEET IS DEPLOY-GLOBAL, SO IT MUST BE PROVEN TO BE THE CALLER'S OWN FIRST (#6121).
      //
      // `getTableAction` is keyed by actionId alone, so `action.target` is the same sheet for every
      // tenant on the deployment. Without this wall the existence probe below answered "does this
      // project number have rows in that sheet" to a caller whose sheet it is not — one bit per click,
      // 404 PROJECT_NOT_FOUND versus carrying on — and on carrying on went on to write a cursor row and
      // an audit row for that project number and send a DingTalk ping about it. The chain-for-tenant check above does
      // not close this: it proves the CHAIN is the caller's, never the SHEET, and its policy for a
      // chain is an owner decision this wall deliberately does not depend on.
      //
      // The SAME wall the 结转 write and the 按项目导出物料 read run
      // (assertStockPreparationTargetBelongsToTenant), answering in this route's own
      // STOCK_PREPARATION_HANDOFF_TARGET_* vocabulary. It runs BEFORE the probe and therefore before
      // every write: a refused caller gets one answer that does not depend on the project number,
      // and the refusal costs one registry read (plus, on a registry miss, a pure id derivation) —
      // zero records IO against the sheet, no cursor row, no audit row, no notification. The staging project is derived from the RESOLVED scope and
      // nothing in the request, exactly as the export derives it, so the claimless (demo-machine)
      // shape is walled on the directory-vouched tenant just as the claim-bearing one is.
      await assertHandoffAdvanceTargetBelongsToTenant({
        // The RAW host surface, as on the carry and the export: `getMultitableProvisioning()` would
        // throw its own generic 503 for a host lacking `findObjectSheet`, masking this check's typed
        // 501 about the ownership port it actually needs.
        provisioning: context && context.api && context.api.multitable && context.api.multitable.provisioning,
        targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
        target: action.target,
      })
      const projectExists = await stockPreparationProjectHasMainRows({
        recordsApi: getMultitableRecordsApi(),
        target: action.target,
        projectNo,
        permission: 'admin',
      })
      if (!projectExists) {
        throw new HttpRouteError(
          404,
          'STOCK_PREPARATION_HANDOFF_PROJECT_NOT_FOUND',
          'no stock-preparation rows exist for this project',
          { field: 'projectNo' },
        )
      }

      // PR-5 (design §7.1 row 25, D-17): the TERMINAL hop is a formal handover — refused 409 (503 unreadable)
      // STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE while the project's refresh state is unfinished, through the
      // ONE predicate the formal export keys on; a not-governed project passes as today. Non-terminal hops are
      // untouched (no consult). Before the cursor, the trail row, the claim and the ping.
      // Pre-pilot fix batch 8(d) (R-91): a REFUSED terminal hop leaves ONE values-free trail row (mode
      // `terminal_refused`: the code and the closed reason / status / governed / store tokens, the cursor integers)
      // before the refusal answers — the existence probe has passed, so the row says nothing the caller could not
      // already see. No cursor move, no claim, no notification. An audit store that refuses the row answers its own
      // error instead, still with nothing moved.
      if (terminal) {
        try {
          await assertHandoffTerminalHopAllowed({ tenantId, projectNo, sheetId: action.target.sheetId })
        } catch (refusal) {
          if (refusal instanceof HttpRouteError && refusal.code === 'STOCK_PREP_HANDOFF_BLOCKED_BY_REFRESH_STATE') {
            await audit.append({
              tenantId,
              projectId: projectNo,
              action: 'handoff_advance',
              subjectId: fromStepKey,
              mode: 'terminal_refused',
              actor,
              detail: {
                operation: 'handoff_advance',
                fromStepIndex,
                stepCount: chain.steps.length,
                terminal: true,
                refusal: refusal.code,
                ...auditableRefusalDetail(refusal.details),
              },
            })
          }
          throw refusal
        }
      }

      // STEP 5 — THE TURN. Cursor only: the notification claim is taken separately, after the trail
      // row lands, so that a failing audit cannot leave a hop permanently unnotifiable (RC1).
      const applied = await store.advance({
        tenantId,
        projectNo,
        expectedStepIndex: fromStepIndex,
        toStepIndex: plan.toStepIndex,
        actor,
      })

      // DOES THIS HOP STILL OWE A NOTIFICATION? Asked of the STORE, not of the plan, because the two
      // can disagree in exactly the case that matters: a replay whose original request died between
      // the cursor move and the claim. Such a click finds the claim unspent and completes the hop.
      //
      // DO NOT SPEND THE CLAIM ON A HOP THAT HAS NOWHERE TO SEND. Once claimed for a step, that hop
      // can never be notified again; claiming it for a chain that names no destination would mean a
      // deployment adding one tomorrow finds yesterday's hops permanently silent. With the strict
      // config parse this is only reachable for the deliberate turn-state-only chain (neither
      // `notify` nor `terminal` declared) — a typo can no longer land here — but the guard stays,
      // because the cost of being wrong is an unnotifiable step and the cost of the guard is a
      // boolean.
      // J3 — AND THE SEAM COUNTS AS A DESTINATION. This asked the CHAIN CONFIG only, so on a
      // deployment whose host wired no notifier — which the seam's own contract calls optional — the
      // claim CAS fired, the dispatcher answered without attempting anything, and the hop became
      // permanently unnotifiable with no trace: `applied.changed` is true, so the lost-row loop below
      // (which only covers hops BEFORE this one) never saw it either. A claim may only be spent on a
      // hop something could actually have been sent for.
      const notifierWired = Boolean(
        stockPreparationHandoffNotifier && typeof stockPreparationHandoffNotifier.sendToDestinations === 'function',
      )
      const hopHasDestination = notifierWired && chainHasDestinationForHop(chain, terminal)
      if (!notifierWired && chainHasDestinationForHop(chain, terminal) && routeLogger && typeof routeLogger.warn === 'function') {
        routeLogger.warn(
          '[plugin-integration-core] stock-prep handoff: the chain names a destination but no notifier seam is wired; the hop is left UNCLAIMED so a deployment that wires one later can still announce it',
        )
      }

      // STEP 6 — RECORD WHAT HAPPENED, now that the store has confirmed it.
      //
      // RC5: `mode` is the STORE's committed verdict, never the planner's intent. A step may have
      // more than one configured handler, and when a co-handler commits the same hop between this
      // request's plan and its commit the store correctly writes nothing — a trail that took its mode
      // from the plan then said THIS actor advanced a step somebody else advanced, giving a reviewer
      // asking 「谁交接的」 two answers for one cursor move.
      //
      // G5 — THE ROW RECORDS WHAT THIS REQUEST OBSERVED, NOT WHAT IT HOPES TO DO. The first cut put a
      // `resumed` boolean here, computed from state read inside the advance transaction and written
      // twenty lines BEFORE the claim was attempted — the exact intent-vs-verdict bug RC5 had just
      // fixed for `mode`, in the same detail object. Two concurrent resume clicks wrote two rows both
      // saying they had completed the owed hop, for one notification.
      //
      // The append cannot simply move below the claim: that ordering is what RC1 exists to prevent
      // (an audit failure after a spent claim loses the ping forever, unrecoverably). So the two
      // facts are separated by what each can honestly assert at the moment it is written:
      //
      //   detail.notificationOwed  — an OBSERVATION, true at append time: the cursor had already
      //                              moved and this hop's notification was still unclaimed.
      //   response.resumed         — the committed VERDICT, set from `claim.claimed` below, which is
      //                              what the workbench renders ("之前没发出去的通知,这次补发了").
      //
      // And the case where the owed hop can never be sent at all gets its own row — see the
      // notification_lost append after this one.
      const notificationOwed = !applied.changed && hopHasDestination
        && (applied.handoff.notifiedStepIndex === null || applied.handoff.notifiedStepIndex < fromStepIndex)
      await audit.append({
        tenantId,
        projectId: projectNo,
        action: 'handoff_advance',
        subjectId: fromStepKey,
        mode: applied.changed ? (terminal ? 'completed' : 'advanced') : 'replayed',
        actor,
        detail: {
          operation: 'handoff_advance',
          fromStepIndex,
          toStepIndex: plan.toStepIndex,
          stepCount: chain.steps.length,
          terminal,
          notificationOwed,
        },
      })

      // G6 — A HOP WHOSE NOTICE CAN NEVER BE SENT LEAVES A RECORD.
      //
      // RC1's recovery is real but NARROW, and the prose used to state it without scope: it needs the
      // SAME handler, before the chain moves on. When a co-handler advances first, their claim moves
      // `notified_step_index` past the owed hop, the claim is monotonic, and that ping can never be
      // sent by anyone. Nothing recorded it, so 「谁该被通知却没被通知」 was unanswerable afterwards.
      //
      // Detected here because this is the moment it becomes irreversible: this advance is about to
      // claim `fromStepIndex`, so every hop strictly between the last claimed one and this one is now
      // permanently unnotifiable. Values-free: a step key from the closed vocabulary plus integers.
      if (applied.changed && hopHasDestination) {
        const lastClaimed = applied.handoff.notifiedStepIndex
        const firstUnclaimed = lastClaimed === null ? 0 : lastClaimed + 1
        for (let lost = firstUnclaimed; lost < fromStepIndex; lost += 1) {
          if (!chainHasDestinationForHop(chain, lost === chain.steps.length - 1)) continue
          await audit.append({
            tenantId,
            projectId: projectNo,
            action: 'handoff_advance',
            subjectId: chain.steps[lost].key,
            mode: 'notification_lost',
            actor,
            detail: {
              operation: 'handoff_notification_lost',
              lostStepIndex: lost,
              stepCount: chain.steps.length,
            },
          })
        }
      }

      // STEP 7 — THE CLAIM, its own compare-and-set. `claimed: false` means somebody already has it
      // (an earlier click, or a concurrent writer who is sending right now), which is a 'skipped',
      // never an error: the turn really did move.
      const claim = hopHasDestination
        ? await store.claimNotification({ tenantId, projectNo, stepIndex: fromStepIndex })
        : { claimed: false }

      // 'skipped' and 'not_configured' are DIFFERENT ANSWERS and the workbench renders them in
      // different words — "已经交给下一步,这次没有发群消息" versus "这个部署还没有配置备料接力的步骤".
      // 'skipped' is for a hop that HAS a destination and whose at-most-once claim was already spent
      // (a replay). The claim guard above must not silently downgrade the other case to it: before
      // that guard existed the claim was always made, `dispatchStockPreparationHandoffNotification`
      // saw an empty destination list and answered 'not_configured', and the turn-state-only chain
      // must keep getting that same honest answer now that it no longer spends a claim to reach it.
      let notifyOutcome = hopHasDestination ? 'skipped' : 'no_destination'
      if (claim.claimed) {
        const notification = buildStockPreparationHandoffNotification({
          chain,
          projectNo,
          fromStepIndex,
          // The APPROVER IS NAMED IN THE BODY and the message is sent by the SYSTEM. This is the
          // relaxed form of "issued in the name of the last approver": no impersonation is attempted,
          // because true send-as-a-person delegation needs DingTalk-side authorization and a security
          // review that is out of this change's scope.
          actorLabel: actor,
          terminal,
        })
        notifyOutcome = await dispatchStockPreparationHandoffNotification(notification)
      }

      const completed = applied.handoff.stepIndex >= chain.steps.length
      const currentStep = completed ? null : chain.steps[applied.handoff.stepIndex]
      return sendOk(res, {
        projectNo,
        fromStepKey,
        currentStepKey: currentStep ? currentStep.key : null,
        stepIndex: completed ? null : applied.handoff.stepIndex,
        stepCount: chain.steps.length,
        changed: applied.changed,
        terminal,
        notified: notifyOutcome === 'sent',
        // J8: a value outside the closed vocabulary is a value the workbench has no words for. The
        // guard that pairs outcomes with copy used to derive them by reading this file's text, which
        // one indirection escaped; the vocabulary is a frozen constant now, and this is the wire's
        // last line of defence against a member that never joined it.
        notifyOutcome: assertStockPreparationHandoffNotifyOutcome(notifyOutcome),
        // G1/G5: the COMMITTED verdict — this request found the hop already moved and its notification
        // still owed, and took the claim. The workbench needs it because `changed:false` alone can no
        // longer mean "nothing needed sending": since RC1 a replay is exactly how an interrupted hop
        // gets finished.
        resumed: !applied.changed && claim.claimed === true,
      })
    },

    // 项目备料页 — ONE PROJECT'S BOARD. The read behind the operator's single page.
    //
    // THE SAME GATE AND THE SAME TENANCY AS THE DIRECTORY ABOVE, deliberately and literally: this is
    // the FOURTH value-bearing stock-prep read, and the operator-scope module's header instructs a
    // fourth to JOIN the list rather than invent a fourth way to decide tenancy. So the tenant is
    // derived from the AUTHENTICATED principal via `resolveOperatorValueScope` — never
    // `resolveTenantId`, which lets a tenantless platform admin steer `tenantId` from the request —
    // and every refusal that scope can raise is decided before any records/provisioning work.
    //
    // WHY THE PROJECT NUMBER IS A PATH PARAM AND WHAT THAT COSTS. The board IS one project, so the
    // number addresses the resource. It is the caller's own input echoed back in the response (which
    // is fine — it is theirs) and it reaches NO audit row (which is the point: see below).
    //
    // WHOSE PROJECT NUMBERS THIS CAN ANSWER FOR — the same model the export route states, in the
    // same words, because it is the same table.
    //
    // `action.target` is DEPLOY-TIME configuration shared by every tenant on the deployment, and
    // `plm_stock_preparation_main` carries NO tenant column — its only row-level scope is
    // `projectNo`. So the boundary this route can enforce, and does, is OWNERSHIP OF THE SHEET:
    //
    //   * a caller whose own staging project does not own the bound sheet never reads it at all
    //     (`resolveOwnBoundSheet` refuses first), so for them every project number — one that exists
    //     in that sheet as much as one that exists nowhere — takes the identical path to the
    //     identical, detail-free 404. Nothing in the response, the status or the timing separates
    //     the two. That is the property B-02/B-13 assert.
    //   * the ONE caller who does own it reads all of it, and every project number in it is theirs
    //     by definition: a single-owner sheet has no foreign project numbers, because rows only
    //     arrive through an `apply` that owner ran.
    //
    // What this route does NOT claim is that a deployment pointing several tenants at one shared
    // target keeps their rows apart. It cannot — the table has no tenant column — and the export
    // route has the same property for the same reason. Making the target per-tenant is a change to
    // the table-action model that both routes need, and it is not this one.
    //
    // MULTITABLE ENFORCES ACCESS ON LANDING. The `fillTarget` in the response is a HANDLE, not a
    // permission decision. This plugin has no user-aware multitable ACL seam — the read runs on the
    // service-account records API with the plugin's own authority — so it CANNOT pre-check whether
    // this operator may open that sheet, and this route makes no such claim. What it does guarantee
    // is that the handle names a sheet that EXISTS; whether the operator may see it is multitable's
    // answer, given when they land.
    async stockPreparationOperatorProjectBoard(req, res) {
      const user = requireAccess(req, STOCK_PREP_OPERATE)
      const audit = requireStockPreparationAudit()
      const input = normalizeStockPreparationConfirmBody(
        requestQuery(req),
        VALID_STOCK_PREPARATION_OPERATOR_PROJECT_BOARD_QUERY_KEYS,
        'STOCK_PREPARATION_PROJECT_BOARD_REQUEST_INVALID',
      )
      const projectNo = firstString(requestParams(req).projectNo)
      const scope = await resolveOperatorValueScope({
        user,
        authenticatedTenantId: req.authenticatedTenantId,
        explicitTenantIds: collectExplicitTenantIds(req, input),
        tenantPrincipalDirectory,
      })
      // H13 — IS THIS DATABASE'S AUDIT VOCABULARY WIDE ENOUGH FOR `project_board_read` YET?
      //
      // The board's audit append is FAIL-CLOSED and precedes the response (B-04), so on a deployment
      // whose CHECK constraint stops at 085 — a real state, because `db:migrate` is a separate CLI —
      // every board read did the whole tenant-scoped read and then died on a raw constraint violation
      // the operator could do nothing with. The probe converts that into the 503 that NAMES migration
      // 086, before any records IO, and it is placed after the scope so the row it inserts and rolls
      // back belongs to the tenant being cleared. Both audited paths are covered by the one probe:
      // the hit below and the 404 MISS append, which writes the same action.
      await requireStockPreparationAuditVocabulary(audit, STOCK_PREPARATION_PROJECT_BOARD_AUDIT_ACTION, '086', scope.tenantId)
      // THE BOUND TABLE-ACTION TARGET — the sheet `apply` actually writes to, which is what the fill
      // link must point at (on a deployment whose production gate is closed that is the sandbox twin,
      // not the canonical table). An UNCONFIGURED or unknown action is a deployment state this page
      // renders as 「表还没建好」, not a failure of the board, so those two refusals become "no bound
      // target"; anything else is a real fault and propagates.
      let boundTarget = null
      try {
        // S1: the project number rides in so the fill-view handle names THIS project's sheet (ADR
        // §3 看板 row); a READ purpose, so an archived project's board still opens.
        const boundAction = await tableActions.getTableAction({
          tenantId: scope.tenantId,
          actionId: PLM_STOCK_PREPARATION_ACTION_ID,
          projectNo,
          targetPurpose: 'read',
        })
        boundTarget = boundAction && boundAction.target ? boundAction.target : null
      } catch (error) {
        const code = error && error.code ? String(error.code) : ''
        // S1: a project with no registered sheet yet is the same deployment state as an
        // unconfigured action for this page — 「表还没建好」, not a failure of the board.
        if (code !== 'TABLE_ACTION_NOT_CONFIGURED' && code !== 'TABLE_ACTION_NOT_FOUND' && code !== 'STOCK_PREPARATION_PROJECT_ABSENT') throw error
      }
      let outcome
      try {
        outcome = await readOperatorProjectBoard({
          recordsApi: getMultitableRecordsApi(),
          provisioning: getMultitableProvisioning(),
          // Derived from the VERIFIED scope, never from the request — there is no reachable input by
          // which tenant A's caller addresses tenant B's staging project.
          targetProjectId: resolveIntegrationStagingProjectId(scope.tenantId, undefined),
          scope,
          projectNo,
          boundTarget,
          audit,
          // PR-5: the `refresh` stanza (the derived state, values-free) and the open-hold union count.
          readRefreshState: refreshStateReaderOrNull(scope.tenantId),
          refreshHoldCounts: await openHoldCountsFor(scope.tenantId),
          // 批次标识 BI-1b (P-7): the fail-soft pull-batch stanza, ON only (off => no key, byte-identical board).
          ...(pullBatchLanes.stockPrepPullBatchEnabled() ? { readPullBatchStanza: ({ projectNo: stanzaProjectNo, boundTarget: stanzaTarget }) => pullBatchStatus.readPullBatchBoardStanza(pullBatchStatusDepsFor({ tenantId: scope.tenantId, projectNo: stanzaProjectNo, target: stanzaTarget, enabled: true })) } : {}),
        })
      } catch (error) {
        // A MISS IS STILL A READ, and it is audited as one — values-free, so the trail cannot become
        // the oracle the response refuses to be. Anything that is not the miss is rethrown untouched.
        if (error instanceof StockPreparationProjectBoardError && error.status === 404) {
          await audit.append({
            tenantId: scope.tenantId,
            action: STOCK_PREPARATION_PROJECT_BOARD_AUDIT_ACTION,
            actor: scope.actorId,
            mode: STOCK_PREPARATION_PROJECT_BOARD_MODES[1],
            detail: {
              operation: 'operator_project_board',
              found: false,
              projectCount: Number.isInteger(error.projectCount) ? error.projectCount : 0,
              // Which of the two stores could even have answered. A miss on a deployment whose pull
              // target is not ready is a CONFIGURATION fact, not a "no such project" fact, and the
              // trail is the only place that distinction survives.
              pullTargetReady: error.pullTargetReady === true,
              tenantClaimVerified: scope.tenantClaimVerified,
            },
          })
        }
        throw error
      }
      // VALUES-FREE AUDIT over a value-bearing response, appended BEFORE the values reach the caller
      // so a refusing audit store means no board is ever sent (H3-0 ③, fail-closed). project_id stays
      // NULL and the projectNo appears nowhere: migration 086 says why that matters most here, on the
      // one route that is ABOUT a single project. (086, not 083: this file was written as 083 and
      // renumbered to run after 085 — 086:36-49 tells that story itself. There is no 083 in the tree.)
      await audit.append({
        tenantId: scope.tenantId,
        action: STOCK_PREPARATION_PROJECT_BOARD_AUDIT_ACTION,
        actor: scope.actorId,
        mode: STOCK_PREPARATION_PROJECT_BOARD_MODES[0],
        detail: {
          operation: 'operator_project_board',
          found: true,
          projectCount: outcome.projectCount,
          pendingDecisionCount: outcome.board.pendingDecisionCount,
          fillTargetPresent: outcome.board.fillTarget !== null,
          // WHICH STORE ANSWERED. An operator's own pull produces a board with no archive row at all,
          // and that is the normal shape for this tier rather than a fault — but it is also exactly
          // the shape an unfinished mvp-persist leaves behind, so the trail records both booleans
          // and the row count rather than leaving them to be inferred from silence.
          archivedSnapshotPresent: outcome.board.archivedSnapshotPresent,
          pullTargetReady: outcome.board.pullTargetReady,
          pulledRowCount: outcome.board.pulledRowCount,
          tenantClaimVerified: scope.tenantClaimVerified,
        },
      })
      if (process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED === 'true') {
        res.setHeader('X-Stock-Prep-Board-Assistant', '1')
      }
      return sendOk(res, outcome.board)
    },

    // ── Batch-refresh step 4 PR-4 (design §13): the puller's decisions over a governed project ──────────
    // Each handler is the context (stockPreparationRefreshDecisionContext) + ONE call into
    // stock-preparation-refresh-decisions.cjs, which audits every value read before answering and runs the
    // confirm / end transactions with the lock's in-transaction bump (E03 / E04 / E09).
    async stockPreparationRefreshHolds(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_REFRESH_HOLDS_QUERY_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'read', confirmTyped: false, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.listHolds(ctx, input))
    },
    async stockPreparationRefreshHoldEvidence(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_REFRESH_EVIDENCE_QUERY_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'read', confirmTyped: false, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.readHoldEvidence(ctx, firstString(requestParams(req).holdId), input))
    },
    async stockPreparationRefreshHoldKeep(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_KEEP_REQUEST_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.keepHold(ctx, firstString(requestParams(req).holdId), input))
    },
    async stockPreparationRefreshContinuationConfirm(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_CONFIRM_REQUEST_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.confirm(ctx, input), 201)
    },
    async stockPreparationRefreshContinuationGet(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_REFRESH_DETAIL_QUERY_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'read', confirmTyped: false, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.readContinuation(ctx, firstString(requestParams(req).id)))
    },
    async stockPreparationRefreshContinuationEnd(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_END_REQUEST_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.end(ctx, firstString(requestParams(req).id), input))
    },
    // Batch-refresh step 5 PR-8 (design §10.3, §13): the change plan — the same context, ONE lib call each.
    async stockPreparationRefreshChangePlanCurrent(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_QUERY_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'read', confirmTyped: false, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.readChangePlanCurrent(ctx, input))
    },
    async stockPreparationRefreshChangePlanConfirm(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_CONFIRM_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.confirmChangePlan(ctx, input), 201)
    },
    async stockPreparationRefreshChangeReviewComplete(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_CHANGE_REVIEW_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.decisionMigration })
      return sendOk(res, await stockPreparationRefreshDecisions.completeChangeReview(ctx, input))
    },
    // Batch-refresh step 6a-2 (S6-2; design §3.5, §3.8, §5.1): the recovery — the same context, then the recovery's own
    // services. The list reads 批次标识's link only while the switch is on (N-SWITCH: off => no `batch` key, zero ledger IO).
    async stockPreparationRefreshExecutions(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestQuery(req), VALID_STOCK_PREPARATION_REFRESH_EXECUTIONS_QUERY_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'read', confirmTyped: false, auditAction: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readAction, auditMigration: stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT.readMigration })
      requireStockPreparationRecoveryServices()
      const lane = pullBatchContextFor(ctx.scope.tenantId, ctx.action.target)
      const batchLinkOf = lane.enabled && lane.store && typeof lane.store.readBatchLink === 'function'
        ? (refreshExecutionId) => lane.store.readBatchLink({ ...ctx.scope, refreshExecutionId })
        : null
      return sendOk(res, await stockPreparationExecutionRecovery.listExecutionsRead(ctx, input, { batchLinkOf }))
    },
    async stockPreparationRefreshExecutionRecover(req, res) {
      const user = requireAccess(req, STOCK_PREP_PULL)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_RECOVER_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const body = stockPreparationExecutionRecovery.normalizeRecoverBody(input)
      const audits = stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT
      const closing = body.mode === 'close'
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, auditAction: closing ? audits.decisionAction : audits.readAction, auditMigration: closing ? audits.decisionMigration : audits.readMigration })
      return sendOk(res, await runStockPreparationRecovery(req, ctx, { operation: body.mode, executionId: firstString(requestParams(req).executionId), verifyDigest: body.verifyDigest, pageCursor: body.pageCursor }))
    },
    async stockPreparationRefreshExecutionCloseUnverified(req, res) {
      const user = requireAccess(req, STOCK_PREP_ADMIN)
      const input = normalizeStockPreparationConfirmBody(requestBody(req), VALID_STOCK_PREPARATION_REFRESH_CLOSE_UNVERIFIED_KEYS, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID')
      const body = stockPreparationExecutionRecovery.normalizeCloseUnverifiedBody(input)
      const audits = stockPreparationRefreshDecisions.REFRESH_DECISION_AUDIT
      const closing = body.mode === 'close'
      const ctx = await stockPreparationRefreshDecisionContext(req, { user, input, targetPurpose: 'write', confirmTyped: true, tier: STOCK_PREP_ADMIN, auditAction: closing ? audits.decisionAction : audits.readAction, auditMigration: closing ? audits.decisionMigration : audits.readMigration })
      return sendOk(res, await runStockPreparationRecovery(req, ctx, {
        operation: closing ? 'close_unverified' : 'inspect',
        executionId: firstString(requestParams(req).executionId),
        inspectDigest: body.inspectDigest,
        runbookRef: body.runbookRef,
        acknowledge: closing ? { resultUnknown: true } : null,
      }))
    },

    // FOS-2: generic, preset-driven field-option-sync. Admin-gated; resolves a FOS preset from the
    // FOS-1 catalog; validates operator option sets against the preset's source keys; patches each
    // mapped field's options + generic `fieldOptionSync` metadata through the SAME kernel stock-prep
    // uses. Metadata-only (no business-row write, no external system, no K3); values-free evidence.
    // 列映射副驾 PROPOSE — gather the schema signals, ask the governed boundary (dataClass:'business',
    // local-only) to PROPOSE per-column meaning, cross-check against the deterministic discovery. The
    // result is ADVISORY (`authoritativePreset` is always null) and fail-open: an absent / unavailable
    // boundary degrades to manual mapping (aiAvailable:false, manualFallback:true) rather than erroring.
    async schemaMappingCopilotPropose(req, res) {
      requireAccess(req, 'admin')
      const body = requestBody(req)
      const rawSignals = body && typeof body.signals === 'object' && body.signals !== null ? body.signals : body
      let signals
      try {
        signals = schemaMappingCopilot.gatherSchemaSignals({
          tableNames: rawSignals && rawSignals.tableNames,
          columns: rawSignals && rawSignals.columns,
          dictionaryRows: rawSignals && rawSignals.dictionaryRows,
          // Server-held catalog only — the request never supplies preset structure.
          presetCatalog: loadVendorPresetCatalog(),
        })
      } catch (error) {
        if (error instanceof schemaMappingCopilot.SchemaMappingCopilotError) {
          throw new HttpRouteError(400, error.code, error.message, error.details || {})
        }
        throw error
      }
      const tenantId = resolveTenantId(req, body)
      const proposal = await schemaMappingCopilot.proposeColumnMappings({
        governedAi,
        signals,
        env: process.env,
        ...(tenantId ? { meterKey: `tenant:${tenantId}` } : {}),
      })
      return sendOk(res, proposal)
    },

    // 列映射副驾 CONFIRM — take the HUMAN-confirmed semantics and return a DETERMINISTIC vendor preset
    // (the #5385 schema), validated by validateVendorPreset. THIS is the authoritative artifact, NOT the
    // AI text. confirmedBy is SERVER-STAMPED (never request-supplied); the base skeleton is loaded from
    // the server catalog by presetId (never trusted from the request). A confirmed mapping that fails
    // deterministic validation is refused (422) — a confirmation can never return an invalid preset.
    async schemaMappingCopilotConfirm(req, res) {
      const user = requireAccess(req, 'admin')
      const body = requestBody(req)
      // Provenance is server-stamped: reject any request-supplied identity/artifact fields.
      for (const forbidden of ['confirmedBy', 'confirmedAt', 'preset', 'basePreset']) {
        if (body && body[forbidden] !== undefined) {
          throw new HttpRouteError(400, 'SCHEMA_MAPPING_COPILOT_FORBIDDEN_FIELD', `${forbidden} is server-controlled and must not be supplied`, { field: forbidden })
        }
      }
      const presetId = firstString(body && body.presetId)
      if (!presetId) {
        throw new HttpRouteError(400, 'SCHEMA_MAPPING_COPILOT_PRESET_ID_REQUIRED', 'presetId (the detected vendor family) is required', { field: 'presetId' })
      }
      const basePreset = loadVendorPresetCatalog().find((preset) => preset && preset.presetId === presetId)
      if (!basePreset) {
        throw new HttpRouteError(422, 'SCHEMA_MAPPING_COPILOT_PRESET_UNKNOWN', 'presetId is not a known vendor family in the catalog', { presetId })
      }
      const actor = firstString(user.id, user.email)
      if (!actor) {
        throw new HttpRouteError(403, 'SCHEMA_MAPPING_COPILOT_ACTOR_REQUIRED', 'an authenticated actor identity is required to confirm')
      }
      let confirmed
      try {
        confirmed = schemaMappingCopilot.confirmColumnMappingPreset({
          basePreset,
          confirmedSemantics: body && body.confirmedSemantics,
          confirmedBy: actor,
          now: new Date().toISOString(),
        })
      } catch (error) {
        if (error instanceof schemaMappingCopilot.SchemaMappingCopilotError) {
          const status = error.code === schemaMappingCopilot.COPILOT_ERROR_CODES.CONFIRM_PRESET_INVALID ? 422 : 400
          throw new HttpRouteError(status, error.code, error.message, error.details || {})
        }
        throw error
      }
      return sendOk(res, confirmed, 201)
    },

    async fieldOptionsSync(req, res) {
      requireAccess(req, 'admin')
      const input = fieldOptionSyncInput(req, requestBody(req))
      const preset = resolveFieldOptionSyncPreset(input.presetId)
      const provisioning = getFieldOptionSyncProvisioning()
      const optionFields = fieldOptionSyncKernelFields(preset)

      // FOS-4: readiness gate bound per TARGET (not per preset id). Any preset targeting the canonical
      // stock-prep table reuses that table's readiness inspection — so BOTH the v1 (replace) preset and
      // the disable-missing prove-the-path preset are covered without enumerating preset ids. Parity with
      // the stock-prep route: never patch an unprovisioned target (avoids a partial patch / opaque
      // FIELD_PATCH_FAILED). Presets targeting a DIFFERENT table still fail closed until they declare
      // their own readiness binding (a later slice).
      if (preset.targetTable === STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId) {
        const readiness = await inspectStockPreparationCanonicalTarget({ context, projectId: input.projectId, permission: 'admin' })
        if (readiness.ready !== true) {
          throw new HttpRouteError(422, 'FIELD_OPTION_SYNC_TARGET_NOT_READY', 'field-option-sync target is not ready', {
            presetId: preset.presetId,
            targetObjectId: preset.targetTable,
          })
        }
      } else {
        throw new HttpRouteError(422, 'FIELD_OPTION_SYNC_PRESET_NO_READINESS', 'preset target has no readiness binding (presets for other tables are gated to a later slice)', {
          presetId: preset.presetId,
          targetObjectId: preset.targetTable,
        })
      }

      // Reject any operator option-set key the preset does not declare (mirrors stock-prep).
      const allowedSourceKeys = new Set(optionFields.map((field) => field.optionSource.key))
      const unknownSourceKey = Object.keys(input.optionSets).find((key) => !allowedSourceKeys.has(key))
      if (unknownSourceKey) {
        throw new HttpRouteError(422, 'FIELD_OPTION_SYNC_UNKNOWN_SOURCE', 'option set source key is not declared by the preset', {
          presetId: preset.presetId,
          sourceKey: unknownSourceKey,
        })
      }

      // FOS-4b-2: action bindings are DRY-RUN-ONLY. The generic route accepts them ONLY when dryRun:true,
      // and even then NOTHING is written or executed — each binding is validated as a REFERENCE against the
      // registry ∩ preset.permittedActionIds (FOS-4b-1) and previewed. Apply/execute is a separate, later,
      // owner-gated sub-slice. Non-dry-run + action bindings → fail-closed (no write).
      const actionBindingPreview = []
      for (const [sourceKey, rawOptions] of Object.entries(input.optionSets)) {
        if (!Array.isArray(rawOptions)) continue
        for (const option of rawOptions) {
          if (!isPlainObject(option)) continue
          const bindings = Array.isArray(option.actionBindings)
            ? option.actionBindings
            : (Array.isArray(option.actions) ? option.actions : null)
          if (!bindings || bindings.length === 0) continue
          if (!input.dryRun) {
            throw new HttpRouteError(422, 'FIELD_OPTION_SYNC_ACTIONS_DRY_RUN_ONLY', 'action bindings are dry-run-only (set dryRun:true); apply is not yet enabled', {
              presetId: preset.presetId,
              sourceKey,
            })
          }
          for (const binding of bindings) {
            // validates registry-membership + preset-permission + param allowlist; throws (fail-closed) on any miss.
            const normalized = normalizeFieldOptionActionBinding(binding, {
              field: `${sourceKey}.actionBindings`,
              permittedActionIds: preset.permittedActionIds,
            })
            actionBindingPreview.push({
              sourceKey,
              actionId: normalized.actionId,
              kind: normalized.kind,
              requiresDryRun: normalized.requiresDryRun,
              requiredPermission: normalized.requiredPermission,
              parameterBindingCount: Object.keys(normalized.parameterBindings).length,
            })
          }
        }
      }

      // Reuse the per-option safety normalization (executable-key / secret / placeholder rejection,
      // color/order/label/disabled, dedup, max-options). Throws OPTION_SYNC_* (422, values-free).
      // dry-run strips action bindings first (actions are validated above via the FOS-4b-1 registry, not
      // the stock-prep path); non-dry-run uses the raw input unchanged (zero-drift).
      const optionSets = optionSetsFromInput(
        input.dryRun ? stripActionBindingsFromOptionSets(input.optionSets) : input.optionSets,
      )

      // FOS-4b-2: dry-run mode validates everything (options above + action references) and PREVIEWS what
      // WOULD sync — writing NOTHING (no patchObjectFieldProperty). Apply is a separate gated sub-slice.
      if (input.dryRun) {
        return sendOk(res, {
          ok: true,
          dryRun: true,
          written: false,
          target: { presetId: preset.presetId, targetTable: preset.targetTable },
          preview: {
            fields: optionFields
              .filter((field) => optionSets[field.optionSource.key])
              .map((field) => ({
                field: field.id,
                sourceKey: field.optionSource.key,
                optionCount: optionSets[field.optionSource.key].options.length,
              })),
            actionBindings: actionBindingPreview, // values-free: actionId/kind/gating/param-count only
          },
        })
      }

      const { synced, skipped, held } = await syncFieldOptions({
        provisioning,
        projectId: input.projectId,
        targetObjectId: preset.targetTable,
        optionFields,
        optionSets,
        // FOS-2b: drive the preset's sync semantics. replace + update_from_source = the FOS-2 fast path
        // (no read, no merge). Other modes read current options via the (read-only) getObjectField.
        syncMode: preset.syncMode,
        conflictPolicy: preset.conflictPolicy,
        readCurrentOptions: async (field) => {
          const current = await provisioning.getObjectField({
            projectId: input.projectId,
            objectId: preset.targetTable,
            fieldId: field.id,
          })
          return current && current.property && Array.isArray(current.property.options)
            ? current.property.options
            : []
        },
        buildPropertyPatch: (field, set) => ({
          options: set.options.map((option) => {
            const out = { value: option.value }
            if (option.label) out.label = option.label
            if (option.color) out.color = option.color
            if (option.disabled) out.disabled = true
            return out
          }),
          fieldOptionSync: {
            presetId: preset.presetId,
            sourceKey: field.optionSource.key,
            optionCount: set.options.length,
          },
        }),
        resolveSkipReason: () => 'source_not_supplied',
        errorFactory: {
          patchFailed: ({ field, sourceKey, error }) =>
            new HttpRouteError(422, 'FIELD_OPTION_SYNC_FIELD_PATCH_FAILED', 'failed to patch field option metadata', {
              presetId: preset.presetId,
              field,
              sourceKey,
              errorCode: (error && (error.code || error.name)) || 'FIELD_PATCH_FAILED',
            }),
          noFieldsSynced: ({ skipped: skippedEntries }) =>
            new HttpRouteError(422, 'FIELD_OPTION_SYNC_NO_FIELDS', 'no preset option fields were synchronized', {
              presetId: preset.presetId,
              skipped: skippedEntries.map((entry) => ({ field: entry.field, reason: entry.reason })),
            }),
        },
      })

      return sendOk(res, {
        ok: true,
        // FOS-2b: manual_confirm produces a values-free preview (held) and writes NOTHING.
        held: held.length > 0,
        target: {
          presetId: preset.presetId,
          targetTable: preset.targetTable,
          fieldCount: synced.length,
          heldFieldCount: held.length,
        },
        evidence: summarizeFieldOptionSyncEvidence({ preset, synced, skipped }),
        // held entries are values-free: { field, optionSource:{key,type}, wouldAdd, wouldUpdate, wouldDisable }
        heldEvidence: held,
      })
    },

    async templatesPreview(req, res) {
      requireAccess(req, 'write')
      const body = requestBody(req)
      // DF-T3b-2b: when the request names referenceMappingSources, LIVE bulk-read each domain's mapping
      // sheet via the staging source-adapter (read-only) and feed the #2063 referenceMappingIndexes seam,
      // so from_reference_table resolves per-material in the preview. No sources → unchanged behavior.
      const sources = normalizeReferenceMappingSources(body.referenceMappingSources)
      let previewOptions = {}
      if (sources.length > 0) {
        const loadSystem = externalSystems.getExternalSystemForAdapter.bind(externalSystems)
        const referenceMappingIndexes = {}
        const adapterBySystem = new Map()
        for (const source of sources) {
          let adapter = adapterBySystem.get(source.systemId)
          if (!adapter) {
            const system = await loadSystem(scopedAdapterInput(req, { id: source.systemId }))
            // P1: fail-closed BEFORE createAdapter — ONLY a metasheet:staging source may back a mapping
            // sheet. Otherwise the preview becomes an arbitrary-adapter read() entry point: a caller
            // pointing at a K3 / other external system would trigger an external read instead of a
            // read-only workspace mapping-sheet read (the slice's whole boundary).
            if (!system || system.kind !== 'metasheet:staging') {
              throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `referenceMappingSources must reference a metasheet:staging system (systemId ${source.systemId} is ${(system && system.kind) || 'unknown'})`, { field: 'referenceMappingSources' })
            }
            adapter = adapterRegistry.createAdapter(system)
            adapterBySystem.set(source.systemId, adapter)
          }
          const template = K3_REFERENCE_MAPPING_TEMPLATES.find((t) => t.domain === source.domain)
          if (!template) {
            throw new HttpRouteError(400, 'INVALID_TEMPLATE_PREVIEW', `unknown reference mapping domain: ${source.domain}`, { field: 'referenceMappingSources' })
          }
          Object.assign(referenceMappingIndexes, await buildReferenceMappingIndexes(adapter, [{ domain: source.domain, object: source.object, template }]))
        }
        previewOptions = { referenceMappingIndexes }
      }
      return sendOk(res, buildTemplatePreview(body, previewOptions))
    },

    // DF-T2c: read-only derive — run the DF-T2a helper on an operator-supplied (raw, operator-local)
    // payloadTemplate and return the draft { payloadTemplate, fieldRules, gatedFields }. Pure compute:
    // no external call, no write, no K3. Fails closed (400) on a redaction marker / unfilled
    // placeholder / secret-shaped value / outer {Data:…} envelope — the DF-T2a guards.
    async templatesDerive(req, res) {
      requireAccess(req, 'read')
      const body = requestBody(req)
      if (!isPlainObject(body.payloadTemplate)) {
        throw new HttpRouteError(400, 'PAYLOAD_TEMPLATE_REQUIRED', 'payloadTemplate (an object) is required')
      }
      try {
        const draft = deriveK3MaterialTemplateDraft(body.payloadTemplate)
        // P1: do NOT echo the raw payloadTemplate (operator-local customer values) in the response.
        // Return the rules + gated field names + a VALUES-FREE evidence summary only.
        return sendOk(res, {
          fieldRules: draft.fieldRules,
          gatedFields: draft.gatedFields,
          evidence: summarizeTemplateForEvidence(draft),
        })
      } catch (error) {
        if (error instanceof TemplateDeriveError) {
          throw new HttpRouteError(400, 'TEMPLATE_DERIVE_REJECTED', error.message, {
            reason: error.details && error.details.reason,
          })
        }
        throw error
      }
    },

    async stagingDescriptors(req, res) {
      requireAccess(req, 'read')
      return sendOk(res, await stagingInstaller.listStagingDescriptors())
    },

    async stagingInstall(req, res) {
      requireAccess(req, 'write')
      const body = requestBody(req)
      const query = requestQuery(req)
      // GHSA-m6qv-2rpf-q7mh step-1 follow-up: staging-install is a tenant-scoped STRUCTURE write (it
      // installs the staging sheets), so it must derive tenant/target SERVER-SIDE, never from the request
      // — a tenantless platform admin may explicitly select a read tenant, but no write may inherit that
      // request-selected scope; resolveIntegrationStagingProjectId also returns a request projectId verbatim,
      // and an explicit baseId is the third axis (host writes base_id with no ownership check). Reject an
      // explicit baseId (body OR query) fail-closed BEFORE provisioning.
      assertNoRequestBaseId(body)
      assertNoRequestBaseId(query)
      const tenantId = resolveAuthUserTenantId(req)
      const projectId = resolveIntegrationStagingProjectId(tenantId, undefined)
      return sendOk(res, await stagingInstaller.installStaging(scopedInput(req, {
        tenantId,
        workspaceId: body.workspaceId,
        projectId,
      })), 201)
    },

    async stockPreparationSqlServerSealedSnapshotRun(req, res) {
      const user = requireAccess(req, 'admin')
      if (
        !stockPreparationSqlServerRuntime
        || typeof stockPreparationSqlServerRuntime.run !== 'function'
      ) {
        throw new HttpRouteError(
          404,
          'STOCK_PREPARATION_SQLSERVER_SEALED_SNAPSHOT_DISABLED',
          'stock-preparation sealed-snapshot runtime is not enabled',
        )
      }
      const input = stockPreparationSqlServerRunInput(req)
      const actor = firstString(user.id, user.email)
      if (!actor) {
        throw new HttpRouteError(
          403,
          'STOCK_PREPARATION_SQLSERVER_SEALED_SNAPSHOT_ACTOR_REQUIRED',
          'an authenticated actor identity is required',
        )
      }
      const sealedSnapshotTenantId = resolveAuthUserTenantId(req)
      // B2a ENTRY POINT (4): the sealed-snapshot SQL Server session.
      //
      // Gated at the ROUTE, before `run(...)`, which is the last point outside the sealed-export
      // tree. Everything after this line — loading the active binding, decrypting its credentials,
      // opening the mssql pool — happens inside `lib/sealed-export/stock-preparation-runtime-core`,
      // so a fence there would be a change to a digest-pinned module with its own manifest to
      // re-pin.
      //
      // THIS GUARD IS WEAKER THAN THE OTHER THREE, and the weakness is named rather than papered
      // over: the runtime resolves its OWN active binding internally, so at this point the route
      // cannot know which external system the session will open. `sourceBindingRef` is therefore a
      // SENTINEL, and a registration for this purpose authorizes the SESSION for a tenant, purpose
      // and data scope without pinning the binding instance. Closing that gap means threading the
      // registry into the runtime's validated dep list inside the pinned sealed-export tree — a
      // change with its own blast radius, deliberately not ridden along here.
      //
      // The `operationId` IS the Run identity, which is the right boundary: the sealed-snapshot
      // runtime already treats one operation as one capture, so re-driving the same operation
      // continues on its claim while a new operation needs its own registration.
      await assertB2aReadAuthorization({
        registry: b2aTrialRegistry,
        store: context.storage,
        operationClaim: b2aOperationClaim,
        tenantScope: sealedSnapshotTenantId,
        // Pinned by the sealed-snapshot authority module, which refuses any other kind.
        sourceSystemType: 'data-source:sql-readonly',
        sourceBindingRef: SEALED_SNAPSHOT_BINDING_REF,
        dataScopeRef: SEALED_SNAPSHOT_OBJECT_KEY,
        sourceObjects: [SEALED_SNAPSHOT_OBJECT_KEY],
        purpose: B2A_PURPOSE_SEALED_SNAPSHOT_SQLSERVER,
        runId: `sealed-snapshot:${input.operationId}`,
        now: Date.now(),
      })
      return sendOk(res, await stockPreparationSqlServerRuntime.run({
        actor,
        operationId: input.operationId,
        tenantId: sealedSnapshotTenantId,
        workspaceId: null,
      }))
    },

    async runsList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      return sendOk(res, await pipelineRegistry.listPipelineRuns(scopedInput(req, {
        pipelineId: query.pipelineId,
        status: query.status,
        limit: asListLimit(query.limit),
        offset: asListOffset(query.offset),
      })))
    },

    // SC-04: single-run read. Same gate as runsList (requireAccess 'read' → scopedInput →
    // resolveTenantId, which already carries assertVerifiedTenantClaim). Deliberately NOT wrapped in
    // resolveOperatorValueScope: that helper is scoped to the stock-prep operator tier and its own
    // comment excludes the integration:read legacy tier this route belongs to.
    //
    // getPipelineRun is intentionally NOT added to the pipelineRegistry requireService list
    // (optional-method 501, like listProvenanceByRow): adding it would make every host wiring and
    // every test mock that predates this route fail at mount time.
    //
    // 404 is NOT a cross-tenant existence oracle: the registry's WHERE carries tenant_id +
    // workspace_id + id, so another tenant's run id and a non-existent id are one selectOne miss.
    // The registry's PipelineNotFoundError.details echoes {id, tenantId, workspaceId} and sendError
    // passes `details` through — so the miss is re-thrown here as a details-free 404 and the
    // response body is identical for both cases.
    async runsGet(req, res) {
      requireAccess(req, 'read')
      if (typeof pipelineRegistry.getPipelineRun !== 'function') {
        throw new HttpRouteError(501, 'RUN_READ_NOT_IMPLEMENTED', 'Run read is not implemented')
      }
      const runId = firstString(requestParams(req).runId)
      if (!runId) {
        throw new HttpRouteError(400, 'RUN_ID_REQUIRED', 'runId is required')
      }
      let run
      try {
        run = await pipelineRegistry.getPipelineRun(scopedInput(req, { id: runId }))
      } catch (error) {
        if (error && /NotFound/.test(String(error.name))) {
          throw new HttpRouteError(404, 'RUN_NOT_FOUND', 'pipeline run not found')
        }
        throw error
      }
      return sendOk(res, run)
    },

    // Q4a: read-only per-RUN provenance timeline — the run-detail counterpart of the by-rowId
    // route below. Same gate as runsGet (requireAccess 'read' → scopedInput → resolveTenantId,
    // which already carries assertVerifiedTenantClaim); no write, replay or retry.
    //
    // The by-rowId route's `rowId` requirement is untouched: that route still 400s without one
    // (ROW_ID_REQUIRED, below). This is a SEPARATE path whose selector is the runId already in
    // the URL, not a relaxation of that guard.
    //
    // Neither listProvenanceByRun nor getPipelineRun is in the pipelineRegistry requireService
    // list (optional-method 501, like listProvenanceByRow / getPipelineRun): adding either would
    // make every host wiring and test mock that predates this route fail at MOUNT time.
    //
    // 404 before the read, and NOT a cross-tenant existence oracle: the run is first resolved
    // through getPipelineRun, whose WHERE carries tenant_id + workspace_id + id, so another
    // tenant's run id and a non-existent id are one selectOne miss and produce the identical
    // details-free 404. Without that probe an unknown run would answer 200 + [] — which is the
    // same body a real-but-empty run gives, so the 404 is what makes "not yours" indistinguishable
    // from "does not exist" rather than distinguishable from "exists but has no events".
    async runsProvenance(req, res) {
      requireAccess(req, 'read')
      if (typeof pipelineRegistry.listProvenanceByRun !== 'function') {
        throw new HttpRouteError(501, 'PROVENANCE_READ_NOT_IMPLEMENTED', 'Provenance read is not implemented')
      }
      if (typeof pipelineRegistry.getPipelineRun !== 'function') {
        throw new HttpRouteError(501, 'RUN_READ_NOT_IMPLEMENTED', 'Run read is not implemented')
      }
      const runId = firstString(requestParams(req).runId)
      if (!runId) {
        throw new HttpRouteError(400, 'RUN_ID_REQUIRED', 'runId is required')
      }
      const query = requestQuery(req)
      // The tenant/workspace scope is resolved exactly where it was before the cursor existed
      // (ahead of the existence probe), so a missing or foreign tenant keeps its 400/403 whatever
      // the cursor says — the cursor check below never reorders the pre-existing gates.
      const probeInput = scopedInput(req, { id: runId })
      // f-prov200: `cursor` is the previous page's `nextCursor` (the last returned eventIndex).
      // Refused BEFORE the existence probe and without echoing the value: a 400 here is the same
      // for every runId, so it says nothing about which runs exist. A repeated `?cursor=` (array)
      // is refused too rather than guessing which one was meant.
      const cursor = query.cursor
      if (cursor !== undefined && cursor !== '' && !isProvenanceRunCursor(cursor)) {
        throw new HttpRouteError(400, 'INVALID_CURSOR', 'cursor must be a non-negative integer string')
      }
      try {
        await pipelineRegistry.getPipelineRun(probeInput)
      } catch (error) {
        if (error && /NotFound/.test(String(error.name))) {
          throw new HttpRouteError(404, 'RUN_NOT_FOUND', 'pipeline run not found')
        }
        throw error
      }
      // asListLimit caps at MAX_LIST_LIMIT (500), below the registry's own 1000 ceiling; the
      // registry still applies its default when nothing usable arrives, so the tighter of the
      // two always wins and no caller-supplied value can widen the page.
      const page = await pipelineRegistry.listProvenanceByRun(scopedInput(req, {
        runId,
        limit: asListLimit(query.limit),
        cursor: cursor === '' ? undefined : cursor,
      }))
      // f-prov200: the disclosure travels WITH the items — `total` / `truncated` / `nextCursor`
      // are what let a client tell "the first page" from "the whole timeline". Projected
      // explicitly so nothing else the registry might carry reaches the wire.
      return sendOk(res, {
        items: page.items,
        total: page.total,
        truncated: page.truncated,
        nextCursor: page.nextCursor,
      })
    },

    // DF-N2-2c: read-only by-rowId provenance timeline (cross-run). Reads the
    // migration-060 view via pipelineRegistry.listProvenanceByRow. No write/replay.
    // listProvenanceByRow is intentionally NOT in requireService (optional-method 501,
    // like deadLettersReplay) so older host wiring isn't broken silently.
    async provenanceByRow(req, res) {
      requireAccess(req, 'read')
      if (typeof pipelineRegistry.listProvenanceByRow !== 'function') {
        throw new HttpRouteError(501, 'PROVENANCE_READ_NOT_IMPLEMENTED', 'Provenance read is not implemented')
      }
      const query = requestQuery(req)
      const rowId = firstString(query.rowId)
      if (!rowId) {
        throw new HttpRouteError(400, 'ROW_ID_REQUIRED', 'rowId is required')
      }
      return sendOk(res, await pipelineRegistry.listProvenanceByRow(scopedInput(req, {
        rowId,
        pipelineId: query.pipelineId,
        from: query.from,
        to: query.to,
        limit: asListLimit(query.limit),
        offset: asListOffset(query.offset),
      })))
    },

    async deadLettersList(req, res) {
      requireAccess(req, 'read')
      const query = requestQuery(req)
      const fullPayload = isAdmin(getUser(req)) && query.includePayload === 'true'
      const rows = await deadLetters.listDeadLetters(scopedInput(req, {
        pipelineId: query.pipelineId,
        runId: query.runId,
        status: query.status,
        limit: asListLimit(query.limit),
        offset: asListOffset(query.offset),
      }))
      return sendOk(res, rows.map((row) => redactDeadLetter(row, fullPayload)))
    },

    async deadLettersReplay(req, res) {
      requireAccess(req, 'write')
      if (typeof runner.replayDeadLetter !== 'function') {
        throw new HttpRouteError(501, 'REPLAY_NOT_IMPLEMENTED', 'Dead-letter replay is not implemented')
      }
      const body = requestBody(req)
      // H-4 (external review finding 4): on an armed deployment a live artifact replay is refused
      // outright. §6.1's `artifactReplayLimit` defaults to 0 and this cut refuses any non-zero value at
      // config load, so no registration permits replaying a stored artifact — the one-shot claim the
      // read fence would take is on the source-read OPERATION, never on the artifact, which is the
      // finding. This SHADOWS the read/E3-01 write fences the ordinary run route runs for replay: an
      // armed replay never reaches a source read, a claim, a marker or the runner, so none of that is
      // set up here. The runner's own `replayDeadLetter` re-asserts it (the cross-plugin door). Refused
      // FIRST, before the dead-letter row read, so nothing is spent. Dormant is byte-identical: the
      // replay proceeds with no markers, exactly as it did before any B2a fence existed.
      if (b2aTrialRegistry) {
        refuseB2aArtifactReplayNotAuthorized()
      }
      const replayInput = scopedInput(req, {
        tenantId: body.tenantId,
        workspaceId: body.workspaceId,
        mode: body.mode,
        id: requestParams(req).id,
        triggeredBy: 'api',
        runAs: 'user',
      })
      return sendOk(res, await runner.replayDeadLetter(replayInput), 202)
    },
  }

  fenceProjectWriters(handlers, {
    required: projectWriterActivityRequired,
    activity: projectWriterActivity,
    projectSheetsEnabled: () => stockPreparationProjectSheetsEnabled(process.env),
    mvpPersistEnabled: stockPreparationTableActionMvpPersistEnabled,
    authorize: requireAccess,
    authorizeAction: (req, tier) => requireTableActionAccess(req,
      firstString(requestParams(req).actionId) || PLM_STOCK_PREPARATION_ACTION_ID, tier, tenantPrincipalDirectory),
    authTenant: resolveAuthUserTenantId,
    routeTenant: req => resolveTenantId(req, {}),
  })

  // R-69 1b-i: the request-free governed entries, for an in-process caller (1b-ii's port). Non-enumerable,
  // so nothing that walks the handler map (route registration, guards) sees an extra entry.
  Object.defineProperty(handlers, 'governedEntries', {
    value: Object.freeze({ runGovernedStockPrepPull, runGovernedPipeline }),
    enumerable: false,
  })
  return handlers
}

function registerIntegrationRoutes({ context, services, logger } = {}) {
  if (!context || !context.api || !context.api.http || typeof context.api.http.addRoute !== 'function') {
    throw new Error('registerIntegrationRoutes: context.api.http.addRoute is required')
  }
  const handlers = createHandlers(services || {}, { context, logger })
  const registered = []
  const routeDefinitions = services
    && services.stockPreparationSqlServerRuntime
    ? [...ROUTES, STOCK_PREPARATION_SQLSERVER_RUNTIME_ROUTE]
    : ROUTES
  for (const [method, path, handlerName] of routeDefinitions) {
    const handler = handlers[handlerName]
    // Resolved once per route at registration: the S3 set, the stock-prep / table-action set, or none.
    const toValuesFree = valuesFreeRouteErrorMapperFor(handlerName)
    context.api.http.addRoute(method, path, async (req, res) => {
      try {
        return await handler(req, res)
      } catch (error) {
        if (handlerName === 'tableActionMvpPersist') {
          const { status, error: body } = errorResponse(toValuesFree(error))
          const response = sendJson(res, status, { ok: false, error: body })
          logMvpPersistOutcome(logger || context.logger, status, body.code)
          return response
        }
        // Fix round 1: a failure its handler already logged with a typed line is not logged twice.
        if (logger && typeof logger.warn === 'function' && !(error instanceof HttpRouteError) && !routeFailureLoggedByHandler(error)) {
          // R2: method + route TEMPLATE + one closed-list code (loggableRouteFailureCode). No request
          // value — no param, no query, no id — is interpolated. Same single synchronous call as
          // before, on the same branches, right before the unchanged `sendError`.
          logger.warn(`[plugin-integration-core] route failed: ${method} ${path}`, {
            code: loggableRouteFailureCode(error),
          })
        }
        // S3 fix round 1 (E2) and the 2026-10-10 audit: a stock-prep / table-action route answers typed
        // refusals as built and anything else as one fixed values-free 500 — see VALUES_FREE_ROUTE_ERROR_MAPPERS.
        if (toValuesFree) return sendError(res, toValuesFree(error))
        return sendError(res, error)
      }
    })
    registered.push(`${method} ${path}`)
  }
  // R-69 1b-ii: hand the request-free governed entries to the plugin entry (index.cjs builds the
  // IntegrationRunPort from them). Non-enumerable on the returned ARRAY, so `[...registered]` stays a plain
  // route list and no second createHandlers() is ever needed (its per-registration state — the B2a trial
  // registry, the pull-target scan cache, the dry-run job map — must stay the HTTP handlers' own).
  Object.defineProperty(registered, 'governedEntries', {
    value: handlers.governedEntries,
    enumerable: false,
  })
  return registered
}

module.exports = {
  ROUTES,
  STOCK_PREPARATION_SQLSERVER_RUNTIME_ROUTE,
  HttpRouteError,
  MAX_LIST_LIMIT,
  MAX_LIST_OFFSET,
  MAX_SAMPLE_LIMIT,
  createHandlers,
  registerIntegrationRoutes,
  VALID_USER_RUN_MODES,
  __internals: {
    GOVERNED_PRINCIPAL_CONTEXT_FIELDS,
    governedPrincipalContextFromRequest,
    buildTemplatePreview,
    buildTargetPayloadPreview,
    hasPermission,
    requireAccess,
    resolveTenantId,
    resolveAuthUserTenantId,
    resolveVerifiedClaimTenantId,
    assertVerifiedTenantClaim,
    stockPreparationTenantClaimRequired,
    resolveAuthenticatedWriteTenantId,
    scopedAuthenticatedWriteInput,
    scopedInput,
    sendError,
    inferHttpStatus,
    ROUTE_FAILURE_LOGGABLE_CODES,
    ROUTE_FAILURE_UNLISTED_CODE,
    loggableRouteFailureCode,
    logPullCounts,
    publicRunInput,
    redactDeadLetter,
    asSampleLimit,
    asListOffset,
    asListLimit,
    asPositiveInt,
    redactSecretText,
    sanitizeTestConnectionResult,
    stockPreparationExportFilename,
    stockPreparationExportSheetName,
    stockPreparationExportSafeToken,
    stockPreparationExportTimestamp,
    // The ONE stock-prep target tenant wall and its per-route vocabularies, exported so a suite can
    // witness that the carry, the export and the handoff advance answer one verdict in three
    // vocabularies.
    assertStockPreparationTargetBelongsToTenant,
    STOCK_PREPARATION_TARGET_TENANT_WALLS,
    // The values-free 500 registry, exported so the guard can check coverage against the registered routes.
    STOCK_PREPARATION_S3_VALUES_FREE_HANDLERS,
    STOCK_PREPARATION_VALUES_FREE_HANDLERS,
    INTEGRATION_ADMIN_VALUES_FREE_PENDING,
    VALUES_FREE_ROUTE_ERROR_MAPPERS,
    STOCK_PREPARATION_ROUTE_FAILED_CODE,
    stockPreparationRouteErrorIsTyped,
    toValuesFreeStockPreparationRouteError,
  },
}

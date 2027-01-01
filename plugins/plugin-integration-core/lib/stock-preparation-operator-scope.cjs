'use strict'

// THE OPERATOR VALUE SCOPE — the plugin's answer to "may THIS end user see this?"
//
// ---------------------------------------------------------------------------
// WHY THIS MODULE EXISTS
// ---------------------------------------------------------------------------
//
// Until now this plugin could answer exactly one question about a caller: "may this principal CALL
// this route" (`requireAccess` -> `hasPermission` -> `satisfiesStockPrepAccess`). It could not answer
// "is this data THEIRS", because every read runs through `getMultitableRecordsApi()` — a service-
// account facade with `actorId` null throughout — and the plugin's permission domain
// (`integration:*` / `stock-prep:*`) is deliberately separate from multitable's ACL domain.
//
// That was survivable while every stock-prep read was VALUES-FREE: a handle, a closed enum and a
// count are the same three things whoever is looking. It stops being survivable the moment an
// operator surface carries the customer's own business VALUES, because then "who is looking" is
// exactly the question that decides whether the response is the job or a leak.
//
// ---------------------------------------------------------------------------
// THE BOUNDARY THIS ENCODES: "whose data is it", not "which screen is it"
// ---------------------------------------------------------------------------
//
// The values-free posture exists to stop the PLATFORM/CONSULTANT side seeing customer values (see
// `stock-preparation-project-reads.cjs`'s header, and the OD-E3 row in
// docs/development/real-external-integration-line-design-lock-20260712.md). A factory operator
// seeing their OWN tenant's project numbers and names is not that leak — it is their job.
//
// So the rule this module enforces is not "values are forbidden here". It is:
//
//   A VALUE-BEARING READ MAY ONLY EVER RETURN THE CALLER'S OWN TENANT'S DATA,
//   AND A PRINCIPAL WITH NO TENANT OF ITS OWN THEREFORE HAS NOTHING IT MAY SEE.
//
// The second clause is the load-bearing half, and it is what keeps the platform side out. Note what
// `resolveTenantId` in http-routes.cjs does — correctly, for a values-free read:
//
//     // Tenant-bound principals stay confined to their authenticated tenant, including tenant
//     // admins. Only a tenantless platform admin retains the existing explicit cross-tenant read
//     // capability.
//
// A tenantless platform admin — us, the consultant, the support engineer — may steer `tenantId` from
// the request and read ANY tenant. That is precisely the cross-tenant capability the values-free
// posture was built to render harmless. A value-bearing read must therefore NOT be derived through
// `resolveTenantId`. It is derived here instead, where a tenantless principal is refused outright:
// they have no own tenant, so under "whose data is it" there is no data that is theirs.
//
// The effect, stated plainly, is the owner's ruling made mechanical:
//   * platform/admin-facing surfaces keep `resolveTenantId` and stay values-free — unchanged;
//   * EVERY tenant-scoped OPERATOR surface whose tenancy must be PROVEN uses THIS, and is unreachable
//     by a tenantless platform admin (403 OPERATOR_SCOPE_TENANT_REQUIRED) and by any cross-tenant
//     steering or header-spoofing attempt (403).
//
// "EVERY" is literal, and the list below is the whole set. It has two kinds of member, and the
// distinction is worth keeping straight because it decides what ELSE a surface owes:
//
//   A. VALUE-BEARING READS — the reason this module was written. The response carries customer
//      values, so the H0 三重门 applies: RBAC + a server-side field whitelist + audit.
//        1. GET …/confirmation-decisions/value-entry  the per-decision readback  (O1')
//        2. GET …/prep-lines/export                   the materials workbook     (按项目导出物料 Excel)
//           Its sheet is the DEPLOY-GLOBAL table-action target, so the scope resolved here is then
//           checked against that sheet's registry ownership (`isSheetOwnedByProject`, derived-id
//           fallback) before any records IO — the same wall as (8), in its own
//           PREP_LINE_EXPORT_TARGET_* vocabulary. See http-routes.cjs
//           `assertStockPreparationTargetBelongsToTenant`.
//        3. GET …/operator/projects                   the project directory      (一线看得见自己工厂的项目)
//        4. GET …/projects/:projectNo/board           `stockPreparationOperatorProjectBoard`
//           the project board (项目备料页). ONE project's number and name plus counts and booleans — the fourth value-bearing read on
//           this trail, and audited as one (migration 086, `project_board_read`). Its tenancy is
//           proven twice over: the scope resolved here decides which staging project is read, and the
//           bound sheet is then checked against the registry's own ownership record
//           (`isSheetOwnedByProject`) before the fill deep link is composed.
//        5. POST …/table-actions/:actionId/dry-run   `tableActionDryRun`
//           the trial's MISSING-COMPONENT LIST (W3a) — PLM part numbers, their parents, their BOM
//           ids. It is the odd one out on this list and the shape is deliberate: the route itself is
//           a `read` route and STAYS one (a supervisor holding `integration:read` has always been
//           able to run a trial and see the counts), so the scope is resolved ONLY on the explicit
//           `includeMissingComponents: true` opt-in. That branch — and only that branch — also takes
//           its tenant from `scope.tenantId` rather than from `resolveTenantId`, because the tenant
//           chosen there is the tenant whose PLM binding is opened and whose part numbers therefore
//           come back. Without the flag the handler is byte-for-byte the values-free route it was.
//        5b. GET …/table-actions/:actionId/dry-run-jobs  `tableActionDryRunJobGet`
//           R67 ④: the read-back of (5) run in the background — the stored result IS (5)'s response,
//           missing-component list included when the job was enqueued with the opt-in. A value-bearing
//           job is a separate record that only a poll carrying `includeMissingComponents=true` can
//           address, and that poll resolves the scope here and takes its tenant from it, exactly as
//           (5) does; without the flag it is the values-free job, on `resolveTenantId`, as (5) is.
//      (1) and (2) predate this module and were left on `resolveTenantId` when it landed, which was a
//      live cross-tenant leak on a claimless deployment rather than a stylistic gap — see the routes.
//
//   B. TENANT-PROOF-ONLY SURFACES — values-free, but the tenant still may not come from a header.
//        6. GET  …/stock-preparation/handoff          `stockPreparationHandoffStatus`
//           whose turn it is (通知下一步), values-free:
//           step keys from a closed vocabulary, cursor integers, booleans, handler COUNTS. It rides
//           the broad READ tier (`requiredTier: STOCK_PREP_READ`) because a supervisor is meant to
//           see whose turn it is — but WHOSE turn is still a tenant fact.
//        7. POST …/stock-preparation/handoff/advance  `stockPreparationHandoffAdvance`
//           the advance itself: a WRITE (see below). Before it writes it probes the DEPLOY-GLOBAL
//           table-action target for "does this project have rows", so the scope resolved here is
//           first checked against that sheet's registry ownership — the same wall as (2) and (8), in
//           its own STOCK_PREPARATION_HANDOFF_TARGET_* vocabulary (#6121).
//        8. POST …/stock-preparation/carry/confirm    `stockPreparationCarryConfirm`
//           the K2 结转 confirm: a WRITE, values-free in its response (modes, counts, field NAMES).
//           It joins this list for a reason specific to it — the tenant string does not merely scope
//           what it reads, it decides WHICH SHEET IT WRITES. The bound table action is deploy-global
//           (`getTableAction` is keyed by actionId alone), so the caller's tenant is the only thing
//           separating one factory's rows from another's, and a header-fillable `user.tenantId`
//           would be a steering vector straight into someone else's table. The scope resolved here
//           is then checked against the bound sheet's own registry ownership
//           (`isSheetOwnedByProject`) before any records IO — see http-routes.cjs
//           `assertCarryTargetBelongsToTenant` (the carry vocabulary of
//           `assertStockPreparationTargetBelongsToTenant`, which the export (2) shares).
//        9. POST …/confirmation-decisions/confirm     `stockPreparationConfirmationDecisionsConfirm`
//           THE WRITE HALF OF (1), and the last member of that family to be enrolled. It is listed
//           under B rather than A because its RESPONSE is values-free (the patched row's ids, status
//           and fingerprint), but it is the surface through which the values (1) reads back are
//           AUTHORED, and it is a write: the tenant it resolves picks the staging project whose
//           ledger row is patched and stamps the audit row that records who resolved the exception.
//           It kept `resolveAuthUserTenantId` when #5445 converted (1) and (2), which left the odd
//           arrangement where reading an entered value was proven and writing one was not — on a
//           claimless deployment the `x-tenant-id` header decided both the row and the trail. The
//           scope is resolved BEFORE the audit append, so a refused caller leaves no audit row.
//
//   C. THE PROOF WITHOUT THE TIER — a route outside the stock-prep namespace that still returns
//      values, so its tenant must be proven exactly as above, but whose callers hold an
//      `integration:*` tier rather than a stock-prep one. It calls `resolveProvenOwnTenant` (the
//      tenant half of this module, exported on its own) after its own `requireAccess` gate, and so
//      gets every refusal below except OPERATOR_SCOPE_TIER_REQUIRED.
//       10. GET  …/stock-preparation/source-preflight  `stockPreparationSourcePreflight`
//           源就绪预检 (「检查这个源」): up to two observed project numbers as liveness evidence. The
//           proven tenant is the one value its table-action lookup, binding peek and load run under.
//
//   E. 备料「成员与权限」(S5b, register R-39; behind the default-OFF STOCK_PREP_MEMBERS_PAGE_ENABLED and
//      MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED, 404 before any IO without them). Listed apart from D
//      so the two slices' numbering cannot collide; it is the same rule.
//      E1. POST …/members/custom-roles/:roleId/project-targets  `stockPreparationMembersCustomRoleProjectTargets`
//           A WRITE (one G1 grant per named project sheet, WORKBENCH_ADMIN + the host members port). The
//           proven tenant keys the registry rows the request may name and the staging project the grant
//           is addressed to; a header-fillable tenant here would grant a role on another tenant's sheet.
//           The scope is resolved only after the host port admitted the caller.
//
//   D. 一个项目一张备料表 (S1, ADR adr-stock-prep-project-sheets-20261008; all three behind the
//      default-OFF switch MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED, 404 before any IO without it).
//      The registry they read (migration 087) is keyed by the tenant this scope proves, so what a
//      caller learns — ABSENT / ACTIVE / ARCHIVED, handles, counts — is only ever about their own.
//       11. GET  …/projects/:projectNo/target          `stockPreparationProjectTargetGet`
//           The project's registry state plus its deep-link handles and bounded row counts (OPERATE,
//           the board's tier). `may.*` is computed on the PULL tier.
//       12. POST …/projects/:projectNo/target          `stockPreparationProjectTargetCreate`
//           A WRITE: provisions the project's sheet INTO the staging project of the proven tenant and
//           registers it under that tenant (PULL; the R-35 exception to R-11). A header-fillable
//           tenant here would plant a sheet in another tenant's staging project.
//       13. GET  …/stock-preparation/project-targets   `stockPreparationProjectTargetList`
//           The tenant's registry rows (handles and enums only; OPERATE).
//       14. POST …/projects/:projectNo/target/archive  `stockPreparationProjectTargetArchive`
//       15. POST …/projects/:projectNo/target/restore  `stockPreparationProjectTargetRestore`
//           S4 (R-38): WRITES to the registry row of the proven tenant — 归档 / 恢复, PULL tier. The
//           tenant keys the row they flip; a header-fillable tenant here would archive another
//           tenant's project. Neither touches a sheet, so neither derives a staging project.
//       16. GET  …/projects/:projectNo/target/project-fields  `stockPreparationProjectFieldsGet`
//       17. PATCH …/projects/:projectNo/target/project-fields `stockPreparationProjectFieldsUpdate`
//           S3 (R-37, ADR §5 O2(a)): the ONLY surfaces that carry the three free-text project-level
//           columns (负责人 / 备注 / 计划完成), OPERATE. The proven tenant keys the registry row they
//           read or write; a header-fillable tenant here would read or overwrite another tenant's
//           texts. Neither touches a sheet, so neither derives a staging project.
//       18. POST …/stock-preparation/project-overview/refresh  `stockPreparationProjectOverviewRefresh`
//           S3 (R-37, ADR §5 Q5): rebuilds the read-only overview sheet of the proven tenant's staging
//           project from its registry rows and project sheets (OPERATE). The staging project whose
//           overview it projects into, and every project sheet it counts through, is derived from this
//           scope with no request projectId. Fix round 1: it never creates the overview.
//       19. POST …/stock-preparation/project-overview/ensure  `stockPreparationProjectOverviewEnsure`
//           S3 fix round 1 (R-37, R6): the PULL tier creates the proven tenant's read-only overview in
//           the staging project derived from this scope with no request projectId, and grants the
//           configured roles READ on it (the host's overview read port).
//       20. POST …/stock-preparation/options/sync WITH `projectNo`  `stockPreparationOptionsSync`
//           (its repair leg, `repairProjectSheetContractOptions`) — G1 field defect (R67): a WRITE of
//           field metadata (the server-held contract option sets) onto the sheet the proven tenant's
//           registry row names, in the staging project derived from this scope with no request
//           projectId. R-71 ⑦.4 PR-3: with `addMissingColumns: true` the same leg also ADDS the frozen
//           template's missing columns there (field metadata again, never a row; `dryRun: true` writes
//           nothing). A header-fillable tenant here would patch another tenant's project sheet. The
//           route's projectNo-less leg is unchanged and is NOT on this list: it keeps its
//           `resolveAuthUserTenantId` normalizer (the GHSA step-1 write face).
//       21. GET  …/projects/:projectNo/target/pilot    `stockPreparationProjectPilotGet`
//       22. POST …/projects/:projectNo/target/pilot    `stockPreparationProjectPilotEnable`
//           备料分批拉取第一期 step 3 PR B (register R-53 / R-54), ADMIN. The GET answers the pilot
//           marker and a values-free readiness list about the proven tenant's registry row and sheet
//           (the staging project the probes read is derived from this scope with no request
//           projectId, in the shared readiness helper). The POST is a WRITE: it bumps the sheet's plan
//           generation, asks the host to stamp the sheet closed for grid export and marks the registry
//           row — keyed by the proven tenant; a header-fillable tenant here would mark another
//           tenant's project pilot. Set-once; there is no unset surface.
//       23. GET  …/projects/:projectNo/refresh/holds                       `stockPreparationRefreshHolds`
//           deferredOnly=true also pins the active sheet and rechecks access before issuing a page receipt.
//       24. GET  …/projects/:projectNo/refresh/holds/:holdId/evidence      `stockPreparationRefreshHoldEvidence`
//       25. POST …/projects/:projectNo/refresh/holds/:holdId/keep          `stockPreparationRefreshHoldKeep`
//       26. POST …/projects/:projectNo/refresh/continuations/confirm       `stockPreparationRefreshContinuationConfirm`
//       27. GET  …/projects/:projectNo/refresh/continuations/:id           `stockPreparationRefreshContinuationGet`
//       28. POST …/projects/:projectNo/refresh/continuations/:id/end       `stockPreparationRefreshContinuationEnd`
//           备料分批拉取第一期 step 4 PR-4 (register R-59), PULL. ONE resolution for the six, in the shared
//           context builder `stockPreparationRefreshDecisionContext` (http-routes.cjs), at the PULL tier:
//           the hold page, the evidence and the relationship detail carry the proven tenant's PRIVATE
//           business values (keys, quantities, before / after cells). Confirm and end decide over its
//           step-4 rows and bump its sheet's plan generation. Items 25, 26 and 28 recheck the original
//           PULL actor and tenant before locking and after their audit. Item 25 only records an open
//           hold's deferral. Item 28 uses the relationship revision and outcome-specific hold facts.
//           A header-fillable tenant
//           here would read another tenant's values or confirm a relationship on its sheet; a
//           TENANTLESS platform admin is refused (403 OPERATOR_SCOPE_TENANT_REQUIRED) — counts are the
//           board's, values never theirs.
//       29. GET  …/projects/:projectNo/refresh/change-plans/current        `stockPreparationRefreshChangePlanCurrent`
//       30. POST …/projects/:projectNo/refresh/change-plans/confirm        `stockPreparationRefreshChangePlanConfirm`
//       31. POST …/projects/:projectNo/refresh/change-reviews/complete     `stockPreparationRefreshChangeReviewComplete`
//           备料分批拉取第一期 step 5 PR-8 (register R-63), PULL. The SAME shared context builder as 23–28 (no new
//           call site): the change-plan page and the review READ the proven tenant's main sheet (behind the
//           table-action wall) and its private record set; the confirm and the review decide over its step-4 /
//           step-5 rows (the confirm bumps its sheet's plan generation). A header-fillable tenant here would read
//           or approve another tenant's content change. Items 30 and 31 call recheckOperatorAccess after
//           receipt verification and again after the transactional audit append, before commit. Both
//           checks bind the original PULL actor and tenant and re-read the request after the directory wait.
//           For independent project tables, 25, 26, 28, 30 and 31 pin the active registration before consult and
//           recheck it under lock on the decision transaction, after locking refresh state and before writes.
//           Hold and written-plan read receipts carry the registration internally across requests. The
//           relationship confirm also consumes hold receipts. Shared tables retain their original scope,
//           and pages served while archived cannot count toward an active decision.
//       32. GET  …/projects/:projectNo/target/manual-rows  `stockPreparationProjectManualRowsGet`
//       33. POST …/projects/:projectNo/target/manual-rows  `stockPreparationProjectManualRowsSet`
//           人工补充行 B4 (ADR adr-stock-prep-manual-rows-20261030 §4; register R-68), ADMIN. The GET answers the
//           proven tenant's project sheet switch 「允许人工补充行」 and its last pull's persisted reminder (counts and
//           record handles); the POST is a WRITE — one field property of that sheet's key column, through the host's
//           provisioning port in the staging project derived from this scope with no request projectId. A
//           header-fillable tenant here would read or flip another tenant's project switch.
//       34. GET  …/projects/:projectNo/target/pull-batch  `stockPreparationProjectPullBatchGet`
//           批次标识 BI-1b (design §8.7; register R-65), ADMIN. A values-free READ of the proven tenant's project
//           sheet: whether its two batch columns are present / locked / visible, its pull-batch ledger state and its
//           row classes (counts). The staging project it reads through is derived (in the shared status-deps helper)
//           from this scope with no request projectId. A header-fillable tenant here would read another tenant's
//           sheet state.
//       35. GET  …/pull-batch/settings                                  `stockPreparationPullBatchSettingsGet`
//       36. POST …/pull-batch/settings                                  `stockPreparationPullBatchSettingsSet`
//       37. POST …/projects/:projectNo/target/pull-batch/settings       `stockPreparationProjectPullBatchSettingsSet`
//           批次标识 BI-7 (design §5.5 / §11; register R-65), ADMIN. The GET reads the proven tenant's pull-batch
//           settings: its tenant default and its registered sheets' captured values (with their project numbers,
//           admin-visible); the two POSTs are WRITES to that tenant's settings row and to one of its sheets' ledger
//           rows. Plugin ledger only — no staging project, no host call. A header-fillable tenant here would read or
//           change another tenant's settings.
//       38. POST …/projects/:projectNo/target/pull-batch  `stockPreparationProjectPullBatchInstall`
//           批次标识 BI-2 (design §8.1-§8.6; register R-65), ADMIN. The per-sheet install (dry_run / install / abort): a
//           WRITE of the proven tenant's project sheet — the band columns, the plugin views, the landing, the persisted
//           plan and the fill-blank backfill — through the staging project derived (in its deps helper) from this scope
//           with no request projectId. Every real run is owner gate ② per sheet. A header-fillable tenant here would
//           install onto another tenant's sheet.
//       39. GET  …/project-targets/census                                   `stockPreparationSheetCensusList`
//       40. GET  …/projects/:projectNo/target/census                        `stockPreparationProjectSheetCensusGet`
//       41. POST …/projects/:projectNo/target/remnant-acknowledgements      `stockPreparationProjectRemnantAcknowledge`
//       42. POST …/target/remnant-acknowledgements/:acknowledgementId/revoke `stockPreparationProjectRemnantAcknowledgementRevoke`
//           Batch-refresh step 6d-1b (S6-5; step-6 design §6.5; register R-91), ADMIN. The two census READS answer the
//           proven tenant's registry rows and project sheets (the doubled-sheet counts; the project form also the
//           PRIVATE component handles), through the walled project-scoped read and the staging project derived (in the
//           shared census helpers) from this scope with no request projectId; the acknowledgement and the revoke are
//           WRITES to that tenant's component ruling ledger (migration 107), each with its audit row on one transaction.
//           A header-fillable tenant here would read another tenant's sheets or acknowledge a remnant on its project.
//       43. POST …/projects/:projectNo/target/sheet-repair               `stockPreparationProjectSheetRepair`
//       44. GET  …/projects/:projectNo/target/sheet-repair/fills-report  `stockPreparationProjectSheetRepairFillsReport`
//       45. GET  …/projects/:projectNo/target/sheet-repair/runs          `stockPreparationProjectSheetRepairRuns`
//           备料分批拉取第一期 step 6d-2a (step-6 design §6.6; register R-91), ADMIN. ONE resolution for the three, in the
//           shared context builder `stockPreparationSheetRepairContext` (http-routes.cjs). The POST previews and — for
//           `mode: execute` — WRITES the proven tenant's project sheet: four machine cells of the rows a retire or a
//           restore plans, under the sheet write lease, with the run's backup and one-shot claim in that tenant's
//           repair ledger rows; the two GETs read that sheet's fills (which human cells are filled — never their
//           values) and that ledger's run list. Every real run is owner gate ② per sheet. A header-fillable tenant
//           here would retire or restore rows of another tenant's sheet.
//
//       46. GET  …/projects/:projectNo/target/material-change-rules  `stockPreparationProjectMaterialChangeRulesGet`
//       47. POST …/projects/:projectNo/target/material-change-rules  `stockPreparationProjectMaterialChangeRulesSet`
//           The PULL read and ADMIN settings change use only the proven tenant's registry row. The POST
//           checks the registration and version under lock and audits a change in the same transaction.
//       48. GET  …/projects/:projectNo/refresh/executions/:executionId/confirmed-changes  `stockPreparationRefreshExecutionConfirmation`
//           The shared stockPreparationRefreshDecisionContext proves the PULL caller's tenant, project and sheet.
//           The execution id selects a historical record within that scope for a separate audited value read.
//           After the read audit, recheckOperatorAccess verifies the same PULL actor and membership before delivery.
//           This does not require the project to remain active.
//       49. GET  …/projects/:projectNo/refresh/deferred-summary  `stockPreparationRefreshDeferredSummary`
//           PULL, one active registration, explicit request only. Returns two counts without serving a hold page,
//           advancing a receipt, or adding any private metadata to the OPERATE directory.
//       50. GET  …/projects/:projectNo/refresh/executions  `stockPreparationRefreshExecutions`
//           PULL, shared decision context. The audited execution list may include an attached batch link.
//           Items 23, 24, 27, 29 and 46–50 call recheckOperatorAccess with the original tenant, actor and tier
//           after reading the private result or obtaining the settings locks. For 23 and 29 the route guard runs
//           after audit and any prior receipt lookup, before crediting the page. The deferred filter on 23,
//           the selected dispatch offer on 29 and the counts on 49 also recheck the active registration.
//       51. POST …/projects/:projectNo/refresh/change-plans/dispatch-selected  `stockPreparationRefreshChangePlanDispatchSelected`
//           The shared decision context verifies the PULL actor and pins the active project registration.
//           The route rechecks sandbox access and the original actor before dispatch and passes the same
//           check to the executor to repeat while holding the write locks.
//       52. GET  …/snapshot-batches/:snapshotBatchId/dispatch-history  `stockPreparationSnapshotDispatchHistory`
//           A separate PULL resolution scopes the physical batch and project sheet to the proven tenant.
//           The receipt read locks the active registration and checks the same actor before reading and
//           again after the audit. Only receipts matching this batch and version can be returned.
//       53. GET  …/snapshot-batches/:snapshotBatchId/received-lines  `stockPreparationSnapshotReceivedLines`
//           Uses the same registered snapshot reader and native PULL check as item 52. Only the selected
//           page of archived preparation fields is returned, including lines without a dispatch receipt.
//       54. GET  …/projects/:projectNo/snapshot-batches  `stockPreparationProjectSnapshotBatches`
//           Lists a bounded page of retained batch identifiers and versions for the active registration.
//           The PULL actor and registration are checked under the same lock as the list read and audit.
//       55. GET  …/snapshot-batches/:snapshotBatchId/changes  `stockPreparationSnapshotChanges`
//           Uses the registered snapshot reader. Compares consecutive physical archives both retained
//           by the current registration and audits the page before returning it. No dispatch inference.
//       56. POST …/projects/:projectNo/refresh/change-plans/preflight-reduction  `stockPreparationRefreshChangePlanPreflightReduction`
//           Same PULL principal and registration, locked review and read audit only. No hold is resolved.
//       57. POST …/projects/:projectNo/refresh/change-plans/apply-reduction  `stockPreparationRefreshChangePlanApplyReduction`
//           Explicit sandbox opt-in. Revalidates the PULL actor, pinned target and locked proof before writing.
//
//       58. GET  …/projects/:projectNo/refresh/reductions  `stockPreparationRefreshReductionHistory`
//           A PULL actor can inspect verified receipts for this active project, optionally for one retained batch.
//       59. POST …/projects/:projectNo/refresh/change-plans/recover-reduction  `stockPreparationRefreshChangePlanRecoverReduction`
//           PULL actor and exact original request only. Audited read, cannot apply or close a hold.
//       60. POST …/projects/:projectNo/refresh/change-plans/recover-my-reductions  `stockPreparationRefreshChangePlanRecoverMyReductions`
//           The current PULL actor's own committed reductions, even after a new login. Read audit only.
//       61. GET  …/material-change-rules/usage  `stockPreparationMaterialChangeRulesUsage`
//           PULL. Lists the proven tenant's registry rows with the plan name each sheet uses. No rule contents.
//           recheckOperatorAccess verifies the same actor, tenant and tier after the read.
//       62. GET  …/material-change-rules/plans  `stockPreparationMaterialRulePlansList`
//           PULL. Lists the proven tenant's shared rule plans with their contents. Same check after the read as item 61.
//       63. POST …/material-change-rules/plans  `stockPreparationMaterialRulePlanSave`
//           ADMIN. Creates, edits, retires or restores one shared plan of the proven tenant. Changes no sheet.
//       64. POST …/projects/:projectNo/target/material-change-rules/apply-plan  `stockPreparationProjectMaterialRulePlanApply`
//           ADMIN. Copies a shared plan of the proven tenant into that tenant's registry row for the project.
//           Items 63 and 64 repeat recheckOperatorAccess under the store's locks and audit in the same transaction.
//       65. GET  …/default-warehouse  `stockPreparationDefaultWarehouseGet`
//       66. PUT  …/default-warehouse  `stockPreparationDefaultWarehouseSet`
//           READ returns the proven tenant's K3 warehouse code; ADMIN changes that tenant's one setting by CAS.
//       67. GET  …/inventory/status  `stockPreparationInventoryStatus`
//           Platform admin with a verified tenant claim. Reports snapshot metadata for that tenant's K3 source and ledger.
//       68. POST …/inventory/refresh  `stockPreparationInventoryRefresh`
//           Same identity requirements as item 67. Captures inventory through the K3 read authorization channel.
//       69. GET  …/shortage  `stockPreparationShortage`
//           READ and access to all active project sheets in the proven tenant, rechecked before delivery.
//
// A NEW surface of either kind must join this list, not invent another way to decide tenancy. The
// static enumeration guard in __tests__/stock-preparation-tenant-scoped-write-guard.test.cjs pins
// both handoff entries so this list cannot go stale unnoticed.
//
// ---------------------------------------------------------------------------
// WHAT THIS CAPABILITY DOES **NOT** GRANT
// ---------------------------------------------------------------------------
//
// Stated here, not only in the PR body, because the next person to reuse it will read this file:
//
//   * It does NOT weaken, replace, consult or re-implement multitable's ACL domain. The underlying
//     read still runs on the service-account records API with the plugin's own authority. This
//     module narrows WHICH TENANT'S staging project that authority is pointed at; it does not make
//     the records service user-aware, and it grants no sheet-, row- or field-level authorization.
//   * It does NOT grant any permission. A caller who fails `stock-prep:operate` is already refused by
//     `requireAccess` before this module is reached; a caller who passes it still gets nothing here
//     unless they have a tenant of their own.
//   * It does NOT, BY ITSELF, AUTHORIZE A WRITE — but a write may and should use it to decide WHOSE
//     tenant it is writing to. An earlier version of this line said writes keep
//     `resolveAuthenticatedWriteTenantId`; that helper reads `user.tenantId`, which the auth
//     middleware fills from the x-tenant-id HEADER whenever the verified token carries no tenant
//     claim, so on a claimless deployment it decides nothing at all. `POST …/handoff/advance` (7
//     above) therefore resolves its tenant HERE and adds, on top, the two things a write owes and a
//     read does not: its own handler gate (only a configured handler of the step may advance it) and
//     its own append-only audit row. That is the rule for the next write: this module proves whose
//     tenant; the route still owes its own authorization and its own trail.
//   * It does NOT make the resulting response values-free-exempt in the AUDIT. `actorId` is a
//     principal handle, `tenantId` is a tenant handle; neither is a customer business value, and
//     nothing else from this module may reach an audit row.
//   * It is NOT per-row. It answers "which tenant's data may this principal be shown", once, before
//     any IO. Per-row lineage and per-row value panels are a strictly later question that this scope
//     is the necessary precondition for, not an answer to.
//
// ---------------------------------------------------------------------------
// THE HOST SEAM, AND WHY IT IS NOT OPTIONAL
// ---------------------------------------------------------------------------
//
// `req.user.tenantId` IS NOT ALWAYS A VERIFIED CLAIM. The host's auth middleware
// (packages/core-backend/src/auth/jwt-middleware.ts, hydrateAuthenticatedUser) does this:
//
//     const authenticatedTenantId = typeof user.tenantId === 'string' ? user.tenantId.trim() : ''
//     if (authenticatedTenantId) { req.authenticatedTenantId = authenticatedTenantId }
//     const headerTenantId = extractTenantFromHeaders(req.headers)
//     if (!user.tenantId && headerTenantId) { user.tenantId = headerTenantId }
//
// — when the token carries no tenant claim, the `x-tenant-id` REQUEST HEADER is copied onto the user
// object. So `user.tenantId` can be caller-supplied input wearing the costume of an identity. The
// verified-only value is preserved separately as `req.authenticatedTenantId`.
//
// That is exactly why the plugin cannot answer "is this data theirs" on its own, and it is not a
// hypothetical: `resolveTenantId` compares a request tenant against `user.tenantId`, so on a
// tenant-claimless deployment that comparison can be header-against-header. Harmless while every
// answer is a count; not harmless once the answer is a customer's project names.
//
// This module therefore does two things the rest of the plugin does not:
//   * it PREFERS `req.authenticatedTenantId` (the verified claim) and refuses outright when a header
//     tenant contradicts a verified one; and
//   * it makes the host VOUCH for the pairing, through a narrow, named, duck-typed capability
//     injected exactly as `governedAi` and `stockPreparationXlsxExport` are, in
//     packages/core-backend/src/index.ts:
//
//         tenantPrincipalDirectory: { verifyTenantMembership({ userId, tenantId }) => Promise<{ member }> }
//
//     backed host-side by the one membership relation that actually exists (`user_orgs`, the
//     `user_id / org_id / is_active` table the approval and attendance boundaries already key off).
//     The plugin never sees the SQL, the pool, or the table — it submits two identity strings and
//     receives one boolean, the same least-privilege port shape `attendanceImportRollback` uses.
//
// REQUIRED, not optional — unlike `governedAi`, which fail-opens to manual mapping. Absent, this
// refuses with 501 rather than proceeding on the request's own say-so. An optional verifier that
// silently no-ops on the deployment that lacks it verifies nothing, and "the deployment that lacks
// it" is precisely the tenant-claimless deployment where the header fallback is live.
//
// ORDER IS PART OF THE CONTRACT. Every refusal below that can be decided from the principal alone is
// decided BEFORE the host is called, and the host is called before any records/provisioning IO. An
// under-privileged or cross-tenant caller therefore costs zero IO — asserted by a suite, not assumed.

const { optionalString } = require('./stock-preparation-common.cjs')
const {
  STOCK_PREP_OPERATE,
  satisfiesStockPrepAccess,
} = require('./stock-preparation-workbench-access.cjs')

/** The permission tier a value-bearing operator read rides. Never widen this to STOCK_PREP_READ. */
const OPERATOR_VALUE_TIER = STOCK_PREP_OPERATE

class StockPreparationOperatorScopeError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationOperatorScopeError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// Some callers represent an omitted tenant with null. Reject other non-strings
// before coercion, even if their string representation would match the principal.
function normalizeExplicitTenantId(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_TENANT_MISMATCH', 'tenant scope mismatch')
  }
  return value.trim()
}

/**
 * The caller's flattened permission list, in the SAME shape http-routes.cjs's `listUserPermissions`
 * produces (real codes plus synthesized `role:<x>` pseudo-codes). Kept here so this module can be
 * unit-tested against a bare user object without mounting the route table.
 */
function listPrincipalPermissions(user) {
  const permissions = []
  if (Array.isArray(user && user.permissions)) permissions.push(...user.permissions)
  if (Array.isArray(user && user.roles)) permissions.push(...user.roles.map((role) => `role:${role}`))
  if (user && typeof user.role === 'string') permissions.push(`role:${user.role}`)
  return permissions.map((permission) => String(permission))
}

/**
 * Does this principal hold the operator VALUE tier?
 *
 * Delegates to the frozen decision in stock-preparation-workbench-access.cjs — it does not restate
 * the ladder, so the conjunction (`operate` AND `read`) and the platform-admin short-circuit stay
 * defined in exactly one place. A platform admin passes this; they are then refused two steps later
 * for having no tenant of their own, which is the correct reason and the correct code.
 */
function holdsOperatorValueTier(user, tier = OPERATOR_VALUE_TIER) {
  return satisfiesStockPrepAccess(listPrincipalPermissions(user), tier)
}

/**
 * The principal's OWN tenant — never from a request body/query/param.
 *
 * `authenticatedTenantId` is the host's VERIFIED token claim; `user.tenantId` may be the `x-tenant-id`
 * header the middleware copied on when the token carried no claim (see the header). Prefer the
 * verified one; fall back to the user object only when there is no verified claim to prefer, in which
 * case the host membership check below is the thing that makes it safe.
 *
 * Returns `{ tenantId, contradicted }`. `contradicted` is true when a verified claim EXISTS and the
 * user object disagrees with it — a header that tried to override an identity, which is refused
 * rather than silently resolved in either direction.
 */
function ownTenantId(user, authenticatedTenantId) {
  const verified = normalizeExplicitTenantId(authenticatedTenantId)
  const carried = normalizeExplicitTenantId(user?.tenantId)
  if (verified && carried && verified !== carried) return { tenantId: '', contradicted: true }
  return { tenantId: verified || carried, contradicted: false }
}

/**
 * The stable principal handle this scope travels under. `id` first, `email` only as the fallback the
 * confirm/export routes already use for `actor`, so an audit row keyed by this scope names the same
 * principal those routes name. Never a customer business value.
 */
function principalActorId(user) {
  return optionalString(user && user.id) || optionalString(user && user.email) || ''
}

/**
 * THE TENANT PROOF, ON ITS OWN — "which tenant is THIS principal's, proven without trusting a
 * header", with no permission tier attached.
 *
 * `resolveOperatorValueScope` below asks two questions: may this principal hold the stock-prep tier
 * the surface requires, and whose tenant is it. The second one is this function, split out so a
 * route that is NOT in the stock-prep namespace can ask it too. The first caller outside the scope
 * is the source preflight (`stockPreparationSourcePreflight`, the 「检查这个源」 button), which is
 * gated on the INTEGRATION read tier and returns up to two observed project numbers: it needs the
 * same proof and must not be handed a stock-prep tier check that its callers never hold.
 *
 * It grants nothing. The route's own permission gate runs first; this only decides WHICH tenant,
 * or refuses. Refusal order (every one decided before the host is asked, and the host before any
 * route IO):
 *   401 OPERATOR_SCOPE_UNAUTHENTICATED       no principal at all
 *   403 OPERATOR_SCOPE_TENANT_CONTRADICTED   a header tenant contradicted the verified token claim
 *   403 OPERATOR_SCOPE_TENANT_REQUIRED       principal has no tenant of its own
 *   403 OPERATOR_SCOPE_TENANT_MISMATCH       the request tried to steer to another tenant
 *   403 OPERATOR_SCOPE_PRINCIPAL_UNKNOWN     principal has no stable id/email to travel under
 *   501 OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE the host cannot vouch for principals here
 *   403 OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED  the host says this principal is not in that tenant
 *
 * The host is asked whether or not a verified claim exists. An unavailable verdict is refused
 * without forwarding host diagnostics. `resolveOperatorValueScope` also uses this check after its tier gate.
 *
 * @returns {Promise<{ tenantId: string, actorId: string, tenantClaimVerified: boolean }>}
 */
async function resolveProvenOwnTenant({
  user,
  authenticatedTenantId,
  explicitTenantIds = [],
  tenantPrincipalDirectory,
} = {}) {
  if (!user) {
    throw new StockPreparationOperatorScopeError(401, 'OPERATOR_SCOPE_UNAUTHENTICATED', 'authentication is required for a value-bearing operator read')
  }

  const verifiedClaim = normalizeExplicitTenantId(authenticatedTenantId)
  const { tenantId, contradicted } = ownTenantId(user, verifiedClaim)
  if (contradicted) {
    // A header tenant that disagrees with the verified token claim. There is no reading of that which
    // is a legitimate caller, so it is refused rather than resolved toward either side.
    throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_TENANT_CONTRADICTED', 'the carried tenant contradicts the verified tenant claim')
  }
  if (!tenantId) {
    // THE PLATFORM-SIDE REFUSAL. A tenantless platform admin lands here, deliberately: under "whose
    // data is it" they have no own tenant, so there is no tenant whose values they may be shown on
    // this surface. Their values-free routes are untouched and still answer for every tenant.
    throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_TENANT_REQUIRED', 'a value-bearing operator read requires a principal with its own tenant')
  }

  for (const explicit of explicitTenantIds) {
    const candidate = normalizeExplicitTenantId(explicit)
    if (candidate && candidate !== tenantId) {
      throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_TENANT_MISMATCH', 'tenant scope mismatch')
    }
  }

  const actorId = principalActorId(user)
  if (!actorId) {
    throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN', 'the principal carries no stable identifier')
  }

  if (!tenantPrincipalDirectory || typeof tenantPrincipalDirectory.verifyTenantMembership !== 'function') {
    throw new StockPreparationOperatorScopeError(501, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', 'the host tenant principal directory is not available', {
      requiredMethods: ['verifyTenantMembership'],
    })
  }

  let member
  try {
    const verdict = await tenantPrincipalDirectory.verifyTenantMembership({ userId: actorId, tenantId })
    member = verdict?.member === true
  } catch {
    // A host adapter error can carry an HTTP status and private diagnostic fields.
    // It is never an error envelope for an operator route.
    throw new StockPreparationOperatorScopeError(503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', 'tenant membership could not be verified')
  }
  if (!member) {
    throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', 'the principal is not a member of its own claimed tenant')
  }

  // `tenantClaimVerified` is reported, not enforced: a deployment whose tokens carry no tenant claim
  // is still served, because the host membership check above — not the claim — is what makes the
  // pairing safe there. It is surfaced so an audit row can record WHICH of the two proofs was
  // available without the route having to re-derive it.
  return { tenantId, actorId, tenantClaimVerified: verifiedClaim === tenantId }
}

/**
 * RESOLVE THE VERIFIED OWN-TENANT VALUE SCOPE, or refuse.
 *
 * @param {object}   params
 * @param {object}   params.user                  the authenticated principal (http-routes' getUser(req))
 * @param {string}   params.authenticatedTenantId `req.authenticatedTenantId` — the host's VERIFIED
 *                                                token tenant claim, absent when the token had none.
 * @param {string[]} params.explicitTenantIds     every tenantId the REQUEST carried, from any of
 *                                                body/query/params (http-routes' collectExplicitTenantIds).
 *                                                Each is compared against the principal's own tenant and
 *                                                any mismatch refuses — a request may echo the caller's
 *                                                own tenant (compatibility) but may never steer.
 * @param {object}   params.tenantPrincipalDirectory  the injected host capability (see the header).
 *
 * @returns {Promise<{ tenantId: string, actorId: string, tier: string, tenantClaimVerified: boolean }>}
 *
 * Refusal order — each decidable without the one after it, so the cheapest refusal happens first and
 * NOTHING below costs IO until every principal-only check has passed:
 *   401 OPERATOR_SCOPE_UNAUTHENTICATED      no principal at all
 *   403 OPERATOR_SCOPE_TIER_REQUIRED        principal lacks the operator value tier
 *   403 OPERATOR_SCOPE_TENANT_CONTRADICTED  a header tenant contradicted the verified token claim
 *   403 OPERATOR_SCOPE_TENANT_REQUIRED      principal has no tenant of its own  <- the platform side
 *   403 OPERATOR_SCOPE_TENANT_MISMATCH      the request tried to steer to another tenant
 *   403 OPERATOR_SCOPE_PRINCIPAL_UNKNOWN    principal has no stable id/email to travel under
 *   501 OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE the host cannot vouch for principals here
 *   403 OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED  the host says this principal is not in that tenant
 */
async function resolveOperatorValueScope({
  user,
  authenticatedTenantId,
  explicitTenantIds = [],
  tenantPrincipalDirectory,
  // WHICH TIER THIS PARTICULAR SURFACE REQUIRES. Defaults to the operator VALUE tier, which is what
  // the three value-bearing reads this module was written for need and what every pre-existing call
  // site therefore keeps, byte-for-byte.
  //
  // It is a parameter because the TENANT PROOF and the PERMISSION TIER are two different questions,
  // and 通知下一步 is the case that separates them: its status read is VALUES-FREE (step keys, cursor
  // integers, booleans, handler COUNTS) and so legitimately rides the broad queue-watcher READ tier —
  // a supervisor is supposed to be able to see whose turn it is — but it still must not let the
  // x-tenant-id header decide WHOSE turn it reports. Hard-coding the tier here would have forced that
  // read up to OPERATE and taken the turn signal away from exactly the people it exists to inform.
  //
  // The tier is never WIDENED by passing it: `satisfiesStockPrepAccess` still applies the same ladder
  // (and the same operate-requires-read conjunction) to whatever code is named, and the route's own
  // `requireAccess` has already made the identical check before this is reached.
  requiredTier = OPERATOR_VALUE_TIER,
} = {}) {
  if (!user) {
    throw new StockPreparationOperatorScopeError(401, 'OPERATOR_SCOPE_UNAUTHENTICATED', 'authentication is required for a value-bearing operator read')
  }

  // The tier check is repeated here even though the route's `requireAccess` already made it. This is
  // not redundancy for its own sake: this module is the thing a future value-bearing read will
  // require, and it must be impossible to reach a value scope by calling it from a route that forgot
  // its gate. The two agree by construction — both delegate to satisfiesStockPrepAccess.
  if (!holdsOperatorValueTier(user, requiredTier)) {
    throw new StockPreparationOperatorScopeError(403, 'OPERATOR_SCOPE_TIER_REQUIRED', 'this operator surface requires a stock-prep tier the principal does not hold', {
      requiredPermission: requiredTier,
    })
  }

  // Everything after the tier is the tenant proof, and it lives in ONE place (`resolveProvenOwnTenant`
  // above) so that the scope and the one route that asks the proof without a stock-prep tier cannot
  // come to disagree about what "proven" means.
  const proof = await resolveProvenOwnTenant({
    user,
    authenticatedTenantId,
    explicitTenantIds,
    tenantPrincipalDirectory,
  })
  return { tenantId: proof.tenantId, actorId: proof.actorId, tier: requiredTier, tenantClaimVerified: proof.tenantClaimVerified }
}

module.exports = {
  OPERATOR_VALUE_TIER,
  StockPreparationOperatorScopeError,
  normalizeExplicitTenantId,
  resolveOperatorValueScope,
  resolveProvenOwnTenant,
  __internals: {
    holdsOperatorValueTier,
    listPrincipalPermissions,
    ownTenantId,
    principalActorId,
  },
}

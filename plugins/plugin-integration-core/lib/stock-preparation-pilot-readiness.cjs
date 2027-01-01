'use strict'

// ---------------------------------------------------------------------------------------------------
// 备料分批拉取第一期 step 3 PR B — PILOT READINESS (plan §3.1 (4) 目标表就绪, §7 G1–G10, §9.5 U05).
//
// "Code deployed" is not "pilot enabled": a project may be marked pilot only while EVERY check below
// passes, and the list is deliberately longer than what this PR can satisfy. Several checks ask for
// things later PRs land (the step-4 stores, the continuation-aware planner, the generic-writer probe);
// until they do, those checks FAIL CLOSED and the enable route answers 409 STOCK_PREP_PILOT_NOT_READY
// listing their ids — so enabling is impossible on a real deployment before the whole phase is on the
// build (step-4 design D-21 / D-22). That is intended, not a gap.
//
// VALUES-FREE: a readiness answer is `{ version, ready, checks: [{ id, ok }], failing: [id] }` — check
// ids from the closed list below, booleans, one integer. No sheet id, field name, lease id, pipeline
// name or table name leaves this module in an answer.
//
// EVERY CHECK IS ONE PROBE THAT CAN ONLY ANSWER TRUE BY POSITIVE EVIDENCE: a probe that throws, a host
// surface that is absent, a read that degrades to "computed" instead of "from the database" all read
// as NOT ok. Nothing here writes.
//
// THE LIST (PILOT_READINESS_VERSION 7 — version 1 was the first fifteen; the pre-enable hardening of step-4
// design §23.4 F-3 / F-5 added the three marked ★; 批次标识 BI-1b (design §8.7, S6 C-9; register R-65) added the six
// marked ◆ in version 3; batch-refresh step 6a-2 (S6-2, step-6 design §8 as rebaselined B-8; register R-91) added the
// two marked ▲ in version 4; batch-refresh step 6d-1b (S6-5, rebaseline B-8: ONLY the remnant check) added the one
// marked ● in version 5; the owner ruling of 2026-11-11 (register R-91, option A) added the one marked ■ in version 6;
// batch-refresh S6-5b (register R-91; coordinator ruling: S6-5b takes v7, S6-7 the next free version) added the one marked
// ◇ in version 7 — each only ever refuses more):
//   registry_row_active            the registry row exists, is active and names this sheet / objectId
//   sheet_present                  the host finds the sheet for (staging project, objectId) and it IS this sheet
//   target_fields_present          every required pull column resolves on the sheet, from the database
//   plm_column_lock                every plm_system column carries humanWriteLock 'plm_system' (read-only check)
//   contract_option_sets           every contract select column carries a non-empty option list
//   views_present                  the fill view and the to-fill view exist
//   single_project_on_sheet        no other project's active rows sit on the sheet (foreign-project guard)
// ★ no_two_copy_component          no component of the project is held on the sheet BOTH as an active root row
//                                  (blank parentSourceId) AND as an active nested row (non-blank parentSourceId):
//                                  such a "two-copy" sheet goes through the step-6 repair first (O-6). "Active"
//                                  and "root" are the continuation core's own predicates (active !== false — the
//                                  wider reading; refuses more than the fill view's), keyless rows included
//   write_lock_store_readable      the sheet write lock row can be read (migration 100 present)
//   write_lock_free                no LIVE lease on the sheet (an expired one is cleared by the enable's bump)
// ★ no_open_large_job              no checkpoint-apply job that targets this sheet is still OPEN (queued, paused,
//                                  failed, running, or any status that is not terminal) and none is
//                                  unattributable; the job store must answer (F-3). A job half-landed across an
//                                  enablement can be neither resumed (the pilot gate refuses the large lane) nor
//                                  closed (there is no apply-job cancel) — runbook 旧作业处置
//   export_closure_port            the host offers closeSheetGridExport + getSheetGridExportClosure (#6507)
//                                  and can READ this sheet's closure (so a stamp can land where the resolvers look)
//   continuation_store_readable    the step-4 continuation table is readable      ← step 4 PR-2
//   refresh_state_store_readable   the step-4 refresh-state table is readable     ← step 4 PR-2
//   spec_read_plan_slot            the read plan declares the 规格 column, or server config declares it
//                                  not applicable (never guessed)                   ← step-4 refuter B-M8
// ★ pack_columns_installed         EITHER the action declares at least one `ext_` column (`extensionFieldIds`)
//                                  and EVERY declared column is installed on THIS sheet — listed live by the
//                                  pack-install ledger for (tenant, staging project, objectId) AND present on the
//                                  host (the same two facts the planner's `installedFieldProperties` is built
//                                  from) — OR server config declares the customer pack not applicable
//                                  (`stockPreparationPilot.customerPack: 'not_applicable'`), the action declares
//                                  no `ext_` column and the ledger lists no live pack column on the sheet. Never
//                                  guessed; both reads must answer (O-8: a declared pack column installed after a
//                                  continuation is confirmed would leave it evidence_incomplete with no confirm)
//   no_generic_writer_names_sheet  no external-system object config and no pipeline's erp-feedback option
//                                  names this sheet or objectId (and both registries answered) ← step 4 PR-6
// ◆ pull_batch_enabled             the pull-batch switch is on for this request
// ◆ pull_batch_columns_present     both band columns (首次批次 / 本次拉取) resolve on THIS sheet from the database
// ◆ pull_batch_columns_locked      both carry the band marker and humanWriteLock 'plm_system'
// ◆ pull_batch_columns_visible     LIVE: both plugin views exist and neither hides a band column (by its view hidden
//                                  list, physical or logical id, or by the field property's hidden rule)
// ◆ pull_batch_ledger_readable     the pull-batch ledger answers for this sheet (migration 105)
// ◆ pull_batch_history_resolved    the sheet's batch history is resolved (born_empty / backfilled) and no gap row
//                                  exists. The six read ONE status (deps.readPullBatchStatus), once per evaluation.
// ▲ change_plan_store_readable     the step-5 change-plan table (migration 104) is readable
// ▲ execution_recovery_ready       the plan's 「恢复入口」: the step-6 intent journal (migration 106) is readable, the
//                                  sheet write lock knows the `recovery_verify` purpose, the wired refresh store can read,
//                                  close and list executions for recovery, and — while the pull-batch switch is on —
//                                  批次标识's ledger offers its link read and its close hook (readBatchLink / batchWithin)
// ● no_unacknowledged_inactive_root_remnant  the project's doubled-sheet "item-10" remnants (design §6.1 D2: a component
//                                  with an INACTIVE root row, no active root row and an active nested copy — the census
//                                  module's own definition, over the SAME project read as O-6) minus those with an ACTIVE
//                                  `remnant_acknowledged` row in the component ruling ledger (migration 107) must be
//                                  empty. The ledger is read on EVERY evaluation (a missing table / unwired store is
//                                  ok:false, never "nothing acknowledged"). `dropped_head_included` exempts nothing
//                                  until S6-7. It does not read the source: the first governed computation is the
//                                  authoritative observation of the order head, and it fails closed (design §6.3)
// ■ tenant_claim_required          the staged tenant-claim door is ON for this request: the ONE reader
//                                  (http-routes.cjs stockPreparationTenantClaimRequired, MULTITABLE_STOCK_PREP_TENANT_
//                                  CLAIM_REQUIRED exactly 'true' after trim / case fold) answered true and the route
//                                  handed that boolean in as `deps.tenantClaimRequired`; this module never reads the
//                                  environment. Owner ruling 2026-11-11 (R-91, option A): while the door is off,
//                                  requireTableActionAccess's legacy integration:* branch lets a tenantless platform
//                                  admin name a tenant and preview AND apply into it, so the door being on is a
//                                  PILOT-ENABLE PRECONDITION. It gates the enable only: after an enable nothing refuses
//                                  at run time (only the pilot GET re-lists this id), so removing the flag afterwards
//                                  reopens that path on the pilot sheet (the runbook forbids it). The legacy branch and
//                                  every non-pilot project are unchanged.
// ◇ no_open_sheet_repair_run       no doubled-sheet repair run (S6-6, migration 108) of this SHEET is still `running`:
//                                  the sheet-repair ledger's own reader (listRunsOf — its open-run read is sheet-wide,
//                                  every project, and it throws on any failure) answered `openRun: false`. Unwired store,
//                                  missing method, a throw (108 absent) or any other answer is ok:false. Read whatever
//                                  the repair switch says: a run opened while the switch was on stays open after it is
//                                  turned off. Why it refuses: once the project is governed, retire / restore refuse
//                                  `project_governed` and the verified close refuses a run whose rows are not all in
//                                  their target state, so such a run has no tool path left (the enable must not create
//                                  that dead end). The enable route re-reads it under its lease (as F-3 does)
//   continuation_support_version  the plugin build recognises continuations    ← flipped by the LAST PR of the
//                                  D-22 set (PR-3a, PR-3b, PR-4, PR-5, PR-6, PR-8, step 6); still 0 after PR-3b
// ---------------------------------------------------------------------------------------------------

const { resolveFieldExistence, __internals: { missingPullFields } } = require('./stock-preparation-target-provisioning.cjs')
const {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  normalizeStockPreparationTemplate,
} = require('./stock-preparation-templates.cjs')
const { templateContractOptionFields } = require('./stock-preparation-option-sync.cjs')
const {
  projectSheetViewHandles,
  readProjectSheetPlmSystemColumnLock,
} = require('./stock-preparation-project-targets.cjs')

// THE CONTINUATION MARKER lives in its own module (read at evaluation time, see its header): the LAST PR of
// the D-22 set (step 4 PR-3a / PR-3b — the governance consult on every lane, the planner projection, whole-
// pull suspension, the large-lane refusal — plus PR-4, PR-5, PR-6, PR-8 and step 6) flips it to REQUIRED,
// never ahead. PR-3a and PR-3b leave it 0, so readiness still refuses every enable by construction (D-22).
const continuationSupport = require('./stock-preparation-continuation-support.cjs')
// 批次标识 BI-1b: the six v3 facts, off ONE status read per evaluation.
const { PULL_BATCH_READINESS_CHECK_IDS, pullBatchReadinessChecks } = require('./stock-preparation-pull-batch-status.cjs')
// O-6: the continuation core's own "active" / "root" predicates (see no_two_copy_component above).
const { __internals: { isActiveRow, isRootRow } } = require('./stock-preparation-continuation-pairing.cjs')
// Step 6a-2 (readiness v4): the lock's closed purpose list (the recovery lease must be a known purpose).
const { PROJECT_WRITE_PURPOSES } = require('./stock-preparation-project-write-lock.cjs')
// Step 6d-1b (readiness v5): the census module's D2 handles and the ONE exemption rule the census routes share.
const { censusOfRows } = require('./stock-preparation-sheet-census.cjs')
const { unacknowledgedRemnantHandles } = require('./stock-preparation-remnant-acknowledgement.cjs')

const PILOT_READINESS_VERSION = 7
const REQUIRED_CONTINUATION_SUPPORT_VERSION = 1

// The step-4 stores whose readability readiness probes (step-4 design §4.1 / §4.2). PR-2 names them;
// if it names them differently it updates these two literals with its migration.
const STEP4_STORE_TABLES = Object.freeze({
  continuation: 'integration_stock_prep_continuation',
  refreshState: 'integration_stock_prep_refresh_state',
})
// Step 6a-2 (readiness v4): the change-plan ledger (migration 104) and the execution intent journal (migration 106).
const STEP6_RECOVERY_TABLES = Object.freeze({
  changePlan: 'integration_stock_prep_change_plan',
  intent: 'integration_stock_prep_refresh_execution_intent',
})
const RECOVERY_STORE_METHODS = Object.freeze(['readExecutionForRecovery', 'closeExecution', 'listExecutions'])

// Server config (NOT an env flag): `stockPreparationPilot.specReadPlanSlot` with the exact literal
// 'not_applicable' declares that this deployment's source has no 规格 column to read. Anything else
// declares nothing.
const SPEC_READ_PLAN_SLOT_NOT_APPLICABLE = 'not_applicable'

// Server config (NOT an env flag), F-5 / O-8: `stockPreparationPilot.customerPack` with the exact literal
// 'not_applicable' declares that this deployment runs without a customer pack (no `ext_` columns). Anything
// else declares nothing.
const CUSTOMER_PACK_NOT_APPLICABLE = 'not_applicable'

const PILOT_READINESS_CHECK_IDS = Object.freeze([
  'registry_row_active',
  'sheet_present',
  'target_fields_present',
  'plm_column_lock',
  'contract_option_sets',
  'views_present',
  'single_project_on_sheet',
  'no_two_copy_component',
  'write_lock_store_readable',
  'write_lock_free',
  'no_open_large_job',
  'export_closure_port',
  'continuation_store_readable',
  'refresh_state_store_readable',
  'spec_read_plan_slot',
  'pack_columns_installed',
  'no_generic_writer_names_sheet',
  // 批次标识 BI-1b (P-8): immediately before the D-22 marker, which stays last.
  ...PULL_BATCH_READINESS_CHECK_IDS,
  // Step 6a-2 (v4, rebaseline B-8): inserted before the D-22 marker as BI did.
  'change_plan_store_readable',
  'execution_recovery_ready',
  // Step 6d-1b (v5, rebaseline B-8): inserted before the D-22 marker as BI did.
  'no_unacknowledged_inactive_root_remnant',
  // Owner ruling 2026-11-11 (v6, R-91 option A): inserted before the D-22 marker as BI did.
  'tenant_claim_required',
  // Batch-refresh S6-5b (v7, R-91): inserted before the D-22 marker as BI did.
  'no_open_sheet_repair_run',
  'continuation_support_version',
])

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function templateFieldIds() {
  return normalizeStockPreparationTemplate(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE).fields.map((field) => field.id)
}

/**
 * The generic configured writers of ANY sheet (step-4 design F41): external systems of kind
 * `metasheet:multitable` (object config names a sheetId per object) and pipelines whose erp-feedback
 * options name an objectId / staging sheet. Answered from the two registries for the tenant — the
 * tenant-wide (null-workspace) rows plus, when a workspace is given, that workspace's rows; the two
 * registries list the way their own routes list. `complete: false` when either registry is not wired or
 * fails: the check then refuses (fail closed) rather than claiming nobody writes the sheet.
 */
async function collectGenericWriterTargets({ externalSystemRegistry, pipelineRegistry, tenantId, workspaceId } = {}) {
  const sheetIds = new Set()
  const objectIds = new Set()
  const tenant = nonEmptyString(tenantId)
  if (!tenant || !externalSystemRegistry || typeof externalSystemRegistry.listExternalSystems !== 'function'
    || !pipelineRegistry || typeof pipelineRegistry.listPipelines !== 'function') {
    return { complete: false, sheetIds, objectIds }
  }
  const workspace = nonEmptyString(workspaceId)
  const scopes = workspace ? [{ tenantId: tenant, workspaceId: workspace }, { tenantId: tenant }] : [{ tenantId: tenant }]
  try {
    for (const scope of scopes) {
      const systems = await externalSystemRegistry.listExternalSystems({ ...scope, kind: 'metasheet:multitable', limit: 10000 })
      for (const system of Array.isArray(systems) ? systems : []) {
        const objects = system && isPlainObject(system.config) && isPlainObject(system.config.objects) ? system.config.objects : {}
        for (const [objectId, objectEntry] of Object.entries(objects)) {
          if (nonEmptyString(objectId)) objectIds.add(objectId.trim())
          if (isPlainObject(objectEntry) && nonEmptyString(objectEntry.sheetId)) sheetIds.add(objectEntry.sheetId.trim())
        }
      }
      const pipelines = await pipelineRegistry.listPipelines({ ...scope, limit: 10000 })
      for (const pipeline of Array.isArray(pipelines) ? pipelines : []) {
        if (!isPlainObject(pipeline)) continue
        const feedback = isPlainObject(pipeline.options) && isPlainObject(pipeline.options.erpFeedback) ? pipeline.options.erpFeedback : {}
        for (const candidate of [pipeline.stagingObjectId, feedback.objectId, feedback.stagingObjectId, pipeline.targetObject]) {
          if (nonEmptyString(candidate)) objectIds.add(candidate.trim())
        }
        if (nonEmptyString(pipeline.stagingSheetId)) sheetIds.add(pipeline.stagingSheetId.trim())
      }
    }
  } catch (error) {
    return { complete: false, sheetIds, objectIds }
  }
  return { complete: true, sheetIds, objectIds }
}

/**
 * O-6: how many components the project holds on the sheet BOTH as an active root row and as an active nested
 * row. Rows are the project-scoped read's logical rows; a row without a non-blank string componentSourceId
 * cannot be grouped and is skipped. Values-free: one integer.
 */
function countTwoCopyComponents(rows) {
  const roots = new Set()
  const nested = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isActiveRow(row)) continue
    const component = row && typeof row.componentSourceId === 'string' && row.componentSourceId.trim() !== '' ? row.componentSourceId : null
    if (!component) continue
    if (isRootRow(row)) roots.add(component)
    else nested.add(component)
  }
  let count = 0
  for (const component of roots) if (nested.has(component)) count += 1
  return count
}

/**
 * O-8: the pack facts for ONE sheet, read STRICTLY — unlike loadPackInstalledFieldProperties, which degrades
 * every failure to "no pack" by design (the refresh falls back to legacy bands), a readiness probe must not
 * read a failure as an answer. Throws when the ledger or the host cannot answer.
 *   declared  the action's `extensionFieldIds` (null when the config value is not a list of strings)
 *   ledger    the ledger's live field ids and pack ids for (tenant, staging project, objectId)
 *   live      the subset of `declared` the host returns a field for on this sheet
 */
async function readPackColumnFacts({ action, packInstallStore, provisioning, tenantId, projectId, objectId } = {}) {
  const raw = isPlainObject(action) && action.extensionFieldIds !== undefined ? action.extensionFieldIds : []
  const declared = Array.isArray(raw) && raw.every((id) => nonEmptyString(id) !== null) ? raw.map((id) => id.trim()) : null
  if (!packInstallStore || typeof packInstallStore.listInstalledFieldIds !== 'function') throw new Error('pack install ledger unavailable')
  const ledger = await packInstallStore.listInstalledFieldIds({ tenantId, projectId, objectId })
  if (!isPlainObject(ledger) || !Array.isArray(ledger.fieldIds) || !Array.isArray(ledger.packIds)) throw new Error('pack install ledger answered no lists')
  const live = new Set()
  if (declared && declared.length > 0) {
    if (!provisioning || typeof provisioning.readObjectFieldsContent !== 'function') throw new Error('host field read unavailable')
    const content = await provisioning.readObjectFieldsContent({ projectId, objectId, fieldIds: [...declared] })
    if (!isPlainObject(content)) throw new Error('host field read answered no map')
    for (const fieldId of declared) if (isPlainObject(content[fieldId])) live.add(fieldId)
  }
  return { declared, ledgerFieldIds: new Set(ledger.fieldIds), ledgerPackCount: ledger.packIds.length, live }
}

/**
 * S6-5b (readiness v7): true only when the sheet-repair ledger's own reader positively answers that no repair run of
 * this sheet is open. Throws through on a store failure (the caller reads a throw as not ok). Shared by the readiness
 * check and the enable route's re-read under its lease.
 */
async function readNoOpenSheetRepairRun({ sheetRepairStore, tenantId, sheetId, projectNo } = {}) {
  if (!nonEmptyString(tenantId) || !nonEmptyString(sheetId) || !nonEmptyString(projectNo)) return false
  if (!sheetRepairStore || typeof sheetRepairStore.listRunsOf !== 'function') return false
  const runs = await sheetRepairStore.listRunsOf({ tenantId, sheetId, projectNo })
  return isPlainObject(runs) && runs.openRun === false
}

// Each check: (deps) => boolean | Promise<boolean>. A throw is `ok: false`.
const CHECKS = Object.freeze({
  registry_row_active(deps) {
    const row = deps.row
    return Boolean(row && row.status === 'active'
      && nonEmptyString(row.sheetId) && row.sheetId === deps.sheetId
      && nonEmptyString(row.objectId) && row.objectId === deps.objectId)
  },
  async sheet_present(deps) {
    const provisioning = deps.provisioning
    if (!provisioning || typeof provisioning.findObjectSheet !== 'function') return false
    const sheet = await provisioning.findObjectSheet({ projectId: deps.projectId, objectId: deps.objectId })
    return Boolean(sheet && nonEmptyString(sheet.id) && sheet.id === deps.sheetId)
  },
  async target_fields_present(deps) {
    const provisioning = deps.provisioning
    if (!provisioning || typeof provisioning.resolveExistingObjectFieldIds !== 'function') return false
    const fieldIds = templateFieldIds()
    const verdict = await resolveFieldExistence({ provisioning, projectId: deps.projectId, objectId: deps.objectId, fieldIds })
    if (!verdict || verdict.fieldExistenceMode !== 'db' || !isPlainObject(verdict.resolved)) return false
    return missingPullFields(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE, verdict.resolved).length === 0
  },
  async plm_column_lock(deps) {
    const lock = await readProjectSheetPlmSystemColumnLock({ provisioning: deps.provisioning, projectId: deps.projectId, objectId: deps.objectId })
    return Boolean(lock && lock.readBeforeWrite === true && lock.fieldCount > 0 && lock.marked === lock.fieldCount && lock.missing === 0)
  },
  async contract_option_sets(deps) {
    const provisioning = deps.provisioning
    if (!provisioning || typeof provisioning.getObjectField !== 'function') return false
    const template = normalizeStockPreparationTemplate(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
    const fields = templateContractOptionFields(template)
    if (fields.length === 0) return false
    for (const field of fields) {
      const current = await provisioning.getObjectField({ projectId: deps.projectId, objectId: deps.objectId, fieldId: field.id })
      const options = current && isPlainObject(current.property) ? current.property.options : null
      if (!Array.isArray(options) || options.length === 0) return false
    }
    return true
  },
  views_present(deps) {
    const handles = projectSheetViewHandles({ provisioning: deps.provisioning, projectId: deps.projectId, objectId: deps.objectId })
    return Boolean(handles && nonEmptyString(handles.viewId) && nonEmptyString(handles.todoViewId))
  },
  async single_project_on_sheet(deps) {
    if (typeof deps.assertTargetSheetHoldsNoForeignActiveRows !== 'function' || !deps.recordsApi || !deps.target) return false
    await deps.assertTargetSheetHoldsNoForeignActiveRows(deps.recordsApi, deps.target, deps.projectNo)
    return true
  },
  async no_two_copy_component(deps) {
    const rows = await deps.projectRowsOnce()
    if (!Array.isArray(rows)) return false
    return countTwoCopyComponents(rows) === 0
  },
  async write_lock_store_readable(deps) {
    if (!deps.lock || typeof deps.lock.readState !== 'function' || !nonEmptyString(deps.writeScope)) return false
    const state = await deps.lock.readState(deps.writeScope)
    return Boolean(state)
  },
  async write_lock_free(deps) {
    if (!deps.lock || typeof deps.lock.readState !== 'function' || !nonEmptyString(deps.writeScope)) return false
    const state = await deps.lock.readState(deps.writeScope)
    return Boolean(state) && state.leaseLive !== true
  },
  async no_open_large_job(deps) {
    // `countOpenLargeJobs` = the large-BOM job store's own scan for this sheet
    // (countOpenLargeBomCheckpointApplyJobsForSheet); an unreadable store throws ⇒ false.
    if (typeof deps.countOpenLargeJobs !== 'function') return false
    const scan = await deps.countOpenLargeJobs()
    return isPlainObject(scan) && scan.open === 0 && scan.unattributed === 0
  },
  async export_closure_port(deps) {
    const provisioning = deps.provisioning
    if (!provisioning || typeof provisioning.closeSheetGridExport !== 'function' || typeof provisioning.getSheetGridExportClosure !== 'function') return false
    const closure = await provisioning.getSheetGridExportClosure({ projectId: deps.projectId, sheetId: deps.sheetId, objectId: deps.objectId })
    return Boolean(closure && closure.present === true && closure.sheetId === deps.sheetId)
  },
  async continuation_store_readable(deps) {
    if (typeof deps.probeTableReadable !== 'function') return false
    const probe = await deps.probeTableReadable(STEP4_STORE_TABLES.continuation)
    return Boolean(probe && probe.readable === true)
  },
  async refresh_state_store_readable(deps) {
    if (typeof deps.probeTableReadable !== 'function') return false
    const probe = await deps.probeTableReadable(STEP4_STORE_TABLES.refreshState)
    return Boolean(probe && probe.readable === true)
  },
  spec_read_plan_slot(deps) {
    const readPlan = deps.action && isPlainObject(deps.action.source) ? deps.action.source.readPlan : null
    const declared = isPlainObject(readPlan) && isPlainObject(readPlan.part) && nonEmptyString(readPlan.part.specField) !== null
    if (declared) return true
    return deps.specReadPlanSlotDeclaration === SPEC_READ_PLAN_SLOT_NOT_APPLICABLE
  },
  async pack_columns_installed(deps) {
    const facts = await readPackColumnFacts({
      action: deps.action,
      packInstallStore: deps.packInstallStore,
      provisioning: deps.provisioning,
      tenantId: deps.tenantId,
      projectId: deps.projectId,
      objectId: deps.objectId,
    })
    if (!facts.declared) return false
    if (deps.customerPackDeclaration === CUSTOMER_PACK_NOT_APPLICABLE) {
      // Declared not applicable: only true while the facts agree — nothing declared, nothing installed.
      return facts.declared.length === 0 && facts.ledgerFieldIds.size === 0 && facts.ledgerPackCount === 0
    }
    if (facts.declared.length === 0) return false
    return facts.declared.every((fieldId) => facts.ledgerFieldIds.has(fieldId) && facts.live.has(fieldId))
  },
  async no_generic_writer_names_sheet(deps) {
    if (typeof deps.collectGenericWriterTargets !== 'function') return false
    const targets = await deps.collectGenericWriterTargets()
    if (!targets || targets.complete !== true) return false
    return !targets.sheetIds.has(deps.sheetId) && !targets.objectIds.has(deps.objectId)
  },
  ...Object.fromEntries(PULL_BATCH_READINESS_CHECK_IDS.map((id) => [id, async (deps) => {
    if (typeof deps.pullBatchStatusOnce !== 'function') return false
    return pullBatchReadinessChecks(await deps.pullBatchStatusOnce())[id] === true
  }])),
  async change_plan_store_readable(deps) {
    if (typeof deps.probeTableReadable !== 'function') return false
    const probe = await deps.probeTableReadable(STEP6_RECOVERY_TABLES.changePlan)
    return Boolean(probe && probe.readable === true)
  },
  async execution_recovery_ready(deps) {
    if (typeof deps.probeTableReadable !== 'function') return false
    const probe = await deps.probeTableReadable(STEP6_RECOVERY_TABLES.intent)
    if (!probe || probe.readable !== true) return false
    if (!PROJECT_WRITE_PURPOSES.includes('recovery_verify')) return false
    const store = deps.recoveryStore
    if (!store || !RECOVERY_STORE_METHODS.every((method) => typeof store[method] === 'function')) return false
    if (deps.pullBatchEnabled === true) {
      const ledger = deps.pullBatchStore
      if (!ledger || typeof ledger.readBatchLink !== 'function' || typeof ledger.batchWithin !== 'function') return false
    }
    return true
  },
  async no_unacknowledged_inactive_root_remnant(deps) {
    if (!nonEmptyString(deps.tenantId) || !nonEmptyString(deps.projectNo) || !nonEmptyString(deps.sheetId)) return false
    const rows = await deps.projectRowsOnce()
    if (!Array.isArray(rows)) return false
    const handles = censusOfRows(rows, { tenantId: deps.tenantId, projectNo: deps.projectNo }).private.inactiveRootRemnantComponentHandles
    if (!Array.isArray(handles)) return false
    // EVERY evaluation reads the ledger, remnants or not: positive evidence that migration 107 is there.
    const store = deps.componentRulingStore
    if (!store || typeof store.listActiveRulings !== 'function') return false
    const rulings = await store.listActiveRulings({ tenantId: deps.tenantId, sheetId: deps.sheetId, projectNo: deps.projectNo })
    if (!Array.isArray(rulings)) return false
    return unacknowledgedRemnantHandles(handles, rulings).length === 0
  },
  tenant_claim_required(deps) {
    // Positive evidence only: the route's own reader answered exactly true. Absent, a function, a string — all false.
    return deps.tenantClaimRequired === true
  },
  async no_open_sheet_repair_run(deps) {
    return (await readNoOpenSheetRepairRun(deps)) === true
  },
  continuation_support_version() {
    const version = continuationSupport.CONTINUATION_SUPPORT_VERSION
    return Number.isInteger(version) && version >= REQUIRED_CONTINUATION_SUPPORT_VERSION
  },
})

/**
 * Run every check; never throws. `deps` (all server-held, nothing from a request):
 *   row, sheetId, objectId, projectId, projectNo, tenantId, action, target, recordsApi, provisioning,
 *   assertTargetSheetHoldsNoForeignActiveRows, readExistingStockPreparationRows, lock, writeScope,
 *   countOpenLargeJobs, probeTableReadable, specReadPlanSlotDeclaration, packInstallStore,
 *   customerPackDeclaration, collectGenericWriterTargets, readPullBatchStatus, pullBatchBand,
 *   recoveryStore, pullBatchEnabled, pullBatchStore (step 6a-2), componentRulingStore (step 6d-1b),
 *   tenantClaimRequired (v6: the boolean answer of http-routes' stockPreparationTenantClaimRequired, read per request),
 *   sheetRepairStore (v7: the sheet-repair ledger, migration 108)
 */
async function evaluatePilotReadiness(deps = {}) {
  const checks = []
  // 批次标识 BI-1b: ONE pull-batch status per evaluation (memoized; a throw is `ok: false` for each of the six).
  let pullBatchStatus = null
  // Step 6d-1b: ONE project-scoped read per evaluation, shared by O-6 and the v5 remnant check (the planner's own read:
  // same page bounds, past them it throws ⇒ both false).
  let projectRows = null
  const evaluationDeps = {
    ...deps,
    projectRowsOnce: () => {
      if (!projectRows) {
        projectRows = Promise.resolve().then(() => {
          if (typeof deps.readExistingStockPreparationRows !== 'function' || !deps.recordsApi || !deps.target || !nonEmptyString(deps.projectNo)) {
            throw new Error('project rows read not wired')
          }
          // 批次标识 BI-1b (design §4.4): the server-held band, so a band-bearing sheet reads exactly like a band-less one.
          return deps.readExistingStockPreparationRows(deps.recordsApi, deps.target, deps.projectNo, ...(deps.pullBatchBand ? [{ pullBatchBand: deps.pullBatchBand }] : []))
        })
        // The shared promise is awaited inside each check's try; this keeps an early rejection from being unhandled.
        projectRows.catch(() => {})
      }
      return projectRows
    },
    pullBatchStatusOnce: () => {
      if (!pullBatchStatus) {
        pullBatchStatus = typeof deps.readPullBatchStatus === 'function'
          ? Promise.resolve().then(() => deps.readPullBatchStatus())
          : Promise.reject(new Error('pull-batch status not wired'))
      }
      return pullBatchStatus
    },
  }
  for (const id of PILOT_READINESS_CHECK_IDS) {
    let ok = false
    try {
      ok = (await CHECKS[id](evaluationDeps)) === true
    } catch (error) {
      ok = false
    }
    checks.push(Object.freeze({ id, ok }))
  }
  const failing = checks.filter((check) => !check.ok).map((check) => check.id)
  return Object.freeze({
    version: PILOT_READINESS_VERSION,
    ready: failing.length === 0,
    checks: Object.freeze(checks),
    failing: Object.freeze(failing),
  })
}

module.exports = {
  PILOT_READINESS_VERSION,
  PILOT_READINESS_CHECK_IDS,
  REQUIRED_CONTINUATION_SUPPORT_VERSION,
  SPEC_READ_PLAN_SLOT_NOT_APPLICABLE,
  CUSTOMER_PACK_NOT_APPLICABLE,
  STEP4_STORE_TABLES,
  STEP6_RECOVERY_TABLES,
  collectGenericWriterTargets,
  evaluatePilotReadiness,
  readNoOpenSheetRepairRun,
  __internals: {
    countTwoCopyComponents,
    readPackColumnFacts,
  },
}

'use strict'

// ---------------------------------------------------------------------------
// plugin-integration-core
//
// PLM/ERP integration pipeline — system plugin MVP.
//
// Registers the integration health route, REST control plane, and cross-plugin
// communication namespace so the rest of the plugin family can call into this
// one via `context.communication.call('integration-core', ...)`.
//
// Runtime path confirmed by spike: activated from
// packages/core-backend/src/index.ts:1087 (createPluginContext), discovered by
// PluginLoader scanning ./plugins (core/plugin-loader.ts:221).
// ---------------------------------------------------------------------------

const PLUGIN_ID = 'plugin-integration-core'
const COMMUNICATION_NAMESPACE = 'integration-core'
const { createCredentialStore } = require('./lib/credential-store.cjs')
const { createDb } = require('./lib/db.cjs')
const { createExternalSystemRegistry } = require('./lib/external-systems.cjs')
const { createConnectionResolver } = require('./lib/connection-resolver.cjs')
const { createConnectionShareStore } = require('./lib/connection-share-store.cjs')
const { createReadSourceConfigStore } = require('./lib/read-source-config-store.cjs')
const { createStockPreparationProjectDelete, isProjectDeleted, wasProjectDeletedSince } = require('./lib/stock-preparation-project-delete.cjs')
const { createStockPreparationAuditStore } = require('./lib/stock-preparation-audit-store.cjs')
const { createStockPreparationInventoryRefresh } = require('./lib/stock-preparation-inventory-refresh.cjs')
const { createStockPreparationSourceBindingStore } = require('./lib/stock-preparation-source-binding-store.cjs')
const { createStockPreparationHandoffStore } = require('./lib/stock-preparation-handoff-store.cjs')
const { createStockPreparationProjectTargetStore } = require('./lib/stock-preparation-project-target-store.cjs')
const { createStockPreparationMaterialRulePlanStore } = require('./lib/stock-preparation-material-rule-plan-store.cjs')
const { createConfirmationDecisionReconcileLease } = require('./lib/stock-preparation-confirmation-decisions.cjs')
const { createStockPreparationProjectWriteLock } = require('./lib/stock-preparation-project-write-lock.cjs')
const { createStockPreparationContinuationStore } = require('./lib/stock-preparation-continuation-store.cjs')
const { createStockPreparationRefreshGovernance } = require('./lib/stock-preparation-refresh-governance.cjs')
const { createStockPreparationGovernedSheetProbe } = require('./lib/stock-preparation-governed-sheet-probe.cjs')
const { createStockPreparationPullBatchStore } = require('./lib/stock-preparation-pull-batch-store.cjs')
const { createStockPreparationDefaultWarehouseStore } = require('./lib/stock-preparation-default-warehouse.cjs')
const { createStockPreparationComponentRulingStore } = require('./lib/stock-preparation-component-ruling-store.cjs')
const { createStockPreparationSheetRepairStore } = require('./lib/stock-preparation-sheet-repair-store.cjs')
const { createB2aOperationClaim } = require('./lib/b2a-trial-registry.cjs')
const {
  createStockPreparationPackInstallStore,
} = require('./lib/stock-preparation-pack-install-store.cjs')
const { createReadSourceCompositionConfigStore } = require('./lib/read-source-composition-config-store.cjs')
// BA-APPLY-2a (design-lock docs/development/bridge-agent-controlled-apply-design-lock-20260708.md §2
// 形态 B backend channel): approval gate + values-free checklist staging ONLY — this store never
// contacts the Bridge Agent.
const { createBridgeAgentChecklistStore } = require('./lib/bridge-agent-change-checklist-store.cjs')
const { createAdapterRegistry } = require('./lib/contracts.cjs')
const { createHttpAdapterFactory, HTTP_ADAPTER_METADATA } = require('./lib/adapters/http-adapter.cjs')
const { createYuantusPlmWrapperAdapterFactory, YUANTUS_PLM_ADAPTER_METADATA } = require('./lib/adapters/plm-yuantus-wrapper.cjs')
const { createK3WiseWebApiAdapterFactory, K3_WISE_WEBAPI_ADAPTER_METADATA } = require('./lib/adapters/k3-wise-webapi-adapter.cjs')
const { createK3WiseSqlServerChannelFactory, K3_WISE_SQLSERVER_ADAPTER_METADATA } = require('./lib/adapters/k3-wise-sqlserver-channel.cjs')
const { createK3WiseSqlServerReadOnlyExecutor } = require('./lib/adapters/k3-wise-sqlserver-executor.cjs')
const { createBridgeAgentReadonlyAdapterFactory, BRIDGE_READONLY_ADAPTER_METADATA } = require('./lib/adapters/bridge-agent-readonly-adapter.cjs')
const { createMetaSheetStagingSourceAdapterFactory, METASHEET_STAGING_ADAPTER_METADATA } = require('./lib/adapters/metasheet-staging-source-adapter.cjs')
const { createMetaSheetMultitableTargetAdapterFactory, METASHEET_MULTITABLE_ADAPTER_METADATA } = require('./lib/adapters/metasheet-multitable-target-adapter.cjs')
const { createDataSourceSqlReadonlySourceAdapterFactory, DATA_SOURCE_SQL_READONLY_ADAPTER_METADATA } = require('./lib/adapters/data-source-sql-readonly-source-adapter.cjs')
const { createDataSourceSqlWriteGatedTargetAdapterFactory, DATA_SOURCE_SQL_WRITE_GATED_ADAPTER_METADATA } = require('./lib/adapters/data-source-sql-write-gated-target-adapter.cjs')
const { createPipelineRegistry } = require('./lib/pipelines.cjs')
const { createIntegrationTemplateRegistry } = require('./lib/integration-templates.cjs')
const { createDeadLetterStore } = require('./lib/dead-letter.cjs')
const { createWatermarkStore } = require('./lib/watermark.cjs')
const { createRunLogger } = require('./lib/run-log.cjs')
const { createErpFeedbackWriter } = require('./lib/erp-feedback.cjs')
const { createPipelineRunner } = require('./lib/pipeline-runner.cjs')
// W-2: the B2a read-authorization registry, built HERE as well as in http-routes so the pipeline
// runner carries the fence too. The cross-plugin communication API below enters the runner directly
// — no route, no `requireAccess` — so a fence that lived only in the HTTP layer left that door open.
const {
  createB2aRegistry,
  B2A_AUTHORIZED_RUN_ID,
  C6_WRITE_LIFECYCLE_CONTEXT,
} = require('./lib/b2a-trial-registry.cjs')
const { installStaging, listStagingDescriptors } = require('./lib/staging-installer.cjs')
const { assertSheetsOfTenant } = require('./lib/multitable-sheet-org.cjs')
const { registerIntegrationRoutes } = require('./lib/http-routes.cjs')
const {
  loadStockPreparationRuntimeConfig,
} = require('./lib/sealed-export/stock-preparation-runtime-config.cjs')
const {
  createStockPreparationRuntimeDatabase,
} = require('./lib/sealed-export/stock-preparation-runtime-database.cjs')
const {
  createStockPreparationRuntimePersist,
} = require('./lib/sealed-export/stock-preparation-runtime-persist.cjs')
const {
  createStockPreparationSqlServerRuntime,
} = require('./lib/sealed-export/stock-preparation-sqlserver-runtime.cjs')
const manifest = require('./plugin.json')

const registeredRoutes = []
const PLUGIN_VERSION = manifest.version || '0.1.0'
const PLUGIN_PHASE = 'integration-core-mvp'
let activeContext = null
let credentialStore = null
let externalSystemRegistry = null
let readSourceConfigStore = null
let stockPreparationAuditStore = null
let stockPreparationSourceBindingStore = null
let stockPreparationHandoffStore = null
let stockPreparationProjectTargetStore = null
let stockPreparationMaterialRulePlanStore = null
let stockPreparationPackInstallStore = null
let stockPreparationConfirmationDecisionLease = null
let stockPreparationProjectWriteLock = null
let stockPreparationContinuationStore = null
let stockPreparationRefreshGovernance = null
let stockPreparationGovernedSheetProbe = null
let stockPreparationPullBatchStore = null
let stockPreparationDefaultWarehouseStore = null
let stockPreparationComponentRulingStore = null
let stockPreparationSheetRepairStore = null
let b2aOperationClaim = null
let readSourceCompositionConfigStore = null
let bridgeAgentChecklistStore = null
let adapterRegistry = null
let pipelineRegistry = null
let templateRegistry = null
let deadLetterStore = null
let watermarkStore = null
let runLogger = null
let erpFeedbackWriter = null
let pipelineRunner = null
let stagingInstaller = null
let stockPreparationSqlServerRuntime = null
let stockPreparationRuntimeDatabase = null
let stopYidaOwnerRuntime = null
let stopYidaInitializationRuntime = null
let stopYidaConnectionTestRuntime = null
let stopYidaReconciliationRuntime = null
// R-69 1b-ii: the unbind of the IntegrationRunPort registered with the host (null when the host did not offer
// the capability — only plugin-integration-core receives it — or before activate).
let unbindIntegrationRunPort = null
let unbindConnectionCallPort = null

function buildCapabilityStatus() {
  return {
    externalSystems: Boolean(externalSystemRegistry),
    adapters: adapterRegistry ? adapterRegistry.listAdapterKinds() : [],
    pipelines: Boolean(pipelineRegistry),
    runner: Boolean(pipelineRunner),
    erpFeedback: Boolean(erpFeedbackWriter),
    deadLetters: Boolean(deadLetterStore),
    deadLetterReplay: Boolean(pipelineRunner && typeof pipelineRunner.replayDeadLetter === 'function'),
    staging: Boolean(stagingInstaller),
    governedSheetProbe: Boolean(stockPreparationGovernedSheetProbe),
    stockPreparationSqlServerSealedSnapshot:
      Boolean(stockPreparationSqlServerRuntime),
  }
}

function buildHealthPayload() {
  return {
    ok: true,
    plugin: PLUGIN_ID,
    version: PLUGIN_VERSION,
    phase: PLUGIN_PHASE,
    ts: Date.now(),
    milestone: PLUGIN_PHASE,
    capabilities: buildCapabilityStatus(),
  }
}

function requireInitialized(service, message) {
  if (!service) throw new Error(message)
  return service
}

function redactDeadLetterForCommunication(deadLetter) {
  if (!deadLetter || typeof deadLetter !== 'object') return deadLetter
  const { sourcePayload: _sourcePayload, transformedPayload: _transformedPayload, ...safe } = deadLetter
  return {
    ...safe,
    payloadRedacted: true,
  }
}

/**
 * W-2 + R-wave. Strip BOTH server-only markers off cross-plugin input.
 *
 *   `B2A_AUTHORIZED_RUN_ID`        — decides whether the runner CONTINUES an existing operation
 *                                    claim or takes its own. A caller able to set it could ride an
 *                                    authorization somebody else was granted.
 *   `C6_WRITE_LIFECYCLE_CONTEXT`   — asserts that a live write already passed the governed C6 write
 *                                    lifecycle at an HTTP route. A caller able to set it would be
 *                                    asserting that about itself, which is the whole bypass.
 *
 * Both are SYMBOLS, so neither can be expressed in JSON and neither can arrive over a cross-plugin
 * call as things stand. Stripping them anyway costs two `hasOwnProperty` calls and removes the
 * assumption: "not expressible in JSON" is a property of today's transport, not a fence.
 *
 * Returns the input UNCHANGED — same object, not a copy — when neither marker is present, which is
 * every real call. The dormant path therefore hands the runner exactly what it handed it before.
 */
function withoutServerOnlyRunMarkers(input) {
  if (!input || typeof input !== 'object') return input
  const hasRunId = Object.prototype.hasOwnProperty.call(input, B2A_AUTHORIZED_RUN_ID)
  const hasWriteContext = Object.prototype.hasOwnProperty.call(input, C6_WRITE_LIFECYCLE_CONTEXT)
  if (!hasRunId && !hasWriteContext) return input
  const sanitized = { ...input }
  delete sanitized[B2A_AUTHORIZED_RUN_ID]
  delete sanitized[C6_WRITE_LIFECYCLE_CONTEXT]
  return sanitized
}

function redactReplayResultForCommunication(result) {
  if (!result || typeof result !== 'object') return result
  return {
    ...result,
    deadLetter: redactDeadLetterForCommunication(result.deadLetter),
  }
}

function buildCommunicationApi() {
  return {
    // Cross-plugin control seam for the integration plugin family.
    async ping() {
      return {
        ok: true,
        plugin: PLUGIN_ID,
        version: PLUGIN_VERSION,
        phase: PLUGIN_PHASE,
        ts: Date.now(),
      }
    },
    async getStatus() {
      const capabilities = buildCapabilityStatus()
      return {
        plugin: PLUGIN_ID,
        version: PLUGIN_VERSION,
        phase: PLUGIN_PHASE,
        milestone: PLUGIN_PHASE,
        routesRegistered: registeredRoutes.length,
        credentialStore: credentialStore
          ? { source: credentialStore.source, format: credentialStore.format }
          : null,
        ...capabilities,
        capabilities,
      }
    },
    async upsertExternalSystem(input) {
      return requireInitialized(externalSystemRegistry, 'external system registry is not initialized')
        // Cross-plugin calls carry no host-authenticated user context. Do not
        // let a self-reported principal authorize a canonical Connection bind.
        .upsertExternalSystem({ ...input, principal: undefined, runAs: 'service' })
    },
    async getExternalSystem(input) {
      return requireInitialized(externalSystemRegistry, 'external system registry is not initialized')
        .getExternalSystem(input)
    },
    async listExternalSystems(input) {
      return requireInitialized(externalSystemRegistry, 'external system registry is not initialized')
        .listExternalSystems(input)
    },
    async listAdapterKinds() {
      return requireInitialized(adapterRegistry, 'adapter registry is not initialized').listAdapterKinds()
    },
    async upsertPipeline(input) {
      return requireInitialized(pipelineRegistry, 'pipeline registry is not initialized').upsertPipeline(input)
    },
    async getPipeline(input) {
      return requireInitialized(pipelineRegistry, 'pipeline registry is not initialized').getPipeline(input)
    },
    async listPipelines(input) {
      return requireInitialized(pipelineRegistry, 'pipeline registry is not initialized').listPipelines(input)
    },
    async createPipelineRun(input) {
      return requireInitialized(pipelineRegistry, 'pipeline registry is not initialized').createPipelineRun(input)
    },
    async updatePipelineRun(input) {
      return requireInitialized(pipelineRegistry, 'pipeline registry is not initialized').updatePipelineRun(input)
    },
    async listPipelineRuns(input) {
      return requireInitialized(pipelineRegistry, 'pipeline registry is not initialized').listPipelineRuns(input)
    },
    async runPipeline(input) {
      // W-2: this is an IN-PROCESS source read. It reaches the runner without passing a route, so the
      // B2a fence it meets is the runner's own — see `assertB2aPipelineSourceReadAuthorized`. On an
      // armed deployment an unregistered caller is refused here before any credential reload.
      //
      // R-wave (finding 4): it is also an in-process WRITE whenever `dryRun` is not set, and it runs
      // none of the C6 write lifecycle the HTTP routes run. With the marker stripped below, the
      // runner's own `assertC6WriteLifecycleContext` refuses such a call on an armed deployment. The
      // intended posture, stated plainly: cross-plugin DRY RUNS work; cross-plugin WRITES do not —
      // a plugin that needs to write drives the governed HTTP surface, which owns the lifecycle.
      return requireInitialized(pipelineRunner, 'pipeline runner is not initialized')
        .runPipeline({ ...withoutServerOnlyRunMarkers(input), runAs: 'service' })
    },
    async listDeadLetters(input) {
      const rows = await requireInitialized(deadLetterStore, 'dead-letter store is not initialized')
        .listDeadLetters(input)
      return rows.map(redactDeadLetterForCommunication)
    },
    async getDeadLetter(input) {
      const deadLetter = await requireInitialized(deadLetterStore, 'dead-letter store is not initialized')
        .getDeadLetter(input)
      return redactDeadLetterForCommunication(deadLetter)
    },
    async replayDeadLetter(input) {
      const runner = requireInitialized(pipelineRunner, 'pipeline runner is not initialized')
      if (typeof runner.replayDeadLetter !== 'function') {
        throw new Error('dead-letter replay is not implemented')
      }
      // W-2: replay's source-read leg is `runPipeline`, which carries the runner's B2a fence, so this
      // in-process door is gated on the same footing as the route.
      //
      // R-wave (finding 4): a replay is ALWAYS a live write — it re-enters `runPipeline` with no
      // `dryRun` — so on an armed deployment this door is refused outright without the governed
      // route's write-lifecycle context, which the stripper below guarantees it cannot forge.
      return redactReplayResultForCommunication(
        await runner.replayDeadLetter({ ...withoutServerOnlyRunMarkers(input), runAs: 'service', operatorId: undefined }),
      )
    },
    async listStagingDescriptors() {
      return requireInitialized(stagingInstaller, 'staging installer is not initialized').listStagingDescriptors()
    },
    async installStaging(input) {
      return requireInitialized(stagingInstaller, 'staging installer is not initialized').installStaging(input)
    },
  }
}

// These answer the same for every tenant.
const TENANT_FREE_METHODS = new Set(['ping', 'getStatus', 'listAdapterKinds', 'listStagingDescriptors'])

/**
 * A call from another plugin carries no session. Where the host requires an organization it works for the tenant of the
 * host's context only: there has to be one, it has to be active, and the tenant the call names has to be that one.
 */
function forHostTenant(context, sheetAuthority, api) {
  return Object.fromEntries(Object.entries(api).map(([name, method]) => [name, async (input) => {
    if (sheetAuthority && sheetAuthority.requiresOrganization && !TENANT_FREE_METHODS.has(name)) {
      const { tenantId, projectId } = input || {}
      // A staging project names its tenant before the last colon.
      const named = name === 'installStaging' ? String(projectId || '').replace(/:[^:]*$/, '') : tenantId
      const hostTenantId = context.api.tenant.getTenantId()
      await assertSheetsOfTenant(sheetAuthority, named === hostTenantId ? hostTenantId : '', [])
    }
    return method(input)
  }]))
}

module.exports = {
  async activate(context) {
    activeContext = context
    const logger = context.logger || console
    credentialStore = createCredentialStore({
      logger,
      security: context.services && context.services.security,
    })
    const structuredDb = createDb({
      database: context.api && context.api.database,
      logger,
    })
    const selectedDispatchHost = context.services?.stockPreparationSelectedDispatchHost
    const db = typeof selectedDispatchHost?.bindStructuredDatabase === 'function'
      ? selectedDispatchHost.bindStructuredDatabase(structuredDb)
      : structuredDb
    const { records, provisioning } = context.api?.multitable ?? {}
    // Whether the sheets of a system, a pipeline or a registered project belong to its tenant.
    const sheetAuthority = context.services?.multitableSheetOrgAuthority
    const selectedSource = context.config?.stockPrepApplySandbox?.captureSelectedDispatchPreviews === true
      && process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED === 'true'
      && typeof selectedDispatchHost?.runArchiveWithin === 'function' && records && provisioning
      ? require('./lib/stock-preparation-selected-runtime-source.cjs').createSelectedRuntimeSource({
          db, recordsApi: records, provisioning, permission: 'admin',
          runArchiveWithin: selectedDispatchHost.runArchiveWithin,
          readScopes: selectedDispatchHost.readScopes,
        })
      : null
    const originalArchive = selectedSource
      ? require('./lib/stock-preparation-selected-original-archive.cjs').createSelectedOriginalArchive({
          recordsApi: records, provisioning, permission: 'admin',
        })
      : null
    const selectedRuntime = selectedSource
      ? require('./lib/stock-preparation-selected-runtime-dispatch.cjs').createSelectedRuntimeDispatch({
          db, host: selectedDispatchHost, currentArchive: selectedSource, originalArchive, provisioning,
        })
      : null
    const sqlServerQueryExecutor = createK3WiseSqlServerReadOnlyExecutor({ logger })
    const dataSourceFacade = (context.api && context.api.dataSources) || undefined
    const sealedSnapshotFacade = context.services
      && context.services.dataSourceSealedSnapshotConnections
    const connectionResolver = createConnectionResolver({
      facade: dataSourceFacade,
      // Secret-bearing and deliberately separate from context.api.dataSources.
      // The host injects it only for this plugin; ordinary Connection resolution
      // remains values-free and never receives this capability's projection.
      sealedSnapshotFacade,
      // Where the resolver writes WHY a connection was refused: one values-free line per refusal
      // (phase, connection error code, closed-list reason). The response does not change.
      logger,
    })
    externalSystemRegistry = createExternalSystemRegistry({
      db,
      credentialStore,
      // P2-A: bind-time validation of config.dataSourceId — the host read-only facade's
      // assertReferenceable proves the authenticated principal OWNS the referenced core data
      // source before the binding persists (and the registry stamps the owner server-side for
      // the core delete guard's attributed count). Absent facade → dataSourceId binds fail closed.
      dataSourceBinder: dataSourceFacade,
      connectionResolver,
      sheetAuthority,
    })
    // S2-c (#1709): content-keyed read-source config versions + values-free audit.
    readSourceConfigStore = createReadSourceConfigStore({ db, sheetAuthority })
    // W5b (#3751/#3890): values-free audit trail for the stock-preparation write surface.
    stockPreparationAuditStore = createStockPreparationAuditStore({ db })
    // 工作台里选源 (migration 079): the persisted per-(tenant,workspace,action) source pointer that
    // overrides the deploy-time INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON default. Built
    // here so the route layer can hand the table-action registry a per-REQUEST resolver — which is
    // the whole mechanism by which changing the source stops needing a backend restart. Absent (no
    // SQL db) → no resolver is wired → the action resolves the env default exactly as before.
    stockPreparationSourceBindingStore = createStockPreparationSourceBindingStore({ db })
    // 通知下一步 (migration 084): the per-(tenant,projectNo) cursor saying whose turn it is
    // on a 备料 project. Built here so both handoff routes can compare-and-set it in one transaction —
    // which is what makes a double click a detectable replay instead of a second advance. Absent (no
    // SQL db) → the routes fail closed with a named 501, never with a plausible-but-volatile turn.
    stockPreparationHandoffStore = createStockPreparationHandoffStore({ db })
    // 一个项目一张备料表 (migration 087): the project-sheet REGISTRY — which managed sheet is each
    // business project's 备料表. Built here so the route layer can hand the table-action registry a
    // per-REQUEST overlay resolver (the switch is read per call, so flipping it needs no restart) and
    // so the three S1 routes can read / register rows. Absent (no SQL db) → no overlay is wired → the
    // action resolves the env target exactly as before S1, and the S1 routes fail closed (501).
    stockPreparationProjectTargetStore = createStockPreparationProjectTargetStore({ db, sheetAuthority })
    // The tenant's library of shared material rule plans. Copying one into a sheet stays with the registry store above.
    stockPreparationMaterialRulePlanStore = createStockPreparationMaterialRulePlanStore({ db })
    // Customer-pack install LEDGER (migration 076). Terminal-state rows only; it is what makes a
    // pack's `ext_` columns enumerable, which is what lets a PLM refresh honour their ownership
    // bands instead of falling back to the frozen-template ones.
    stockPreparationPackInstallStore = createStockPreparationPackInstallStore({ db })
    // HG v1.2 PR-A: DB-backed single-active-reconciler lease (migration 077) for the
    // confirmation-decision ledger. The reconcile route fails closed without it.
    stockPreparationConfirmationDecisionLease = createConfirmationDecisionReconcileLease({ db })
    // Batch-refresh phase 0 step 1 (migration 100): the cross-process project write lease + plan
    // generation, one row per target sheet (R-52). Every small apply and large chunk takes it and
    // fails closed (501) without it; a lock table that cannot be read or written refuses 503.
    stockPreparationProjectWriteLock = createStockPreparationProjectWriteLock({ db, logger })
    // Batch-refresh step 4 PR-2 (migrations 102 / 103): the persisted 沿用关系 (continuations + members), the
    // per-project refresh state, the hold ledger and the execution ledger, and the ONE governance consult every
    // lane will make (PR-3 wires it; nothing consults it yet). Both fail closed: a read that fails is 503, never
    // "no continuation"; a reader whose registry lacks PR B's pilot reads answers 501 by name at consult time.
    stockPreparationContinuationStore = createStockPreparationContinuationStore({ db })
    stockPreparationRefreshGovernance = createStockPreparationRefreshGovernance({
      continuationStore: stockPreparationContinuationStore,
      projectTargetStore: stockPreparationProjectTargetStore,
      projectWriteLock: stockPreparationProjectWriteLock,
    })
    // Batch-refresh step 4 PR-6 (design §7.1 rows 17-18, D-21): the GOVERNED-SHEET PROBE for the generic configured
    // writers — the pipelines target adapter and the ERP feedback writer below, and the C6 write-source the routes
    // build (services). Built from the SAME continuation store and registry store the governance reads, so
    // "governed" means one thing in the codebase; it answers by SHEET (a generic writer holds nothing else). A read
    // that fails refuses the write (503), never "not governed".
    stockPreparationGovernedSheetProbe = createStockPreparationGovernedSheetProbe({
      continuationStore: stockPreparationContinuationStore,
      projectTargetStore: stockPreparationProjectTargetStore,
    })
    // 批次标识 BI-1b (migration 105; register R-65): the pull-batch ledger (首次批次 / 本次拉取). The routes hand it to a
    // lane only while the pull-batch switch is exactly 'true' (read per request); off, nothing ever touches it.
    stockPreparationPullBatchStore = createStockPreparationPullBatchStore({ db })
    stockPreparationDefaultWarehouseStore = createStockPreparationDefaultWarehouseStore({ db })
    // Batch-refresh step 6d-1b (migration 107; register R-91): the component ruling ledger — the admin's recorded
    // acknowledgement that a doubled-sheet remnant is no longer separately ordered. The census / acknowledgement routes
    // and readiness v5's remnant check read it; absent (no SQL db) the acknowledgement routes answer 501 by name.
    stockPreparationComponentRulingStore = createStockPreparationComponentRulingStore({ db })
    // Batch-refresh step 6d-2a (migration 108; register R-91): the doubled-sheet repair ledger — run rows with their
    // backup and the one-shot claims. The repair routes reach it only while the repair switch is exactly 'true' (read per
    // request); pilot readiness v7 (S6-5b, no_open_sheet_repair_run) READS its open runs whatever the switch says.
    stockPreparationSheetRepairStore = createStockPreparationSheetRepairStore({ db })
    // HG v1.2 PR-C: DB-enforced one-shot source-read operation claim (migration 078). Built here so
    // the B2a guard's `sourceReadOperationLimit: 1` is a PRIMARY KEY, not a read-then-write over the
    // plugin kv store — whose `set` is an unconditional upsert and cannot decide a race between two
    // processes. An ARMED deployment that cannot reach it refuses; a DORMANT one never calls it.
    b2aOperationClaim = createB2aOperationClaim({ db })
    // C-R4-1 (#1709): the composition config store validates each step's read config is approved at
    // save time via readSourceConfigStore.getForRuntime, and the run route re-loads them at runtime.
    readSourceCompositionConfigStore = createReadSourceCompositionConfigStore({ db, readSourceConfigStore, sheetAuthority })
    // BA-APPLY-2a: content-keyed checklist versions + values-free audit + approval gate. Persists
    // ONLY — no credential/system dependency, and NOTHING here ever contacts the Bridge Agent.
    bridgeAgentChecklistStore = createBridgeAgentChecklistStore({ db })
    adapterRegistry = createAdapterRegistry({ logger })
      .registerAdapter('http', createHttpAdapterFactory(), { metadata: HTTP_ADAPTER_METADATA })
      .registerAdapter('plm:yuantus-wrapper', createYuantusPlmWrapperAdapterFactory(), { metadata: YUANTUS_PLM_ADAPTER_METADATA })
      .registerAdapter('erp:k3-wise-webapi', createK3WiseWebApiAdapterFactory(), { metadata: K3_WISE_WEBAPI_ADAPTER_METADATA })
      .registerAdapter('erp:k3-wise-sqlserver', createK3WiseSqlServerChannelFactory({ queryExecutor: sqlServerQueryExecutor }), { metadata: K3_WISE_SQLSERVER_ADAPTER_METADATA })
      .registerAdapter('bridge:legacy-sql-readonly', createBridgeAgentReadonlyAdapterFactory(), { metadata: BRIDGE_READONLY_ADAPTER_METADATA })
      .registerAdapter('metasheet:staging', createMetaSheetStagingSourceAdapterFactory({ context }), { metadata: METASHEET_STAGING_ADAPTER_METADATA })
      .registerAdapter('metasheet:multitable', createMetaSheetMultitableTargetAdapterFactory({ context, governedSheetProbe: stockPreparationGovernedSheetProbe }), { metadata: METASHEET_MULTITABLE_ADAPTER_METADATA })
      .registerAdapter('data-source:sql-readonly', createDataSourceSqlReadonlySourceAdapterFactory({ context }), { metadata: DATA_SOURCE_SQL_READONLY_ADAPTER_METADATA })
      .registerAdapter('data-source:sql-write-gated', createDataSourceSqlWriteGatedTargetAdapterFactory({ context }), { metadata: DATA_SOURCE_SQL_WRITE_GATED_ADAPTER_METADATA })
    pipelineRegistry = createPipelineRegistry({ db, sheetAuthority })
    // S3-2: the template registry needs externalSystemRegistry to bind + kind-validate the
    // caller-supplied source/target systems at instantiation (created above on line ~209).
    templateRegistry = createIntegrationTemplateRegistry({ db, externalSystemRegistry, sheetAuthority })
    deadLetterStore = createDeadLetterStore({ db })
    watermarkStore = createWatermarkStore({ db })
    runLogger = createRunLogger({ pipelineRegistry })
    erpFeedbackWriter = createErpFeedbackWriter({
      context,
      logger,
      // PR-6: a governed stock-prep sheet is refused before any feedback write.
      governedSheetProbe: stockPreparationGovernedSheetProbe,
    })
    stagingInstaller = {
      listStagingDescriptors,
      installStaging(input = {}) {
        return installStaging({
          context,
          projectId: input.projectId,
          baseId: input.baseId || null,
          logger,
        })
      },
    }
    // W-2: the B2a registry, built ONCE here at activation from server config, exactly as
    // http-routes builds its own copy — `createB2aRegistry` is pure in its config, so the two cannot
    // disagree, and a malformed registry now fails activation at this line instead of a few lines
    // later at route registration (still activation, still loudly, still before any request).
    // Unset env -> the host omits the key -> `null` -> the runner's fence is DORMANT and costs
    // nothing.
    const b2aTrialRegistry = createB2aRegistry({ config: context.config })
    pipelineRunner = createPipelineRunner({
      context,
      pipelineRegistry,
      externalSystemRegistry,
      adapterRegistry,
      deadLetterStore,
      watermarkStore,
      runLogger,
      erpFeedbackWriter,
      sheetAuthority,
      b2aTrialRegistry,
      // The SAME durable store the routes hand the guard. The one-time operation claim is a record
      // in it, so route and runner must look at one store or "one operation" would mean two.
      b2aClaimStore: context.storage,
      // MERGE-TRAIN (W-3 x W-2). The SAME DB-enforced one-shot claim the routes are handed above.
      // Migration 078 made it mandatory for every ARMED read, and the runner's fence (W-2) landed on
      // a branch that predated it — so without this line an armed HTTP-initiated run would be
      // authorized by the route and then refused by the runner with `operation_claim_unavailable`.
      // Assigned earlier in this same activation, before this call. Null on a DORMANT deployment,
      // where the runner's fence returns before it is ever read.
      b2aOperationClaim,
      // R-69 1c: one integration.run_finished summary per api / manual / replay run, after finishRun, through the
      // host's publish port (offered to this plugin only; absent on an older host ⇒ nothing is published).
      // INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED (exact 'true') is read before anything is built. R-69 is OPEN.
      notifyRunFinished: require('./lib/integration-run-events.cjs').createRunFinishedNotifier({
        publish: context.services && context.services.integrationRunEvents
          && typeof context.services.integrationRunEvents.publish === 'function'
          ? (summary, route) => context.services.integrationRunEvents.publish(summary, route)
          : null,
        logger,
      }),
    })

    try {
      const stockPreparationRuntimeConfig =
        loadStockPreparationRuntimeConfig()
      if (stockPreparationRuntimeConfig.enabled) {
        stockPreparationRuntimeDatabase =
          createStockPreparationRuntimeDatabase({
            connectionString:
              stockPreparationRuntimeConfig.runtimeDatabaseUrl,
            expectedRole:
              stockPreparationRuntimeConfig.runtimeDatabaseRole,
          })
        await stockPreparationRuntimeDatabase.assertReady()
        stockPreparationSqlServerRuntime =
          createStockPreparationSqlServerRuntime({
            artifactRoot: stockPreparationRuntimeConfig.artifactRoot,
            evidenceKey: stockPreparationRuntimeConfig.evidenceKey,
            externalSystemRegistry,
            identityKey: stockPreparationRuntimeConfig.identityKey,
            persistStockPreparation:
              createStockPreparationRuntimePersist({
                context,
                projectDeletedSince: context.api.database?.transaction
                  ? scope => wasProjectDeletedSince(context.api.database, scope) : null,
              }),
            privateSignerMaterials:
              stockPreparationRuntimeConfig.privateSignerMaterials,
            qualificationKeyring:
              stockPreparationRuntimeConfig.qualificationKeyring,
            runtimeDatabase: stockPreparationRuntimeDatabase,
          })
      }
    } catch {
      if (stockPreparationRuntimeDatabase) {
        try {
          await stockPreparationRuntimeDatabase.close()
        } catch {
          // S6 remains unavailable; close is best effort here.
        }
      }
      stockPreparationSqlServerRuntime = null
      stockPreparationRuntimeDatabase = null
      if (typeof logger.warn === 'function') {
        logger.warn(
          `[${PLUGIN_ID}] sealed-snapshot runtime initialization refused; capability disabled`,
        )
      }
    }

    // --- HTTP routes ------------------------------------------------------
    context.api.http.addRoute('GET', '/api/integration/health', async (_req, res) => {
      res.json(buildHealthPayload())
    })
    registeredRoutes.push('GET /api/integration/health')
    const integrationRoutes = registerIntegrationRoutes({
      context,
      logger,
      services: {
        // 列映射副驾: the governed AI boundary (packages/core-backend GovernedAiService), injected by
        // the host for this plugin only. OPTIONAL — absent → the copilot fail-opens to manual mapping.
        // Duck-typed to { suggest(request, env?) }; the plugin never reaches a provider any other way.
        governedAi: (context.services && context.services.governedAi) || null,
        // 按项目导出物料 Excel: the xlsx buffer builder (packages/core-backend xlsx-service.ts
        // buildXlsxBuffer), injected by the host for this plugin only — same INJECTED-per-plugin shape
        // as governedAi above, and for the same reason: the plugin has no `xlsx` dependency of its own
        // and must not add one. OPTIONAL — absent → the export route 501s instead of a 500 crash.
        // Duck-typed to { buildWorkbookBuffer({ sheetName, headers, rows }) => Promise<Buffer> }.
        stockPreparationXlsxExport: (context.services && context.services.stockPreparationXlsxExport) || null,
    // 一线看得见自己工厂的项目: the tenant PRINCIPAL DIRECTORY (packages/core-backend
    // tenant-principal-directory-boundary.ts), injected by the host for this plugin only — same
    // INJECTED-per-plugin shape as the two above. Unlike them it is NOT fail-open: the operator
    // project directory is the plugin's first tenant-scoped VALUE-BEARING read, and absent this port
    // it 501s rather than deciding tenancy from `req.user.tenantId` (which the auth middleware may
    // have filled from the `x-tenant-id` header). Duck-typed to
    // { verifyTenantMembership({ userId, tenantId }) => Promise<{ member }> }.
    tenantPrincipalDirectory: (context.services && context.services.tenantPrincipalDirectory) || null,
        // 列级写权限: the narrow port that writes the PLATFORM's own `field_permissions` rows
        // (packages/core-backend StockPreparationFieldPermissionsService), injected by the host for
        // this plugin only — same INJECTED-per-plugin shape as the two above. It scopes WRITE ONLY:
        // it takes no visibility argument, so it cannot hide a column from a department that needs to
        // read it. OPTIONAL — absent → a pack with no fieldWritePolicies installs exactly as today,
        // and a pack WITH them fails closed rather than silently skipping enforcement.
        // Duck-typed to { applyRoleWriteScopes({ sheetId, entries, packId?, reconcile?,
        //   legacyAdoptable? }) => Promise<{ applied, entries, removed?, operatorHeld?,
        //   governedByOtherPacks? }> } plus FOUR optional read-only siblings the installer
        // feature-detects rather than assumes: classifyRoleWriteScopeRegion (the rehearsal of the
        // reconcile's whole invariant), listRoleWriteScopes, findMissingRoleIds and
        // findMissingFieldIds. `reconcile` names the (columns x roles) region the pack re-declares
        // in full, and is what lets a revision that MOVES a column's owner retire the old denial
        // instead of leaving the column read-only for both departments; a host that ignores it
        // returns no `removed` and the installer reports 'unsupported_port'. `legacyAdoptable` is
        // the installer's PROOF, from the pack-install ledger, that a pack-less row on this sheet
        // can have no other owner — without it such a row refuses the install rather than being
        // adopted.
        stockPreparationFieldPermissions:
          (context.services && context.services.stockPreparationFieldPermissions) || null,
        // 备料「成员与权限」(S5b, register R-39): the host's NARROW members port (packages/core-backend
        // services/stock-preparation-members.ts), injected for this plugin only — same INJECTED-per-plugin
        // shape as the ports above. It creates / updates server-generated `stock-prep_c_…` roles with
        // `stock-prep:*` codes only and audits every change; the four members routes are 501 without it.
        // Duck-typed to { describe, createCustomRole, updateCustomRole, grantCustomRoleProjectSheets }.
        stockPreparationMembers: (context.services && context.services.stockPreparationMembers) || null,
        // 通知下一步: the DingTalk seam, injected by the host for this plugin only — the same
        // INJECTED-per-plugin shape as governedAi and stockPreparationXlsxExport above, and for the
        // same reason: the plugin has no DingTalk client of its own and must not grow one. The host
        // wraps the EXISTING group-destination machinery (packages/core-backend
        // dingtalk-group-destination-service.ts), which is why this seam speaks in DESTINATION IDs.
        //
        // OPTIONAL — absent → every advance reports notifyOutcome 'not_configured' and still moves the
        // turn. Turn state and notification are separate concerns; a deployment may want only the
        // first. Duck-typed to
        //   { sendToDestinations({ destinationIds, title, body }) => Promise<{ delivered, failed }> }.
        stockPreparationHandoffNotifier: (context.services && context.services.stockPreparationHandoffNotifier) || null,
        externalSystemRegistry,
        connectionShareStore: createConnectionShareStore({ db }),
        readSourceConfigStore,
        stockPreparationAuditStore,
        stockPreparationProjectDeletionStatus: context.api.database?.transaction
          ? scope => isProjectDeleted(context.api.database, scope) : null,
        stockPreparationProjectDeleteAuthority: context.services?.stockPreparationProjectDeleteAuthority,
        stockPreparationProjectDelete: context.api.database?.transaction && context.services?.stockPreparationProjectDeleteAuthority
          && context.services?.stockPreparationProjectWriterActivity?.withConnection
          ? createStockPreparationProjectDelete({
              database: context.api.database,
              auditStore: stockPreparationAuditStore,
              authorizeWithin: context.services.stockPreparationProjectDeleteAuthority,
              sheetOrgAuthority: context.services.multitableSheetOrgAuthority,
            })
          : null,
        stockPreparationSourceBindingStore,
        stockPreparationHandoffStore,
        stockPreparationProjectTargetStore,
        stockPreparationMaterialRulePlanStore,
        stockPreparationPackInstallStore,
        stockPreparationConfirmationDecisionLease,
        stockPreparationProjectWriteLock,
        stockPreparationInventory: createStockPreparationInventoryRefresh({
          db, lock: stockPreparationProjectWriteLock, audit: stockPreparationAuditStore,
          externalSystems: externalSystemRegistry, queryExecutor: sqlServerQueryExecutor,
        }),
        stockPreparationContinuationStore,
        stockPreparationRefreshGovernance,
        stockPreparationSelectedDispatch: selectedSource ? {
          ...selectedRuntime,
          capture: selectedSource.capture,
          sandboxOnly: true,
          originalArchive: {
            transaction: callback => db.transaction(callback),
            runArchiveWithin: selectedDispatchHost.runArchiveWithin,
            readProjectWithin: selectedDispatchHost.readProjectWithin,
          },
        } : null,
        stockPreparationSelectedDispatchHistory: typeof selectedDispatchHost?.readBatchHistory === 'function'
          ? { transaction: callback => db.transaction(callback), readWithin: selectedDispatchHost.readBatchHistory,
              listWithin: selectedDispatchHost.listProjectBatches,
              readReductionsWithin: selectedDispatchHost.readReductionHistory,
              findReductionWithin: selectedDispatchHost.findReductionWithin }
          : null,
        stockPreparationGovernedSheetProbe,
        stockPreparationPullBatchStore,
        stockPreparationDefaultWarehouseStore,
        stockPreparationComponentRulingStore,
        stockPreparationSheetRepairStore,
        b2aOperationClaim,
        readSourceCompositionConfigStore,
        bridgeAgentChecklistStore,
        adapterRegistry,
        pipelineRegistry,
        templateRegistry,
        pipelineRunner,
        deadLetterStore,
        stagingInstaller,
        ...(stockPreparationSqlServerRuntime
          ? { stockPreparationSqlServerRuntime }
          : {}),
      },
    })
    registeredRoutes.push(...integrationRoutes)

    // --- Cross-plugin communication --------------------------------------
    context.communication.register(COMMUNICATION_NAMESPACE, forHostTenant(context, sheetAuthority, buildCommunicationApi()))

    // --- R-69 1b-ii: IntegrationRunPort (plugin → host) --------------------
    // The core `run_integration_job` action reaches the SAME governed entries the HTTP handlers run
    // (runGovernedStockPrepPull / runGovernedPipeline) through this port — never through
    // buildCommunicationApi(), never by HTTP, never with a runAs or write-lifecycle marker of its own. Only the
    // host offers `services.integrationRun`, and only to this plugin. Dry-run only; R-69 is OPEN.
    const integrationRun = context.services && context.services.integrationRun
    if (integrationRun && typeof integrationRun.register === 'function' && integrationRoutes.governedEntries) {
      const { createIntegrationRunPort } = require('./lib/integration-run-port.cjs')
      unbindIntegrationRunPort = integrationRun.register(createIntegrationRunPort({
        governedEntries: integrationRoutes.governedEntries,
      }))
    }

    // iPaaS S1-b: ConnectionCallPort (plugin → host), over the same governed entries. Default OFF: the service
    // reads INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED before every call.
    const connectionCall = context.services && context.services.connectionCall
    if (connectionCall && typeof connectionCall.register === 'function' && integrationRoutes.governedEntries) {
      const { createConnectionCallPort } = require('./lib/connection-call-service.cjs')
      unbindConnectionCallPort = connectionCall.register(createConnectionCallPort({
        governedEntries: integrationRoutes.governedEntries,
      }))
    }

    logger.info(`[${PLUGIN_ID}] activated (${PLUGIN_PHASE}). routes=${registeredRoutes.length}`)
    // Only the host receives these actual factories. Never publish them, their
    // authority/permit, or complete material on buildCommunicationApi().
    const yidaOwnerRuntime = context.services && context.services.yidaOwnerRuntime
    if (yidaOwnerRuntime !== undefined) {
      const security = context.services && context.services.security
      if (!yidaOwnerRuntime || typeof yidaOwnerRuntime.activate !== 'function'
        || !security || typeof security.encrypt !== 'function' || typeof security.decrypt !== 'function') {
        throw new Error('YIDA_OWNER_RUNTIME_UNAVAILABLE')
      }
      const { createYidaOwnerRuntimeBinding } = await import('./lib/yida-owner-runtime-factory.mjs')
      const ownerSecurity = Object.freeze({
        encrypt: security.encrypt.bind(security), decrypt: security.decrypt.bind(security),
      })
      // YiDa 发料确认日期回写 (design baseline v2.3 §7.3, slice Y9): one more frozen capability, assembled from what this
      // plugin already owns — its db (ledger / audit / trace reads, the trace insert), the project-sheet registry, the
      // sheet write lease and its own multitable records + provisioning. The host supplies the live re-check per call.
      // Default OFF: every run reads INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED (exact 'true') first.
      // Fails SOFT: a capability that cannot be assembled leaves only the write-back inactive (the send binding is the
      // original two-member one, the recovery route answers its generic 404) and never takes the owner runtime down.
      let issueConfirmWriteback = null
      try {
        const { createIssueConfirmWritebackCapability } = await import('./lib/yida-issue-confirm-writeback-ports.mjs')
        issueConfirmWriteback = createIssueConfirmWritebackCapability({
          db,
          security: ownerSecurity,
          projectTargetStore: stockPreparationProjectTargetStore,
          projectWriteLock: stockPreparationProjectWriteLock,
          multitable: () => (context.api && context.api.multitable) || null,
          logger,
        })
      } catch {
        if (typeof logger.warn === 'function') logger.warn(`[${PLUGIN_ID}] YIDA_ISSUE_CONFIRM_WRITEBACK_INACTIVE`)
      }
      const binding = createYidaOwnerRuntimeBinding({ db, security: ownerSecurity,
        ...(issueConfirmWriteback ? { issueConfirmWriteback } : {}) })
      const handle = await yidaOwnerRuntime.activate(binding)
      if (!handle || typeof handle.stop !== 'function') throw new Error('YIDA_OWNER_RUNTIME_UNAVAILABLE')
      stopYidaOwnerRuntime = handle.stop.bind(handle)
    }
    const yidaInitializationRuntime = context.services && context.services.yidaInitializationRuntime
    if (yidaInitializationRuntime !== undefined) {
      try {
        const security = context.services && context.services.security
        if (!yidaInitializationRuntime || typeof yidaInitializationRuntime.activate !== 'function'
          || !security || typeof security.encrypt !== 'function' || typeof security.decrypt !== 'function') {
          throw new Error('YIDA_INITIALIZATION_RUNTIME_UNAVAILABLE')
        }
        const { createYidaInitializationBinding } = await import('./lib/yida-initialization-producer.mjs')
        const binding = createYidaInitializationBinding({ security: Object.freeze({
          encrypt: security.encrypt.bind(security), decrypt: security.decrypt.bind(security),
        }) })
        const handle = await yidaInitializationRuntime.activate(binding)
        if (!handle || typeof handle.stop !== 'function') throw new Error('YIDA_INITIALIZATION_RUNTIME_UNAVAILABLE')
        stopYidaInitializationRuntime = handle.stop.bind(handle)
      } catch { throw new Error('YIDA_INITIALIZATION_RUNTIME_UNAVAILABLE') }
    }
    // Owner-run token-only 测试连接 (ADR adr-yida-connection-test-20261028). Fails SOFT: a missing or
    // refused probe binding leaves only this capability inactive (the host route then answers 503
    // YIDA_CONNECTION_TEST_INACTIVE) and never takes the integration plugin down.
    const yidaConnectionTestRuntime = context.services && context.services.yidaConnectionTestRuntime
    if (yidaConnectionTestRuntime !== undefined) {
      try {
        if (!yidaConnectionTestRuntime || typeof yidaConnectionTestRuntime.activate !== 'function') {
          throw new Error('YIDA_CONNECTION_TEST_RUNTIME_UNAVAILABLE')
        }
        const { createYidaConnectionProbeBinding } = require('./lib/yida-connection-probe.cjs')
        const handle = await yidaConnectionTestRuntime.activate(createYidaConnectionProbeBinding())
        if (!handle || typeof handle.stop !== 'function') throw new Error('YIDA_CONNECTION_TEST_RUNTIME_UNAVAILABLE')
        stopYidaConnectionTestRuntime = handle.stop.bind(handle)
      } catch {
        if (typeof logger.warn === 'function') logger.warn(`[${PLUGIN_ID}] YIDA_CONNECTION_TEST_RUNTIME_INACTIVE`)
      }
    }
    // R-71 ⑦.5 cut-over reconciliation (read-only paginated search + local insert-only evidence). Fails SOFT like
    // the connection test: a missing or refused binding leaves only this capability inactive.
    const yidaReconciliationRuntime = context.services && context.services.yidaReconciliationRuntime
    if (yidaReconciliationRuntime !== undefined) {
      try {
        const security = context.services && context.services.security
        if (!yidaReconciliationRuntime || typeof yidaReconciliationRuntime.activate !== 'function'
          || !security || typeof security.encrypt !== 'function' || typeof security.decrypt !== 'function') {
          throw new Error('YIDA_RECONCILIATION_RUNTIME_UNAVAILABLE')
        }
        const { createYidaReconciliationBinding } = await import('./lib/yida-reconciliation-binding.mjs')
        const handle = await yidaReconciliationRuntime.activate(createYidaReconciliationBinding({ db, security: Object.freeze({
          encrypt: security.encrypt.bind(security), decrypt: security.decrypt.bind(security),
        }) }))
        if (!handle || typeof handle.stop !== 'function') throw new Error('YIDA_RECONCILIATION_RUNTIME_UNAVAILABLE')
        stopYidaReconciliationRuntime = handle.stop.bind(handle)
      } catch {
        if (typeof logger.warn === 'function') logger.warn(`[${PLUGIN_ID}] YIDA_RECONCILIATION_RUNTIME_INACTIVE`)
      }
    }
  },

  async deactivate() {
    if (!activeContext) return
    const logger = activeContext.logger || console
    // R-69 1b-ii: unbind the IntegrationRunPort first, so no new job is admitted into a plugin that is
    // going away (the host also unbinds by owner on deactivate / reload / activation failure).
    if (unbindIntegrationRunPort) {
      const unbind = unbindIntegrationRunPort
      unbindIntegrationRunPort = null
      try { unbind() } catch { /* the host's owner-scoped cleanup is the backstop */ }
    }
    if (unbindConnectionCallPort) {
      const unbind = unbindConnectionCallPort
      unbindConnectionCallPort = null
      try { unbind() } catch { /* as above */ }
    }
    // Latch the private runtimes before the legacy read drain's first await. A stopped
    // owner request retains actual pending work, so observe its rejection now
    // but await the original drain before any plugin DB is closed below.
    let yidaReconciliationDrain, reconciliationStopFailed = false
    if (stopYidaReconciliationRuntime) {
      const stop = stopYidaReconciliationRuntime
      stopYidaReconciliationRuntime = null
      try {
        yidaReconciliationDrain = stop()
        void yidaReconciliationDrain.catch(() => {})
      } catch { reconciliationStopFailed = true }
    }
    let yidaConnectionTestDrain, connectionTestStopFailed = false
    if (stopYidaConnectionTestRuntime) {
      const stop = stopYidaConnectionTestRuntime
      stopYidaConnectionTestRuntime = null
      try {
        yidaConnectionTestDrain = stop()
        void yidaConnectionTestDrain.catch(() => {})
      } catch { connectionTestStopFailed = true }
    }
    let yidaInitializationDrain, initializationStopFailed = false
    if (stopYidaInitializationRuntime) {
      const stop = stopYidaInitializationRuntime
      stopYidaInitializationRuntime = null
      try {
        yidaInitializationDrain = stop()
        void yidaInitializationDrain.catch(() => {})
      } catch { initializationStopFailed = true }
    }
    let yidaOwnerDrain
    if (stopYidaOwnerRuntime) {
      const stop = stopYidaOwnerRuntime
      stopYidaOwnerRuntime = null
      try {
        yidaOwnerDrain = stop()
        void yidaOwnerDrain.catch(() => {})
      } catch {
        throw new Error('YIDA_OWNER_RUNTIME_STOP_UNAVAILABLE')
      }
    }
    if (yidaOwnerDrain) await yidaOwnerDrain
    if (initializationStopFailed) throw new Error('YIDA_INITIALIZATION_RUNTIME_STOP_UNAVAILABLE')
    if (yidaInitializationDrain) {
      try { await yidaInitializationDrain } catch { throw new Error('YIDA_INITIALIZATION_RUNTIME_STOP_UNAVAILABLE') }
    }
    if (connectionTestStopFailed) throw new Error('YIDA_CONNECTION_TEST_RUNTIME_STOP_UNAVAILABLE')
    if (yidaConnectionTestDrain) {
      try { await yidaConnectionTestDrain } catch { throw new Error('YIDA_CONNECTION_TEST_RUNTIME_STOP_UNAVAILABLE') }
    }
    if (reconciliationStopFailed) throw new Error('YIDA_RECONCILIATION_RUNTIME_STOP_UNAVAILABLE')
    if (yidaReconciliationDrain) {
      try { await yidaReconciliationDrain } catch { throw new Error('YIDA_RECONCILIATION_RUNTIME_STOP_UNAVAILABLE') }
    }
    if (stockPreparationRuntimeDatabase) {
      try {
        await stockPreparationRuntimeDatabase.close()
      } catch {
        if (typeof logger.warn === 'function') {
          logger.warn(
            `[${PLUGIN_ID}] sealed-snapshot runtime database close failed`,
          )
        }
      }
    }
    // PluginContext currently exposes no removeRoute hook for the addRoute
    // helper used above; host is expected to drop the router on deactivate.
    // We clear local state here so a re-activation starts clean.
    registeredRoutes.length = 0
    credentialStore = null
    externalSystemRegistry = null
    readSourceConfigStore = null
    readSourceCompositionConfigStore = null
    bridgeAgentChecklistStore = null
    adapterRegistry = null
    pipelineRegistry = null
    templateRegistry = null
    deadLetterStore = null
    watermarkStore = null
    runLogger = null
    erpFeedbackWriter = null
    pipelineRunner = null
    stagingInstaller = null
    stockPreparationGovernedSheetProbe = null
    stockPreparationMaterialRulePlanStore = null
    stockPreparationPullBatchStore = null
    stockPreparationDefaultWarehouseStore = null
    stockPreparationComponentRulingStore = null
    stockPreparationSheetRepairStore = null
    stockPreparationSqlServerRuntime = null
    stockPreparationRuntimeDatabase = null
    activeContext = null
    logger.info(`[${PLUGIN_ID}] deactivated`)
  },
}

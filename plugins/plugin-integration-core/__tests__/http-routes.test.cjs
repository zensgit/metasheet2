'use strict'

const freshProjectWriteLock = () => require('./support/stock-preparation-project-write-lock-kit.cjs').createInMemoryProjectWriteLock({ timers: 'real' }).lock

const assert = require('node:assert/strict')
const { withRefreshGovernance } = require('./support/stock-preparation-refresh-governance-wiring.cjs')
const path = require('node:path')

// MODEL THE PRODUCT, NOT A CONVENIENCE. The real `getExternalSystem` is the PUBLIC accessor and
// STRIPS credentials; only `getExternalSystemForAdapter` returns them. These fixtures used to hand
// back the whole object, so every C6 test was green while the product loaded an adapter-backed
// target with NO credentials — the dry-run died with K3_WISE_CREDENTIALS_MISSING before any wire
// call, and five review rounds never saw it because the mock was more permissive than production.
function publicTargetView(system) {
  if (!system) return null
  const { credentials, credentialsEncrypted, ...publicView } = system
  return { ...publicView, hasCredentials: Boolean(credentials || credentialsEncrypted) }
}

const HTTP_ROUTES_PATH = path.join(__dirname, '..', 'lib', 'http-routes.cjs')
const httpRoutes = require(HTTP_ROUTES_PATH)
const { MAX_LIST_LIMIT } = httpRoutes
const {
  LARGE_BOM_BACKGROUND_CAP_MULTIPLIERS,
  PLM_STOCK_PREPARATION_ACTION_ID,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-table-actions.cjs'))
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require(path.join(__dirname, '..', 'lib', 'stock-preparation-templates.cjs'))
// B3: the base a fresh canonical ensure lands in is DERIVED from the authenticated tenant.
const { deriveStockPreparationBaseId } = require(path.join(__dirname, '..', 'lib', 'stock-preparation-own-base.cjs'))
const { validateReadSourceConfig } = require(path.join(__dirname, '..', 'lib', 'read-source-config.cjs'))
const { READ_SMOKE_LIST_REQUEST_MARKER } = require(path.join(__dirname, '..', 'lib', 'read-smoke-marker.cjs'))
const { createReadSourceConfigStore, ReadSourceConfigNotApprovedError } = require(path.join(__dirname, '..', 'lib', 'read-source-config-store.cjs'))
const { ReadSourceCompositionConfigNotApprovedError } = require(path.join(__dirname, '..', 'lib', 'read-source-composition-config-store.cjs'))
// BA-APPLY-2a: the real store, driven through the routes against a mock db (no network, no Agent).
const { createBridgeAgentChecklistStore } = require(path.join(__dirname, '..', 'lib', 'bridge-agent-change-checklist-store.cjs'))
// S4: adapter self-described metadata — the mock registry serves the REAL per-module metadata
// so the /adapters route assertions verify the actual shipped values (no duplicated literal).
const ADAPTER_METADATA_BY_KIND = {
  http: require(path.join(__dirname, '..', 'lib', 'adapters', 'http-adapter.cjs')).HTTP_ADAPTER_METADATA,
  'plm:yuantus-wrapper': require(path.join(__dirname, '..', 'lib', 'adapters', 'plm-yuantus-wrapper.cjs')).YUANTUS_PLM_ADAPTER_METADATA,
  'erp:k3-wise-webapi': require(path.join(__dirname, '..', 'lib', 'adapters', 'k3-wise-webapi-adapter.cjs')).K3_WISE_WEBAPI_ADAPTER_METADATA,
  'erp:k3-wise-sqlserver': require(path.join(__dirname, '..', 'lib', 'adapters', 'k3-wise-sqlserver-channel.cjs')).K3_WISE_SQLSERVER_ADAPTER_METADATA,
  'bridge:legacy-sql-readonly': require(path.join(__dirname, '..', 'lib', 'adapters', 'bridge-agent-readonly-adapter.cjs')).BRIDGE_READONLY_ADAPTER_METADATA,
  'metasheet:staging': require(path.join(__dirname, '..', 'lib', 'adapters', 'metasheet-staging-source-adapter.cjs')).METASHEET_STAGING_ADAPTER_METADATA,
  'metasheet:multitable': require(path.join(__dirname, '..', 'lib', 'adapters', 'metasheet-multitable-target-adapter.cjs')).METASHEET_MULTITABLE_ADAPTER_METADATA,
  'data-source:sql-readonly': require(path.join(__dirname, '..', 'lib', 'adapters', 'data-source-sql-readonly-source-adapter.cjs')).DATA_SOURCE_SQL_READONLY_ADAPTER_METADATA,
  'data-source:sql-write-gated': require(path.join(__dirname, '..', 'lib', 'adapters', 'data-source-sql-write-gated-target-adapter.cjs')).DATA_SOURCE_SQL_WRITE_GATED_ADAPTER_METADATA,
}
const STOCK_PREPARATION_RESOLVED_FIELD_ID_MAP = Object.fromEntries(
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => [field.id, `fld_${field.id}`]),
)

const { sheetReadPort, withSheetReadPort, withElapsedTime } = require('./support/sheet-read-authority-kit.cjs')

const READ_USER = {
  id: 'user_read',
  tenantId: 'tenant_1',
  permissions: ['integration:read'],
}

const OTHER_READ_USER = {
  id: 'user_other_read',
  tenantId: 'tenant_1',
  permissions: ['integration:read'],
}

const WRITE_USER = {
  id: 'user_write',
  email: 'writer@example.test',
  tenantId: 'tenant_1',
  permissions: ['integration:write'],
}

const ADMIN_USER = {
  id: 'user_admin',
  tenantId: 'tenant_1',
  roles: ['admin'],
  permissions: ['integration:admin'],
}

const TENANTLESS_ADMIN = {
  id: 'user_platform_admin',
  roles: ['admin'],
  permissions: ['integration:admin'],
}

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    async get(key) {
      return map.get(key) || null
    },
    async set(key, value) {
      map.set(key, JSON.parse(JSON.stringify(value)))
    },
    async delete(key) {
      map.delete(key)
    },
    async list(prefix = '') {
      return [...map.keys()].filter((key) => key.startsWith(prefix)).sort()
    },
    // Atomic claim, like the host's DELETE ... RETURNING: read and remove in one synchronous step.
    async consume(key) {
      if (!map.has(key)) return null
      const value = map.get(key)
      map.delete(key)
      return value === undefined ? null : JSON.parse(JSON.stringify(value))
    },
  }
}

function createDurableMemoryStorage() {
  return {
    ...createMemoryStorage(),
    durable: true,
  }
}

function createSharedDurableStorage(backing = new Map()) {
  return {
    durable: true,
    backing,
    async get(key) {
      if (!backing.has(key)) return null
      return clone(backing.get(key))
    },
    async set(key, value) {
      backing.set(key, clone(value))
    },
    async delete(key) {
      backing.delete(key)
    },
    // Atomic claim, like the host's DELETE ... RETURNING: read and remove in one synchronous step.
    async consume(key) {
      if (!backing.has(key)) return null
      const value = backing.get(key)
      backing.delete(key)
      return value === undefined ? null : JSON.parse(JSON.stringify(value))
    },
    async list() {
      return Array.from(backing.keys()).sort()
    },
  }
}

function createFailingDurableStorage(operation = 'set') {
  return {
    durable: true,
    async get() {
      if (operation === 'get') throw createDurableStorageFailure('get')
      return null
    },
    async set() {
      if (operation === 'set') throw createDurableStorageFailure('set')
    },
    async delete() {},
    async consume() {
      if (operation === 'consume') throw createDurableStorageFailure('consume')
      return null
    },
    async list() {
      return []
    },
  }
}

function createDurableStorageFailure(operation) {
  const error = new Error('plugin durable storage is unavailable')
  error.name = 'PluginDurableStorageError'
  error.code = 'PLUGIN_DURABLE_STORAGE_UNAVAILABLE'
  error.status = 501
  error.details = {
    pluginName: 'plugin-integration-core',
    operation,
  }
  error.cause = new Error('INSERT failed for key P-001/PART-A')
  return error
}

function createMockContext(options = {}) {
  const routes = new Map()
  const records = options.recordsApi || {
    async queryRecords() { return [] },
    async createRecord() { throw new Error('createRecord not configured in test context') },
    async patchRecord() { throw new Error('patchRecord not configured in test context') },
  }
  const provisioning = options.provisioningApi || {
    async findObjectSheet() { return null },
    async resolveFieldIds() { return {} },
    async ensureObject() { throw new Error('ensureObject not configured in test context') },
  }

  return {
    context: {
      services: {
        stockPreparationProjectWriterActivity: options.writerActivity,
        multitableSheetOrgAuthority: options.sheetOrgAuthority,
        multitableSheetReadAuthority: 'sheetReadAuthority' in options ? options.sheetReadAuthority : sheetReadPort({ readableFieldIds: ['code', 'name', 'qty'] }),
      },
      api: {
        http: {
          addRoute(method, routePath, handler) {
            assert.equal(typeof method, 'string', 'method is a string')
            assert.equal(typeof routePath, 'string', 'path is a string')
            assert.equal(typeof handler, 'function', 'handler is a function')
            routes.set(`${method.toUpperCase()} ${routePath}`, { method, path: routePath, handler })
          },
        },
        multitable: {
          provisioning,
          records: require('./support/stock-preparation-project-write-lock-kit.cjs').withFakeHostWriteFence(records),
        },
        dataSourceWrites: options.dataSourceWrites || {
          async test() { throw new Error('dataSourceWrites.test not configured in test context') },
          async lookupByKey() { throw new Error('dataSourceWrites.lookupByKey not configured in test context') },
          async insertRows() { throw new Error('dataSourceWrites.insertRows not configured in test context') },
          async updateRows() { throw new Error('dataSourceWrites.updateRows not configured in test context') },
        },
      },
      storage: options.storage || createMemoryStorage(),
      config: options.config || {},
    },
    routes,
  }
}

function mergeServiceOverrides(target, overrides) {
  for (const [key, value] of Object.entries(overrides || {})) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      target[key] &&
      typeof target[key] === 'object'
    ) {
      Object.assign(target[key], value)
    } else {
      target[key] = value
    }
  }
  return target
}

function createMockServices(overrides = {}) {
  const calls = []
  const system = {
    id: 'sys_1',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    projectId: 'project_1',
    name: 'K3 WISE',
    kind: 'erp',
    role: 'target',
    status: 'active',
    hasCredentials: true,
  }
  const pipeline = {
    id: 'pipe_1',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'Material sync',
    status: 'active',
    sourceSystemId: 'plm_1',
    targetSystemId: 'sys_1',
    fieldMappings: [],
  }
  const run = {
    id: 'run_1',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    pipelineId: 'pipe_1',
    status: 'succeeded',
    rowsRead: 2,
    rowsWritten: 2,
  }
  const deadLetter = {
    id: 'dl_1',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    runId: 'run_1',
    pipelineId: 'pipe_1',
    status: 'open',
    errorCode: 'VALIDATION_FAILED',
    sourcePayload: {
      code: 'MAT-001',
      password: 'source-secret',
      headers: { Authorization: 'Bearer source-token' },
    },
    transformedPayload: {
      FNumber: 'MAT-001',
      token: 'target-token',
    },
  }

  const services = {
    // Batch-refresh phase 0 step 1: apply holds the project write lease (fails closed 501 without the lock).
    stockPreparationProjectWriteLock: freshProjectWriteLock(),
    externalSystemRegistry: {
      async listExternalSystems(input) {
        calls.push(['listExternalSystems', input])
        return [system]
      },
      async upsertExternalSystem(input) {
        calls.push(['upsertExternalSystem', input])
        return { ...system, ...input, id: input.id || system.id }
      },
      async getExternalSystem(input) {
        calls.push(['getExternalSystem', input])
        return { ...system, id: input.id }
      },
      async deleteExternalSystem(input) {
        calls.push(['deleteExternalSystem', input])
        return { deleted: true, system: { ...system, id: input.id } }
      },
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return { ...system, id: input.id, credentials: { bearerToken: 'secret-token' } }
      },
    },
    // S2-c: default mock so requireService('readSourceConfigStore', ...) mounts for every test.
    readSourceConfigStore: {
      async saveVersion(input) {
        calls.push(['readSourceConfigSaveVersion', input])
        return { id: 'rsc_1', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 1, status: 'draft', contentKey: 'ck', reused: false, config: {} }
      },
      async list(input) {
        calls.push(['readSourceConfigList', input])
        return []
      },
      async get(input) {
        calls.push(['readSourceConfigGet', input])
        return { id: input.id, status: 'draft' }
      },
      async getForRuntime(input) {
        calls.push(['readSourceConfigGetForRuntime', input])
        return { id: input.id, status: 'approved', systemId: 'sys_1', config: {} }
      },
      async approve(input) {
        calls.push(['readSourceConfigApprove', input])
        return { id: input.id, status: 'approved' }
      },
      async retire(input) {
        calls.push(['readSourceConfigRetire', input])
        return { id: input.id, status: 'retired' }
      },
      async listAudit(input) {
        calls.push(['readSourceConfigListAudit', input])
        return []
      },
    },
    // C-R4-1: default mock so requireService('readSourceCompositionConfigStore', ...) mounts for every test.
    readSourceCompositionConfigStore: {
      async saveVersion(input) {
        calls.push(['readSourceCompositionSaveVersion', input])
        return { id: 'rscc_1', name: 'material-to-bom', version: 1, status: 'draft', contentKey: 'ck', reused: false, config: {} }
      },
      async list(input) {
        calls.push(['readSourceCompositionList', input])
        return []
      },
      async get(input) {
        calls.push(['readSourceCompositionGet', input])
        return { id: input.id, status: 'draft' }
      },
      async getForRuntime(input) {
        calls.push(['readSourceCompositionGetForRuntime', input])
        return { id: input.id, status: 'approved', name: 'material-to-bom', config: {} }
      },
      async approve(input) {
        calls.push(['readSourceCompositionApprove', input])
        return { id: input.id, status: 'approved' }
      },
      async retire(input) {
        calls.push(['readSourceCompositionRetire', input])
        return { id: input.id, status: 'retired' }
      },
      async listAudit(input) {
        calls.push(['readSourceCompositionListAudit', input])
        return []
      },
    },
    // BA-APPLY-2a: default mock so requireService('bridgeAgentChecklistStore', ...) mounts for every
    // test. Only the four route-called methods are needed (save/approve/retire/getForApply).
    bridgeAgentChecklistStore: {
      async saveVersion(input) {
        calls.push(['bridgeAgentChecklistSaveVersion', input])
        return { id: 'bac_1', version: 1, status: 'draft', contentKey: 'ck', reused: false, checklist: {} }
      },
      async approve(input) {
        calls.push(['bridgeAgentChecklistApprove', input])
        return { id: input.id, status: 'approved' }
      },
      async retire(input) {
        calls.push(['bridgeAgentChecklistRetire', input])
        return { id: input.id, status: 'retired' }
      },
      async getForApply(input) {
        calls.push(['bridgeAgentChecklistGetForApply', input])
        return { id: input.id, status: 'approved', checklist: { schemaVersion: 1, operations: [] } }
      },
    },
    adapterRegistry: {
      listAdapterKinds() {
        calls.push(['listAdapterKinds'])
        return ['http']
      },
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async testConnection(body) {
            calls.push(['testConnection', body])
            return { ok: true, status: 200 }
          },
        }
      },
    },
    pipelineRegistry: {
      async listPipelines(input) {
        calls.push(['listPipelines', input])
        return [pipeline]
      },
      async upsertPipeline(input) {
        calls.push(['upsertPipeline', input])
        return { ...pipeline, ...input, id: input.id || pipeline.id }
      },
      async getPipeline(input) {
        calls.push(['getPipeline', input])
        return { ...pipeline, id: input.id }
      },
      async listPipelineRuns(input) {
        calls.push(['listPipelineRuns', input])
        return [run]
      },
      // SC-04: mirrors the real registry — a hit returns the projected run, a miss throws a
      // PipelineNotFoundError whose details echo the scope. The echo is what the route must strip.
      async getPipelineRun(input) {
        calls.push(['getPipelineRun', input])
        if (input.id === run.id && input.tenantId === run.tenantId) return { ...run }
        const error = new Error('pipeline run not found')
        error.name = 'PipelineNotFoundError'
        error.details = { id: input.id, tenantId: input.tenantId, workspaceId: input.workspaceId }
        throw error
      },
      async listProvenanceByRow(input) {
        calls.push(['listProvenanceByRow', input])
        return [{
          runId: 'run_1', pipelineId: input.pipelineId || 'pipe_1', rowId: input.rowId,
          eventType: 'target_write_succeeded', at: '2026-04-24T01:00:00.000Z', attrs: {},
          eventIndex: 1, runStatus: 'succeeded', runMode: 'full', runCreatedAt: '2026-04-24T01:00:00.000Z',
        }]
      },
      // Q4a: per-run timeline. Two events so the route's ordering/shape is observable, and the
      // returned runId echoes the requested one so a route that forwarded the WRONG selector
      // (e.g. the pipelineId) is visible in the body, not just in the recorded call.
      // f-prov200: the registry answers a PAGE envelope; this default is a complete two-event run.
      async listProvenanceByRun(input) {
        calls.push(['listProvenanceByRun', input])
        return {
          items: [
            {
              runId: input.runId, pipelineId: 'pipe_1', rowId: 'k1',
              eventType: 'row_cleaned', at: '2026-04-24T01:00:00.000Z', attrs: {},
              eventIndex: 1, runStatus: 'succeeded', runMode: 'full', runCreatedAt: '2026-04-24T01:00:00.000Z',
            },
            {
              runId: input.runId, pipelineId: 'pipe_1', rowId: 'k1',
              eventType: 'target_write_succeeded', at: '2026-04-24T01:00:01.000Z', attrs: {},
              eventIndex: 2, runStatus: 'succeeded', runMode: 'full', runCreatedAt: '2026-04-24T01:00:00.000Z',
            },
          ],
          total: 2,
          truncated: false,
          nextCursor: null,
        }
      },
    },
    pipelineRunner: {
      async runPipeline(input) {
        calls.push(['runPipeline', input])
        return {
          run: {
            ...run,
            pipelineId: input.pipelineId,
            details: { dryRun: input.dryRun === true },
          },
          metrics: {
            rowsRead: 2,
            rowsCleaned: input.dryRun ? 2 : 0,
            rowsWritten: input.dryRun ? 0 : 2,
            rowsFailed: 0,
          },
        }
      },
      async replayDeadLetter(input) {
        calls.push(['replayDeadLetter', input])
        return {
          deadLetter: { ...deadLetter, id: input.id, status: 'replayed' },
          run: { ...run, id: 'run_replay_1', status: 'succeeded' },
        }
      },
    },
    deadLetterStore: {
      async getDeadLetter() { return deadLetter },
      async listDeadLetters(input) {
        calls.push(['listDeadLetters', input])
        return [deadLetter]
      },
    },
    stagingInstaller: {
      listStagingDescriptors() {
        calls.push(['listStagingDescriptors'])
        return [
          {
            id: 'standard_materials',
            name: 'Standard Materials',
            fields: ['code', 'name'],
            fieldDetails: [
              { id: 'code', name: 'Material Code', type: 'string' },
              { id: 'name', name: 'Material Name', type: 'string' },
            ],
          },
          { id: 'bom_cleanse', name: 'BOM Cleanse', fields: ['parentCode', 'childCode'] },
        ]
      },
      async installStaging(input) {
        calls.push(['installStaging', input])
        return {
          sheetIds: {
            standard_materials: 'sheet_materials',
            bom_cleanse: 'sheet_bom',
          },
          warnings: [],
        }
      },
    },
    templateRegistry: (() => {
      const store = new Map()
      const scopeKey = (i) => `${i.tenantId}::${i.workspaceId ?? ''}`
      return {
        async upsertTemplate(input) {
          calls.push(['upsertTemplate', input])
          const id = input.id || `tmpl_${store.size + 1}`
          const rec = {
            id,
            tenantId: input.tenantId,
            workspaceId: input.workspaceId ?? null,
            name: input.name,
            version: input.version || 1,
            targetKind: input.targetKind,
            targetObject: input.targetObject ?? null,
            keyFields: input.keyFields || [],
            mappingDef: input.mappingDef || [],
            orchestrationConfig: input.orchestrationConfig || {},
            status: input.status || 'active',
            createdBy: input.createdBy ?? null,
          }
          store.set(`${scopeKey(input)}::${id}`, rec)
          return rec
        },
        async getTemplate(input) {
          calls.push(['getTemplate', input])
          const rec = store.get(`${scopeKey(input)}::${input.id}`)
          if (!rec) { const e = new Error('not found'); e.status = 404; e.code = 'INTEGRATION_TEMPLATE_NOT_FOUND'; throw e }
          return rec
        },
        async listTemplates(input) {
          calls.push(['listTemplates', input])
          return [...store.values()].filter((r) => r.tenantId === input.tenantId && (r.workspaceId ?? null) === (input.workspaceId ?? null))
        },
        async deleteTemplate(input) {
          calls.push(['deleteTemplate', input])
          const k = `${scopeKey(input)}::${input.id}`
          if (!store.has(k)) { const e = new Error('not found'); e.status = 404; e.code = 'INTEGRATION_TEMPLATE_NOT_FOUND'; throw e }
          store.delete(k)
          return { deleted: 1 }
        },
        async instantiateTemplate(input) {
          calls.push(['instantiateTemplate', input])
          const tmpl = store.get(`${scopeKey(input)}::${input.templateId}`)
          if (!tmpl) { const e = new Error('not found'); e.status = 404; e.code = 'INTEGRATION_TEMPLATE_NOT_FOUND'; throw e }
          return {
            id: 'pipe_inst_1',
            tenantId: input.tenantId,
            workspaceId: input.workspaceId ?? null,
            name: input.pipelineName || tmpl.name,
            sourceSystemId: input.sourceSystemId ?? null,
            targetSystemId: input.targetSystemId ?? null,
            sourceObject: tmpl.sourceObject ?? null,
            targetObject: tmpl.targetObject ?? null,
            status: 'draft',
            fieldMappings: tmpl.mappingDef || [],
            options: { provenance: { instantiatedFromTemplateId: tmpl.id, templateVersion: tmpl.version } },
            createdBy: input.createdBy ?? null,
          }
        },
      }
    })(),
  }

  return {
    calls,
    services: mergeServiceOverrides(services, overrides),
  }
}

function mountRoutes(services, contextOptions = {}) {
  // Batch-refresh step 4 PR-3a: the REAL refresh governance every planning / writing route now consults (a test
  // that sets `stockPreparationRefreshGovernance` itself — even to null — keeps its own).
  if (services && Object.isExtensible(services) && !Object.prototype.hasOwnProperty.call(services, 'stockPreparationRefreshGovernance')) withRefreshGovernance(services)
  const { context, routes } = createMockContext(contextOptions)
  const registerRoutes = httpRoutes.registerIntegrationRoutes || httpRoutes.createIntegrationHttpRouter
  assert.equal(typeof registerRoutes, 'function', 'HTTP routes module exports a registration function')

  const registered = registerRoutes({
    context,
    services,
    // `contextOptions.logger` lets a test observe what `routeLogger` (http-routes.cjs ~:3545) is
    // actually WIRED INTO downstream modules with — a no-op default here would make that wiring
    // untestable by construction. See `testLargeBomJobRunWiresRouteLoggerIntoFailedRunWarn`.
    logger: contextOptions.logger || {
      warn() {},
      error() {},
      info() {},
    },
  })

  return { routes, registered }
}

function createRecordingLogger() {
  const warnCalls = []
  return {
    warnCalls,
    warn(message, payload) {
      warnCalls.push([message, payload])
    },
    error() {},
    info() {},
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function getRoute(routes, method, routePath) {
  const key = `${method.toUpperCase()} ${routePath}`
  const route = routes.get(key)
  assert.ok(route, `expected route ${key} to be registered`)
  return route
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code
      return this
    },
    json(body) {
      this.body = body
      return this
    },
  }
}

async function invoke(routes, method, routePath, req = {}) {
  const route = getRoute(routes, method, routePath)
  const res = createResponse()
  // `req.authenticatedTenantId` is the host's VERIFIED token claim, set by jwt-middleware ONLY when
  // the token actually carries a tenant. It is passed through VERBATIM — absent means "claimless
  // token". There is deliberately NO default derived from `user.tenantId`: two readers of this field
  // are enforcement inputs (`resolveVerifiedClaimTenantId`, which is not flag-gated, and
  // `resolveOperatorValueScope`), so a fabricated default would let a future test in this file pass
  // a verified-claim gate it never actually satisfied. Tests that model a claim-bearing token name
  // the claim explicitly.
  const authenticatedTenantId = req.authenticatedTenantId
  await route.handler({
    user: req.user,
    authUser: req.authUser,
    body: req.body || {},
    query: req.query || {},
    params: req.params || {},
    authenticatedTenantId,
  }, res)
  assert.notEqual(res.body, undefined, `${method} ${routePath} produced a JSON body`)
  return res
}

function findCall(calls, name) {
  const call = calls.find(([callName]) => callName === name)
  assert.ok(call, `expected ${name} to be called`)
  return call
}

function findCalls(calls, name) {
  return calls.filter(([callName]) => callName === name)
}

function assertOkResponse(res, expectedStatus) {
  assert.equal(res.statusCode, expectedStatus)
  assert.equal(res.body.ok, true)
  assert.ok('data' in res.body, 'success responses wrap payload in data')
}

function assertErrorResponse(res, allowedStatuses) {
  assert.ok(allowedStatuses.includes(res.statusCode), `status ${res.statusCode} is allowed`)
  assert.equal(res.body.ok, false)
  assert.equal(typeof res.body.error, 'object')
  assert.equal(typeof res.body.error.code, 'string')
  assert.ok(res.body.error.code.length > 0)
}

async function testUnauthenticatedWriteRequestIsRejected() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'POST', '/api/integration/pipelines', {
    body: {
      tenantId: 'tenant_1',
      name: 'Material sync',
    },
  })

  assertErrorResponse(res, [401, 403])
  assert.equal(calls.length, 0, 'unauthenticated write did not reach services')
}

async function testK3WiseCallAuditRouteIsAdminOnlyAndValuesFree() {
  const { services } = createMockServices()
  const { routes, registered } = mountRoutes(services)
  const routePath = '/api/integration/internal/k3-wise/call-audit'
  assert.ok(registered.includes(`GET ${routePath}`), 'K3 values-free call-audit route registered')

  for (const user of [undefined, READ_USER, WRITE_USER]) {
    const denied = await invoke(routes, 'GET', routePath, { user })
    assertErrorResponse(denied, user ? [403] : [401])
  }

  const allowed = await invoke(routes, 'GET', routePath, { user: ADMIN_USER })
  assertOkResponse(allowed, 200)
  assert.equal(allowed.body.data.version, '2026.08.v2')
  assert.equal(allowed.body.data.scope, 'process')
  assert.match(allowed.body.data.processEpoch, /^[0-9a-f]{32}$/)
  assert.deepEqual(Object.keys(allowed.body.data.counts), [
    'materialGetDetail',
    'materialGetList',
    'materialSave',
    'materialSubmit',
    'materialAudit',
    'otherRead',
    'otherLifecycleWrite',
  ])
  assert.ok(Object.values(allowed.body.data.counts).every(Number.isSafeInteger))
  const serialized = JSON.stringify(allowed.body.data)
  for (const forbidden of ['url', 'path', 'query', 'credential', 'request', 'response', 'tenant']) {
    assert.equal(serialized.toLowerCase().includes(forbidden), false, `audit response excludes ${forbidden}`)
  }

  const crossTenant = await invoke(routes, 'GET', routePath, {
    user: ADMIN_USER,
    query: { tenantId: 'tenant_other' },
  })
  assertErrorResponse(crossTenant, [403])
}

async function testExternalSystemRoutes() {
  const { calls, services } = createMockServices()
  const { routes, registered } = mountRoutes(services)

  assert.ok(
    registered.includes('GET /api/integration/external-systems'),
    'external systems list route registered',
  )
  assert.ok(
    registered.includes('DELETE /api/integration/external-systems/:id'),
    'external systems delete route registered',
  )

  const privateConfigFixture = createMockServices()
  const { routes: privateConfigRoutes } = mountRoutes(privateConfigFixture.services)
  const privateConfigBodies = [
    {
      id: 'sys_k3_private',
      name: 'K3 private policy',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      config: { c6AcceptancePolicy: { profile: 'k3-test-only-exact-two-add-v1' } },
    },
    {
      id: 'sys_k3_private',
      name: 'K3 private policy',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      config: { c6AcceptancePolicy: null },
    },
    {
      id: 'sys_sql_private',
      name: 'SQL private projection',
      kind: 'data-source:sql-readonly',
      role: 'source',
      config: { lookupProjection: {} },
    },
    {
      id: 'sys_k3_private_padded_kind',
      name: 'K3 padded kind private policy',
      kind: ' erp:k3-wise-webapi ',
      role: 'target',
      config: { c6AcceptancePolicy: null },
    },
  ]
  for (const body of privateConfigBodies) {
    const blocked = await invoke(privateConfigRoutes, 'POST', '/api/integration/external-systems', {
      user: WRITE_USER,
      body,
    })
    assertErrorResponse(blocked, [403])
  }
  assert.equal(
    findCalls(privateConfigFixture.calls, 'upsertExternalSystem').length,
    0,
    'integration:write cannot set or clear any private external-system config',
  )
  const adminPrivateUpdate = await invoke(privateConfigRoutes, 'POST', '/api/integration/external-systems', {
    user: ADMIN_USER,
    body: privateConfigBodies[0],
  })
  assertOkResponse(adminPrivateUpdate, 201)
  assert.equal(
    findCalls(privateConfigFixture.calls, 'upsertExternalSystem').length,
    1,
    'integration:admin can persist the trusted private config',
  )
  const privateCallsAfterAdmin = findCalls(privateConfigFixture.calls, 'upsertExternalSystem').length
  const tenantlessPrivate = await invoke(privateConfigRoutes, 'POST', '/api/integration/external-systems', {
    user: TENANTLESS_ADMIN,
    body: { ...privateConfigBodies[0], tenantId: 'tenant_other' },
  })
  assertErrorResponse(tenantlessPrivate, [400, 403])
  assert.equal(tenantlessPrivate.body.error.code, 'TENANT_REQUIRED')
  const mismatchedPrivate = await invoke(privateConfigRoutes, 'POST', '/api/integration/external-systems', {
    user: ADMIN_USER,
    body: { ...privateConfigBodies[0], tenantId: 'tenant_other' },
  })
  assertErrorResponse(mismatchedPrivate, [403])
  assert.equal(mismatchedPrivate.body.error.code, 'TENANT_MISMATCH')
  const queryMismatchPrivate = await invoke(privateConfigRoutes, 'POST', '/api/integration/external-systems', {
    user: ADMIN_USER,
    query: { tenantId: 'tenant_other' },
    body: privateConfigBodies[0],
  })
  assertErrorResponse(queryMismatchPrivate, [403])
  assert.equal(queryMismatchPrivate.body.error.code, 'TENANT_MISMATCH')
  assert.equal(
    findCalls(privateConfigFixture.calls, 'upsertExternalSystem').length,
    privateCallsAfterAdmin,
    'tenantless or mismatched private-policy mutation never reaches the registry',
  )
  const sameTenantPrivate = await invoke(privateConfigRoutes, 'POST', '/api/integration/external-systems', {
    user: ADMIN_USER,
    body: { ...privateConfigBodies[0], tenantId: 'tenant_1' },
  })
  assertOkResponse(sameTenantPrivate, 201)
  const sameTenantCalls = findCalls(privateConfigFixture.calls, 'upsertExternalSystem')
  const sameTenantCall = sameTenantCalls[sameTenantCalls.length - 1]
  assert.equal(sameTenantCall[1].tenantId, 'tenant_1', 'explicit same-tenant carrier is compatibility-only')

  let res = await invoke(routes, 'GET', '/api/integration/external-systems', {
    user: READ_USER,
    query: {
      workspaceId: 'workspace_1',
      kind: 'erp',
      status: 'active',
      limit: '25',
      offset: '2',
    },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(res.body.data.map((item) => item.id), ['sys_1'])
  assert.deepEqual(findCall(calls, 'listExternalSystems')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'erp',
    status: 'active',
    limit: 25,
    offset: 2,
  })

  res = await invoke(routes, 'POST', '/api/integration/external-systems', {
    user: WRITE_USER,
    body: {
      id: 'sys_2',
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      name: 'Kingdee K3',
      kind: 'erp',
      role: 'target',
      status: 'active',
      credentials: { token: 'secret' },
    },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.id, 'sys_2')
  assert.deepEqual(findCall(calls, 'upsertExternalSystem')[1], {
    id: 'sys_2',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'Kingdee K3',
    kind: 'erp',
    role: 'target',
    status: 'active',
    credentials: { token: 'secret' },
    // P2-A: the route attaches the AUTHENTICATED principal (never a body value) so the
    // registry can validate + attribute a config.dataSourceId binding.
    principal: 'user_write',
    runAs: 'user',
  })

  const canonicalSqlBody = {
    id: 'sys_sql_canonical',
    workspaceId: 'workspace_1',
    name: 'Canonical SQL source',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    connectionId: 'connection_1',
    config: { schema: 'dbo' },
  }
  const canonicalSqlCallCount = findCalls(calls, 'upsertExternalSystem').length
  res = await invoke(routes, 'POST', '/api/integration/external-systems', {
    user: WRITE_USER,
    body: canonicalSqlBody,
  })
  assertOkResponse(res, 201)
  assert.deepEqual(findCalls(calls, 'upsertExternalSystem')[canonicalSqlCallCount][1], {
    ...canonicalSqlBody,
    principal: 'user_write',
    runAs: 'user',
    tenantId: 'tenant_1',
  }, 'integration:write may author a canonical SQL binding in its authenticated tenant')

  const readOnlyCanonicalSql = await invoke(routes, 'POST', '/api/integration/external-systems', {
    user: READ_USER,
    body: canonicalSqlBody,
  })
  assertErrorResponse(readOnlyCanonicalSql, [403])
  assert.equal(
    findCalls(calls, 'upsertExternalSystem').length,
    canonicalSqlCallCount + 1,
    'integration:read never reaches canonical SQL binding persistence',
  )

  const crossTenantCanonicalSql = await invoke(routes, 'POST', '/api/integration/external-systems', {
    user: WRITE_USER,
    body: { ...canonicalSqlBody, tenantId: 'tenant_other' },
  })
  assertErrorResponse(crossTenantCanonicalSql, [403])
  assert.equal(crossTenantCanonicalSql.body.error.code, 'TENANT_MISMATCH')
  assert.equal(
    findCalls(calls, 'upsertExternalSystem').length,
    canonicalSqlCallCount + 1,
    'request-body tenant steering never reaches canonical SQL binding persistence',
  )

  res = await invoke(routes, 'GET', '/api/integration/external-systems/:id', {
    user: READ_USER,
    params: { id: 'sys_2' },
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.id, 'sys_2')
  assert.deepEqual(findCall(calls, 'getExternalSystem')[1], {
    id: 'sys_2',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
  })

  res = await invoke(routes, 'DELETE', '/api/integration/external-systems/:id', {
    user: WRITE_USER,
    params: { id: 'sys_2' },
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.deleted, true)
  assert.equal(res.body.data.system.id, 'sys_2')
  assert.deepEqual(findCall(calls, 'deleteExternalSystem')[1], {
    id: 'sys_2',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
  })

  res = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'sys_2' },
    query: { workspaceId: 'workspace_1' },
    body: { path: '/health' },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(findCall(calls, 'getExternalSystemForAdapter')[1], {
    id: 'sys_2',
    principal: 'user_write',
    runAs: 'user',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
  })
  assert.deepEqual(findCall(calls, 'createAdapter')[1].credentials, { bearerToken: 'secret-token' })
  assert.equal(res.body.data.ok, true)
  assert.equal(res.body.data.credentials, undefined, 'test response does not leak credentials')
  assert.equal(res.body.data.system.credentials, undefined, 'test response system does not leak credentials')
  assert.equal(res.body.data.system.credentialsEncrypted, undefined, 'test response system does not leak ciphertext')
  const statusUpdates = findCalls(calls, 'upsertExternalSystem')
  assert.equal(statusUpdates.length, 3, 'two external system creates plus test status update were persisted')
  const testStatusUpdate = statusUpdates[statusUpdates.length - 1][1]
  assert.deepEqual(testStatusUpdate, {
    id: 'sys_2',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    projectId: 'project_1',
    name: 'K3 WISE',
    kind: 'erp',
    role: 'target',
    status: 'active',
    expectedStatus: 'active',
    lastTestedAt: testStatusUpdate.lastTestedAt,
    lastError: null,
  })
  assert.ok(!Number.isNaN(Date.parse(testStatusUpdate.lastTestedAt)), 'test status update stores ISO timestamp')

  calls.length = 0
  const { routes: conflictRoutes } = mountRoutes(createMockServices({
    externalSystemRegistry: {
      async deleteExternalSystem(input) {
        calls.push(['deleteExternalSystem', input])
        const error = new Error('external system is used by pipelines')
        error.name = 'ExternalSystemConflictError'
        error.details = {
          referencedPipelineCount: 2,
          sourcePipelineCount: 1,
          targetPipelineCount: 1,
        }
        throw error
      },
    },
  }).services)
  const conflict = await invoke(conflictRoutes, 'DELETE', '/api/integration/external-systems/:id', {
    user: WRITE_USER,
    params: { id: 'sys_referenced' },
    query: { workspaceId: 'workspace_1' },
  })
  assertErrorResponse(conflict, [409])
  assert.equal(conflict.body.error.code, 'ExternalSystemConflictError')
  assert.equal(conflict.body.error.details.referencedPipelineCount, 2)
}

async function testExternalSystemUpsertPreservesObjectSchema() {
  // A4 route-fidelity probe (isolated harness): the HTTP upsert route MUST forward
  // config.objects.material.schema (incl. each field's reference.identifier) verbatim —
  // not strip it via route / requestBody / scopedInput / response path. The store + get +
  // sanitize round-trip is covered separately by external-systems.test.cjs §7e (O4).
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)
  const refSchema = [
    { name: 'FBaseUnitID', type: 'reference', reference: { identifier: 'FNumber' } },
    { name: 'FAcctID', type: 'reference', reference: { identifier: 'FID' } },
  ]
  const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
    user: WRITE_USER,
    body: {
      id: 'sys_ref_schema',
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      name: 'K3 WISE ref-schema',
      kind: 'erp:k3-wise-webapi',
      role: 'target',
      status: 'active',
      config: { objects: { material: { schema: refSchema } } },
    },
  })
  assertOkResponse(res, 201)
  const forwarded = findCall(calls, 'upsertExternalSystem')
  assert.ok(forwarded, 'route forwarded the upsert to the store')
  assert.deepEqual(forwarded[1].config.objects.material.schema, refSchema,
    'A4 route fidelity: config.objects.material.schema (incl. per-field reference.identifier) forwarded verbatim, not stripped')
  assert.equal(res.body.data.config.objects.material.schema[1].reference.identifier, 'FID',
    'A4 route fidelity: response path preserves nested reference.identifier')
}

async function testExternalSystemTestPersistsFailureAndPreservesInactive() {
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          projectId: 'project_inactive',
          name: 'Inactive ERP',
          kind: 'erp',
          role: 'target',
          status: 'inactive',
          credentials: { bearerToken: 'secret-token' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async testConnection() {
            calls.push(['testConnection'])
            return { ok: false, code: 'ERP_DOWN', message: 'ERP endpoint unavailable' }
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'sys_inactive' },
    query: { workspaceId: 'workspace_1' },
  })

  assertOkResponse(res, 200)
  assert.equal(res.body.data.ok, false)
  assert.equal(res.body.data.system.status, 'inactive')
  const statusUpdate = findCall(calls, 'upsertExternalSystem')[1]
  assert.equal(statusUpdate.projectId, 'project_inactive', 'failed connection test preserves project scope')
  assert.equal(statusUpdate.status, 'inactive', 'failed test does not make a disabled system readable')
  assert.equal(statusUpdate.lastError, 'ERP endpoint unavailable')

  calls.length = 0
  services.adapterRegistry.createAdapter = (input) => {
    calls.push(['createAdapter', input])
    return {
      async testConnection() {
        calls.push(['testConnection'])
        return { ok: true, status: 200 }
      },
    }
  }

  const success = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'sys_inactive' },
    query: { workspaceId: 'workspace_1' },
  })

  assertOkResponse(success, 200)
  assert.equal(success.body.data.ok, true)
  const inactiveUpdate = findCall(calls, 'upsertExternalSystem')[1]
  assert.equal(inactiveUpdate.projectId, 'project_inactive', 'successful connection test preserves project scope')
  assert.equal(inactiveUpdate.status, 'inactive', 'successful test does not activate inactive systems')
  assert.equal(inactiveUpdate.lastError, null)

  // Disabled while an active system was being tested: the first write is refused, the second leaves status alone.
  const writes = []
  const registry = {
    async getExternalSystemForAdapter(input) {
      return { id: input.id, tenantId: input.tenantId, workspaceId: null, projectId: null, name: 'ERP', kind: 'erp', role: 'target', status: 'active' }
    },
    async upsertExternalSystem(input) {
      writes.push(input)
      if (writes.length === 1) throw Object.assign(new Error('changed'), { code: 'EXTERNAL_SYSTEM_CHANGED_MEANWHILE' })
      return { id: input.id, status: 'inactive' }
    },
  }
  const raced = createMockServices({
    externalSystemRegistry: registry,
    adapterRegistry: { createAdapter: () => ({ async testConnection() { return { ok: true } } }) },
  })
  const disabled = await invoke(mountRoutes(raced.services).routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER, params: { id: 'sys_raced' },
  })
  assertOkResponse(disabled, 200)
  assert.deepEqual(writes.map(({ status, expectedStatus }) => [status, expectedStatus]), [['active', 'active'], [undefined, undefined]])
  assert.equal(writes[1].lastError, null)
}

async function testExternalSystemTestClearsErrorToActiveOnSuccess() {
  // #2223 recovery: a source that went to `error` (e.g. the Bridge Agent was down) returns to `active`
  // on a successful retest — the symmetric lock to inactive-preservation above (error clears; inactive
  // does NOT auto-activate).
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          projectId: 'project_err',
          name: 'Recovered Source',
          kind: 'erp',
          role: 'source',
          status: 'error',
          credentials: { bearerToken: 'secret-token' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async testConnection() {
            calls.push(['testConnection'])
            return { ok: true, status: 200 }
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'sys_err' },
    query: { workspaceId: 'workspace_1' },
  })

  assertOkResponse(res, 200)
  assert.equal(res.body.data.ok, true)
  assert.equal(res.body.data.system.status, 'active', 'a successful retest clears error → active')
  const update = findCall(calls, 'upsertExternalSystem')[1]
  assert.equal(update.status, 'active', 'recovery persists status=active')
  assert.equal(update.lastError, null, 'recovery clears lastError')
}

async function testExternalSystemTestRequiresSavedSystem() {
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        const error = new Error('external system not found')
        error.name = 'ExternalSystemNotFoundError'
        throw error
      },
    },
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async testConnection() {
            calls.push(['testConnection'])
            return { ok: true, status: 200 }
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'missing_sys' },
    query: { workspaceId: 'workspace_1' },
    body: {
      name: 'Unsaved K3 draft',
      kind: 'erp:k3-wise-webapi',
      config: { baseUrl: 'https://draft.example.test/K3API/' },
      credentials: { username: 'draft-user', password: 'draft-password', acctId: 'AIS_DRAFT' },
    },
  })

  assertErrorResponse(res, [404])
  assert.deepEqual(findCall(calls, 'getExternalSystemForAdapter')[1], {
    id: 'missing_sys',
    principal: 'user_write',
    runAs: 'user',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
  })
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'missing systems do not instantiate adapters')
  assert.equal(findCalls(calls, 'testConnection').length, 0, 'missing systems do not run connection tests')
  assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'request body drafts are not persisted by test route')
}

async function testExternalSystemTestOfASqlConnectionIsForItsOwner() {
  const OWNER_KEYS = { 'data-source:sql-readonly': 'dataSourceOwnerId', http: 'connectionOwnerId' }
  const test = async (user, kind, ownerId) => {
    const row = { kind, config: ownerId ? { [OWNER_KEYS[kind]]: ownerId } : {} }
    const { calls, services } = createMockServices({
      externalSystemRegistry: {
        async getExternalSystemAdapterConfig(input) { return { id: input.id, ...row } },
        async getExternalSystemForAdapter(input) {
          calls.push(['getExternalSystemForAdapter', input])
          return { id: input.id, tenantId: input.tenantId, workspaceId: null, projectId: null, name: 'ERP', role: 'source', status: 'active', ...row }
        },
      },
    })
    const res = await invoke(mountRoutes(services).routes, 'POST', '/api/integration/external-systems/:id/test', { user, params: { id: 'sys_sql' } })
    return { res, calls: calls.map(([name]) => name) }
  }
  const SQL = 'data-source:sql-readonly'
  for (const user of [WRITE_USER, ADMIN_USER]) {
    const { res, calls } = await test(user, SQL, 'user_other')
    assertErrorResponse(res, [403])
    assert.equal(res.body.error.code, 'CONNECTION_TEST_OWNER_ONLY')
    for (const name of ['getExternalSystemForAdapter', 'createAdapter', 'upsertExternalSystem']) {
      assert.ok(!calls.includes(name), `${name} must not run for ${user.id}`)
    }
  }
  for (const [kind, ownerId] of [[SQL, WRITE_USER.id], [SQL, undefined], ['http', 'user_other']]) {
    const { res, calls } = await test(WRITE_USER, kind, ownerId)
    assertOkResponse(res, 200)
    assert.ok(calls.includes('upsertExternalSystem'), `${kind} owned by ${ownerId}: the result is stored`)
  }
}

async function testExternalSystemTestRedactsAdapterResultSecrets() {
  const { calls, services } = createMockServices({
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async testConnection() {
            calls.push(['testConnection'])
            return {
              ok: false,
              code: 'ERP_DOWN',
              message: 'failed https://user:pass@k3.example.test/K3API?access_token=live-token-123456 with Bearer liveBearerToken123456',
              raw: {
                credentials: { password: 'raw-password-secret' },
                headers: { Authorization: 'Bearer rawAuthorizationToken123456' },
              },
              headers: {
                Cookie: 'JSESSIONID=raw-session-secret',
              },
            }
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'sys_secret_result' },
    query: { workspaceId: 'workspace_1' },
  })

  assertOkResponse(res, 200)
  assert.equal(res.body.data.ok, false)
  assert.equal(res.body.data.raw, undefined, 'test response does not echo adapter raw payload')
  assert.equal(res.body.data.headers, undefined, 'test response does not echo adapter debug headers')
  const serialized = JSON.stringify(res.body)
  assert.equal(serialized.includes('raw-password-secret'), false)
  assert.equal(serialized.includes('rawAuthorizationToken123456'), false)
  assert.equal(serialized.includes('live-token-123456'), false)
  assert.equal(serialized.includes('liveBearerToken123456'), false)
  assert.match(res.body.data.message, /access_token=\[redacted\]/)
  assert.match(res.body.data.message, /Bearer \[redacted\]/)

  const statusUpdate = findCall(calls, 'upsertExternalSystem')[1]
  assert.equal(statusUpdate.status, 'error')
  assert.equal(statusUpdate.lastError.includes('live-token-123456'), false)
  assert.equal(statusUpdate.lastError.includes('liveBearerToken123456'), false)
}

async function testDiscoveryRoutes() {
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Bidirectional CRM',
          kind: 'http',
          role: 'bidirectional',
          config: {
            documentTemplates: [
              {
                id: 'custom.supplier.v1',
                version: '2026.05.v1',
                object: 'supplier',
                label: 'Supplier',
                endpointPath: '/api/suppliers/save',
                bodyKey: 'Data',
                schema: [
                  { name: 'FNumber', label: 'Supplier code', type: 'string', required: true },
                  { name: 'FName', label: 'Supplier name', type: 'string', required: true },
                ],
                password: 'template-secret-should-not-leak',
              },
            ],
          },
          credentials: { bearerToken: 'secret-token' },
        }
      },
    },
    adapterRegistry: {
      listAdapterKinds() {
        calls.push(['listAdapterKinds'])
        return ['http', 'erp:k3-wise-sqlserver', 'bridge:legacy-sql-readonly', 'metasheet:staging', 'metasheet:multitable', 'data-source:sql-readonly', 'data-source:sql-write-gated', 'custom:unknown']
      },
      getAdapterMetadata(kind) {
        return ADAPTER_METADATA_BY_KIND[kind]
      },
      createAdapter(input, deps) {
        calls.push(['createAdapter', input, deps])
        return {
          async testConnection() {
            calls.push(['testConnection'])
            return { ok: true }
          },
          async listObjects() {
            calls.push(['listObjects'])
            return [
              {
                name: 'customers_raw',
                label: 'Customers raw',
                operations: ['read'],
                schema: [
                  { name: 'rawName', label: 'Raw name', type: 'string' },
                ],
              },
            ]
          },
          async getSchema(input) {
            calls.push(['getSchema', input])
            return {
              object: input.object,
              fields: [
                { name: 'rawName', label: 'Raw name', type: 'string' },
                { name: 'accessToken', label: 'Token-like source field', type: 'string' },
              ],
              raw: {
                credentials: { password: 'schema-secret-should-not-leak' },
              },
            }
          },
        }
      },
    },
  })
  const { routes, registered } = mountRoutes(services)

  assert.ok(registered.includes('GET /api/integration/adapters'), 'adapter discovery route registered')
  assert.ok(registered.includes('GET /api/integration/external-systems/:id/objects'), 'object discovery route registered')
  assert.ok(registered.includes('GET /api/integration/external-systems/:id/schema'), 'schema discovery route registered')

  let res = await invoke(routes, 'GET', '/api/integration/adapters', {
    user: READ_USER,
  })
  assertOkResponse(res, 200)
  const sqlMetadata = res.body.data.find((adapter) => adapter.kind === 'erp:k3-wise-sqlserver')
  assert.equal(sqlMetadata.label, 'K3 WISE SQL Server Channel')
  assert.equal(sqlMetadata.advanced, true, 'SQL Server channel is marked as advanced')
  assert.deepEqual(sqlMetadata.guardrails, {
    read: {
      requiresTableAllowlist: true,
      allowlistKeys: ['readTables', 'allowedTables'],
    },
    // E4 / G-4 PARITY (20260901). This used to publish `requiresMiddleTableMode: true` plus a
    // `middle-table` write mode and a write allowlist — i.e. the public adapter listing told an
    // integrator that configuring the channel a particular way made K3 SQL writes work. It did,
    // and that was the doctrine gap. `erp:k3-wise-sqlserver` is now a subject of the permanent
    // K3 external-write ban, so the listing states a refusal instead of a recipe. The READ
    // guardrail above is deliberately unchanged: the read path is legitimate and in use.
    write: {
      permanentlyRefused: true,
      refusalCode: 'K3_WISE_EXTERNAL_WRITE_DISABLED',
      authority: 'E4',
    },
    ui: {
      hiddenByDefault: true,
      normalUiDirectCoreTableWrites: false,
    },
  })
  const bridgeMetadata = res.body.data.find((adapter) => adapter.kind === 'bridge:legacy-sql-readonly')
  assert.equal(bridgeMetadata.label, 'Readonly Bridge Agent')
  assert.equal(bridgeMetadata.advanced, true, 'Bridge Agent source is marked as advanced')
  assert.deepEqual(bridgeMetadata.roles, ['source'])
  assert.deepEqual(bridgeMetadata.supports, ['testConnection', 'listObjects', 'getSchema', 'read'])
  assert.deepEqual(bridgeMetadata.guardrails.read, {
    localhostOnly: true,
    requiresObjectAllowlist: true,
    maxPreviewLimit: 20,
    noRawSql: true,
    dryRunFriendly: true,
  })
  assert.deepEqual(bridgeMetadata.guardrails.write, { supported: false })
  assert.deepEqual(bridgeMetadata.guardrails.ui, {
    hiddenByDefault: true,
    recommendedForLegacySqlBridge: true,
  })
  const stagingMetadata = res.body.data.find((adapter) => adapter.kind === 'metasheet:staging')
  assert.equal(stagingMetadata.label, 'MetaSheet staging multitable')
  assert.equal(stagingMetadata.advanced, false, 'MetaSheet staging source is not hidden as advanced')
  assert.deepEqual(stagingMetadata.roles, ['source'])
  assert.deepEqual(stagingMetadata.supports, ['testConnection', 'listObjects', 'getSchema', 'read'])
  assert.deepEqual(stagingMetadata.guardrails.read, {
    hostOwned: true,
    dryRunFriendly: true,
    noExternalNetwork: true,
  })
  assert.deepEqual(stagingMetadata.guardrails.write, { supported: false })
  const multitableMetadata = res.body.data.find((adapter) => adapter.kind === 'metasheet:multitable')
  assert.equal(multitableMetadata.label, 'MetaSheet multitable')
  assert.equal(multitableMetadata.advanced, false)
  assert.deepEqual(multitableMetadata.roles, ['target'])
  assert.deepEqual(multitableMetadata.supports, ['testConnection', 'listObjects', 'getSchema', 'upsert'])
  assert.deepEqual(multitableMetadata.guardrails.write, {
    hostOwned: true,
    pluginScopedSheetsOnly: true,
    supportsAppend: true,
    supportsUpsertByKey: true,
  })
  const dataSourceMetadata = res.body.data.find((adapter) => adapter.kind === 'data-source:sql-readonly')
  assert.equal(dataSourceMetadata.label, 'Read-only SQL data source')
  assert.equal(dataSourceMetadata.advanced, true)
  assert.equal(dataSourceMetadata.readSetup, 'sql_table')
  assert.deepEqual(dataSourceMetadata.roles, ['source'], 'data-source:sql-readonly is source-only (NOT source/target/bidirectional)')
  assert.deepEqual(dataSourceMetadata.supports, ['testConnection', 'listObjects', 'getSchema', 'read'], 'data-source:sql-readonly supports has no upsert')
  assert.equal(dataSourceMetadata.supports.includes('upsert'), false, 'data-source:sql-readonly never advertises upsert')
  assert.deepEqual(dataSourceMetadata.guardrails.write, { supported: false }, 'data-source:sql-readonly write is unsupported')
  const writeGatedMetadata = res.body.data.find((adapter) => adapter.kind === 'data-source:sql-write-gated')
  assert.equal(writeGatedMetadata.label, 'Write-gated SQL data source')
  assert.equal(writeGatedMetadata.advanced, true)
  assert.deepEqual(writeGatedMetadata.roles, ['target'], 'write-gated SQL data source is target-only')
  assert.deepEqual(writeGatedMetadata.supports, ['testConnection', 'listObjects', 'getSchema'], 'C6-1 is latent: no upsert is advertised before token-bound apply')
  assert.equal(writeGatedMetadata.supports.includes('upsert'), false, 'C6 target must not advertise pipeline upsert in C6-1')
  assert.deepEqual(writeGatedMetadata.guardrails.read, { supported: false })
  assert.deepEqual(writeGatedMetadata.guardrails.write, {
    c6TokenBoundApplyRequired: true,
    requiresWritableDataSource: true,
    requiresGenericQueryDisabled: true,
    noRawSql: true,
    deleteSupported: false,
    upsertRuntimeAvailable: false,
  })
  assert.deepEqual(writeGatedMetadata.guardrails.ui, {
    hiddenByDefault: true,
    serverConfiguredOnly: true,
  })
  const unknownMetadata = res.body.data.find((adapter) => adapter.kind === 'custom:unknown')
  assert.equal(unknownMetadata.label, 'custom:unknown')
  assert.equal(unknownMetadata.advanced, false)
  assert.equal(unknownMetadata.guardrails, undefined)
  res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/objects', {
    user: READ_USER,
    params: { id: 'crm_1' },
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(findCall(calls, 'getExternalSystemForAdapter')[1], {
    id: 'crm_1',
    principal: 'user_read',
    runAs: 'user',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
  })
  assert.deepEqual(res.body.data.map((object) => object.name), ['customers_raw', 'supplier'])
  const supplierObject = res.body.data.find((object) => object.name === 'supplier')
  assert.equal(supplierObject.id, 'custom.supplier.v1')
  assert.equal(supplierObject.label, 'Supplier')
  assert.equal(supplierObject.object, 'supplier')
  assert.equal(supplierObject.source, 'documentTemplate')
  assert.deepEqual(supplierObject.operations, ['upsert'])
  assert.equal(supplierObject.template.bodyKey, 'Data')
  assert.equal(supplierObject.template.id, 'custom.supplier.v1')
  assert.equal(supplierObject.template.endpointPath, '/api/suppliers/save')
  assert.equal(JSON.stringify(res.body).includes('template-secret-should-not-leak'), false)
  assert.equal(JSON.stringify(res.body).includes('secret-token'), false)
  // C2b: the objects route runs the adapter AS the request user — the owner principal is threaded
  // into createAdapter (so the data-source:sql-readonly bridge's facade authorizes), and it is the
  // request user, NOT a system/admin fallback.
  assert.deepEqual(findCall(calls, 'createAdapter')[2], { principal: 'user_read' }, 'objects route threads the request principal to createAdapter')

  calls.length = 0
  res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/schema', {
    user: READ_USER,
    params: { id: 'crm_1' },
    query: { workspaceId: 'workspace_1', object: 'customers_raw' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.object, 'customers_raw')
  assert.deepEqual(findCall(calls, 'getSchema')[1], { object: 'customers_raw' })
  assert.equal(JSON.stringify(res.body).includes('schema-secret-should-not-leak'), false)
  assert.equal(res.body.data.raw.credentials, '[redacted]')
  assert.deepEqual(findCall(calls, 'createAdapter')[2], { principal: 'user_read' }, 'schema route threads the request principal to createAdapter')

  calls.length = 0
  res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/schema', {
    user: READ_USER,
    params: { id: 'crm_1' },
    query: { workspaceId: 'workspace_1', object: 'supplier' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.object, 'supplier')
  assert.deepEqual(res.body.data.fields.map((field) => field.name), ['FNumber', 'FName'])
  assert.equal(findCalls(calls, 'getSchema').length, 0, 'template schema does not call adapter getSchema')

  const missingObject = await invoke(routes, 'GET', '/api/integration/external-systems/:id/schema', {
    user: READ_USER,
    params: { id: 'crm_1' },
    query: { workspaceId: 'workspace_1' },
  })
  assert.equal(missingObject.statusCode, 400)
  assert.equal(missingObject.body.error.code, 'OBJECT_REQUIRED')
}

async function testDiscoveryObjectsRouteDoesNotDefaultTruncateAdapterObjects() {
  const largeObjects = Array.from({ length: 109 }, (_, index) => ({
    name: index === 87 ? 'stockorder.stock_info' : `stockorder.table_${String(index + 1).padStart(3, '0')}`,
    label: `table ${index + 1}`,
    operations: ['read'],
    accessToken: index === 0 ? 'secret-token-should-not-leak' : undefined,
  }))
  const { services } = createMockServices({
    adapterRegistry: {
      createAdapter() {
        return {
          async listObjects() {
            return largeObjects
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/objects', {
    user: READ_USER,
    params: { id: 'mysql_bridge_1' },
    query: { workspaceId: 'workspace_1' },
  })

  assertOkResponse(res, 200)
  assert.equal(res.body.data.length, 109, 'object discovery returns the full metadata list, not the default 50-item redaction cap')
  assert.ok(
    res.body.data.some((object) => object.name === 'stockorder.stock_info'),
    'business tables beyond the first 50 stay discoverable',
  )
  assert.equal(
    res.body.data.some((object) => typeof object === 'string' && object.includes('more items truncated')),
    false,
    'object discovery does not include the default array truncation marker',
  )
  assert.equal(JSON.stringify(res.body).includes('secret-token-should-not-leak'), false, 'object metadata still runs through redaction')
  assert.equal(res.body.data[0].accessToken, '[redacted]')
}

async function testDiscoveryRoutesRejectUnknownSystem() {
  const { calls, services } = createMockServices()
  services.externalSystemRegistry.getExternalSystemForAdapter = async (input) => {
    calls.push(['getExternalSystemForAdapter', input])
    const error = new Error('external system missing')
    error.name = 'ExternalSystemNotFoundError'
    throw error
  }
  const { routes } = mountRoutes(services)

  let res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/objects', {
    user: READ_USER,
    params: { id: 'missing_sys' },
    query: { workspaceId: 'workspace_1' },
  })
  assert.equal(res.statusCode, 404)
  assert.equal(res.body.error.code, 'ExternalSystemNotFoundError')
  assert.deepEqual(findCall(calls, 'getExternalSystemForAdapter')[1], {
    id: 'missing_sys',
    principal: 'user_read',
    runAs: 'user',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
  })
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'unknown system does not create an adapter')

  calls.length = 0
  res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/schema', {
    user: READ_USER,
    params: { id: 'missing_sys' },
    query: { workspaceId: 'workspace_1', object: 'material' },
  })
  assert.equal(res.statusCode, 404)
  assert.equal(res.body.error.code, 'ExternalSystemNotFoundError')
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'unknown system schema lookup does not create an adapter')
}

// #2205 legibility nit: a `data-source:sql-readonly` external system EXISTS, but its bound data
// source (config.dataSourceId) is deleted / not-visible to the principal — so the host facade
// (assertAccess / getDataSource) rejects with a uniform "not found". On the entity machine this
// reached the plugin host as a plain Error (name='Error'), not the TS facade's named class, so the
// route must classify the DATA SOURCE message itself: clean 422, NOT 500, and UNIFORM (no existence
// leak between deleted-vs-not-mine).
async function testBridgeDanglingDataSourceMapsTo4xxNot500() {
  // The exact uniform wording DataSourceManager.assertAccess + getDataSource throw — re-raised
  // verbatim by the facade wrapper; identical for "deleted" and "not yours" → no existence leak.
  const UNIFORM_NOT_FOUND = "Data source with id 'ds_gone' not found"
  const danglingError = () => {
    // Deliberately plain Error: this is the actual runtime failure shape reported in #2250.
    // A test that only throws a named DataSourceUnavailableError is a fixture, not a wire lock.
    return new Error(UNIFORM_NOT_FOUND)
  }

  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Read-only SQL bridge',
          kind: 'data-source:sql-readonly',
          role: 'source',
          // No documentTemplates: the schema route must NOT fall back to a template and mask the
          // dangling-source 422 with a 200.
          config: { dataSourceId: 'ds_gone' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(input, deps) {
        calls.push(['createAdapter', input, deps])
        return {
          // Both discovery methods route through the host facade, which throws on a dangling bind.
          async listObjects() {
            calls.push(['listObjects'])
            throw danglingError()
          },
          async getSchema(schemaInput) {
            calls.push(['getSchema', schemaInput])
            throw danglingError()
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  // objects route
  let res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/objects', {
    user: READ_USER,
    params: { id: 'sql_bridge_1' },
    query: { workspaceId: 'workspace_1' },
  })
  assert.notEqual(res.statusCode, 500, 'a dangling data-source binding is a config error, not a 500')
  assert.equal(res.statusCode, 422, 'objects route maps the dangling-source not-found to 422')
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'DATA_SOURCE_NOT_FOUND', 'distinct code (NOT ExternalSystemNotFoundError) — the system exists, its bound source does not')
  // No-existence-leak: the message is the uniform "not found", unchanged from the facade — it does
  // not reveal whether the source was deleted or simply not owned by this principal.
  assert.equal(res.body.error.message, UNIFORM_NOT_FOUND, 'message stays the uniform not-found (no existence leak)')
  assert.ok(findCall(calls, 'listObjects'), 'objects route reached the adapter (the facade is where it failed)')

  // schema route — same dangling source, same uniform 422 surface (no leak divergence)
  calls.length = 0
  res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/schema', {
    user: READ_USER,
    params: { id: 'sql_bridge_1' },
    query: { workspaceId: 'workspace_1', object: 'public.customers' },
  })
  assert.notEqual(res.statusCode, 500, 'schema route also avoids 500 for a dangling source')
  assert.equal(res.statusCode, 422, 'schema route maps the dangling-source not-found to 422')
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'DATA_SOURCE_NOT_FOUND')
  assert.equal(res.body.error.message, UNIFORM_NOT_FOUND, 'schema route keeps the identical uniform message (no leak)')
  assert.ok(findCall(calls, 'getSchema'), 'schema route reached the adapter getSchema')
}

async function testDocumentTemplateValidation() {
  const cases = [
    {
      name: 'missing id',
      template: { label: 'Supplier', object: 'supplier', schema: [{ name: 'FNumber' }] },
      field: 'config.documentTemplates[0].id',
    },
    {
      name: 'missing label',
      template: { id: 'custom.supplier.v1', object: 'supplier', schema: [{ name: 'FNumber' }] },
      field: 'config.documentTemplates[0].label',
    },
    {
      name: 'missing object',
      template: { id: 'custom.supplier.v1', label: 'Supplier', targetObject: 'supplier', schema: [{ name: 'FNumber' }] },
      field: 'config.documentTemplates[0].object',
    },
  ]

  for (const { name, template, field } of cases) {
    const { services } = createMockServices({
      externalSystemRegistry: {
        async getExternalSystemForAdapter(input) {
          return {
            id: input.id,
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            name: 'Template Host',
            kind: 'http',
            role: 'bidirectional',
            config: {
              documentTemplates: [template],
            },
          }
        },
      },
      adapterRegistry: {
        createAdapter() {
          return {
            async listObjects() {
              return []
            },
          }
        },
      },
    })
    const { routes } = mountRoutes(services)

    const res = await invoke(routes, 'GET', '/api/integration/external-systems/:id/objects', {
      user: READ_USER,
      params: { id: `template_${name.replace(/\s+/g, '_')}` },
      query: { workspaceId: 'workspace_1' },
    })

    assert.equal(res.statusCode, 400, `${name} should reject with 400`)
    assert.equal(res.body.error.code, 'INVALID_DOCUMENT_TEMPLATE')
    assert.equal(res.body.error.details.field, field)
  }
}

async function testPipelineRoutes() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)

  let res = await invoke(routes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: {
      workspaceId: 'workspace_1',
      status: 'active',
      sourceSystemId: 'plm_1',
      targetSystemId: 'sys_1',
      limit: '10',
      offset: '2',
    },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(res.body.data.map((item) => item.id), ['pipe_1'])
  assert.deepEqual(findCall(calls, 'listPipelines')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    status: 'active',
    sourceSystemId: 'plm_1',
    targetSystemId: 'sys_1',
    limit: 10,
    offset: 2,
  })

  res = await invoke(routes, 'POST', '/api/integration/pipelines', {
    user: WRITE_USER,
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      name: 'Material sync v2',
      sourceSystemId: 'plm_1',
      sourceObject: 'materials',
      targetSystemId: 'sys_1',
      targetObject: 'BD_MATERIAL',
      status: 'active',
      fieldMappings: [],
      createdBy: 'spoofed_actor',
    },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.name, 'Material sync v2')
  assert.equal(findCall(calls, 'upsertPipeline')[1].createdBy, 'user_write')

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      mode: 'manual',
      allowInactive: true,
      sourceRecords: [{ code: 'spoofed' }],
      triggeredBy: 'spoofed',
      details: { unsafe: true },
    },
  })
  assertOkResponse(res, 202)
  const runCall = findCalls(calls, 'runPipeline')[0]
  assert.deepEqual(runCall[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    mode: 'manual',
    pipelineId: 'pipe_1',
    triggeredBy: 'api',
    runAs: 'user',
    operatorId: 'user_write',
  })
  assert.equal('allowInactive' in runCall[1], false)
  assert.equal('sourceRecords' in runCall[1], false)
  assert.equal('details' in runCall[1], false)

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/dry-run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      mode: 'manual',
      sampleLimit: 2,
    },
  })
  assertOkResponse(res, 200)
  const dryRunCall = findCalls(calls, 'runPipeline')[1]
  assert.equal(dryRunCall[1].pipelineId, 'pipe_1')
  assert.equal(dryRunCall[1].triggeredBy, 'api')
  assert.equal(dryRunCall[1].runAs, 'user')
  assert.equal(dryRunCall[1].dryRun, true)
  assert.equal(dryRunCall[1].sampleLimit, 2)
  assert.equal(res.body.data.metrics.rowsWritten, 0, 'dry-run response does not report target writes')

  // --- run mode validation: only run-ledger modes exposed to users pass ---
  for (const goodMode of ['manual', 'incremental', 'full']) {
    const modeRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', {
      user: WRITE_USER,
      params: { id: 'pipe_1' },
      body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', mode: goodMode },
    })
    assertOkResponse(modeRes, 202)
    assert.equal(findCalls(calls, 'runPipeline').at(-1)[1].mode, goodMode)
  }

  // internal-only, scheduler trigger labels, and unknown modes are rejected
  for (const badMode of ['replay', 'scheduled', 'hacker', 'MANUAL', 'Incremental', '']) {
    const modeRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', {
      user: WRITE_USER,
      params: { id: 'pipe_1' },
      body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', mode: badMode },
    })
    // empty string is treated as absent by publicRunInput (passes through)
    if (badMode === '') {
      assertOkResponse(modeRes, 202)
    } else {
      assert.equal(modeRes.statusCode, 400, `mode '${badMode}' must be rejected with 400`)
      assert.equal(modeRes.body.error.code, 'INVALID_RUN_MODE', `mode '${badMode}' must yield INVALID_RUN_MODE`)
    }
  }

  // dry-run also validates mode
  const dryModeRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/dry-run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', mode: 'replay' },
  })
  assert.equal(dryModeRes.statusCode, 400, "mode 'replay' must be rejected on dry-run too")
  assert.equal(dryModeRes.body.error.code, 'INVALID_RUN_MODE')
}

async function testPipelineExternalWriteDryRunRoute() {
  const calls = []
  const storage = createMemoryStorage()
  const sourceSystem = {
    id: 'source_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'Readonly SQL source',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    config: { dataSourceId: 'readonly-ds', object: 'public.source_items' },
  }
  const targetSystem = {
    id: 'target_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'Gated SQL target',
    kind: 'data-source:sql-write-gated',
    role: 'target',
    status: 'active',
    config: {
      dataSourceId: 'writable-ds',
      object: 'public.target_items',
      keyFields: ['externalId'],
      writableFields: ['name'],
    },
  }
  const pipeline = {
    id: 'pipe_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'C6 external write dry-run',
    status: 'active',
    sourceSystemId: sourceSystem.id,
    sourceObject: 'public.source_items',
    targetSystemId: targetSystem.id,
    targetObject: 'public.target_items',
    createdBy: 'owner-7',
    options: { source: { filters: { approvedSlice: 'PRIVATE-ROUTE-FILTER' } } },
    fieldMappings: [
      { sourceField: 'code', targetField: 'externalId' },
      { sourceField: 'name', targetField: 'name' },
    ],
  }
  const sourceReadCalls = []
  const writeCalls = { test: [], lookupByKey: [], insertRows: [], updateRows: [] }
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        if (input.id === sourceSystem.id) return { ...sourceSystem }
        return null
      },
      async getExternalSystem(input) {
        calls.push(['getExternalSystem', input])
        if (input.id === targetSystem.id) return publicTargetView(targetSystem)
        return null
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', { system, deps }])
        assert.equal(system.id, sourceSystem.id, 'external-write dry-run creates only the source adapter')
        assert.equal(deps.principal, 'owner-7', 'source adapter reads as pipeline.createdBy')
        return {
          async read(readInput) {
            sourceReadCalls.push(readInput)
            return {
              records: [{ code: 'P-001', name: 'Widget' }],
              done: true,
              nextCursor: null,
            }
          },
        }
      },
    },
    pipelineRegistry: {
      async getPipeline(input) {
        calls.push(['getPipeline', input])
        return { ...pipeline, id: input.id }
      },
    },
  })
  const dataSourceWrites = {
    async test(dataSourceId, principal) {
      writeCalls.test.push({ dataSourceId, principal })
      return {
        success: true,
        capabilityState: {
          readOnly: false,
          c6WriteTarget: true,
          genericQueryDisabled: true,
        },
      }
    },
    async lookupByKey(dataSourceId, object, key, policy, principal) {
      writeCalls.lookupByKey.push({ dataSourceId, object, key, policy, principal })
      return { data: [], metadata: {} }
    },
    async insertRows() {
      writeCalls.insertRows.push([...arguments])
      throw new Error('external-write dry-run must not insert target rows')
    },
    async updateRows() {
      writeCalls.updateRows.push([...arguments])
      throw new Error('external-write dry-run must not update target rows')
    },
  }
  const { routes } = mountRoutes(services, { storage, dataSourceWrites })

  let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.canApply, true)
  assert.equal(res.body.data.status, 'ready')
  assert.equal(typeof res.body.data.dryRunToken, 'string', 'ready dry-run returns a bearer token for the later apply slice')
  assert.equal(res.body.data.counts.add, 1)
  assert.equal(res.body.data.evidence.dryRunTokenPresent, true)
  assert.equal(storage.map.size, 1, 'route persists the dry-run token through plugin storage')
  assert.deepEqual(sourceReadCalls, [{ object: 'public.source_items', filters: { approvedSlice: 'PRIVATE-ROUTE-FILTER' }, limit: 100, cursor: null }])
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, 1, 'only the source system uses adapter-ready credential loading')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter')[0][1].id, sourceSystem.id)
  assert.equal(findCalls(calls, 'getExternalSystem').length, 1, 'target system is loaded as config only')
  assert.equal(findCalls(calls, 'getExternalSystem')[0][1].id, targetSystem.id)
  assert.deepEqual(writeCalls.test, [{ dataSourceId: 'writable-ds', principal: 'owner-7' }], 'dry-run checks the real target data-source capability state')
  assert.equal(writeCalls.lookupByKey.length, 1)
  assert.equal(writeCalls.lookupByKey[0].principal, 'owner-7', 'target lookup uses the data-source owner principal')
  assert.deepEqual(writeCalls.lookupByKey[0].policy, {
    keyFields: ['externalId'],
    writableFields: ['name'],
  })
  assert.equal(writeCalls.insertRows.length, 0, 'dry-run does not insert external rows')
  assert.equal(writeCalls.updateRows.length, 0, 'dry-run does not update external rows')
  const responseText = JSON.stringify(res.body.data)
  assert.equal(responseText.includes('P-001'), false, 'route response must not include source key values')
  assert.equal(responseText.includes('Widget'), false, 'route response must not include source field values')
  assert.equal(responseText.includes(res.body.data.dryRunToken), true, 'token is returned only in the token field')
  assert.equal(JSON.stringify(res.body.data.evidence).includes(res.body.data.dryRunToken), false, 'evidence does not expose the token')

  const callsBeforeInvalidBody = calls.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER,
    params: { id: pipeline.id },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      target: { dataSourceId: 'evil' },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'C6_WRITE_DRY_RUN_REQUEST_INVALID')
  assert.equal(calls.length, callsBeforeInvalidBody, 'client-supplied target scope is rejected before loading the pipeline')

  const callsBeforeClientInjection = calls.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER,
    params: { id: pipeline.id },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      failureInjection: { enabled: true, failWriteOrdinal: 1 },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'C6_WRITE_DRY_RUN_REQUEST_INVALID')
  assert.equal(calls.length, callsBeforeClientInjection, 'client-supplied dry-run injection control is rejected before loading the pipeline')

  const callsBeforeFilterSteering = calls.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER,
    params: { id: pipeline.id },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      filters: { approvedSlice: 'REQUEST-STEERING-SENTINEL' },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'C6_WRITE_DRY_RUN_REQUEST_INVALID')
  assert.equal(calls.length, callsBeforeFilterSteering, 'request-supplied filter steering is rejected before loading the pipeline')
  assert.equal(JSON.stringify(res.body).includes('REQUEST-STEERING-SENTINEL'), false, 'rejected request values stay out of errors')
}

async function testPipelineExternalWriteApplyRoute() {
  const calls = []
  const storage = createMemoryStorage()
  const sourceSystem = {
    id: 'source_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'Readonly SQL source',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    config: { dataSourceId: 'readonly-ds', object: 'public.source_items' },
  }
  const targetSystem = {
    id: 'target_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'Gated SQL target',
    kind: 'data-source:sql-write-gated',
    role: 'target',
    status: 'active',
    config: {
      dataSourceId: 'writable-ds',
      object: 'public.target_items',
      keyFields: ['externalId'],
      writableFields: ['name'],
    },
  }
  const pipeline = {
    id: 'pipe_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'C6 external write apply',
    status: 'active',
    sourceSystemId: sourceSystem.id,
    sourceObject: 'public.source_items',
    targetSystemId: targetSystem.id,
    targetObject: 'public.target_items',
    createdBy: 'owner-7',
    options: { source: { filters: { approvedSlice: 'fixture' } } },
    fieldMappings: [
      { sourceField: 'code', targetField: 'externalId' },
      { sourceField: 'name', targetField: 'name' },
    ],
  }
  const sourceReadCalls = []
  const writeCalls = { test: [], lookupByKey: [], insertRows: [], updateRows: [] }
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        if (input.id === sourceSystem.id) return { ...sourceSystem }
        return null
      },
      async getExternalSystem(input) {
        calls.push(['getExternalSystem', input])
        if (input.id === targetSystem.id) return publicTargetView(targetSystem)
        return null
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', { system, deps }])
        assert.equal(system.id, sourceSystem.id, 'external-write apply creates only the source adapter')
        assert.equal(deps.principal, 'owner-7', 'source adapter reads as pipeline.createdBy')
        return {
          async read(readInput) {
            sourceReadCalls.push(readInput)
            return {
              records: [
                { code: 'P-001', name: 'Widget' },
                { code: 'P-002', name: 'Gadget' },
              ],
              done: true,
              nextCursor: null,
            }
          },
        }
      },
    },
    pipelineRegistry: {
      async getPipeline(input) {
        calls.push(['getPipeline', input])
        return { ...pipeline, id: input.id }
      },
    },
  })
  const dataSourceWrites = {
    async test(dataSourceId, principal) {
      writeCalls.test.push({ dataSourceId, principal })
      return {
        success: true,
        capabilityState: {
          readOnly: false,
          c6WriteTarget: true,
          genericQueryDisabled: true,
        },
      }
    },
    async lookupByKey(dataSourceId, object, key, policy, principal) {
      writeCalls.lookupByKey.push({ dataSourceId, object, key, policy, principal })
      if (key.externalId === 'P-002') return { data: [{ externalId: 'P-002', name: 'Old Gadget' }], metadata: {} }
      return { data: [], metadata: {} }
    },
    async insertRows(dataSourceId, object, rows, policy, principal) {
      writeCalls.insertRows.push({ dataSourceId, object, rows, policy, principal })
      return { data: rows, metadata: {} }
    },
    async updateRows(dataSourceId, object, rows, policy, principal) {
      writeCalls.updateRows.push({ dataSourceId, object, rows, policy, principal })
      return { rowCount: rows.length, results: [] }
    },
  }
  const { routes, registered } = mountRoutes(services, { storage, dataSourceWrites })
  assert.ok(
    registered.includes('POST /api/integration/pipelines/:id/external-write/apply'),
    'external-write apply route registered',
  )

  const priorApplyDisabled = process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
  process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED = ' true '
  try {
    const disabled = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
      user: WRITE_USER,
      params: { id: pipeline.id },
      body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: 'must-not-be-consumed' } },
    })
    assert.equal(disabled.statusCode, 403)
    assert.equal(disabled.body.error.code, 'C6_WRITE_APPLY_DISABLED')
    assert.equal(calls.length, 0, 'deployment read-only gate refuses before loading pipeline/systems/adapters')
    assert.equal(storage.map.size, 0, 'deployment read-only gate cannot consume a token')
  } finally {
    delete process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
  }

  try {
    let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: {} },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'C6_WRITE_DRY_RUN_TOKEN_REQUIRED')
  assert.equal(calls.length, 0, 'missing token is rejected before loading pipeline/systems/adapters')

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  const token = res.body.data.dryRunToken
  assert.equal(typeof token, 'string')

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: READ_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } },
  })
  assert.equal(res.statusCode, 403, 'read-only integration user cannot apply C6 writes')
  assert.equal(writeCalls.insertRows.length, 0)
  assert.equal(writeCalls.updateRows.length, 0)

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'succeeded')
  assert.equal(res.body.data.counts.add, 1)
  assert.equal(res.body.data.counts.update, 1)
  assert.equal(res.body.data.counts.written, 2)
  assert.equal(writeCalls.insertRows.length, 1)
  assert.equal(writeCalls.updateRows.length, 1)
  assert.deepEqual(writeCalls.insertRows[0].rows, [{ externalId: 'P-001', name: 'Widget' }])
  assert.deepEqual(writeCalls.updateRows[0].rows, [{ externalId: 'P-002', name: 'Gadget' }])
  assert.equal(writeCalls.insertRows[0].principal, 'owner-7')
  assert.equal(writeCalls.updateRows[0].principal, 'owner-7')
  assert.equal(storage.map.size, 0, 'apply consumes the route dry-run token')
  assert.equal(JSON.stringify(res.body.data).includes(token), false, 'apply route never echoes the bearer token')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('P-001'), false, 'apply evidence does not include key values')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('Widget'), false, 'apply evidence does not include row values')

  const writesAfterSuccess = writeCalls.insertRows.length + writeCalls.updateRows.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'C6_WRITE_DRY_RUN_TOKEN_INVALID')
  assert.equal(writeCalls.insertRows.length + writeCalls.updateRows.length, writesAfterSuccess, 'used token cannot trigger another write')

  for (const key of ['target', 'source', 'plan', 'payload', 'failureInjection']) {
    const callsBeforeInvalidBody = calls.length
    res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
      user: WRITE_USER,
      params: { id: pipeline.id },
      body: {
        tenantId: 'tenant_1',
        workspaceId: 'workspace_1',
        confirm: { dryRunToken: 'ignored' },
        [key]: { dataSourceId: 'evil' },
      },
    })
    assert.equal(res.statusCode, 400)
    assert.equal(res.body.error.code, 'C6_WRITE_APPLY_REQUEST_INVALID')
    assert.equal(calls.length, callsBeforeInvalidBody, `client-supplied ${key} scope is rejected before loading the pipeline`)
  }

  const callsBeforeNestedConfirm = calls.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      confirm: { dryRunToken: 'ignored', target: { dataSourceId: 'evil' } },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'C6_WRITE_APPLY_REQUEST_INVALID')
  assert.equal(calls.length, callsBeforeNestedConfirm, 'nested confirm scope is rejected before loading the pipeline')

  const callsBeforeNestedInject = calls.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      confirm: { dryRunToken: 'ignored', injectFailure: true },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'C6_WRITE_APPLY_REQUEST_INVALID')
    assert.equal(calls.length, callsBeforeNestedInject, 'client-supplied injection control is rejected before loading the pipeline')
  } finally {
    if (priorApplyDisabled === undefined) delete process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
    else process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED = priorApplyDisabled
  }
}

async function testPipelineExternalWriteApplyDerivesTenantFromAuthenticatedPrincipal() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)
  const applyPath = '/api/integration/pipelines/:id/external-write/apply'
  const priorApplyDisabled = process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED

  process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED = 'true'
  try {
    const disabledTenantless = await invoke(routes, 'POST', applyPath, {
      user: TENANTLESS_ADMIN,
      params: { id: 'pipe_1' },
      body: { tenantId: 'tenant_other', confirm: { dryRunToken: 'must-not-parse-as-success' } },
    })
    assert.equal(disabledTenantless.statusCode, 403)
    assert.equal(disabledTenantless.body.error.code, 'C6_WRITE_APPLY_DISABLED')
    assert.equal(calls.length, 0, 'Apply-disable remains before tenant or body-driven I/O')
  } finally {
    delete process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
  }

  const tenantless = await invoke(routes, 'POST', applyPath, {
    user: TENANTLESS_ADMIN,
    params: { id: 'pipe_1' },
    body: { tenantId: 'tenant_other', confirm: { dryRunToken: 'must-not-reach-token-store' } },
  })
  assert.equal(tenantless.statusCode, 400)
  assert.equal(tenantless.body.error.code, 'TENANT_REQUIRED')
  assert.equal(calls.length, 0, 'tenantless role:admin Apply fails before registry/token/adapter I/O')

  for (const req of [
    { user: WRITE_USER, params: { id: 'pipe_1' }, body: { tenantId: 'tenant_other', confirm: { dryRunToken: 'ignored' } } },
    { user: WRITE_USER, params: { id: 'pipe_1' }, query: { tenantId: 'tenant_other' }, body: { confirm: { dryRunToken: 'ignored' } } },
    { user: WRITE_USER, params: { id: 'pipe_1', tenantId: 'tenant_other' }, body: { confirm: { dryRunToken: 'ignored' } } },
  ]) {
    const callsBefore = calls.length
    const mismatched = await invoke(routes, 'POST', applyPath, req)
    assert.equal(mismatched.statusCode, 403)
    assert.equal(mismatched.body.error.code, 'TENANT_MISMATCH')
    assert.equal(calls.length, callsBefore, 'mismatched tenant carrier fails before registry/token/adapter I/O')
  }

  if (priorApplyDisabled === undefined) delete process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
  else process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED = priorApplyDisabled
}

async function testPipelineExternalWriteApplyTestFailureInjectionRoute() {
  const storage = createMemoryStorage()
  const runWrites = []
  const deadLetterWrites = []
  const sourceSystem = {
    id: 'source_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    config: { dataSourceId: 'readonly-ds', object: 'public.source_items' },
  }
  const targetSystem = {
    id: 'target_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'data-source:sql-write-gated',
    role: 'target',
    status: 'active',
    config: {
      dataSourceId: 'writable-ds',
      object: 'public.target_items',
      keyFields: ['externalId'],
      writableFields: ['name'],
    },
  }
  const pipeline = {
    id: 'pipe_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'C6 test failure injection',
    status: 'active',
    sourceSystemId: sourceSystem.id,
    sourceObject: 'public.source_items',
    targetSystemId: targetSystem.id,
    targetObject: 'public.target_items',
    createdBy: 'owner-7',
    options: { source: { filters: { approvedSlice: 'fixture' } } },
    fieldMappings: [
      { sourceField: 'code', targetField: 'externalId' },
      { sourceField: 'name', targetField: 'name' },
    ],
  }
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        if (input.id === sourceSystem.id) return { ...sourceSystem }
        return null
      },
      async getExternalSystem(input) {
        if (input.id === targetSystem.id) return publicTargetView(targetSystem)
        return null
      },
    },
    adapterRegistry: {
      createAdapter() {
        return {
          async read() {
            return {
              records: [
                { code: 'P-001', name: 'Widget' },
                { code: 'P-002', name: 'Gadget' },
              ],
              done: true,
              nextCursor: null,
            }
          },
        }
      },
    },
    pipelineRegistry: {
      async getPipeline(input) {
        return { ...pipeline, id: input.id }
      },
      async createPipelineRun(input) {
        runWrites.push(['create', input])
        return {
          id: 'run_c6_test_injection',
          tenantId: input.tenantId,
          workspaceId: input.workspaceId || null,
          pipelineId: input.pipelineId,
          status: input.status,
          mode: input.mode,
          startedAt: input.startedAt,
          details: input.details || {},
        }
      },
      async updatePipelineRun(input) {
        runWrites.push(['update', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId || null,
          pipelineId: pipeline.id,
          status: input.status,
          provenanceEvents: input.provenanceEvents || [],
          details: input.details || {},
        }
      },
    },
    deadLetterStore: {
      async listDeadLetters() {
        return []
      },
      async createDeadLetter(input) {
        deadLetterWrites.push(input)
        return { ...input, id: `dl_${deadLetterWrites.length}` }
      },
    },
  })
  const writeCalls = { insertRows: [], updateRows: [] }
  const dataSourceWrites = {
    async test() {
      return {
        success: true,
        capabilityState: {
          readOnly: false,
          c6WriteTarget: true,
          genericQueryDisabled: true,
        },
      }
    },
    async lookupByKey() {
      return { data: [], metadata: {} }
    },
    async insertRows(dataSourceId, object, rows, policy, principal) {
      writeCalls.insertRows.push({ dataSourceId, object, rows, policy, principal })
      return { data: rows, metadata: {} }
    },
    async updateRows(dataSourceId, object, rows, policy, principal) {
      writeCalls.updateRows.push({ dataSourceId, object, rows, policy, principal })
      return { rowCount: rows.length, results: [] }
    },
  }
  const { routes } = mountRoutes(services, {
    storage,
    dataSourceWrites,
    config: {
      c6TestFailureInjection: {
        deployEnabled: true,
        enabled: true,
        pipelineId: pipeline.id,
        targetSystemId: targetSystem.id,
        targetDataSourceId: 'writable-ds',
        targetObject: 'public.target_items',
        environment: 'sandbox',
        failWriteOrdinal: 2,
      },
    },
  })

  let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.canApply, true)
  assert.deepEqual(res.body.data.evidence.testFailureInjection, {
    deployEnabled: true,
    serverConfigEnabled: true,
    active: true,
    reason: 'active',
  })
  const dryRunToken = res.body.data.dryRunToken

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'partial')
  assert.equal(res.body.data.counts.add, 1)
  assert.equal(res.body.data.counts.failed, 1)
  assert.equal(res.body.data.counts.written, 1)
  assert.deepEqual(res.body.data.evidence.rowErrorTypes, ['C6_TEST_INJECTED_ROW_FAILURE'])
  assert.deepEqual(res.body.data.evidence.testFailureInjection, {
    deployEnabled: true,
    serverConfigEnabled: true,
    active: true,
    reason: 'active',
  })
  assert.equal(writeCalls.insertRows.length, 1, 'the clean sibling writes through the real route')
  assert.deepEqual(
    writeCalls.insertRows[0].rows,
    [{ externalId: 'P-001', name: 'Widget' }],
    'route-level failWriteOrdinal=2 leaves the first writable row as the clean sibling',
  )
  assert.equal(writeCalls.updateRows.length, 0)
  assert.deepEqual(res.body.data.deadLetters, { attempted: 1, persisted: 1 })
  assert.equal(deadLetterWrites.length, 1)
  assert.equal(deadLetterWrites[0].errorCode, 'C6_TEST_INJECTED_ROW_FAILURE')
  const update = runWrites.find(([kind]) => kind === 'update')[1]
  assert.equal(update.status, 'partial')
  assert.equal(update.rowsWritten, 1)
  assert.equal(update.rowsFailed, 1)
  assert.equal(update.provenanceEvents.length, 2)
  assert.equal(update.provenanceEvents.find((event) => event.eventType === 'target_write_failed').attrs.errorCode, 'C6_TEST_INJECTED_ROW_FAILURE')
  const publicText = JSON.stringify(res.body.data)
  assert.equal(publicText.includes('P-001'), false, 'route response does not leak clean sibling key values')
  assert.equal(publicText.includes('P-002'), false, 'route response does not leak source key values')
  assert.equal(publicText.includes('Widget'), false, 'route response does not leak clean sibling row values')
  assert.equal(publicText.includes('Gadget'), false, 'route response does not leak row values')
  const persistedText = JSON.stringify({ runWrites, deadLetterWrites })
  assert.equal(persistedText.includes('P-001'), false, 'persisted test-injection evidence does not leak clean sibling key values')
  assert.equal(persistedText.includes('P-002'), false, 'persisted test-injection evidence does not leak source key values')
  assert.equal(persistedText.includes('Widget'), false, 'persisted test-injection evidence does not leak clean sibling row values')
  assert.equal(persistedText.includes('Gadget'), false, 'persisted test-injection evidence does not leak row values')

  const writesAfterPartial = writeCalls.insertRows.length + writeCalls.updateRows.length
  const deadLettersAfterPartial = deadLetterWrites.length
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken } },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'C6_WRITE_DRY_RUN_TOKEN_INVALID')
  assert.equal(writeCalls.insertRows.length + writeCalls.updateRows.length, writesAfterPartial, 'partial test-injection token reuse cannot write again')
  assert.equal(deadLetterWrites.length, deadLettersAfterPartial, 'partial test-injection token reuse cannot create another dead letter')
}

async function testPipelineExternalWriteApplyPersistsDeadLetterAndProvenance() {
  const calls = []
  const runWrites = []
  const deadLetterWrites = []
  const storage = createMemoryStorage()
  const sourceSystem = {
    id: 'source_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    config: { dataSourceId: 'readonly-ds', object: 'public.source_items' },
  }
  const targetSystem = {
    id: 'target_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'data-source:sql-write-gated',
    role: 'target',
    status: 'active',
    config: {
      dataSourceId: 'writable-ds',
      object: 'public.target_items',
      keyFields: ['externalId'],
      writableFields: ['name'],
    },
  }
  const pipeline = {
    id: 'pipe_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'C6 external write apply partial',
    status: 'active',
    sourceSystemId: sourceSystem.id,
    sourceObject: 'public.source_items',
    targetSystemId: targetSystem.id,
    targetObject: 'public.target_items',
    createdBy: 'owner-7',
    options: { source: { filters: { approvedSlice: 'fixture' } } },
    fieldMappings: [
      { sourceField: 'code', targetField: 'externalId' },
      { sourceField: 'name', targetField: 'name' },
    ],
  }
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        if (input.id === sourceSystem.id) return { ...sourceSystem }
        return null
      },
      async getExternalSystem(input) {
        calls.push(['getExternalSystem', input])
        if (input.id === targetSystem.id) return publicTargetView(targetSystem)
        return null
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', { system, deps }])
        assert.equal(system.id, sourceSystem.id)
        assert.equal(deps.principal, 'owner-7')
        return {
          async read() {
            return {
              records: [
                { code: 'P-001', name: 'Widget' },
                { code: 'P-002', name: 'Gadget' },
              ],
              done: true,
              nextCursor: null,
            }
          },
        }
      },
    },
    pipelineRegistry: {
      async getPipeline(input) {
        calls.push(['getPipeline', input])
        return { ...pipeline, id: input.id }
      },
      async createPipelineRun(input) {
        calls.push(['createPipelineRun', input])
        runWrites.push(['create', input])
        return {
          id: 'run_c6_partial',
          tenantId: input.tenantId,
          workspaceId: input.workspaceId || null,
          pipelineId: input.pipelineId,
          status: input.status,
          mode: input.mode,
          startedAt: input.startedAt,
          details: input.details || {},
        }
      },
      async updatePipelineRun(input) {
        calls.push(['updatePipelineRun', input])
        runWrites.push(['update', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId || null,
          pipelineId: pipeline.id,
          status: input.status,
          provenanceEvents: input.provenanceEvents || [],
          details: input.details || {},
        }
      },
    },
    deadLetterStore: {
      async listDeadLetters() {
        return []
      },
      async createDeadLetter(input) {
        calls.push(['createDeadLetter', input])
        deadLetterWrites.push(input)
        return { ...input, id: `dl_${deadLetterWrites.length}` }
      },
    },
  })
  const dataSourceWrites = {
    async test() {
      return {
        success: true,
        capabilityState: {
          readOnly: false,
          c6WriteTarget: true,
          genericQueryDisabled: true,
        },
      }
    },
    async lookupByKey() {
      return { data: [], metadata: {} }
    },
    async insertRows(_dataSourceId, _object, rows) {
      if (rows[0].externalId === 'P-002') {
        const error = new Error('target duplicate P-002 Widget')
        error.code = 'LEAK_P-002_WIDGET'
        throw error
      }
      return { data: rows, metadata: {} }
    },
    async updateRows() {
      throw new Error('updateRows not expected')
    },
  }
  const { routes } = mountRoutes(services, { storage, dataSourceWrites })

  let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  const token = res.body.data.dryRunToken

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'partial')
  assert.equal(res.body.data.counts.add, 1)
  assert.equal(res.body.data.counts.failed, 1)
  assert.deepEqual(res.body.data.evidence.rowErrorTypes, ['WRITE_FAILED'])
  assert.deepEqual(res.body.data.deadLetters, { attempted: 1, persisted: 1 })
  assert.equal(deadLetterWrites.length, 1)
  assert.equal(deadLetterWrites[0].errorCode, 'WRITE_FAILED')
  assert.equal(deadLetterWrites[0].errorMessage, 'WRITE_FAILED')
  assert.equal(deadLetterWrites[0].runId, res.body.data.run.id)
  assert.equal(typeof deadLetterWrites[0].sourcePayload.keyFingerprint, 'string')
  const update = runWrites.find(([kind]) => kind === 'update')[1]
  assert.equal(update.status, 'partial')
  assert.equal(update.rowsWritten, 1)
  assert.equal(update.rowsFailed, 1)
  assert.equal(update.provenanceEvents.length, 2)
  assert.deepEqual(
    update.provenanceEvents.map((event) => event.eventType).sort(),
    ['target_write_failed', 'target_write_succeeded'],
  )
  assert.ok(update.provenanceEvents.every((event) => event.runId === res.body.data.run.id), 'provenance events are linked to the public pipeline run id')
  assert.equal(update.provenanceEvents.find((event) => event.eventType === 'target_write_failed').attrs.errorCode, 'WRITE_FAILED')
  assert.equal(Object.prototype.hasOwnProperty.call(res.body.data, 'provenanceEvents'), false, 'route response does not expose raw provenance events')
  assert.equal(res.body.data.run.provenanceEventsPersisted, 2)
  const publicText = JSON.stringify(res.body.data)
  assert.equal(publicText.includes('P-002'), false, 'route response does not leak source key values')
  assert.equal(publicText.includes('Widget'), false, 'route response does not leak source row values')
  assert.equal(publicText.includes('LEAK_P-002_WIDGET'), false, 'route response does not leak unsafe adapter error codes')
  const persistedText = JSON.stringify({ runWrites, deadLetterWrites })
  assert.equal(persistedText.includes('P-002'), false, 'persisted provenance/dead-letter data does not leak source key values')
  assert.equal(persistedText.includes('Widget'), false, 'persisted provenance/dead-letter data does not leak source row values')
  assert.equal(persistedText.includes('LEAK_P-002_WIDGET'), false, 'persisted provenance/dead-letter data does not leak unsafe adapter error codes')
}

async function testPipelineExternalWriteApplyDoesNotOverstateProvenancePersistence() {
  const storage = createMemoryStorage()
  const sourceSystem = {
    id: 'source_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    config: { dataSourceId: 'readonly-ds', object: 'public.source_items' },
  }
  const targetSystem = {
    id: 'target_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    kind: 'data-source:sql-write-gated',
    role: 'target',
    status: 'active',
    config: {
      dataSourceId: 'writable-ds',
      object: 'public.target_items',
      keyFields: ['externalId'],
      writableFields: ['name'],
    },
  }
  const pipeline = {
    id: 'pipe_c6',
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    name: 'C6 external write apply no returned provenance',
    status: 'active',
    sourceSystemId: sourceSystem.id,
    sourceObject: 'public.source_items',
    targetSystemId: targetSystem.id,
    targetObject: 'public.target_items',
    createdBy: 'owner-7',
    options: { source: { filters: { approvedSlice: 'fixture' } } },
    fieldMappings: [
      { sourceField: 'code', targetField: 'externalId' },
      { sourceField: 'name', targetField: 'name' },
    ],
  }
  const runUpdates = []
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        if (input.id === sourceSystem.id) return { ...sourceSystem }
        return null
      },
      async getExternalSystem(input) {
        if (input.id === targetSystem.id) return publicTargetView(targetSystem)
        return null
      },
    },
    adapterRegistry: {
      createAdapter() {
        return {
          async read() {
            return {
              records: [{ code: 'P-001', name: 'Widget' }],
              done: true,
              nextCursor: null,
            }
          },
        }
      },
    },
    pipelineRegistry: {
      async getPipeline(input) {
        return { ...pipeline, id: input.id }
      },
      async createPipelineRun(input) {
        return {
          id: 'run_c6_no_returned_provenance',
          tenantId: input.tenantId,
          workspaceId: input.workspaceId || null,
          pipelineId: input.pipelineId,
          status: input.status,
          mode: input.mode,
          startedAt: input.startedAt,
          details: input.details || {},
        }
      },
      async updatePipelineRun(input) {
        runUpdates.push(input)
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId || null,
          pipelineId: pipeline.id,
          status: input.status,
          details: input.details || {},
        }
      },
    },
  })
  const dataSourceWrites = {
    async test() {
      return {
        success: true,
        capabilityState: {
          readOnly: false,
          c6WriteTarget: true,
          genericQueryDisabled: true,
        },
      }
    },
    async lookupByKey() {
      return { data: [], metadata: {} }
    },
    async insertRows(_dataSourceId, _object, rows) {
      return { data: rows, metadata: {} }
    },
    async updateRows() {
      throw new Error('updateRows not expected')
    },
  }
  const { routes } = mountRoutes(services, { storage, dataSourceWrites })
  let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER,
    params: { id: pipeline.id },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: res.body.data.dryRunToken } },
  })
  assertOkResponse(res, 200)
  assert.equal(runUpdates.length, 1)
  assert.equal(runUpdates[0].provenanceEvents.length, 1, 'route submits provenance events to the run logger')
  assert.equal(res.body.data.run.provenanceEventsPersisted, null, 'response does not overstate persistence when the registry does not return events')
}

async function testPipelineExternalWriteDryRunPreflightFailsClosed() {
  const calls = []
  const makeServices = (pipelineOverride) => createMockServices({
    pipelineRegistry: {
      async getPipeline(input) {
        calls.push(['getPipeline', input])
        return {
          id: input.id,
          tenantId: 'tenant_1',
          workspaceId: 'workspace_1',
          status: 'active',
          sourceSystemId: 'source_c6',
          sourceObject: 'public.source_items',
          targetSystemId: 'target_c6',
          targetObject: 'public.target_items',
          createdBy: 'owner-7',
          options: { source: { filters: { approvedSlice: 'fixture' } } },
          fieldMappings: [],
          ...pipelineOverride,
        }
      },
    },
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        throw new Error('system loading must not happen after C6 preflight failure')
      },
      async getExternalSystem(input) {
        calls.push(['getExternalSystem', input])
        throw new Error('target loading must not happen after C6 preflight failure')
      },
    },
    adapterRegistry: {
      createAdapter() {
        calls.push(['createAdapter'])
        throw new Error('adapter creation must not happen after C6 preflight failure')
      },
    },
  })
  const dataSourceWrites = {
    async test() {
      calls.push(['test'])
      throw new Error('target capability test must not happen after C6 preflight failure')
    },
    async lookupByKey() {
      calls.push(['lookupByKey'])
      throw new Error('write facade lookup must not happen after C6 preflight failure')
    },
    async insertRows() {
      calls.push(['insertRows'])
      throw new Error('insertRows must not happen during C6 dry-run preflight failure')
    },
    async updateRows() {
      calls.push(['updateRows'])
      throw new Error('updateRows must not happen during C6 dry-run preflight failure')
    },
  }

  let mount = mountRoutes(makeServices({ status: 'disabled' }).services, { dataSourceWrites })
  let res = await invoke(mount.routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER,
    params: { id: 'pipe_c6' },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'PIPELINE_INACTIVE')
  assert.deepEqual(calls.map(([name]) => name), ['getPipeline'], 'inactive pipeline fails before system/adapter/write-facade calls')

  calls.length = 0
  mount = mountRoutes(makeServices({ createdBy: null }).services, { dataSourceWrites })
  res = await invoke(mount.routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER,
    params: { id: 'pipe_c6' },
    body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'C6_WRITE_OWNER_PRINCIPAL_REQUIRED')
  assert.deepEqual(calls.map(([name]) => name), ['getPipeline'], 'missing createdBy fails before credential/system/adapter/write-facade calls')
}

async function testTemplatePreviewRoute() {
  const { calls, services } = createMockServices()
  const { routes, registered } = mountRoutes(services)

  assert.ok(
    registered.includes('POST /api/integration/templates/preview'),
    'template preview route registered',
  )

  let res = await invoke(routes, 'POST', '/api/integration/templates/preview', {
    user: WRITE_USER,
    body: {
      sourceRecord: {
        code: ' mat-001 ',
        name: ' Bolt ',
        uom: 'EA',
        quantity: '2',
        password: 'source-secret-should-not-leak',
      },
      fieldMappings: [
        {
          sourceField: 'code',
          targetField: 'FNumber',
          transform: ['trim', 'upper'],
          validation: [{ type: 'required' }],
        },
        {
          sourceField: 'name',
          targetField: 'FName',
          transform: { fn: 'trim' },
          validation: [{ type: 'required' }],
        },
        {
          sourceField: 'uom',
          targetField: 'FBaseUnitID',
          transform: {
            fn: 'dictMap',
            map: { EA: 'Pcs', PCS: 'Pcs', KG: 'Kg' },
          },
        },
        {
          sourceField: 'quantity',
          targetField: 'FQty',
          transform: { fn: 'toNumber' },
          validation: [{ type: 'min', value: 0.000001 }],
        },
      ],
      template: {
        id: 'k3wise.material.preview',
        version: '2026.05.v1',
        documentType: 'material',
        bodyKey: 'Data',
        endpointPath: '/K3API/Material/Save',
        schema: [
          { name: 'FNumber', label: 'Material code', type: 'string', required: true },
          { name: 'FName', label: 'Material name', type: 'string', required: true },
          { name: 'FBaseUnitID', label: 'Base unit', type: 'reference', reference: { identifier: 'FNumber' } },
          { name: 'FQty', label: 'Quantity', type: 'number' },
        ],
      },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.valid, true)
  assert.deepEqual(JSON.parse(JSON.stringify(res.body.data.payload)), {
    Data: {
      FNumber: 'MAT-001',
      FName: 'Bolt',
      FBaseUnitID: { FNumber: 'Pcs' },
      FQty: 2,
    },
  })
  assert.deepEqual(res.body.data.errors, [])
  assert.equal(JSON.stringify(res.body).includes('source-secret-should-not-leak'), false)
  assert.equal(calls.length, 0, 'template preview does not call integration services')

  res = await invoke(routes, 'POST', '/api/integration/templates/preview', {
    user: WRITE_USER,
    body: {
      sourceRecord: {
        parentCode: ' bom-parent-001 ',
        childCode: ' mat-child-002 ',
        quantity: '2.5',
        scrapRate: '0.03',
        password: 'bom-secret-should-not-leak',
      },
      fieldMappings: [
        {
          sourceField: 'parentCode',
          targetField: 'FParentItemNumber',
          transform: ['trim', 'upper'],
          validation: [{ type: 'required' }],
        },
        {
          sourceField: 'childCode',
          targetField: 'FChildItemNumber',
          transform: ['trim', 'upper'],
          validation: [{ type: 'required' }],
        },
        {
          sourceField: 'quantity',
          targetField: 'FQty',
          transform: { fn: 'toNumber' },
          validation: [{ type: 'min', value: 0.000001 }],
        },
        {
          sourceField: 'scrapRate',
          targetField: 'FScrapRate',
          transform: { fn: 'toNumber' },
        },
      ],
      template: {
        id: 'k3wise.bom.preview',
        version: '2026.05.v1',
        documentType: 'bom',
        bodyKey: 'Data',
        endpointPath: '/K3API/BOM/Save',
        schema: [
          { name: 'FParentItemNumber', label: 'Parent material', type: 'string', required: true },
          { name: 'FChildItemNumber', label: 'Child material', type: 'string', required: true },
          { name: 'FQty', label: 'Quantity', type: 'number', required: true },
          { name: 'FScrapRate', label: 'Scrap rate', type: 'number' },
        ],
      },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.valid, true)
  assert.deepEqual(JSON.parse(JSON.stringify(res.body.data.payload)), {
    Data: {
      FParentItemNumber: 'BOM-PARENT-001',
      FChildItemNumber: 'MAT-CHILD-002',
      FQty: 2.5,
      FScrapRate: 0.03,
    },
  })
  assert.deepEqual(res.body.data.errors, [])
  assert.equal(JSON.stringify(res.body).includes('bom-secret-should-not-leak'), false)
  assert.equal(calls.length, 0, 'BOM template preview does not call integration services')

  res = await invoke(routes, 'POST', '/api/integration/templates/preview', {
    user: WRITE_USER,
    body: {
      sourceRecord: {
        code: '',
      },
      fieldMappings: [
        {
          sourceField: 'code',
          targetField: 'FNumber',
          transform: { fn: 'trim' },
          validation: [{ type: 'required' }],
        },
      ],
      template: {
        bodyKey: 'Data',
        schema: [
          { name: 'FNumber', label: 'Material code', required: true },
          { name: 'FName', label: 'Material name', required: true },
        ],
      },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.valid, false)
  assert.ok(res.body.data.errors.some((error) => error.field === 'FNumber' && error.code === 'REQUIRED'))
  assert.ok(res.body.data.errors.some((error) => error.field === 'FName' && error.code === 'REQUIRED'))

  res = await invoke(routes, 'POST', '/api/integration/templates/preview', {
    user: WRITE_USER,
    body: {
      sourceRecord: {
        code: 'MAT-001',
      },
      fieldMappings: [
        {
          sourceField: 'code',
          targetField: 'FNumber',
          transform: { fn: 'unsafeUserScript' },
        },
      ],
      template: {
        bodyKey: 'Data',
        schema: [
          { name: 'FNumber', label: 'Material code', required: true },
        ],
      },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.valid, false)
  assert.ok(res.body.data.transformErrors.some((error) => /unsupported transform/.test(error.message)))

  const unsafeTemplate = await invoke(routes, 'POST', '/api/integration/templates/preview', {
    user: WRITE_USER,
    body: {
      sourceRecord: {},
      fieldMappings: [],
      template: {
        bodyKey: '__proto__',
      },
    },
  })
  assert.equal(unsafeTemplate.statusCode, 400)
  assert.equal(unsafeTemplate.body.error.code, 'INVALID_TEMPLATE_PREVIEW')

  const readOnlyPreview = await invoke(routes, 'POST', '/api/integration/templates/preview', {
    user: READ_USER,
    body: {
      sourceRecord: {},
      fieldMappings: [],
    },
  })
  assert.equal(readOnlyPreview.statusCode, 403, 'preview is restricted to integration write users')
}

async function testStagingRoutes() {
  const { calls, services } = createMockServices()
  const { routes, registered } = mountRoutes(services)

  assert.ok(
    registered.includes('GET /api/integration/staging/descriptors'),
    'staging descriptors route registered',
  )
  assert.ok(
    registered.includes('POST /api/integration/staging/install'),
    'staging install route registered',
  )

  let res = await invoke(routes, 'GET', '/api/integration/staging/descriptors', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(res.body.data.map((item) => item.id), ['standard_materials', 'bom_cleanse'])
  assert.deepEqual(res.body.data[0].fieldDetails[0], {
    id: 'code',
    name: 'Material Code',
    type: 'string',
  })
  assert.equal(findCalls(calls, 'listStagingDescriptors').length, 1)

  res = await invoke(routes, 'POST', '/api/integration/staging/install', {
    user: WRITE_USER,
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      projectId: 'project_1',
      // GHSA hardening: an explicit baseId is now rejected on this write, so it is no longer sent here.
    },
  })
  assertOkResponse(res, 201)
  assert.deepEqual(res.body.data.sheetIds, {
    standard_materials: 'sheet_materials',
    bom_cleanse: 'sheet_bom',
  })
  // staging-install now derives tenant/project server-side and never forwards a request baseId.
  assert.deepEqual(findCall(calls, 'installStaging')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    projectId: 'tenant_1:integration-core',
  })

  const missingProject = await invoke(routes, 'POST', '/api/integration/staging/install', {
    user: WRITE_USER,
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
    },
  })
  assertOkResponse(missingProject, 201)
  assert.equal(findCalls(calls, 'installStaging')[1][1].projectId, 'tenant_1:integration-core')

  const scopedProject = await invoke(routes, 'POST', '/api/integration/staging/install', {
    user: WRITE_USER,
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      projectId: 'tenant_1:plugin-integration-core',
    },
  })
  assertOkResponse(scopedProject, 201)
  assert.equal(
    findCalls(calls, 'installStaging')[2][1].projectId,
    'tenant_1:integration-core',
    'GHSA hardening: a request projectId is IGNORED — staging always resolves to the authenticated tenant’s ${tenant}:integration-core (a request X:integration-core / X:plugin-integration-core can no longer steer the target, cross-tenant or otherwise)',
  )
}

async function testRunAndDeadLetterRoutes() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)

  let res = await invoke(routes, 'GET', '/api/integration/runs', {
    user: READ_USER,
    query: {
      workspaceId: 'workspace_1',
      pipelineId: 'pipe_1',
      status: 'succeeded',
      limit: '20',
      offset: '2',
    },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(res.body.data.map((item) => item.id), ['run_1'])
  assert.deepEqual(findCall(calls, 'listPipelineRuns')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    pipelineId: 'pipe_1',
    status: 'succeeded',
    limit: 20,
    offset: 2,
  })

  // --- SC-04: GET /api/integration/runs/:runId -------------------------------------------------
  // happy path: 200, data is the single projected run (not an array), and the registry received
  // exactly the three scope keys {tenantId, workspaceId, id} — nothing else, no oracle-widening.
  res = await invoke(routes, 'GET', '/api/integration/runs/:runId', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(Array.isArray(res.body.data), false, 'single-run read returns an object, not a list')
  assert.equal(res.body.data.id, 'run_1')
  assert.equal(res.body.data.pipelineId, 'pipe_1')
  assert.deepEqual(findCall(calls, 'getPipelineRun')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    id: 'run_1',
  }, 'getPipelineRun receives exactly {tenantId, workspaceId, id}')

  // workspace omitted → resolveWorkspaceId (firstString) yields null at the route boundary and the
  // registry pins workspace_id = null, exactly as listPipelineRuns does — no widening beyond list.
  const { calls: nullWsCalls, services: nullWsServices } = createMockServices()
  const { routes: nullWsRoutes } = mountRoutes(nullWsServices)
  res = await invoke(nullWsRoutes, 'GET', '/api/integration/runs/:runId', {
    user: READ_USER,
    params: { runId: 'run_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(findCall(nullWsCalls, 'getPipelineRun')[1].workspaceId, null,
    'no workspace hint resolves to null (registry pins workspace_id = null, same as list)')
  await invoke(nullWsRoutes, 'GET', '/api/integration/runs', { user: READ_USER })
  assert.equal(findCall(nullWsCalls, 'listPipelineRuns')[1].workspaceId, null,
    'list resolves the same null workspace for the same request shape (parity, not a new hole)')

  // a missing id and another tenant's id take the SAME path: the registry misses on the
  // three-key WHERE and the route answers one details-free 404 for both — no existence oracle.
  const missing = await invoke(routes, 'GET', '/api/integration/runs/:runId', {
    user: READ_USER,
    params: { runId: 'run_does_not_exist' },
    query: { workspaceId: 'workspace_1' },
  })
  assertErrorResponse(missing, [404])
  assert.equal(missing.body.error.code, 'RUN_NOT_FOUND')
  const missingSerialized = JSON.stringify(missing.body)
  assert.equal(missingSerialized.includes('tenant_1'), false, '404 body does not echo the tenant')
  assert.equal(missingSerialized.includes('run_does_not_exist'), false, '404 body does not echo the requested id')
  assert.equal(missingSerialized.includes('workspace_1'), false, '404 body does not echo the workspace')

  // "another tenant's run": the caller is tenant_1 but the row belongs elsewhere. The mock registry
  // only hits on (id, tenantId) == (run_1, tenant_1), so pointing the same route at a run that the
  // caller's tenant does not own yields the byte-identical 404 body as the non-existent id above.
  const foreignRunServices = createMockServices()
  foreignRunServices.services.pipelineRegistry.getPipelineRun = async function getPipelineRun(input) {
    foreignRunServices.calls.push(['getPipelineRun', input])
    // simulate a row that exists under tenant_other only
    if (input.id === 'run_foreign' && input.tenantId === 'tenant_other') {
      return { id: 'run_foreign', tenantId: 'tenant_other', workspaceId: 'workspace_1', pipelineId: 'pipe_1', status: 'succeeded' }
    }
    const error = new Error('pipeline run not found')
    error.name = 'PipelineNotFoundError'
    error.details = { id: input.id, tenantId: input.tenantId, workspaceId: input.workspaceId }
    throw error
  }
  const { routes: foreignRunRoutes } = mountRoutes(foreignRunServices.services)
  const foreign = await invoke(foreignRunRoutes, 'GET', '/api/integration/runs/:runId', {
    user: READ_USER,
    params: { runId: 'run_foreign' },
    query: { workspaceId: 'workspace_1' },
  })
  assertErrorResponse(foreign, [404])
  assert.equal(foreign.body.error.code, 'RUN_NOT_FOUND')
  assert.deepEqual(foreign.body, missing.body, 'foreign-tenant run and non-existent run produce the identical 404 body')
  assert.equal(findCall(foreignRunServices.calls, 'getPipelineRun')[1].tenantId, 'tenant_1',
    'the lookup was scoped to the CALLER tenant, not the run owner')

  // an explicit foreign tenantId in the query is refused before the registry (resolveTenantId)
  const { calls: crossCalls, services: crossServices } = createMockServices()
  const { routes: crossRoutes } = mountRoutes(crossServices)
  const cross = await invoke(crossRoutes, 'GET', '/api/integration/runs/:runId', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { tenantId: 'tenant_other' },
  })
  assertErrorResponse(cross, [403])
  assert.equal(findCalls(crossCalls, 'getPipelineRun').length, 0, 'cross-tenant query never reached the registry')

  // unauthenticated → 401, never reached the registry
  const { calls: anonCalls, services: anonServices } = createMockServices()
  const { routes: anonRoutes } = mountRoutes(anonServices)
  const anon = await invoke(anonRoutes, 'GET', '/api/integration/runs/:runId', { params: { runId: 'run_1' } })
  assertErrorResponse(anon, [401])
  assert.equal(anon.body.error.code, 'UNAUTHENTICATED')
  assert.equal(findCalls(anonCalls, 'getPipelineRun').length, 0, 'unauthenticated read did not reach the registry')

  // a principal without any integration permission → 403, never reached the registry
  const { calls: noPermCalls, services: noPermServices } = createMockServices()
  const { routes: noPermRoutes } = mountRoutes(noPermServices)
  const noPerm = await invoke(noPermRoutes, 'GET', '/api/integration/runs/:runId', {
    user: { id: 'user_none', tenantId: 'tenant_1', permissions: ['other:read'] },
    params: { runId: 'run_1' },
  })
  assertErrorResponse(noPerm, [403])
  assert.equal(noPerm.body.error.code, 'FORBIDDEN')
  assert.equal(findCalls(noPermCalls, 'getPipelineRun').length, 0, 'unauthorized read did not reach the registry')

  // write permission also grants read (same tier ladder as runsList)
  const { calls: writerCalls, services: writerServices } = createMockServices()
  const { routes: writerRoutes } = mountRoutes(writerServices)
  const writer = await invoke(writerRoutes, 'GET', '/api/integration/runs/:runId', {
    user: WRITE_USER,
    params: { runId: 'run_1' },
  })
  assertOkResponse(writer, 200)
  assert.equal(findCalls(writerCalls, 'getPipelineRun').length, 1, 'write permission reached the registry')

  // 501 when a host's registry predates getPipelineRun (optional-method, like listProvenanceByRow);
  // the mount itself must still succeed — the method is NOT in the requireService list.
  const noGet = createMockServices()
  delete noGet.services.pipelineRegistry.getPipelineRun
  const { routes: noGetRoutes, registered: noGetRegistered } = mountRoutes(noGet.services)
  assert.ok(noGetRegistered.includes('GET /api/integration/runs/:runId'), 'route mounts without getPipelineRun on the registry')
  const notImpl = await invoke(noGetRoutes, 'GET', '/api/integration/runs/:runId', { user: READ_USER, params: { runId: 'run_1' } })
  assertErrorResponse(notImpl, [501])
  assert.equal(notImpl.body.error.code, 'RUN_READ_NOT_IMPLEMENTED')
  // the 501 is decided AFTER the auth gate: an anonymous caller on the same host still gets 401
  const notImplAnon = await invoke(noGetRoutes, 'GET', '/api/integration/runs/:runId', { params: { runId: 'run_1' } })
  assertErrorResponse(notImplAnon, [401])

  // a non-NotFound registry failure is NOT swallowed into a 404 (only NotFound is remapped)
  const boom = createMockServices()
  boom.services.pipelineRegistry.getPipelineRun = async function getPipelineRun() {
    const error = new Error('db unavailable')
    error.name = 'DataSourceUnavailableError'
    throw error
  }
  const { routes: boomRoutes } = mountRoutes(boom.services)
  const boomRes = await invoke(boomRoutes, 'GET', '/api/integration/runs/:runId', { user: READ_USER, params: { runId: 'run_1' } })
  assert.notEqual(boomRes.statusCode, 404, 'non-NotFound registry errors keep their own status')
  assert.equal(boomRes.body.ok, false)

  // limit above MAX_LIST_LIMIT is clamped
  const { calls: largeCalls, services: largeServices } = createMockServices()
  const { routes: largeRoutes } = mountRoutes(largeServices)
  const largeRes = await invoke(largeRoutes, 'GET', '/api/integration/runs', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', limit: String(MAX_LIST_LIMIT + 10000) },
  })
  assertOkResponse(largeRes, 200)
  assert.equal(findCall(largeCalls, 'listPipelineRuns')[1].limit, MAX_LIST_LIMIT,
    `limit clamped to MAX_LIST_LIMIT (${MAX_LIST_LIMIT})`)

  // limit within MAX_LIST_LIMIT is passed through unchanged
  const { calls: smallCalls, services: smallServices } = createMockServices()
  const { routes: smallRoutes } = mountRoutes(smallServices)
  await invoke(smallRoutes, 'GET', '/api/integration/runs', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', limit: '10' },
  })
  assert.equal(findCall(smallCalls, 'listPipelineRuns')[1].limit, 10, 'small limit is unchanged')

  res = await invoke(routes, 'GET', '/api/integration/dead-letters', {
    user: READ_USER,
    query: {
      workspaceId: 'workspace_1',
      pipelineId: 'pipe_1',
      runId: 'run_1',
      status: 'open',
      limit: '20',
      offset: '2',
    },
  })
  assertOkResponse(res, 200)
  assert.deepEqual(res.body.data.map((item) => item.id), ['dl_1'])
  assert.equal(res.body.data[0].sourcePayload, undefined, 'read users get redacted dead-letter payloads')
  assert.equal(res.body.data[0].payloadRedacted, true)
  assert.deepEqual(findCall(calls, 'listDeadLetters')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    pipelineId: 'pipe_1',
    runId: 'run_1',
    status: 'open',
    limit: 20,
    offset: 2,
  })

  // dead-letters list also caps at MAX_LIST_LIMIT
  const { calls: dlLargeCalls, services: dlLargeServices } = createMockServices()
  const { routes: dlLargeRoutes } = mountRoutes(dlLargeServices)
  await invoke(dlLargeRoutes, 'GET', '/api/integration/dead-letters', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', limit: '999999' },
  })
  assert.equal(findCall(dlLargeCalls, 'listDeadLetters')[1].limit, MAX_LIST_LIMIT,
    'dead-letters limit clamped to MAX_LIST_LIMIT')

  res = await invoke(routes, 'GET', '/api/integration/dead-letters', {
    user: WRITE_USER,
    query: {
      workspaceId: 'workspace_1',
      includePayload: 'true',
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data[0].sourcePayload, undefined, 'write users are not admins for full payload reads')
  assert.equal(res.body.data[0].transformedPayload, undefined, 'write users cannot include dead-letter payloads')
  assert.equal(res.body.data[0].payloadRedacted, true)

  res = await invoke(routes, 'GET', '/api/integration/dead-letters', {
    user: ADMIN_USER,
    query: {
      workspaceId: 'workspace_1',
      includePayload: 'true',
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data[0].sourcePayload.code, 'MAT-001')
  assert.equal(res.body.data[0].sourcePayload.password, '[redacted]')
  assert.equal(res.body.data[0].sourcePayload.headers.Authorization, '[redacted]')
  assert.equal(res.body.data[0].transformedPayload.token, '[redacted]')
  assert.equal(res.body.data[0].payloadRedacted, true)

  res = await invoke(routes, 'POST', '/api/integration/dead-letters/:id/replay', {
    user: WRITE_USER,
    params: { id: 'dl_1' },
    body: {
      tenantId: 'tenant_1',
      workspaceId: 'workspace_1',
      mode: 'replay',
      triggeredBy: 'spoofed_actor',
      operatorId: 'user_other',
      allowInactive: true,
      sourceRecords: [{ code: 'spoofed' }],
      details: { unsafe: true },
    },
  })
  assertOkResponse(res, 202)
  assert.equal(res.body.data.deadLetter.status, 'replayed')
  assert.deepEqual(findCall(calls, 'replayDeadLetter')[1], {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    mode: 'replay',
    id: 'dl_1',
    triggeredBy: 'api',
    runAs: 'user',
    operatorId: 'user_write',
  })
  assert.equal('allowInactive' in findCall(calls, 'replayDeadLetter')[1], false)
  // The answer reports the letter without the stored source row, for an administrator too; the rest is unchanged.
  const adminReplay = await invoke(routes, 'POST', '/api/integration/dead-letters/:id/replay', {
    user: ADMIN_USER, params: { id: 'dl_1' }, query: { includePayload: 'true' }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(adminReplay, 202)
  for (const answer of [res, adminReplay]) {
    assert.equal(answer.body.data.run.id, 'run_replay_1')
    assert.equal(answer.body.data.deadLetter.id, 'dl_1')
    assert.equal(answer.body.data.deadLetter.payloadRedacted, true)
    assert.equal('sourcePayload' in answer.body.data.deadLetter, false, 'the answer carries no source row')
    assert.equal('transformedPayload' in answer.body.data.deadLetter, false)
    assert.equal(JSON.stringify(answer.body).includes('MAT-001'), false)
  }
  assert.equal('sourceRecords' in findCall(calls, 'replayDeadLetter')[1], false)
  assert.equal('details' in findCall(calls, 'replayDeadLetter')[1], false)
}

async function testErrorResponseShape() {
  const serviceError = new Error('external system conflict')
  serviceError.status = 409
  serviceError.code = 'EXTERNAL_SYSTEM_CONFLICT'
  serviceError.details = { id: 'sys_1' }

  const { services } = createMockServices({
    externalSystemRegistry: {
      async listExternalSystems() {
        throw serviceError
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'GET', '/api/integration/external-systems', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1' },
  })

  assert.equal(res.statusCode, 409)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'EXTERNAL_SYSTEM_CONFLICT')
  assert.equal(res.body.error.message, 'external system conflict')
  assert.equal(res.body.error.details.id, 'sys_1')

  const sensitiveDetailsError = new Error('target adapter rejected request')
  sensitiveDetailsError.status = 502
  sensitiveDetailsError.code = 'ERP_REQUEST_FAILED'
  sensitiveDetailsError.details = {
    id: 'pipe_1',
    password: 'plain-password',
    headers: {
      Authorization: 'Bearer live-token',
      'x-api-key': 'api-key-value',
    },
    rawPayload: {
      token: 'raw-token',
    },
    nested: {
      cookie: 'sid=secret',
    },
  }
  const { services: sensitiveDetailsServices } = createMockServices({
    pipelineRegistry: {
      async listPipelines() {
        throw sensitiveDetailsError
      },
    },
  })
  const { routes: sensitiveDetailsRoutes } = mountRoutes(sensitiveDetailsServices)
  const sensitiveDetailsRes = await invoke(sensitiveDetailsRoutes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1' },
  })
  assert.equal(sensitiveDetailsRes.statusCode, 502)
  assert.equal(sensitiveDetailsRes.body.error.code, 'ERP_REQUEST_FAILED')
  assert.equal(sensitiveDetailsRes.body.error.details.id, 'pipe_1')
  assert.equal(sensitiveDetailsRes.body.error.details.password, '[redacted]')
  assert.equal(sensitiveDetailsRes.body.error.details.headers.Authorization, '[redacted]')
  assert.equal(sensitiveDetailsRes.body.error.details.headers['x-api-key'], '[redacted]')
  assert.equal(sensitiveDetailsRes.body.error.details.rawPayload, '[redacted]')
  assert.equal(sensitiveDetailsRes.body.error.details.nested.cookie, '[redacted]')
  const errorJson = JSON.stringify(sensitiveDetailsRes.body.error)
  assert.doesNotMatch(errorJson, /plain-password|live-token|api-key-value|raw-token|sid=secret/)

  const validationError = new Error('bad input')
  validationError.name = 'PipelineValidationError'
  const { services: validationServices } = createMockServices({
    pipelineRegistry: {
      async listPipelines() {
        throw validationError
      },
    },
  })
  const { routes: validationRoutes } = mountRoutes(validationServices)
  const validationRes = await invoke(validationRoutes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1' },
  })
  assert.equal(validationRes.statusCode, 400)
  assert.equal(validationRes.body.error.code, 'PipelineValidationError')

  const notFoundError = new Error('not found')
  notFoundError.name = 'ExternalSystemNotFoundError'
  const { services: notFoundServices } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystem() {
        throw notFoundError
      },
    },
  })
  const { routes: notFoundRoutes } = mountRoutes(notFoundServices)
  const notFoundRes = await invoke(notFoundRoutes, 'GET', '/api/integration/external-systems/:id', {
    user: READ_USER,
    params: { id: 'missing' },
    query: { workspaceId: 'workspace_1' },
  })
  assert.equal(notFoundRes.statusCode, 404)

  // PipelineConflictError (thrown by concurrent-run guard) maps to 409
  const conflictError = new Error('pipeline already has a run in progress')
  conflictError.name = 'PipelineConflictError'
  conflictError.details = { pipelineId: 'pipe_1', runningRunId: 'run_existing' }
  const { services: conflictServices } = createMockServices({
    pipelineRunner: {
      async runPipeline() {
        throw conflictError
      },
    },
  })
  const { routes: conflictRoutes } = mountRoutes(conflictServices)
  const conflictRes = await invoke(conflictRoutes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1' },
  })
  assert.equal(conflictRes.statusCode, 409)
  assert.equal(conflictRes.body.ok, false)
  assert.equal(conflictRes.body.error.code, 'PipelineConflictError')
  assert.equal(conflictRes.body.error.details.runningRunId, 'run_existing')
}

async function testTenantGuards() {
  const { services } = createMockServices()
  const { routes } = mountRoutes(services)

  const mismatch = await invoke(routes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: { tenantId: 'tenant_2', workspaceId: 'workspace_1' },
  })
  assert.equal(mismatch.statusCode, 403)
  assert.equal(mismatch.body.error.code, 'TENANT_MISMATCH')

  const missingContext = await invoke(routes, 'GET', '/api/integration/pipelines', {
    user: { id: 'reader_without_tenant', permissions: ['integration:read'] },
    query: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assert.equal(missingContext.statusCode, 403)
  assert.equal(missingContext.body.error.code, 'TENANT_CONTEXT_REQUIRED')

  const blankContext = await invoke(routes, 'GET', '/api/integration/pipelines', {
    user: { id: 'reader_blank_tenant', tenantId: '   ', permissions: ['integration:read'] },
    query: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assert.equal(blankContext.statusCode, 403)
  assert.equal(blankContext.body.error.code, 'TENANT_CONTEXT_REQUIRED')
}

async function testCursorStringGuard() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)

  // cursor as object → 400 INVALID_CURSOR
  const objRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', cursor: { malicious: true } },
  })
  assert.equal(objRes.statusCode, 400, 'object cursor → 400')
  assert.equal(objRes.body.error.code, 'INVALID_CURSOR', 'error code is INVALID_CURSOR')
  assert.equal(objRes.body.error.details.received, 'object', 'received=object reported')

  // cursor as array → 400 INVALID_CURSOR (received=array, not object)
  const arrRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/dry-run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', cursor: ['c', 'd'] },
  })
  assert.equal(arrRes.statusCode, 400, 'array cursor → 400')
  assert.equal(arrRes.body.error.code, 'INVALID_CURSOR')
  assert.equal(arrRes.body.error.details.received, 'array', 'received=array (distinguished from object)')

  // cursor as number → 400 INVALID_CURSOR
  const numRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', cursor: 42 },
  })
  assert.equal(numRes.statusCode, 400, 'numeric cursor → 400')
  assert.equal(numRes.body.error.code, 'INVALID_CURSOR')

  // cursor as valid string → passes through to runPipeline
  const strRes = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', cursor: 'page-token-abc' },
  })
  assertOkResponse(strRes, 202)
  const runCall = findCall(calls, 'runPipeline')
  assert.equal(runCall[1].cursor, 'page-token-abc', 'string cursor passed through')

  // No cursor → not in input
  const { calls: noCalls, services: noServices } = createMockServices()
  const { routes: noRoutes } = mountRoutes(noServices)
  await invoke(noRoutes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1' },
  })
  assert.equal('cursor' in findCall(noCalls, 'runPipeline')[1], false, 'absent cursor → not in input')
}

async function testSampleLimitCap() {
  const { MAX_SAMPLE_LIMIT } = httpRoutes
  assert.equal(typeof MAX_SAMPLE_LIMIT, 'number', 'MAX_SAMPLE_LIMIT is exported')

  // Huge sampleLimit on /run is clamped to MAX_SAMPLE_LIMIT
  const { calls: runCalls, services: runServices } = createMockServices()
  const { routes: runRoutes } = mountRoutes(runServices)
  const hugeLimit = String(MAX_SAMPLE_LIMIT + 999999)
  await invoke(runRoutes, 'POST', '/api/integration/pipelines/:id/run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', sampleLimit: hugeLimit },
  })
  assert.equal(findCall(runCalls, 'runPipeline')[1].sampleLimit, MAX_SAMPLE_LIMIT,
    '/run: huge sampleLimit clamped to MAX_SAMPLE_LIMIT')

  // Huge sampleLimit on /dry-run is also clamped
  const { calls: dryCalls, services: dryServices } = createMockServices()
  const { routes: dryRoutes } = mountRoutes(dryServices)
  await invoke(dryRoutes, 'POST', '/api/integration/pipelines/:id/dry-run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', sampleLimit: hugeLimit },
  })
  assert.equal(findCall(dryCalls, 'runPipeline')[1].sampleLimit, MAX_SAMPLE_LIMIT,
    '/dry-run: huge sampleLimit clamped to MAX_SAMPLE_LIMIT')

  // sampleLimit = 0 → stripped (undefined)
  const { calls: zeroCalls, services: zeroServices } = createMockServices()
  const { routes: zeroRoutes } = mountRoutes(zeroServices)
  await invoke(zeroRoutes, 'POST', '/api/integration/pipelines/:id/dry-run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', sampleLimit: 0 },
  })
  assert.equal('sampleLimit' in findCall(zeroCalls, 'runPipeline')[1], false,
    'sampleLimit=0 is stripped from input (publicRunInput deletes falsy keys)')

  // Small valid sampleLimit passes through unchanged
  const { calls: smallCalls, services: smallServices } = createMockServices()
  const { routes: smallRoutes } = mountRoutes(smallServices)
  await invoke(smallRoutes, 'POST', '/api/integration/pipelines/:id/dry-run', {
    user: WRITE_USER,
    params: { id: 'pipe_1' },
    body: { workspaceId: 'workspace_1', sampleLimit: 5 },
  })
  assert.equal(findCall(smallCalls, 'runPipeline')[1].sampleLimit, 5,
    'small valid sampleLimit passes through unchanged')
}

async function testListOffsetCap() {
  const { MAX_LIST_OFFSET } = httpRoutes
  assert.equal(typeof MAX_LIST_OFFSET, 'number', 'MAX_LIST_OFFSET is exported')

  // Large offset (above cap) must be clamped at all 4 list endpoints
  const hugeOffset = String(MAX_LIST_OFFSET + 999999)
  const { calls: sysCalls, services: sysServices } = createMockServices()
  const { routes: sysRoutes } = mountRoutes(sysServices)
  await invoke(sysRoutes, 'GET', '/api/integration/external-systems', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', offset: hugeOffset },
  })
  assert.equal(findCall(sysCalls, 'listExternalSystems')[1].offset, MAX_LIST_OFFSET,
    'external-systems: huge offset clamped to MAX_LIST_OFFSET')

  const { calls: pipCalls, services: pipServices } = createMockServices()
  const { routes: pipRoutes } = mountRoutes(pipServices)
  await invoke(pipRoutes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', offset: hugeOffset },
  })
  assert.equal(findCall(pipCalls, 'listPipelines')[1].offset, MAX_LIST_OFFSET,
    'pipelines: huge offset clamped to MAX_LIST_OFFSET')

  const { calls: runCalls, services: runServices } = createMockServices()
  const { routes: runRoutes } = mountRoutes(runServices)
  await invoke(runRoutes, 'GET', '/api/integration/runs', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', offset: hugeOffset },
  })
  assert.equal(findCall(runCalls, 'listPipelineRuns')[1].offset, MAX_LIST_OFFSET,
    'runs: huge offset clamped to MAX_LIST_OFFSET')

  const { calls: dlCalls, services: dlServices } = createMockServices()
  const { routes: dlRoutes } = mountRoutes(dlServices)
  await invoke(dlRoutes, 'GET', '/api/integration/dead-letters', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', offset: hugeOffset },
  })
  assert.equal(findCall(dlCalls, 'listDeadLetters')[1].offset, MAX_LIST_OFFSET,
    'dead-letters: huge offset clamped to MAX_LIST_OFFSET')

  // offset = 0 → treated as no offset (undefined)
  const { calls: zeroCalls, services: zeroServices } = createMockServices()
  const { routes: zeroRoutes } = mountRoutes(zeroServices)
  await invoke(zeroRoutes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', offset: '0' },
  })
  assert.equal(findCall(zeroCalls, 'listPipelines')[1].offset, undefined,
    'offset=0 is treated as no offset (undefined)')

  // Small valid offset passes through unchanged
  const { calls: smallCalls, services: smallServices } = createMockServices()
  const { routes: smallRoutes } = mountRoutes(smallServices)
  await invoke(smallRoutes, 'GET', '/api/integration/pipelines', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', offset: '50' },
  })
  assert.equal(findCall(smallCalls, 'listPipelines')[1].offset, 50,
    'small valid offset passes through unchanged')
}

async function testProvenanceReadRoute() {
  const { calls, services } = createMockServices()
  const { routes, registered } = mountRoutes(services)
  assert.ok(registered.includes('GET /api/integration/provenance'), 'provenance read route registered')

  // unauthenticated → 401/403, reached no service
  let res = await invoke(routes, 'GET', '/api/integration/provenance', { query: { rowId: 'k1' } })
  assertErrorResponse(res, [401, 403])
  assert.equal(findCalls(calls, 'listProvenanceByRow').length, 0, 'unauthenticated read did not reach the registry')

  // a non-integration permission → 403
  res = await invoke(routes, 'GET', '/api/integration/provenance', { user: { permissions: ['other:read'] }, query: { rowId: 'k1' } })
  assertErrorResponse(res, [403])

  // read permission but missing rowId → 400, short-circuits before the registry
  res = await invoke(routes, 'GET', '/api/integration/provenance', { user: READ_USER, query: {} })
  assertErrorResponse(res, [400])
  assert.equal(res.body.error.code, 'ROW_ID_REQUIRED')
  assert.equal(findCalls(calls, 'listProvenanceByRow').length, 0, 'missing rowId short-circuits before the registry')

  // happy path: read permission + rowId → 200; scoped input carries rowId/window/pipeline
  res = await invoke(routes, 'GET', '/api/integration/provenance', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1', rowId: 'k1', pipelineId: 'pipe_1', from: '2026-04-24T00:00:00.000Z', to: '2026-04-25T00:00:00.000Z' },
  })
  assertOkResponse(res, 200)
  assert.ok(Array.isArray(res.body.data) && res.body.data.length === 1, 'timeline array returned')
  assert.deepEqual(
    Object.keys(res.body.data[0]).sort(),
    ['at', 'attrs', 'eventIndex', 'eventType', 'pipelineId', 'rowId', 'runCreatedAt', 'runId', 'runMode', 'runStatus'],
    'serialized entry has exactly the timeline fields (no drop, no extra)',
  )
  const provCall = findCall(calls, 'listProvenanceByRow')[1]
  assert.equal(provCall.rowId, 'k1')
  assert.equal(provCall.pipelineId, 'pipe_1')
  assert.equal(provCall.from, '2026-04-24T00:00:00.000Z')
  assert.equal(provCall.to, '2026-04-25T00:00:00.000Z')

  // write permission also grants read (and reaches the registry, not just a 200 shell)
  res = await invoke(routes, 'GET', '/api/integration/provenance', { user: WRITE_USER, query: { rowId: 'k1' } })
  assertOkResponse(res, 200)
  assert.ok(findCalls(calls, 'listProvenanceByRow').length >= 2, 'write permission also reached the registry')

  // 501 when a host's registry predates listProvenanceByRow (optional-method, like replay)
  const noProv = createMockServices()
  delete noProv.services.pipelineRegistry.listProvenanceByRow
  const { routes: noProvRoutes } = mountRoutes(noProv.services)
  res = await invoke(noProvRoutes, 'GET', '/api/integration/provenance', { user: READ_USER, query: { rowId: 'k1' } })
  assertErrorResponse(res, [501])
  assert.equal(res.body.error.code, 'PROVENANCE_READ_NOT_IMPLEMENTED')
}

// Q4a: GET /api/integration/runs/:runId/provenance — the per-run sub-route. Five gate cases
// (200/401/403/404/501) plus the invariant that matters most here: adding this route must NOT
// have relaxed the by-rowId route's ROW_ID_REQUIRED guard (asserted at the end, against the same
// mounted routes — if someone "unified" the two handlers by making rowId optional, that assertion
// is what goes red).
async function testRunProvenanceSubRoute() {
  const { calls, services } = createMockServices()
  const { routes, registered } = mountRoutes(services)
  assert.ok(registered.includes('GET /api/integration/runs/:runId/provenance'), 'per-run provenance sub-route registered')

  // 200: the run is resolved in the caller's scope first, then the timeline is read. The body is
  // an OBJECT with `items` (not a bare array), and the registry received exactly the scope keys
  // plus the runId from the PATH.
  let res = await invoke(routes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(Array.isArray(res.body.data), false, 'data is an envelope object, not a bare array')
  assert.equal(res.body.data.items.length, 2, 'both events of the run are returned')
  assert.deepEqual(res.body.data.items.map((item) => item.eventIndex), [1, 2], 'events keep their event_index order')
  assert.deepEqual(
    Object.keys(res.body.data.items[0]).sort(),
    ['at', 'attrs', 'eventIndex', 'eventType', 'pipelineId', 'rowId', 'runCreatedAt', 'runId', 'runMode', 'runStatus'],
    'serialized entry has exactly the timeline fields (no drop, no extra)',
  )
  const byRunCall = findCall(calls, 'listProvenanceByRun')[1]
  assert.deepEqual(byRunCall, {
    tenantId: 'tenant_1',
    workspaceId: 'workspace_1',
    runId: 'run_1',
    limit: undefined,
    cursor: undefined,
  }, 'listProvenanceByRun receives exactly {tenantId, workspaceId, runId, limit, cursor}')
  assert.equal(findCall(calls, 'getPipelineRun')[1].tenantId, 'tenant_1',
    'the existence probe was scoped to the caller tenant')
  // f-prov200: the body carries the completeness disclosure next to the items — exactly these
  // four keys, so a client can always tell the first page from the whole timeline.
  assert.deepEqual(Object.keys(res.body.data).sort(), ['items', 'nextCursor', 'total', 'truncated'],
    'the per-run envelope is exactly {items, total, truncated, nextCursor}')
  assert.equal(res.body.data.total, 2, 'total is passed through from the registry')
  assert.equal(res.body.data.truncated, false, 'a complete timeline is reported as NOT truncated')
  assert.equal(res.body.data.nextCursor, null, 'a complete timeline carries no nextCursor')

  // f-prov200: a truncated page's disclosure reaches the wire verbatim, and nothing else the
  // registry might carry does (the route projects the four keys explicitly).
  const truncatedPage = createMockServices()
  truncatedPage.services.pipelineRegistry.listProvenanceByRun = async function listProvenanceByRun(input) {
    truncatedPage.calls.push(['listProvenanceByRun', input])
    return {
      items: [{
        runId: input.runId, pipelineId: 'pipe_1', rowId: 'k1',
        eventType: 'row_cleaned', at: '2026-04-24T01:00:00.000Z', attrs: {},
        eventIndex: 200, runStatus: 'succeeded', runMode: 'full', runCreatedAt: '2026-04-24T01:00:00.000Z',
      }],
      total: 201,
      truncated: true,
      nextCursor: '200',
      internalOnly: 'must-not-serialize',
    }
  }
  const { routes: truncatedRoutes } = mountRoutes(truncatedPage.services)
  const truncatedRes = await invoke(truncatedRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { cursor: '199' },
  })
  assertOkResponse(truncatedRes, 200)
  assert.deepEqual(
    { total: truncatedRes.body.data.total, truncated: truncatedRes.body.data.truncated, nextCursor: truncatedRes.body.data.nextCursor },
    { total: 201, truncated: true, nextCursor: '200' },
    'a truncated page discloses total / truncated / nextCursor on the wire',
  )
  assert.equal('internalOnly' in truncatedRes.body.data, false, 'only the four envelope keys are serialized')
  assert.equal(findCall(truncatedPage.calls, 'listProvenanceByRun')[1].cursor, '199',
    'the caller cursor reaches the registry verbatim (the registry owns its keyset semantics)')

  // f-prov200: a malformed cursor is a typed 400 that never reaches the probe or the registry,
  // and its body does not echo the value. `''` is "no cursor" (first page), not an error.
  //
  // f-prov200 review w1b: the WHOLE wire body is pinned, not just the code — a message that grew
  // the cursor value (or the runId) on the end used to pass here. And it is pinned for two runIds,
  // one the probe would find and one it would 404 on: the two 400s must be byte-identical, which is
  // what "INVALID_CURSOR says nothing about which runs exist" means on the wire.
  const INVALID_CURSOR_WIRE_BODY = {
    ok: false,
    error: { code: 'INVALID_CURSOR', message: 'cursor must be a non-negative integer string', details: {} },
  }
  for (const badCursor of ['abc', '-1', '1.5', ' 1', '1e3', '0x10', '1234567890123456', ['1', '2']]) {
    const wireBodies = []
    for (const runId of ['run_1', 'run_does_not_exist']) {
      const bad = createMockServices()
      const { routes: badRoutes } = mountRoutes(bad.services)
      const badRes = await invoke(badRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
        user: READ_USER,
        params: { runId },
        query: { cursor: badCursor },
      })
      const label = `cursor ${JSON.stringify(badCursor)} on ${runId}`
      assertErrorResponse(badRes, [400])
      assert.equal(badRes.body.error.code, 'INVALID_CURSOR', `${label} → INVALID_CURSOR`)
      assert.equal(Object.keys(badRes.body.error.details || {}).length, 0, 'the 400 carries no details echoing the cursor')
      // What actually goes on the wire: exactly the fixed code + message and the empty details
      // HttpRouteError defaults to — nothing derived from the cursor or the runId.
      const wireBody = JSON.parse(JSON.stringify(badRes.body))
      assert.deepEqual(wireBody, INVALID_CURSOR_WIRE_BODY,
        `${label}: the 400 body is the fixed code + message, echoing neither the cursor nor the runId`)
      const serialized = JSON.stringify(badRes.body)
      for (const echoed of [].concat(badCursor).filter((value) => value.trim() !== '').concat(runId)) {
        assert.equal(serialized.includes(echoed), false, `${label}: the 400 body does not contain ${JSON.stringify(echoed)}`)
      }
      assert.equal(findCalls(bad.calls, 'getPipelineRun').length, 0, 'a bad cursor never reaches the existence probe')
      assert.equal(findCalls(bad.calls, 'listProvenanceByRun').length, 0, 'a bad cursor never reaches the registry')
      wireBodies.push({ status: badRes.statusCode, body: serialized })
    }
    assert.deepEqual(wireBodies[1], wireBodies[0],
      `cursor ${JSON.stringify(badCursor)}: an existing run and an unknown run get the byte-identical 400 (no existence oracle)`)
  }
  // Control for the pair above: WITHOUT a bad cursor the same unknown runId does reach the probe
  // and 404s — so the identical 400s are the cursor gate answering first, not a mock that cannot
  // tell the two runs apart.
  {
    const control = createMockServices()
    const { routes: controlRoutes } = mountRoutes(control.services)
    const controlRes = await invoke(controlRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
      user: READ_USER,
      params: { runId: 'run_does_not_exist' },
      query: { cursor: '5' },
    })
    assertErrorResponse(controlRes, [404])
    assert.equal(controlRes.body.error.code, 'RUN_NOT_FOUND', 'a well-formed cursor on an unknown run is the probe\'s 404')
  }
  const emptyCursor = createMockServices()
  const { routes: emptyCursorRoutes } = mountRoutes(emptyCursor.services)
  const emptyCursorRes = await invoke(emptyCursorRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { cursor: '' },
  })
  assertOkResponse(emptyCursorRes, 200)
  assert.equal(findCall(emptyCursor.calls, 'listProvenanceByRun')[1].cursor, undefined,
    'an empty cursor is the first page, not a refusal')

  // the caller-supplied limit is clamped by the route's own MAX_LIST_LIMIT before the registry
  const { calls: limitCalls, services: limitServices } = createMockServices()
  const { routes: limitRoutes } = mountRoutes(limitServices)
  await invoke(limitRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { limit: String(MAX_LIST_LIMIT + 9999) },
  })
  assert.equal(findCall(limitCalls, 'listProvenanceByRun')[1].limit, MAX_LIST_LIMIT,
    `limit clamped to MAX_LIST_LIMIT (${MAX_LIST_LIMIT}) before the registry`)

  // 401: unauthenticated never reaches either registry method
  const { calls: anonCalls, services: anonServices } = createMockServices()
  const { routes: anonRoutes } = mountRoutes(anonServices)
  const anon = await invoke(anonRoutes, 'GET', '/api/integration/runs/:runId/provenance', { params: { runId: 'run_1' } })
  assertErrorResponse(anon, [401])
  assert.equal(anon.body.error.code, 'UNAUTHENTICATED')
  assert.equal(findCalls(anonCalls, 'listProvenanceByRun').length, 0, 'unauthenticated read did not reach the registry')
  assert.equal(findCalls(anonCalls, 'getPipelineRun').length, 0, 'unauthenticated read did not reach the existence probe')

  // 403: a principal with no integration permission
  const { calls: noPermCalls, services: noPermServices } = createMockServices()
  const { routes: noPermRoutes } = mountRoutes(noPermServices)
  const noPerm = await invoke(noPermRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: { id: 'user_none', tenantId: 'tenant_1', permissions: ['other:read'] },
    params: { runId: 'run_1' },
  })
  assertErrorResponse(noPerm, [403])
  assert.equal(noPerm.body.error.code, 'FORBIDDEN')
  assert.equal(findCalls(noPermCalls, 'listProvenanceByRun').length, 0, 'unauthorized read did not reach the registry')

  // 403: an explicit foreign tenantId is refused before the registry (resolveTenantId)
  const { calls: crossCalls, services: crossServices } = createMockServices()
  const { routes: crossRoutes } = mountRoutes(crossServices)
  const cross = await invoke(crossRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
    query: { tenantId: 'tenant_other' },
  })
  assertErrorResponse(cross, [403])
  assert.equal(findCalls(crossCalls, 'listProvenanceByRun').length, 0, 'cross-tenant query never reached the registry')

  // f-prov200 review r2: the cursor check sits AFTER tenant resolution — where the pre-existing
  // gates already were — so a foreign tenant or a missing tenant context keeps its own 403 whatever
  // the cursor says; INVALID_CURSOR only answers once the caller's scope is settled.
  for (const [label, user, query, code] of [
    ['foreign tenantId + malformed cursor', READ_USER, { tenantId: 'tenant_other', cursor: 'abc' }, 'TENANT_MISMATCH'],
    ['no tenant context + malformed cursor', { id: 'reader_without_tenant', permissions: ['integration:read'] },
      { tenantId: 'tenant_1', cursor: '1e3' }, 'TENANT_CONTEXT_REQUIRED'],
  ]) {
    const gate = createMockServices()
    const { routes: gateRoutes } = mountRoutes(gate.services)
    const gateRes = await invoke(gateRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
      user,
      params: { runId: 'run_1' },
      query,
    })
    assertErrorResponse(gateRes, [403])
    assert.equal(gateRes.body.error.code, code, `${label}: the tenant gate answers (${code}), not INVALID_CURSOR`)
    assert.equal(findCalls(gate.calls, 'getPipelineRun').length, 0, `${label}: never reaches the existence probe`)
    assert.equal(findCalls(gate.calls, 'listProvenanceByRun').length, 0, `${label}: never reaches the registry`)
  }

  // 404: an unknown run and another tenant's run take the same path — the probe misses and the
  // timeline is never read, so an unknown run cannot be distinguished from an empty one.
  const { calls: missCalls, services: missServices } = createMockServices()
  const { routes: missRoutes } = mountRoutes(missServices)
  const missing = await invoke(missRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_does_not_exist' },
    query: { workspaceId: 'workspace_1' },
  })
  assertErrorResponse(missing, [404])
  assert.equal(missing.body.error.code, 'RUN_NOT_FOUND')
  const missingSerialized = JSON.stringify(missing.body)
  assert.equal(missingSerialized.includes('tenant_1'), false, '404 body does not echo the tenant')
  assert.equal(missingSerialized.includes('run_does_not_exist'), false, '404 body does not echo the requested id')
  assert.equal(findCalls(missCalls, 'listProvenanceByRun').length, 0, 'a 404 run never reaches the provenance read')

  const foreign = createMockServices()
  foreign.services.pipelineRegistry.getPipelineRun = async function getPipelineRun(input) {
    foreign.calls.push(['getPipelineRun', input])
    if (input.id === 'run_foreign' && input.tenantId === 'tenant_other') {
      return { id: 'run_foreign', tenantId: 'tenant_other', workspaceId: 'workspace_1', pipelineId: 'pipe_1', status: 'succeeded' }
    }
    const error = new Error('pipeline run not found')
    error.name = 'PipelineNotFoundError'
    error.details = { id: input.id, tenantId: input.tenantId, workspaceId: input.workspaceId }
    throw error
  }
  const { routes: foreignRoutes } = mountRoutes(foreign.services)
  const foreignRes = await invoke(foreignRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_foreign' },
    query: { workspaceId: 'workspace_1' },
  })
  assertErrorResponse(foreignRes, [404])
  assert.deepEqual(foreignRes.body, missing.body, 'foreign-tenant run and non-existent run produce the identical 404 body')
  assert.equal(findCalls(foreign.calls, 'listProvenanceByRun').length, 0, "another tenant's run never reaches the provenance read")

  // 501: a host whose registry predates listProvenanceByRun — the MOUNT must still succeed
  // (the method is NOT in the requireService list), and the auth gate still runs first.
  const noByRun = createMockServices()
  delete noByRun.services.pipelineRegistry.listProvenanceByRun
  const { routes: noByRunRoutes, registered: noByRunRegistered } = mountRoutes(noByRun.services)
  assert.ok(noByRunRegistered.includes('GET /api/integration/runs/:runId/provenance'),
    'route mounts without listProvenanceByRun on the registry')
  const notImpl = await invoke(noByRunRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
  })
  assertErrorResponse(notImpl, [501])
  assert.equal(notImpl.body.error.code, 'PROVENANCE_READ_NOT_IMPLEMENTED')
  const notImplAnon = await invoke(noByRunRoutes, 'GET', '/api/integration/runs/:runId/provenance', { params: { runId: 'run_1' } })
  assertErrorResponse(notImplAnon, [401])

  // 501 (the other optional method): no getPipelineRun → the existence probe cannot run, so the
  // route refuses rather than answering an unscoped timeline.
  const noGet = createMockServices()
  delete noGet.services.pipelineRegistry.getPipelineRun
  const { routes: noGetRoutes } = mountRoutes(noGet.services)
  const noGetRes = await invoke(noGetRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: READ_USER,
    params: { runId: 'run_1' },
  })
  assertErrorResponse(noGetRes, [501])
  assert.equal(noGetRes.body.error.code, 'RUN_READ_NOT_IMPLEMENTED')
  assert.equal(findCalls(noGet.calls, 'listProvenanceByRun').length, 0,
    'without the existence probe the timeline is not read at all')

  // write permission also grants read (same tier ladder as runsGet)
  const { calls: writerCalls, services: writerServices } = createMockServices()
  const { routes: writerRoutes } = mountRoutes(writerServices)
  const writer = await invoke(writerRoutes, 'GET', '/api/integration/runs/:runId/provenance', {
    user: WRITE_USER,
    params: { runId: 'run_1' },
  })
  assertOkResponse(writer, 200)
  assert.equal(findCalls(writerCalls, 'listProvenanceByRun').length, 1, 'write permission reached the registry')

  // INVARIANT: the by-rowId route still hard-requires rowId on the very same mount. Relaxing it
  // (route or registry) to "unify" the two reads turns this red, and the by-rowId handler must
  // still be the one that answers /provenance — not the new sub-route.
  res = await invoke(routes, 'GET', '/api/integration/provenance', { user: READ_USER, query: {} })
  assertErrorResponse(res, [400])
  assert.equal(res.body.error.code, 'ROW_ID_REQUIRED',
    'the cross-run by-rowId route still refuses a request without rowId (Q4a did not widen it)')
}

async function testTemplatesDeriveRoute() {
  const { services } = createMockServices()
  const { routes } = mountRoutes(services)
  const sample = {
    FNumber: 'M1',
    FName: 'Widget',
    FUnitID: { FNumber: '01', FName: 'PCS' },
    FBaseUnitID: { FNumber: '01', FName: 'PCS' },
  }

  // unauthenticated → 401/403
  let res = await invoke(routes, 'POST', '/api/integration/templates/derive', { body: { payloadTemplate: sample } })
  assertErrorResponse(res, [401, 403])

  // read user → 200 (READ-ONLY route); response is the DF-T2a draft (the route reuses T2a)
  res = await invoke(routes, 'POST', '/api/integration/templates/derive', { user: READ_USER, body: { payloadTemplate: sample } })
  assertOkResponse(res, 200)
  const draft = res.body.data
  const byField = Object.fromEntries(draft.fieldRules.map((rule) => [rule.targetField, rule]))
  assert.equal(byField.FNumber.sourceType, 'from_staging', 'scalar → replace')
  assert.equal(byField.FUnitID.sourceType, 'preserve_template', 'reference → preserve')
  assert.ok(!('FBaseUnitID' in byField), 'gated FBaseUnitID excluded from authorable rules')
  assert.deepEqual(draft.gatedFields, ['FBaseUnitID'])
  // P1: the response does NOT echo the raw payloadTemplate (no operator-local customer values);
  // it returns a values-free evidence summary instead.
  assert.ok(!('payloadTemplate' in draft), 'response does not echo the raw payloadTemplate')
  assert.ok(draft.evidence && Array.isArray(draft.evidence.fields), 'response includes a values-free evidence summary')
  const draftJson = JSON.stringify(draft)
  assert.ok(!draftJson.includes('Widget') && !draftJson.includes('PCS'), 'response carries no raw customer values')

  // 400 when payloadTemplate is missing / not an object
  res = await invoke(routes, 'POST', '/api/integration/templates/derive', { user: READ_USER, body: {} })
  assertErrorResponse(res, [400])
  assert.equal(res.body.error.code, 'PAYLOAD_TEMPLATE_REQUIRED')

  // 400 (fail-closed) on an outer K3 { Data: … } envelope — the DF-T2a guard, surfaced by the route
  res = await invoke(routes, 'POST', '/api/integration/templates/derive', { user: READ_USER, body: { payloadTemplate: { Data: { FNumber: 'X' } } } })
  assertErrorResponse(res, [400])
  assert.equal(res.body.error.code, 'TEMPLATE_DERIVE_REJECTED')

  // 400 (fail-closed) on a redaction marker — never derive an executable template from it
  res = await invoke(routes, 'POST', '/api/integration/templates/derive', { user: READ_USER, body: { payloadTemplate: { FNumber: '[redacted]', FName: 'X' } } })
  assertErrorResponse(res, [400])
  assert.equal(res.body.error.code, 'TEMPLATE_DERIVE_REJECTED')
}

// DF-T3b-2a: the OPERATOR preview surface (buildTargetPayloadPreview) must actually RESOLVE a
// from_reference_table reference via the injected (server-side) mapping index — the parity test does
// not exercise this path, so it gets its own coverage here (wire-vs-fixture: test the real surface).
async function testTemplatePreviewReferenceMappingResolution() {
  const { buildTargetPayloadPreview } = httpRoutes.__internals
  const { buildReferenceMappingIndex } = require(path.join(__dirname, '..', 'lib', 'reference-mapping-resolver.cjs'))
  const { K3_REFERENCE_MAPPING_TEMPLATES } = require(path.join(__dirname, '..', 'lib', 'reference-mapping-templates.cjs'))
  const unitGroup = K3_REFERENCE_MAPPING_TEMPLATES.find((t) => t.domain === 'unit-group')
  const input = {
    bodyKey: 'Data',
    payloadTemplate: {},
    sourceRecord: { unitGroupSourceCode: 'STD' },
    fieldRules: [{ targetField: 'FUnitGroupID', sourceType: 'from_reference_table', domain: 'unit-group', sourceField: 'unitGroupSourceCode', shape: 'object-passthrough', completeness: 'require-fnumber-fname' }],
  }

  // happy: injected index → resolved object in the payload; evidence 'resolved'; valid; values-free
  const okIndexes = { 'unit-group': buildReferenceMappingIndex(unitGroup, [{ sourceCode: 'STD', fNumber: '10', fName: 'Each', enabled: true }]) }
  const ok = buildTargetPayloadPreview(input, { referenceMappingIndexes: okIndexes })
  // field-level asserts (the payload uses null-prototype objects from setPath — fine for JSON/wire,
  // but node:assert/strict deepEqual is prototype-sensitive).
  assert.equal(ok.payload.Data.FUnitGroupID.FNumber, '10', 'operator preview resolves FNumber via the injected index')
  assert.equal(ok.payload.Data.FUnitGroupID.FName, 'Each', 'operator preview resolves FName via the injected index')
  assert.equal(ok.valid, true)
  const okRes = ok.targetPayloadPreview.referenceResolutions
  assert.equal(okRes.length, 1)
  assert.equal(okRes[0].status, 'resolved')
  assert.equal(okRes[0].field, 'FUnitGroupID')
  assert.equal(okRes[0].evidence.errorType, undefined, 'resolved → no errorType')
  assert.ok(!JSON.stringify(okRes[0].evidence).includes('Each') && !JSON.stringify(okRes[0].evidence).includes('STD'), 'resolution evidence is values-free')

  // three non-resolved statuses → valid:false (fail-closed via placeholder) + correct errorType
  const cases = {
    unresolved: [{ sourceCode: 'OTHER', fNumber: '9', fName: 'X', enabled: true }],
    ambiguous: [{ sourceCode: 'STD', fNumber: 'A', fName: 'X', enabled: true }, { sourceCode: 'STD', fNumber: 'B', fName: 'Y', enabled: true }],
    'incomplete-row': [{ sourceCode: 'STD', fNumber: 'A', enabled: true }],
  }
  for (const [errorType, rows] of Object.entries(cases)) {
    const out = buildTargetPayloadPreview(input, { referenceMappingIndexes: { 'unit-group': buildReferenceMappingIndex(unitGroup, rows) } })
    assert.equal(out.valid, false, `${errorType}: operator preview fail-closed`)
    assert.ok(out.placeholderErrors.some((e) => /FUnitGroupID/.test(e.field)), `${errorType}: placeholder fires on the unresolved field`)
    assert.equal(out.targetPayloadPreview.referenceResolutions[0].evidence.errorType, errorType, `${errorType}: evidence errorType`)
  }

  // no index injected (T3b-2a default; live bulk-read is T3b-2b) → unresolved fail-closed
  const noIdx = buildTargetPayloadPreview(input, {})
  assert.equal(noIdx.valid, false, 'no index → unresolved fail-closed')
  assert.equal(noIdx.targetPayloadPreview.referenceResolutions[0].evidence.errorType, 'unresolved')
}

// DF-T3b-2b: the preview ROUTE performs a LIVE mapping-sheet bulk-read via the staging source-adapter
// (real adapter + mocked recordsApi through the registry) and resolves from_reference_table — read-only.
async function testTemplatePreviewLiveBulkRead() {
  const { createMetaSheetStagingSourceAdapter } = require(path.join(__dirname, '..', 'lib', 'adapters', 'metasheet-staging-source-adapter.cjs'))
  const stagingSystem = {
    id: 'ms_staging_1', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'staging', kind: 'metasheet:staging', role: 'source',
    config: { objects: { unit_dict: { name: 'unit_dict', sheetId: 'sheet_unit', fieldDetails: [
      { id: 'sourceCode', name: 'sourceCode', type: 'string' }, { id: 'fNumber', name: 'fNumber', type: 'string' },
      { id: 'fName', name: 'fName', type: 'string' }, { id: 'enabled', name: 'enabled', type: 'boolean' },
    ] } } },
  }
  let queryCalls = 0
  let currentRows = []
  const { services } = createMockServices()
  services.externalSystemRegistry.getExternalSystemForAdapter = async (input) => ({ ...stagingSystem, id: input.id })
  // a REAL staging source-adapter backed by a mocked recordsApi (the live bulk-read path, not a fixture index)
  services.adapterRegistry.createAdapter = (_system, deps) => createMetaSheetStagingSourceAdapter({
    system: stagingSystem,
    operatorId: deps && deps.operatorId,
    context: withSheetReadPort({ api: { multitable: { records: { async queryRecords(input) {
      queryCalls += 1
      const offset = Number(input.offset || 0); const limit = Number(input.limit || currentRows.length)
      return currentRows.slice(offset, offset + limit)
    } } } } }, sheetReadPort({ readableFieldIds: ['sourceCode', 'fNumber', 'fName', 'enabled'] })),
  })
  const { routes } = mountRoutes(services)
  const previewBody = () => ({
    bodyKey: 'Data', payloadTemplate: {}, sourceRecord: { unitGroupSourceCode: 'STD' },
    fieldRules: [{ targetField: 'FUnitGroupID', sourceType: 'from_reference_table', domain: 'unit', sourceField: 'unitGroupSourceCode', shape: 'object-passthrough', completeness: 'require-fnumber-fname' }],
    referenceMappingSources: [{ domain: 'unit', systemId: 'ms_staging_1', object: 'unit_dict' }],
  })

  // resolved via the LIVE bulk-read
  currentRows = [{ id: 'm1', sheetId: 'sheet_unit', data: { sourceCode: 'STD', fNumber: '10', fName: 'Each', enabled: true } }]
  let res = await invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: previewBody() })
  assert.ok(queryCalls >= 1, 'route ran a live bulk-read (queryRecords called via the staging adapter)')
  assert.equal(res.body.data.payload.Data.FUnitGroupID.FNumber, '10', 'preview resolved FNumber from the live mapping sheet')
  assert.equal(res.body.data.payload.Data.FUnitGroupID.FName, 'Each')
  assert.equal(res.body.data.valid, true)
  assert.equal(res.body.data.targetPayloadPreview.referenceResolutions[0].status, 'resolved')

  // three-state fail-closed at the preview layer, all via the live bulk-read
  const cases = {
    unresolved: [{ id: 'm1', sheetId: 'sheet_unit', data: { sourceCode: 'OTHER', fNumber: '9', fName: 'X', enabled: true } }],
    ambiguous: [
      { id: 'm1', sheetId: 'sheet_unit', data: { sourceCode: 'STD', fNumber: 'A', fName: 'X', enabled: true } },
      { id: 'm2', sheetId: 'sheet_unit', data: { sourceCode: 'STD', fNumber: 'B', fName: 'Y', enabled: true } },
    ],
    'incomplete-row': [{ id: 'm1', sheetId: 'sheet_unit', data: { sourceCode: 'STD', fNumber: 'A', enabled: true } }],
  }
  for (const [errorType, rows] of Object.entries(cases)) {
    currentRows = rows
    res = await invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: previewBody() })
    assert.equal(res.body.data.valid, false, `${errorType}: preview fail-closed via live bulk-read`)
    assert.equal(res.body.data.targetPayloadPreview.referenceResolutions[0].evidence.errorType, errorType, `${errorType}: evidence errorType`)
  }

  // a bad domain (no built-in template) is rejected 400
  currentRows = []
  res = await invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: { ...previewBody(), referenceMappingSources: [{ domain: 'not-a-domain', systemId: 'ms_staging_1', object: 'x' }] } })
  assert.equal(res.body.error.code, 'INVALID_TEMPLATE_PREVIEW', 'unknown reference mapping domain rejected')
}

// DF-T3b-2b P1/P2: the bulk-read entry point must fail closed on (P1) a non-staging system — so the
// preview can't become an arbitrary-adapter read() into K3/other externals — and (P2) a duplicate
// domain — never silently last-wins. Both reject BEFORE any adapter is created / any read runs.
// With several organizations a request acts for the organization of its verified session, whatever tenant it names.
async function testStrictOrganizationAcrossRoutes() {
  const { calls, services } = createMockServices()
  const { routes, registered } = mountRoutes(services, { sheetOrgAuthority: { requiresOrganization: true } })
  const user = { id: 'admin', roles: ['admin'], tenantId: 'other' }
  const failures = []
  for (const [method, path] of httpRoutes.ROUTES) {
    const reply = await invoke(routes, method, path, { user, authenticatedTenantId: 'home', query: { tenantId: 'other' } })
    if (reply.statusCode !== 403 || reply.body.error.code !== 'TENANT_MISMATCH') failures.push(path)
  }
  assert.deepEqual(failures, [])
  const missing = await invoke(routes, 'GET', '/api/integration/pipelines', { user })
  assert.equal(missing.statusCode, 403)
  assert.equal(missing.body.error.code, 'TENANT_CLAIM_REQUIRED')
  // The id of a plugin project names a tenant too.
  const foreignProject = await invoke(routes, 'GET', '/api/integration/pipelines', {
    user: { id: 'admin', roles: ['admin'] }, authenticatedTenantId: 'home', query: { projectId: 'other:integration-core' },
  })
  assert.equal(foreignProject.statusCode, 403)
  assert.equal(foreignProject.body.error.code, 'TENANT_MISMATCH')
  // A job calls these entries without a request; its principal is held to the same rule.
  const run = { pipelineId: 'pipeline', triggeredBy: 'automation', dryRun: true }
  for (const [name, entry] of Object.entries(registered.governedEntries)) {
    const job = name === 'runGovernedPipeline' ? run : { configId: 'config' }
    await assert.rejects(entry({ user, authenticatedTenantId: 'home' }, job), { code: 'TENANT_MISMATCH' }, name)
  }
  assert.equal(calls.length, 0)
  const own = await invoke(routes, 'GET', '/api/integration/pipelines', {
    user: { id: 'admin', roles: ['admin'] }, authenticatedTenantId: 'home',
  })
  assertOkResponse(own, 200)
  assert.equal(findCall(calls, 'listPipelines')[1].tenantId, 'home')
}

// A platform administrator without a tenant may name any one where one organization is served. Where several are, the
// session's organization becomes theirs.
async function testStrictOrganizationOfATenantlessPlatformAdmin() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services, { sheetOrgAuthority: { requiresOrganization: true } })
  const session = () => ({ user: { id: 'platform', roles: ['admin'], permissions: ['role:admin'] }, authenticatedTenantId: 'home' })
  const named = await invoke(routes, 'GET', '/api/integration/pipelines', { ...session(), query: { tenantId: 'other' } })
  assert.equal(named.statusCode, 403)
  assert.equal(named.body.error.code, 'TENANT_MISMATCH')
  assert.equal(calls.length, 0, 'nothing of the other organization is read')
  const unnamed = await invoke(routes, 'GET', '/api/integration/pipelines', session())
  assertOkResponse(unnamed, 200)
  assert.equal(findCall(calls, 'listPipelines')[1].tenantId, 'home')
}

async function testTemplatePreviewBulkReadGuards() {
  const { createMetaSheetStagingSourceAdapter } = require(path.join(__dirname, '..', 'lib', 'adapters', 'metasheet-staging-source-adapter.cjs'))
  const stagingSystem = {
    id: 'ms_staging_1', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'staging', kind: 'metasheet:staging', role: 'source',
    config: { objects: { unit_dict: { name: 'unit_dict', sheetId: 'sheet_unit', fieldDetails: [
      { id: 'sourceCode', name: 'sourceCode', type: 'string' }, { id: 'fNumber', name: 'fNumber', type: 'string' },
      { id: 'fName', name: 'fName', type: 'string' }, { id: 'enabled', name: 'enabled', type: 'boolean' },
    ] } } },
  }
  let createAdapterCalls = 0
  let queryCalls = 0
  const { services } = createMockServices()
  // an 'erp' (non-staging) system for id 'erp_sys'; staging otherwise
  services.externalSystemRegistry.getExternalSystemForAdapter = async (input) =>
    input.id === 'erp_sys'
      ? { id: 'erp_sys', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'K3', kind: 'erp', role: 'target' }
      : { ...stagingSystem, id: input.id }
  services.adapterRegistry.createAdapter = (system, deps) => {
    createAdapterCalls += 1
    return createMetaSheetStagingSourceAdapter({
      system,
      operatorId: deps && deps.operatorId,
      context: withSheetReadPort({ api: { multitable: { records: { async queryRecords() { queryCalls += 1; return [] } } } } }, sheetReadPort({ readableFieldIds: [] })),
    })
  }
  const { routes } = mountRoutes(services)
  const rule = { targetField: 'FUnitGroupID', sourceType: 'from_reference_table', domain: 'unit', sourceField: 'unitGroupSourceCode', shape: 'object-passthrough', completeness: 'require-fnumber-fname' }
  const base = { bodyKey: 'Data', payloadTemplate: {}, sourceRecord: { unitGroupSourceCode: 'STD' }, fieldRules: [rule] }

  // P1: a non-staging systemId → 400, and the adapter is NEVER created / NO read runs
  let res = await invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: { ...base, referenceMappingSources: [{ domain: 'unit', systemId: 'erp_sys', object: 'unit_dict' }] } })
  assert.equal(res.body.error.code, 'INVALID_TEMPLATE_PREVIEW', 'P1: non-staging system rejected')
  assert.equal(createAdapterCalls, 0, 'P1: a non-staging system NEVER creates an adapter')
  assert.equal(queryCalls, 0, 'P1: a non-staging system NEVER triggers a read')

  // P2: duplicate domain → 400, rejected before any adapter/read (no silent last-wins)
  res = await invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: { ...base, referenceMappingSources: [
    { domain: 'unit', systemId: 'ms_staging_1', object: 'unit_dict' },
    { domain: 'unit', systemId: 'ms_staging_1', object: 'other_sheet' },
  ] } })
  assert.equal(res.body.error.code, 'INVALID_TEMPLATE_PREVIEW', 'P2: duplicate domain rejected')
  assert.equal(createAdapterCalls, 0, 'P2: duplicate-domain config rejected before any adapter/read')

  // control: a valid staging source still works (the guards do not block the happy path)
  res = await invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: { ...base, referenceMappingSources: [{ domain: 'unit', systemId: 'ms_staging_1', object: 'unit_dict' }] } })
  assert.equal(createAdapterCalls, 1, 'a valid staging source DOES create the adapter')
  assert.ok(queryCalls >= 1, 'a valid staging source DOES read')
}


const K3_READ_CONFIG = {
  version: 1, systemId: 'sys_1', requiredKind: 'erp:k3-wise-webapi', object: 'material', mode: 'single_record',
  readPath: '/K3API/Material/GetDetail', readMethod: 'POST', operations: ['read'], keyField: 'FNumber', containerPaths: ['Data'],
}

const operatorSites = {
  async 'read-source probe'() {
    return sourceAdapterDeps({}, (routes) => invoke(routes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
      user: WRITE_USER, params: { id: 'sys_1' }, body: { config: K3_READ_CONFIG, inputs: { key: 'M-001' } },
    }))
  },
  async 'configured read'() {
    return sourceAdapterDeps({
      readSourceConfigStore: { async getForRuntime(input) { return { id: input.id, systemId: 'sys_1', status: 'approved', config: { ...K3_READ_CONFIG, fieldMap: [{ source: 'FName', target: 'col_name' }] } } } },
    }, (routes) => invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
      user: WRITE_USER, params: { id: 'rsc_ok' }, body: { inputs: { key: 'M-001' } },
    }))
  },
  async 'composition run'() {
    const step = { ...K3_READ_CONFIG, mode: 'resolver_lookup', readPath: '/K3API/Material/GetList', containerPaths: ['Data.Rows'], resolverRule: 'exactly_one', fieldMap: [{ source: 'FItemID', target: 'internal_id' }] }
    return sourceAdapterDeps({
      readSourceConfigStore: { async getForRuntime(input) { return { id: input.id, systemId: 'sys_1', status: 'approved', config: step } } },
      readSourceCompositionConfigStore: { async getForRuntime(input) {
        return { id: input.id, status: 'approved', name: 'c', config: { version: 1, name: 'c', operations: ['read'], steps: [
          { id: 'a', readSourceConfigId: 'cfg_a' },
          { id: 'b', readSourceConfigId: 'cfg_b', input: { fromStep: 'a', sourceTarget: 'internal_id', toInput: 'key' } },
        ] } }
      } },
    }, (routes) => invoke(routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: WRITE_USER, params: { id: 'rscc_1' }, body: { inputs: { key: 'M-001' } },
    }))
  },
  async 'template preview'() {
    return sourceAdapterDeps({ externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'metasheet:staging', config: {} } } } },
      (routes) => invoke(routes, 'POST', '/api/integration/templates/preview', { user: WRITE_USER, body: {
        bodyKey: 'Data', payloadTemplate: {}, sourceRecord: { code: 'STD' },
        fieldRules: [{ targetField: 'FUnitGroupID', sourceType: 'from_reference_table', domain: 'unit', sourceField: 'code', shape: 'object-passthrough', completeness: 'require-fnumber-fname' }],
        referenceMappingSources: [{ domain: 'unit', systemId: 'ms_staging_1', object: 'unit_dict' }],
      } }))
  },
  async 'external-write dry-run'() {
    const world = sheetReadWorld()
    await world.dryRun()
    return world.adapterDeps
  },
  async 'external-write apply'() {
    const world = sheetReadWorld()
    const token = (await world.dryRun()).body.data.dryRunToken
    world.adapterDeps.length = 0
    await world.apply(token)
    return world.adapterDeps
  },
}

async function sourceAdapterDeps(overrides, send) {
  const deps = []
  const { services } = createMockServices({
    externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'erp:k3-wise-webapi', credentials: {}, config: { objects: {} } } } },
    adapterRegistry: { createAdapter(_system, given) {
      deps.push(given)
      return { async read() { return { records: [], raw: { Data: { FName: 'x', Rows: [{ FItemID: '1' }] } }, done: true } } }
    } },
    ...overrides,
  })
  await send(mountRoutes(services).routes)
  return deps
}

async function testEverySourceReadNamesTheRequester() {
  const wrong = []
  for (const [site, run] of Object.entries(operatorSites)) {
    const deps = await run()
    assert.ok(deps.length > 0, `${site}: the route built its source adapter`)
    if (!deps.every((given) => given && given.operatorId === 'user_write')) wrong.push(site)
  }
  assert.deepEqual(wrong, [], 'source adapters built without the requester as operator')
}

async function testRunRoutesNameTheRequester() {
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services)
  for (const path of ['/api/integration/pipelines/:id/run', '/api/integration/pipelines/:id/dry-run']) {
    await invoke(routes, 'POST', path, {
      user: WRITE_USER, params: { id: 'pipe_1' }, query: { operatorId: 'user_other' },
      body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', mode: 'manual', operatorId: 'user_other' },
    })
  }
  assert.deepEqual(findCalls(calls, 'runPipeline').map(([, input]) => input.operatorId), ['user_write', 'user_write'])
}

function sheetReadWorld({ grants = { user_write: ['sheet_src', 'sheet_tgt'] }, contextOptions, onQuery } = {}) {
  const { createAdapterRegistry } = require('../lib/contracts.cjs')
  const { createMetaSheetStagingSourceAdapterFactory } = require('../lib/adapters/metasheet-staging-source-adapter.cjs')
  const allowed = { user_creator: ['sheet_src', 'sheet_tgt', 'sheet_unrelated'], ...grants }
  const hidden = []
  const sourceHidden = []
  const port = sheetReadPort(({ userId, sheetId }) => {
    if (!(allowed[userId] || []).includes(sheetId)) return null
    if (sheetId === 'sheet_src') return { readableFieldIds: ['c', 'n', 'qty'].filter(field => !sourceHidden.includes(field)), hiddenFieldIds: [...sourceHidden] }
    return { readableFieldIds: ['code', 'name', 'other'].filter((field) => !hidden.includes(field)), hiddenFieldIds: [...hidden] }
  })
  const rows = [
    { id: 'rec_s1', sheetId: 'sheet_src', version: 1, data: { c: 'MAT-1', n: 'Bolt' } },
    { id: 'rec_t1', sheetId: 'sheet_tgt', version: 1, data: { code: 'MAT-0', name: 'Nut' } },
  ]
  const recordCalls = []
  const recordsApi = {
    async queryRecords(input) {
      recordCalls.push(['queryRecords', input.sheetId])
      onQuery?.(input.sheetId, allowed, hidden)
      return rows.filter((row) => row.sheetId === input.sheetId && Object.entries(input.filters || {}).every(([field, value]) => row.data[field] === value))
        .slice(input.offset || 0, (input.offset || 0) + (input.limit || 1000))
    },
    async createRecord(input) { recordCalls.push(['createRecord', input.sheetId]); const row = { id: `rec_${rows.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } }; rows.push(row); return row },
    async patchRecord(input) { recordCalls.push(['patchRecord', input.sheetId]); return rows.find((row) => row.id === input.recordId) },
  }
  const base = { tenantId: 'tenant_1', workspaceId: 'workspace_1', status: 'active' }
  const systems = {
    source_rs: { ...base, id: 'source_rs', name: 'staging', kind: 'metasheet:staging', role: 'source', config: { objects: { items: { sheetId: 'sheet_src', fields: ['c', 'n'] } } } },
    target_rs: { ...base, id: 'target_rs', name: 'own sheet', kind: 'metasheet:multitable', role: 'target', config: { objects: {
      unrelated: { sheetId: 'sheet_unrelated', keyFields: ['code'], fieldDetails: [{ id: 'code' }] },
      approved_materials: { sheetId: 'sheet_tgt', keyFields: ['code'], fieldDetails: [{ id: 'code' }, { id: 'name' }] },
    } } },
  }
  const pipeline = {
    ...base, id: 'pipe_rs', name: 'sheet to sheet', sourceSystemId: 'source_rs', sourceObject: 'items', targetSystemId: 'target_rs', targetObject: 'approved_materials',
    createdBy: 'user_creator', options: { source: { filters: { n: 'Bolt' } } },
    fieldMappings: [{ sourceField: 'c', targetField: 'code' }, { sourceField: 'n', targetField: 'name' }],
  }
  const adapterDeps = []
  const registry = createAdapterRegistry().registerAdapter('metasheet:staging', createMetaSheetStagingSourceAdapterFactory({
    context: withSheetReadPort({ api: { multitable: { records: recordsApi } } }, contextOptions ? contextOptions.sheetReadAuthority : port),
  }))
  const sourcePayload = { ...rows[0].data, _metaSheetId: 'sheet_src', _metaRecordId: rows[0].id, _metaRecordVersion: 1 }
  const letters = []
  const { services, calls } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) { return systems[input.id] },
      async getExternalSystem(input) { return publicTargetView(systems[input.id]) },
      async getExternalSystemAdapterConfig(input) { return systems[input.id] },
    },
    deadLetterStore: {
      async getDeadLetter(input) { return { ...base, id: input.id, pipelineId: pipeline.id, status: 'open', sourcePayload: { ...sourcePayload } } },
      async markReplayed(input) { return { id: input.id, status: 'replayed' } },
      async createDeadLetter(input) { letters.push(input); return input },
    },
    adapterRegistry: { createAdapter(system, deps) { adapterDeps.push(deps); return registry.createAdapter(system, deps) } },
    pipelineRegistry: { async getPipeline() { return { ...pipeline } } },
  })
  const { createPipelineRunner } = require('../lib/pipeline-runner.cjs')
  services.pipelineRunner = createPipelineRunner({
    ...services,
    context: withSheetReadPort({}, port),
    pipelineRegistry: { async getPipeline() { return { ...pipeline, idempotencyKeyFields: ['c'] } } },
    adapterRegistry: { createAdapter() { return {
      async upsert(input) { calls.push(['replayWrite', input]); return { written: input.records.length } },
    } } },
    watermarkStore: { async getWatermark() {}, async setWatermark() {} },
    runLogger: { async startRun() { return { id: 'run_replay' } }, async finishRun(run) { return run } },
  })
  const storage = createMemoryStorage()
  const { routes } = mountRoutes(services, { storage, recordsApi, sheetReadAuthority: port, ...contextOptions })
  const send = (path, body) => invoke(routes, 'POST', `/api/integration/pipelines/:id/external-write/${path}`, {
    user: WRITE_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', ...body },
  })
  return {
    port, rows, recordCalls, adapterDeps, allowed, hidden, sourceHidden, pipeline, target: systems.target_rs.config.objects.approved_materials,
    tokens: () => Array.from(storage.map.keys()).filter((key) => key.startsWith('integration:c6-write-dry-run-token:')),
    dryRun: (body) => send('dry-run', body),
    apply: (token) => send('apply', { confirm: { dryRunToken: token } }),
    sourcePayload, source: systems.source_rs, letters,
    replays: () => findCalls(calls, 'replayWrite'),
    replay: () => invoke(routes, 'POST', '/api/integration/dead-letters/:id/replay', {
      user: WRITE_USER, params: { id: 'dl_1' }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
    }),
  }
}

function assertSheetReadRefused(res, name) {
  assert.equal(res.statusCode, 403, name)
  assert.equal(res.body.error.code, 'FORBIDDEN', name)
  assert.match(res.body.error.message, /^Sheet unavailable/, name)
  assert.equal(/sheet_(src|tgt)|MAT-|Bolt/.test(JSON.stringify(res.body)), false, `${name}: the answer names neither the sheet nor its content`)
}

function threeUpdates(onQuery) {
  const world = sheetReadWorld({ onQuery })
  world.rows[1].data.code = 'MAT-1'
  for (const code of ['MAT-2', 'MAT-3']) {
    world.rows.push({ sheetId: 'sheet_src', id: `source_${code}`, data: { c: code, n: 'Bolt' } })
    world.rows.push({ sheetId: 'sheet_tgt', id: `target_${code}`, data: { code, name: 'Nut' } })
  }
  return world
}

const externalWriteReadCases = {
  async 'the stored sheet and operator are checked after a source change'() {
    const world = sheetReadWorld()
    world.source.kind = 'http'
    world.source.config = {}
    delete world.sourcePayload._metaRecordId
    delete world.sourcePayload._metaRecordVersion
    world.allowed.user_write = ['sheet_tgt']
    assertSheetReadRefused(await world.replay(), 'stored sheet')
    assert.deepEqual(world.port.calls, [{ userId: 'user_write', sheetId: 'sheet_src' }])
    assert.deepEqual(world.replays(), [])
    world.allowed.user_write.push('sheet_src')
    assertOkResponse(await world.replay(), 202)
    assert.equal(world.replays().length, 1)
    assert.deepEqual(world.recordCalls, [])
  },
  async 'sheet record metadata requires a source sheet'() {
    const world = sheetReadWorld()
    world.source.kind = 'http'
    world.source.config = {}
    for (const field of ['_metaSheetId', '_metaRecordId', '_metaRecordVersion']) delete world.sourcePayload[field]
    for (const field of ['_metaRecordId', '_metaRecordVersion', '_metaSheetId']) {
      world.sourcePayload[field] = null
      const res = await world.replay()
      assert.equal(res.statusCode, 403)
      assert.match(res.body.error.message, /来源表/)
      delete world.sourcePayload[field]
    }
    assert.deepEqual(world.replays(), [])
    world.source.kind = 'metasheet:staging'
    world.allowed.user_write = []
    assertOkResponse(await world.replay(), 202)
    assert.equal(world.replays().length, 1)
    assert.deepEqual(world.port.calls, [])
  },
  async 'stored row and current source'() {
    const world = sheetReadWorld()
    world.allowed.user_write = ['sheet_tgt']
    assertSheetReadRefused(await world.replay(), 'replay')
    world.allowed.user_write.push('sheet_src')
    world.sourceHidden.push('qty')
    world.sourcePayload.qty = 5
    assertSheetReadRefused(await world.replay(), 'stored column')
    delete world.sourcePayload.qty
    world.pipeline.fieldMappings.push({ sourceField: 'qty', targetField: 'other', defaultValue: null })
    assertSheetReadRefused(await world.replay(), 'new mapping')
    world.sourceHidden.length = 0
    world.sourcePayload._metaSheetId = 'sheet_other'
    assertSheetReadRefused(await world.replay(), 'other sheet')
    delete world.sourcePayload._metaSheetId
    assert.equal((await world.replay()).statusCode, 403)
    assert.deepEqual(world.replays(), [])
    world.sourcePayload._metaSheetId = 'sheet_src'
    assertOkResponse(await world.replay(), 202)
    assert.equal(world.replays().length, 1)
    assert.deepEqual(world.recordCalls, [])
  },
  async 'several updates in one apply'() {
    const world = threeUpdates()
    const dry = await world.dryRun()
    assert.equal(dry.body.data.counts.update, 3)
    assert.deepEqual(world.port.calls.map(call => call.sheetId), ['sheet_tgt', 'sheet_src', 'sheet_tgt'])
    world.port.calls.length = 0
    const applied = await world.apply(dry.body.data.dryRunToken)
    assert.equal(applied.body.data.counts.written, 3)
    assert.deepEqual(world.port.calls.map(call => call.sheetId), ['sheet_tgt', 'sheet_src', 'sheet_tgt', 'sheet_tgt'])
  },
  'slow comparison with three rows': () => withElapsedTime(async advance => {
    let queries = 0
    const world = threeUpdates(sheetId => {
      if (sheetId === 'sheet_tgt') advance(++queries === 1 ? 5001 : 5000)
    })
    const dry = await world.dryRun()
    assert.equal(dry.body.data.counts.update, 3)
    assert.deepEqual(world.port.calls.map(call => call.sheetId), ['sheet_tgt', 'sheet_src', 'sheet_tgt', 'sheet_tgt'])
  }),
  'interrupted apply with a third row': () => withElapsedTime(async advance => {
    let applying = false
    let queries = 0
    const world = threeUpdates((sheetId, allowed) => {
      if (applying && sheetId === 'sheet_tgt' && ++queries === 4) {
        advance(5001)
        allowed.user_write = ['sheet_src']
      }
    })
    const dry = await world.dryRun()
    assert.equal(dry.body.data.counts.update, 3)
    applying = true
    const applied = await world.apply(dry.body.data.dryRunToken)
    assertOkResponse(applied, 200)
    assert.equal(applied.body.data.counts.written, 1)
    assert.equal(applied.body.data.counts.failed, 2)
    assert.deepEqual(world.letters.map(row => row.errorCode), ['FORBIDDEN', 'FORBIDDEN'])
    assert.equal(new Set(world.letters.map(row => row.idempotencyKey)).size, 2)
    assert.equal(queries, 4)
    assert.equal(world.recordCalls.filter(([op]) => op === 'patchRecord').length, 1)
  }),
  async 'quantity in the source mapping and transform'() {
    for (const phase of ['dry-run', 'apply']) {
      for (const mapping of [
        { sourceField: 'qty', targetField: 'name', defaultValue: null },
        { sourceField: 'n', targetField: 'name', transform: { fn: 'concat', args: { fields: ['qty'] } } },
      ]) {
        const world = sheetReadWorld()
        world.pipeline.fieldMappings[1] = mapping
        world.rows[0].data.qty = 5
        world.rows[1].data.code = 'MAT-1'
        const token = phase === 'apply' ? (await world.dryRun()).body.data.dryRunToken : null
        if (phase === 'apply') assert.ok(token)
        world.recordCalls.length = 0
        world.sourceHidden.push('qty')
        assertSheetReadRefused(token ? await world.apply(token) : await world.dryRun(), phase)
        assert.deepEqual([world.tokens(), world.recordCalls], [[], []])
      }
    }
  },
  async 'dotted key with a physical field map'() {
    const world = sheetReadWorld()
    world.target.keyFields = ['item.code']
    world.target.fieldDetails[0].id = 'item.code'
    world.target.fieldIdMap = { 'item.code': 'code' }
    world.pipeline.fieldMappings[0].targetField = 'item.code'
    world.rows[1].data.code = 'MAT-1'
    const dry = await world.dryRun()
    assertOkResponse(dry, 200)
    assert.equal(dry.body.data.counts.update, 1)
    const applied = await world.apply(dry.body.data.dryRunToken)
    assert.equal(applied.body.data.counts.written, 1)
    world.hidden.push('code')
    world.recordCalls.length = 0
    assertSheetReadRefused(await world.dryRun(), 'key')
    assert.deepEqual(world.recordCalls, [])
  },
  async 'source and target change between steps'() {
    for (const phase of ['dry-run', 'apply']) {
      for (const field of [null, 'code', 'name']) {
        let change = false
        const world = sheetReadWorld({ onQuery(sheetId, allowed, hidden) {
          if (!change || sheetId !== 'sheet_src') return
          if (field) hidden.push(field)
          else allowed.user_write = ['sheet_src']
        } })
        world.rows[1].data.code = 'MAT-1'
        const token = phase === 'apply' ? (await world.dryRun()).body.data.dryRunToken : null
        world.recordCalls.length = 0
        change = true
        assertSheetReadRefused(token ? await world.apply(token) : await world.dryRun(), phase)
        assert.deepEqual(world.recordCalls, [['queryRecords', 'sheet_src']])
        assert.deepEqual(world.tokens(), [])
      }
    }
  },
  async 'apply checks the matching row again'() {
    let applying = false
    const world = sheetReadWorld({ onQuery(sheetId, allowed) {
      if (applying && sheetId === 'sheet_tgt') allowed.user_write = ['sheet_src']
    } })
    world.rows[1].data.code = 'MAT-1'
    const dry = await world.dryRun()
    assert.equal(dry.body.data.counts.update, 1)
    applying = true
    world.recordCalls.length = 0
    const result = await world.apply(dry.body.data.dryRunToken)
    assertOkResponse(result, 200)
    assert.equal(result.body.data.counts.failed, 1)
    assert.equal(result.body.data.counts.written, 0)
    assert.deepEqual(world.recordCalls, [['queryRecords', 'sheet_src'], ['queryRecords', 'sheet_tgt']])
    assert.deepEqual(world.tokens(), [])
  },
  async 'preview and apply for the selected sheet pair'() {
    const world = sheetReadWorld()
    const dry = await world.dryRun()
    assertOkResponse(dry, 200)
    assert.equal(dry.body.data.counts.add, 1)
    // The target object is asked first; the other object of the target system is not asked for at all.
    assert.deepEqual(world.port.calls, ['sheet_tgt', 'sheet_src', 'sheet_tgt'].map(sheetId => ({
      userId: 'user_write', sheetId, ...(sheetId === 'sheet_tgt' ? { purpose: 'target-lookup' } : {}),
    })))
    const applied = await world.apply(dry.body.data.dryRunToken)
    assertOkResponse(applied, 200)
    assert.equal(applied.body.data.counts.written, 1)
    assert.equal(world.port.calls.some((call) => call.sheetId === 'sheet_unrelated' || call.userId !== 'user_write'), false)
  },
  async 'target preflight stops before source query'() {
    const world = sheetReadWorld({ grants: { user_write: ['sheet_src'] } })
    assertSheetReadRefused(await world.dryRun(), 'dry run')
    assert.deepEqual([world.tokens(), world.recordCalls], [[], []])
    assert.deepEqual(world.port.calls.map((call) => call.sheetId), ['sheet_tgt'])
  },
  async 'a target key or mapped column hidden by its definition: refused before the source read and before a token'() {
    for (const column of ['code', 'name']) {
      const world = sheetReadWorld()
      world.hidden.push(column)
      assertSheetReadRefused(await world.dryRun(), `dry run, ${column}`)
      assert.deepEqual([world.tokens(), world.recordCalls], [[], []])
    }
  },
  async 'a hidden target column that the pipeline does not map changes nothing'() {
    const world = sheetReadWorld()
    world.hidden.push('other')
    const dry = await world.dryRun()
    assertOkResponse(dry, 200)
    assertOkResponse(await world.apply(dry.body.data.dryRunToken), 200)
  },
  async 'a mapped target column hidden after the dry run: the apply is refused, uses up its token and writes no row'() {
    const world = sheetReadWorld()
    const token = (await world.dryRun()).body.data.dryRunToken
    world.hidden.push('name')
    world.recordCalls.length = 0
    assertSheetReadRefused(await world.apply(token), 'apply')
    assert.deepEqual([world.tokens(), world.recordCalls, world.rows.length], [[], [], 2])
  },
  async 'source stops before row query'() {
    const world = sheetReadWorld({ grants: { user_write: ['sheet_tgt'] } })
    assertSheetReadRefused(await world.dryRun(), 'dry run')
    assert.deepEqual([world.tokens(), world.recordCalls], [[], []])
  },
  async 'missing host service: refused'() {
    const world = sheetReadWorld({ contextOptions: { sheetReadAuthority: undefined } })
    assertSheetReadRefused(await world.dryRun(), 'dry run')
    assert.deepEqual([world.tokens(), world.recordCalls], [[], []])
  },
  async 'a refused apply uses up its token and writes no row'() {
    for (const lost of ['sheet_tgt', 'sheet_src']) {
      const world = sheetReadWorld()
      const token = (await world.dryRun()).body.data.dryRunToken
      assert.equal(world.tokens().length, 1)
      world.allowed.user_write = ['sheet_src', 'sheet_tgt'].filter((sheetId) => sheetId !== lost)
      world.recordCalls.length = 0
      assertSheetReadRefused(await world.apply(token), `apply without ${lost}`)
      assert.deepEqual([world.tokens(), world.recordCalls, world.rows.length], [[], [], 2], `${lost}: token used up, nothing read or written`)
      world.allowed.user_write = ['sheet_src', 'sheet_tgt']
      const again = await world.apply(token)
      assert.equal(again.body.ok, false, 'the same token does not work a second time')
      assert.equal(world.rows.length, 2)
    }
  },
}

async function testExternalWriteReadsBothSheetsForTheRequester() {
  const failures = []
  for (const [name, run] of Object.entries(externalWriteReadCases)) {
    await run().catch((error) => failures.push(`${name}: ${error.message}`))
  }
  assert.deepEqual(failures, [])
}

async function testStockPreparationPullEntries() {
  for (const kind of ['data-source:sql-readonly', 'bridge:legacy-sql-readonly']) {
    for (const sheetReadAuthority of [undefined, sheetReadPort(() => { throw new Error('not part of the pull') })]) {
      const records = createTableActionRecordsApi()
      const adapterDeps = []
      const { services } = createMockServices({
        externalSystemRegistry: { async getExternalSystemForAdapter(input) {
          return { id: input.id, tenantId: input.tenantId, workspaceId: input.workspaceId, name: 'PLM', kind, role: 'source', config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' } }
        } },
        adapterRegistry: { createAdapter(_system, deps) {
          adapterDeps.push(deps)
          const source = createTableActionSourceAdapter()
          if (kind !== 'bridge:legacy-sql-readonly') return source
          return { async read(input) {
            return { ...await source.read(input), metadata: { limit: input.limit } }
          } }
        } },
      })
      const { routes, registered } = mountRoutes(services, {
        recordsApi: records.recordsApi,
        sheetReadAuthority,
        config: {
          stockPreparationTableActions: [tableActionConfig({ source: { externalSystemId: 'plm_source', kind } })],
          stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: ['stockPreparationMain'] },
        },
      })
      const send = (path, body) => invoke(routes, 'POST', `/api/integration/table-actions/:actionId/${path}`, {
        user: WRITE_USER, params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID }, body,
      })
      const { createIntegrationRunPort } = require('../lib/integration-run-port.cjs')
      const port = createIntegrationRunPort({ governedEntries: registered.governedEntries })
      const automatic = await port.run({
        context: { user: WRITE_USER, authUser: WRITE_USER, authenticatedTenantId: WRITE_USER.tenantId,
          query: {}, params: {}, body: { parameters: { projectNo: 'P-001' } } },
        job: { kind: 'stock_prep_pull', projectNo: 'P-001' },
        checkpoint: async () => {},
      })
      assert.equal(automatic.status, 'succeeded', kind)
      const dry = await send('dry-run', { parameters: { projectNo: 'P-001' } })
      assertOkResponse(dry, 200)
      assert.equal(dry.body.data.status, 'ready')
      const applied = await send('apply', { parameters: { projectNo: 'P-001' }, confirm: { dryRunToken: dry.body.data.dryRunToken, dryRunRevision: dry.body.data.revision } })
      assertOkResponse(applied, 200)
      assert.ok(records.calls.length > 0, `${kind}: the pull reached its own target sheet`)
      assert.ok(adapterDeps.length > 0)
      assert.equal(adapterDeps.some((deps) => deps && 'operatorId' in deps), false, `${kind}: no operator on the pull's source adapter`)
      if (sheetReadAuthority) assert.deepEqual(sheetReadAuthority.calls, [], `${kind}: the authority is not asked`)
    }
  }
}

function tableActionConfig(overrides = {}) {
  const { source: sourceOverrides = {}, target: targetOverrides = {}, ...rest } = overrides
  return {
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    ...rest,
    source: {
      externalSystemId: 'plm_sql_source',
      kind: 'data-source:sql-readonly',
      ...sourceOverrides,
    },
    target: {
      sheetId: 'sheet_stock_configured',
      objectId: 'stockPreparationMain',
      ...targetOverrides,
    },
  }
}

function tableActionConfigWithIncompleteTargetFieldMap() {
  return {
    ...tableActionConfig(),
    target: {
      sheetId: 'sheet_stock_configured',
      objectId: 'stockPreparationMain',
      fieldIdMap: {
        projectNo: 'fld_project_no',
        componentSourceId: 'fld_component_source_id',
      },
    },
  }
}

function tableActionPlmData() {
  return {
    DN_PDM_PathExAttrInfo: [{ FileCode: 'P-001', Parent_OBJ_ID: 'PATH-1' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'PATH-1' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'ORDER-1', path_id: 'PATH-1' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2' }],
    DN_PDM_PartLibraryInfo: [{ OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' }],
    DN_PDM_BomHeadInfo: [],
    DN_PDM_BomDetailsInfo: [],
  }
}

function createTableActionSourceAdapter(data = tableActionPlmData(), calls = []) {
  return {
    async read(input = {}) {
      calls.push(['sourceRead', clone(input)])
      const rows = Array.isArray(data[input.object]) ? data[input.object] : []
      const matches = rows.filter((row) =>
        Object.entries(input.filters || {}).every(([field, expected]) => row[field] === expected),
      )
      const offset = input.cursor ? Number(input.cursor) : 0
      const limit = input.limit || 1000
      const records = matches.slice(offset, offset + limit).map(clone)
      return {
        records,
        done: offset + records.length >= matches.length,
        nextCursor: offset + records.length < matches.length ? String(offset + records.length) : null,
      }
    },
  }
}

function createTableActionRecordsApi() {
  const rows = []
  const calls = []
  const recordsApi = {
    async queryRecords(input = {}) {
      calls.push(['queryRecords', clone(input)])
      return rows
        .filter((row) => row.sheetId === input.sheetId)
        .filter((row) => Object.entries(input.filters || {}).every(([field, expected]) => row.data[field] === expected))
        .slice(input.offset || 0, (input.offset || 0) + (input.limit || 1000))
        .map(clone)
    },
    async createRecord(input = {}) {
      calls.push(['createRecord', clone(input)])
      const record = {
        id: `rec_${rows.length + 1}`,
        sheetId: input.sheetId,
        version: 1,
        data: { ...(input.data || {}) },
      }
      rows.push(record)
      return clone(record)
    },
    async patchRecord(input = {}) {
      calls.push(['patchRecord', clone(input)])
      const row = rows.find((entry) => entry.sheetId === input.sheetId && entry.id === input.recordId)
      if (!row) throw new Error(`record not found: ${input.recordId}`)
      row.version += 1
      row.data = { ...row.data, ...(input.changes || {}) }
      return clone(row)
    },
  }
  return { rows, calls, recordsApi }
}

function createStockPreparationTargetProvisioningApi({
  sheetExists = false,
  missingFields = [],
  currentOptionsByField = {}, // FOS-4: { [targetFieldId]: [{value,...}] } served by the read-only getObjectField
  // B3: a CAPABLE host (the shipped one exposes ensureSystemBase). Every ensure route's decision-A
  // pin below runs against this shape, so a base the route derives is asserted as the derived
  // value and a base it must not derive (sandbox) is asserted as null ON A HOST THAT COULD.
  withEnsureSystemBase = true,
  existingBases = [], // [{ id, owned?: true }] — an owned row makes ensureSystemBase refuse (409)
} = {}) {
  const calls = []
  const bases = new Map(existingBases.map((base) => [base.id, { ...base }]))
  let sheet = sheetExists
    ? { id: 'sheet_stock_canonical_private', baseId: 'base_stock', name: 'PLM Stock Preparation Main', description: null }
    : null
  let missing = new Set(missingFields)
  const api = {
    async findObjectSheet(input) {
      calls.push(['findObjectSheet', clone(input)])
      return sheet ? clone(sheet) : null
    },
    async resolveFieldIds(input) {
      calls.push(['resolveFieldIds', clone(input)])
      const out = {}
      for (const fieldId of input.fieldIds || []) {
        if (!missing.has(fieldId)) out[fieldId] = `fld_${fieldId}`
      }
      return out
    },
    async ensureObject(input) {
      calls.push(['ensureObject', clone(input)])
      sheet = { id: 'sheet_stock_canonical_created', baseId: input.baseId || 'base_default', name: input.descriptor.name, description: input.descriptor.description || null }
      missing = new Set()
      return {
        baseId: sheet.baseId,
        sheet: clone(sheet),
        fields: input.descriptor.fields.map((field, index) => ({
          id: `physical_${index}_${field.id}`,
          sheetId: sheet.id,
          name: field.name,
          type: field.type,
          property: field.property || {},
          order: index,
        })),
      }
    },
    // FOS-2b-pre: read-only current-field-options reader (used by non-default sync modes).
    async getObjectField(input) {
      calls.push(['getObjectField', clone(input)])
      const options = currentOptionsByField[input.fieldId]
      if (!options) return null
      return {
        id: `fld_${input.fieldId}`,
        sheetId: sheet ? sheet.id : 'sheet_stock_canonical_private',
        name: input.fieldId,
        type: 'select',
        property: { options: clone(options) },
        order: 0,
      }
    },
    async patchObjectFieldProperty(input) {
      calls.push(['patchObjectFieldProperty', clone(input)])
      return {
        id: `fld_${input.fieldId}`,
        sheetId: sheet ? sheet.id : 'sheet_stock_canonical_private',
        name: input.fieldId,
        type: 'select',
        property: clone(input.propertyPatch || {}),
        order: calls.length,
      }
    },
  }
  if (withEnsureSystemBase) {
    api.ensureSystemBase = async (input) => {
      calls.push(['ensureSystemBase', clone(input)])
      const existing = bases.get(input.baseId)
      if (existing && existing.owned) {
        throw Object.assign(new Error(`Refusing to adopt multitable base ${input.baseId} as a system base (owned)`), {
          name: 'MultitableBaseAdoptionError',
          code: 'MULTITABLE_BASE_ADOPTION_REFUSED',
          status: 409,
          baseId: input.baseId,
          reason: 'owned',
        })
      }
      const created = !existing
      if (created) bases.set(input.baseId, { id: input.baseId })
      return { baseId: input.baseId, created }
    }
  }
  return { api, calls }
}

async function testStockPreparationTargetProvisioningRoutes() {
  const provisioning = createStockPreparationTargetProvisioningApi()
  const records = createTableActionRecordsApi()
  const { routes, registered } = mountRoutes(createMockServices().services, {
    provisioningApi: provisioning.api,
    recordsApi: records.recordsApi,
  })

  assert.ok(
    registered.includes('GET /api/integration/stock-preparation/target/readiness'),
    'stock-preparation target readiness route registered',
  )
  assert.ok(
    registered.includes('POST /api/integration/stock-preparation/target/ensure'),
    'stock-preparation target ensure route registered',
  )
  assert.ok(
    registered.includes('GET /api/integration/stock-preparation/sandbox-target/readiness'),
    'stock-preparation sandbox target readiness route registered',
  )
  assert.ok(
    registered.includes('POST /api/integration/stock-preparation/sandbox-target/ensure'),
    'stock-preparation sandbox target ensure route registered',
  )

  let res = await invoke(routes, 'GET', '/api/integration/stock-preparation/target/readiness', {
    user: WRITE_USER,
    query: { projectId: 'tenant_1:integration-core' },
  })
  assert.equal(res.statusCode, 403, 'write user cannot inspect target readiness')
  assert.equal(provisioning.calls.length, 0, 'non-admin request does not reach provisioning API')

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/target/ensure', {
    user: ADMIN_USER,
    body: { projectId: 'tenant_1:integration-core', sheetId: 'evil_sheet', permission: 'admin' },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_TARGET_REQUEST_INVALID')
  assert.equal(provisioning.calls.length, 0, 'client-supplied sheetId/permission is rejected before provisioning')

  res = await invoke(routes, 'GET', '/api/integration/stock-preparation/sandbox-target/readiness', {
    user: WRITE_USER,
    query: { projectId: 'tenant_1:integration-core', objectId: 'plm_stock_preparation_sandbox_validation' },
  })
  assert.equal(res.statusCode, 403, 'write user cannot inspect sandbox target readiness')
  assert.equal(provisioning.calls.length, 0, 'non-admin sandbox request does not reach provisioning API')

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: 'plm_stock_preparation_sandbox_validation',
      sheetId: 'evil_sheet',
      permission: 'admin',
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_INVALID')
  assert.equal(provisioning.calls.length, 0, 'sandbox client-supplied sheetId/permission is rejected before provisioning')

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId,
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TARGET_SANDBOX_OBJECT_ID_INVALID')
  assert.equal(res.body.error.details.reason, 'prod_canonical')
  assert.equal(provisioning.calls.length, 0, 'canonical objectId is rejected before sandbox provisioning')

  let callCountBefore = provisioning.calls.length
  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: 'customer_real_table',
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TARGET_SANDBOX_OBJECT_ID_INVALID')
  assert.equal(res.body.error.details.reason, 'not_sandbox_namespace')
  assert.equal(provisioning.calls.length, callCountBefore, 'non-sandbox objectId is rejected before sandbox provisioning')

  callCountBefore = provisioning.calls.length
  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: 'plm_stock_preparation_sandbox_validation',
      optionSets: {
        material_type: [{
          value: 'plate',
          rawSQL: 'select * from private_table',
          functionBody: 'return 1',
          payloadTemplate: { value: 'hidden' },
        }],
      },
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'OPTION_SYNC_EXECUTABLE_REJECTED')
  assert.equal(provisioning.calls.length, callCountBefore, 'invalid sandbox option seed is rejected before provisioning')
  assert.equal(JSON.stringify(res.body).includes('private_table'), false, 'invalid option seed response hides raw values')

  callCountBefore = provisioning.calls.length
  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: 'plm_stock_preparation_sandbox_validation',
      optionSets: {},
      configInfo: { rawSQL: [{ value: 'secret' }] },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_INVALID')
  assert.equal(provisioning.calls.length, callCountBefore, 'conflicting sandbox option aliases are rejected before provisioning')
  assert.equal(JSON.stringify(res.body).includes('secret'), false, 'conflicting alias response hides ignored option values')

  callCountBefore = provisioning.calls.length
  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: 'plm_stock_preparation_sandbox_validation',
      optionSets: {},
      optionSources: { typo_source: [{ value: 'plate' }] },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_SANDBOX_TARGET_REQUEST_INVALID')
  assert.equal(provisioning.calls.length, callCountBefore, 'conflicting sandbox optionSources alias is rejected before provisioning')

  callCountBefore = provisioning.calls.length
  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: 'plm_stock_preparation_sandbox_validation',
      optionSets: {
        typo_source: [{ value: 'plate' }],
      },
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'OPTION_SYNC_UNKNOWN_SOURCE')
  assert.ok(res.body.error.details.targetObjectIdHash)
  assert.equal(provisioning.calls.length, callCountBefore, 'unknown sandbox option source is rejected before provisioning')

  res = await invoke(routes, 'GET', '/api/integration/stock-preparation/target/readiness', {
    user: ADMIN_USER,
    query: { projectId: 'tenant_1:integration-core' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.ready, false)
  assert.equal(res.body.data.mode, 'canonical_missing')
  assert.equal(res.body.data.targetBinding, null)
  assert.equal(res.body.data.evidence.status, 'missing')
  assert.equal(res.body.data.evidence.missingFields.length, STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.length)
  assert.equal(JSON.stringify(res.body.data.evidence).includes('sheet_stock'), false, 'readiness evidence hides sheet id')
  assert.equal(records.calls.length, 0, 'readiness route never uses records API')

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/target/ensure', {
    user: ADMIN_USER,
    body: { projectId: 'tenant_1:integration-core', tenantId: null },
    query: { tenantId: null }, params: { tenantId: null },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.ready, true)
  assert.equal(res.body.data.mode, 'canonical_create')
  assert.deepEqual(res.body.data.targetBinding, {
    sheetId: 'sheet_stock_canonical_created',
    objectId: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId,
    keyField: 'idempotencyKey',
    fieldIdMap: STOCK_PREPARATION_RESOLVED_FIELD_ID_MAP,
  })
  assert.equal(res.body.data.evidence.target.fieldIdMapEmpty, false)
  assert.equal(JSON.stringify(res.body.data.evidence).includes('sheet_stock_canonical_created'), false, 'ensure evidence hides sheet id')
  const ensureCall = findCalls(provisioning.calls, 'ensureObject')[0]
  assert.equal(ensureCall[1].projectId, 'tenant_1:integration-core')
  // Decision A + B3: no REQUEST value ever becomes the base. The base is DERIVED server-side from
  // the authenticated tenant (ensureSystemBase first, then ensureObject in that base). Asserted as
  // the derived value on a capable host — not as null on a host that could not derive.
  assert.notEqual(ensureCall[1].baseId, null, 'B3: a fresh ensure on a capable host lands in the derived base, not the legacy null')
  assert.equal(
    ensureCall[1].baseId,
    deriveStockPreparationBaseId('tenant_1'),
    'decision A + B3: the base is derived server-side from the authenticated tenant; no request value becomes it',
  )
  const systemBaseCalls = findCalls(provisioning.calls, 'ensureSystemBase')
  assert.equal(systemBaseCalls.length, 1, 'B3: exactly one ensureSystemBase on a fresh ensure')
  assert.equal(systemBaseCalls[0][1].baseId, deriveStockPreparationBaseId('tenant_1'))
  assert.ok(
    provisioning.calls.findIndex(([name]) => name === 'ensureSystemBase') < provisioning.calls.findIndex(([name]) => name === 'ensureObject'),
    'B3: the base is ensured BEFORE the table is created in it',
  )
  assert.equal(res.body.data.evidence.ownBaseSource, 'derived')
  assert.equal(res.body.data.evidence.ownBaseCreated, true)
  assert.deepEqual(
    ensureCall[1].descriptor.fields.map((field) => field.id),
    STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => field.id),
    'ensure descriptor is manifest-derived',
  )
  assert.equal(records.calls.length, 0, 'ensure route never uses records API')

  // B3 steering leg: a request tenantId (an admin READ allowance elsewhere) is inert on this WRITE —
  // the derived base is still the PRINCIPAL's.
  const steeredProvisioning = createStockPreparationTargetProvisioningApi()
  const steeredMount = mountRoutes(createMockServices().services, {
    provisioningApi: steeredProvisioning.api,
    recordsApi: createTableActionRecordsApi().recordsApi,
  })
  res = await invoke(steeredMount.routes, 'POST', '/api/integration/stock-preparation/target/ensure', {
    user: ADMIN_USER,
    body: { projectId: 'tenant_other:integration-core', tenantId: 'tenant_other' },
  })
  assertOkResponse(res, 201)
  const steeredEnsure = findCalls(steeredProvisioning.calls, 'ensureObject')[0]
  assert.equal(steeredEnsure[1].projectId, 'tenant_1:integration-core')
  assert.equal(steeredEnsure[1].baseId, deriveStockPreparationBaseId('tenant_1'), 'B3: body tenantId/projectId never steer the derived base')
  assert.notEqual(steeredEnsure[1].baseId, deriveStockPreparationBaseId('tenant_other'))

  const existing = createStockPreparationTargetProvisioningApi({ sheetExists: true })
  const existingMount = mountRoutes(createMockServices().services, {
    provisioningApi: existing.api,
    recordsApi: createTableActionRecordsApi().recordsApi,
  })
  res = await invoke(existingMount.routes, 'POST', '/api/integration/stock-preparation/target/ensure', {
    user: ADMIN_USER,
    body: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.mode, 'canonical_existing')
  assert.deepEqual(res.body.data.targetBinding.fieldIdMap, STOCK_PREPARATION_RESOLVED_FIELD_ID_MAP)
  assert.equal(res.body.data.evidence.target.fieldIdMapEmpty, false)
  assert.equal(findCalls(existing.calls, 'ensureObject').length, 0, 'existing complete target is bound, not recreated')
  assert.equal(findCalls(existing.calls, 'findObjectSheet')[0][1].projectId, 'tenant_1:integration-core', 'default projectId is integration-core scoped')

  const incomplete = createStockPreparationTargetProvisioningApi({ sheetExists: true, missingFields: ['path'] })
  const incompleteMount = mountRoutes(createMockServices().services, {
    provisioningApi: incomplete.api,
    recordsApi: createTableActionRecordsApi().recordsApi,
  })
  res = await invoke(incompleteMount.routes, 'POST', '/api/integration/stock-preparation/target/ensure', {
    user: ADMIN_USER,
    body: { projectId: 'tenant_1:integration-core' },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TARGET_SCHEMA_INCOMPLETE')
  assert.deepEqual(res.body.error.details.missingFields, ['path'])
  assert.equal(JSON.stringify(res.body.error).includes('sheet_stock_canonical_private'), false, 'incomplete error hides sheet id')
  assert.equal(findCalls(incomplete.calls, 'ensureObject').length, 0, 'incomplete existing target is not repaired in place')

  const sandboxObjectId = 'plm_stock_preparation_sandbox_validation'
  const sandboxProvisioning = createStockPreparationTargetProvisioningApi()
  const sandboxMount = mountRoutes(createMockServices().services, {
    provisioningApi: sandboxProvisioning.api,
    recordsApi: createTableActionRecordsApi().recordsApi,
  })
  res = await invoke(sandboxMount.routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: sandboxObjectId,
      label: 'Sandbox Stock Preparation',
      optionSets: {
        material_type: [{ value: 'plate', label: 'Plate' }],
        blank_type: [{ value: 'casting', label: 'Casting' }],
        stock_preparation_status: [{ value: 'pending', label: 'Pending' }],
      },
    },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.ready, true)
  assert.equal(res.body.data.mode, 'sandbox_create')
  assert.equal(res.body.data.targetBindingAvailable, true)
  // THE BINDING THE DEPLOYER MUST PASTE. This route is the sanctioned generator: the 222 window
  // runbook tells an operator to run it and paste the resulting `target` into the table-action
  // config, and until it returned one that instruction dead-ended.
  //
  // WHY RETURNING IT IS NOT A LEAK, given this route used to hide it:
  //   * `objectId` is the caller's OWN request body (see the call above) — handing back an input is
  //     not disclosure;
  //   * `sheetId` and every `fieldIdMap` entry are pure functions of (projectId, objectId), both
  //     caller-supplied, and scripts/ops/stock-preparation-derive-target-binding.mjs prints all 33
  //     of them offline with no authentication at all;
  //   * the canonical sibling route already returns exactly this shape, at exactly this admin tier
  //     (publicStockPreparationTargetResult). The asymmetry was the anomaly.
  // The values-free EVIDENCE channel is untouched below — still hashed, still carrying no option
  // values or labels — because that channel travels further than this response does.
  assert.ok(res.body.data.targetBinding, 'sandbox ensure returns the binding it created')
  assert.equal(res.body.data.targetBinding.sheetId, 'sheet_stock_canonical_created')
  assert.equal(res.body.data.targetBinding.objectId, sandboxObjectId)
  assert.equal(res.body.data.targetBinding.keyField, 'idempotencyKey')
  assert.ok(
    Object.keys(res.body.data.targetBinding.fieldIdMap).length >= 33,
    'sandbox ensure returns the WHOLE fieldIdMap, human columns included — a partial map is what the carry blocker exists to catch',
  )
  for (const humanField of ['notes', 'procurementReply', 'warehouseDone', 'actualArrivalDate']) {
    assert.ok(res.body.data.targetBinding.fieldIdMap[humanField], `sandbox ensure binds ${humanField}`)
  }
  assert.equal(res.body.data.evidence.fieldMapMode, 'sandbox')
  assert.equal(res.body.data.evidence.target.fieldIdMapEmpty, false)
  assert.ok(res.body.data.evidence.objectIdHash, 'sandbox route returns object hash evidence')
  assert.equal(res.body.data.optionSync.ok, true)
  assert.ok(res.body.data.optionSync.target.objectIdHash, 'sandbox option sync returns target hash evidence')
  assert.equal(Object.prototype.hasOwnProperty.call(res.body.data.optionSync.target, 'objectId'), false)
  assert.equal(res.body.data.optionSync.evidence.fields.length, 4, 'sandbox route seeds contract + three config_info option fields')
  // The EVIDENCE half stays values-free and identifier-free: it is the half that ends up in issue
  // reports and support threads, and it still hashes the objectId rather than naming it.
  assert.equal(JSON.stringify(res.body.data.evidence).includes(sandboxObjectId), false, 'sandbox evidence hides object id')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('sheet_stock_canonical_created'), false, 'sandbox evidence hides sheet id')
  assert.equal(JSON.stringify(res.body.data).includes('plate'), false, 'sandbox route response hides option values')
  assert.equal(JSON.stringify(res.body.data).includes('Casting'), false, 'sandbox route response hides option labels')
  const sandboxEnsureCall = findCalls(sandboxProvisioning.calls, 'ensureObject')[0]
  assert.equal(sandboxEnsureCall[1].projectId, 'tenant_1:integration-core')
  // Still null on a CAPABLE host (the fake exposes ensureSystemBase): the sandbox route never opts
  // into own-base resolution, so null is its production value, not a limitation of the fake.
  assert.equal(sandboxEnsureCall[1].baseId, null, 'decision A: a request baseId is never forwarded to provisioning (sanitized to null)')
  assert.equal(findCalls(sandboxProvisioning.calls, 'ensureSystemBase').length, 0, 'B3: the sandbox route never derives a base')
  assert.equal(sandboxEnsureCall[1].descriptor.id, sandboxObjectId)
  assert.notEqual(sandboxEnsureCall[1].descriptor.id, STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId)
  assert.deepEqual(
    sandboxEnsureCall[1].descriptor.fields.map((field) => field.id),
    STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => field.id),
    'sandbox ensure descriptor keeps the stock-prep manifest fields',
  )
  const sandboxOptionPatches = findCalls(sandboxProvisioning.calls, 'patchObjectFieldProperty')
  assert.equal(sandboxOptionPatches.length, 4, 'sandbox ensure seeds select options through the option-sync kernel')
  assert.ok(
    sandboxOptionPatches.every((call) => call[1].objectId === sandboxObjectId),
    'sandbox option seeding patches only the sandbox object id',
  )
  assert.equal(
    sandboxOptionPatches.some((call) => call[1].objectId === STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId),
    false,
    'sandbox option seeding never patches the canonical object',
  )
  const materialPatch = sandboxOptionPatches.find((call) => call[1].fieldId === 'materialType')
  assert.deepEqual(materialPatch[1].propertyPatch.options, [{ value: 'plate', label: 'Plate' }])

  const leakySandbox = createStockPreparationTargetProvisioningApi()
  leakySandbox.api.ensureObject = async (input) => {
    leakySandbox.calls.push(['ensureObject', clone(input)])
    const err = new Error(`cannot provision ${input.descriptor.id} in sheet_sandbox_private`)
    err.status = 500
    err.code = 'HOST_PROVISIONING_FAILED'
    err.details = {
      objectId: input.descriptor.id,
      sheetId: 'sheet_sandbox_private',
    }
    throw err
  }
  const leakyMount = mountRoutes(createMockServices().services, {
    provisioningApi: leakySandbox.api,
    recordsApi: createTableActionRecordsApi().recordsApi,
  })
  res = await invoke(leakyMount.routes, 'POST', '/api/integration/stock-preparation/sandbox-target/ensure', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      objectId: sandboxObjectId,
    },
  })
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.error.code, 'TARGET_SANDBOX_PROVISIONING_FAILED')
  assert.equal(res.body.error.message, 'sandbox stock-preparation target provisioning failed')
  assert.equal(res.body.error.details.reason, 'provisioning_failed')
  assert.equal(JSON.stringify(res.body).includes(sandboxObjectId), false, 'sandbox host error response hides object id')
  assert.equal(JSON.stringify(res.body).includes('sheet_sandbox_private'), false, 'sandbox host error response hides sheet id')
}

async function testStockPreparationOptionSyncRoute() {
  const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
  const records = createTableActionRecordsApi()
  const { routes, registered } = mountRoutes(createMockServices().services, {
    provisioningApi: provisioning.api,
    recordsApi: records.recordsApi,
  })

  assert.ok(
    registered.includes('POST /api/integration/stock-preparation/options/sync'),
    'stock-preparation option sync route registered',
  )

  let res = await invoke(routes, 'POST', '/api/integration/stock-preparation/options/sync', {
    user: WRITE_USER,
    body: { projectId: 'tenant_1:integration-core', optionSets: { material_type: [{ value: 'plate' }] } },
  })
  assert.equal(res.statusCode, 403, 'write user cannot sync stock-preparation options')
  assert.equal(findCalls(provisioning.calls, 'patchObjectFieldProperty').length, 0)

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/options/sync', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      optionSets: {
        material_type: [{
          value: 'plate',
          label: 'Plate',
          actionBindings: [{ actionId: PLM_STOCK_PREPARATION_ACTION_ID }],
        }],
        blank_type: [{ value: 'casting', label: 'Casting' }],
        stock_preparation_status: [{ value: 'pending', label: 'Pending' }],
      },
    },
  })
  assertOkResponse(res, 200)
  const patches = findCalls(provisioning.calls, 'patchObjectFieldProperty')
  assert.equal(patches.length, 4, 'route syncs contract decision + three configured option fields')
  const materialPatch = patches.find((call) => call[1].fieldId === 'materialType')
  assert.ok(materialPatch, 'materialType patch is present')
  assert.deepEqual(materialPatch[1].propertyPatch.options, [{ value: 'plate', label: 'Plate' }])
  assert.equal(materialPatch[1].propertyPatch.stockPreparation.optionActionBindings[0].actionId, PLM_STOCK_PREPARATION_ACTION_ID)
  assert.equal(materialPatch[1].propertyPatch.stockPreparation.optionActionBindings[0].requiresDryRun, true)
  assert.equal(JSON.stringify(res.body.data.evidence).includes('plate'), false, 'route evidence hides option values')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('Casting'), false, 'route evidence hides option labels')
  assert.equal(records.calls.length, 0, 'option sync route never uses records API')

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/options/sync', {
    user: ADMIN_USER,
    body: { projectId: 'tenant_1:integration-core', sql: 'select 1' },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_OPTION_SYNC_REQUEST_INVALID')

  res = await invoke(routes, 'POST', '/api/integration/stock-preparation/options/sync', {
    user: ADMIN_USER,
    body: {
      projectId: 'tenant_1:integration-core',
      optionSets: {
        material_type: [{
          value: 'plate',
          actionBindings: [{ actionId: PLM_STOCK_PREPARATION_ACTION_ID, handler: 'runAnything' }],
        }],
      },
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'OPTION_SYNC_EXECUTABLE_REJECTED')
}

// #4206 (owner independent review 2026-07-12): the NEW T2 write route must be gated + un-smuggleable.
// requireAccess(admin) fires first, then the closed request allowlist (targetProjectId is server-derived
// from the auth tenant, NEVER request-sourced) — so no auth-boundary or scope-steering path reaches a write.
async function testStockPreparationErpMaterialSyncRoute() {
  const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
  const records = createTableActionRecordsApi()
  const { routes, registered } = mountRoutes(createMockServices().services, {
    provisioningApi: provisioning.api,
    recordsApi: records.recordsApi,
  })

  const ROUTE = '/api/integration/stock-preparation/mvp/erp-materials/sync'
  assert.ok(registered.includes(`POST ${ROUTE}`), 'stock-preparation ERP material sync route registered')
  const wrote = () => findCalls(records.calls, 'createRecord').length + findCalls(records.calls, 'patchRecord').length

  // (1) unauthenticated -> 401/403, and NO write reached the records substrate.
  let res = await invoke(routes, 'POST', ROUTE, { body: { syncRunId: 'r1', erpMaterials: [] } })
  assertErrorResponse(res, [401, 403])
  assert.equal(wrote(), 0, 'no write on an unauthenticated sync')

  // (2) a non-admin integration:write user -> 403 (this route is admin-only), still no write.
  res = await invoke(routes, 'POST', ROUTE, { user: WRITE_USER, body: { syncRunId: 'r1', erpMaterials: [] } })
  assert.equal(res.statusCode, 403, 'write user cannot run the admin-only ERP material sync')
  assert.equal(wrote(), 0)

  // (3) SMUGGLING: an admin body carrying targetProjectId (which the route derives server-side from the
  //     auth tenant, never from the request) is rejected by the closed allowlist BEFORE any records
  //     access — the caller cannot steer which staging project the write lands in.
  res = await invoke(routes, 'POST', ROUTE, {
    user: ADMIN_USER,
    body: { syncRunId: 'r1', erpMaterials: [], targetProjectId: 'tenant_evil:integration-core' },
  })
  assert.equal(res.statusCode, 400, 'a smuggled targetProjectId is rejected')
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_ERP_MATERIAL_SYNC_REQUEST_INVALID')
  assert.equal(res.body.error.details.field, 'targetProjectId', 'the offending field is named')
  assert.equal(wrote(), 0, 'no write on a smuggled body')

  // (4) the allowlist is closed generally, not a targetProjectId special-case: any unknown field 400s too.
  res = await invoke(routes, 'POST', ROUTE, {
    user: ADMIN_USER,
    body: { syncRunId: 'r1', erpMaterials: [], permission: 'admin' },
  })
  assert.equal(res.statusCode, 400, 'an unknown request field is rejected')
  assert.equal(res.body.error.details.field, 'permission')
  assert.equal(wrote(), 0)

  // (5) TENANT STEERING: writes derive the tenant from the authenticated user only AND drop tenantId
  //     from the request allowlist. This remains stricter than the read resolver because even a tenantless
  //     platform admin may not steer a write through a request-selected tenant.
  res = await invoke(routes, 'POST', ROUTE, {
    user: ADMIN_USER, // tenantId: 'tenant_1'
    body: { syncRunId: 'r1', erpMaterials: [], tenantId: 'tenant_evil' },
  })
  assert.equal(res.statusCode, 400, 'a request tenantId (steering another tenant) is rejected')
  assert.equal(res.body.error.details.field, 'tenantId', 'the steering field is named')
  assert.equal(wrote(), 0, 'no write when a caller tries to steer the tenant')

  // (6) a request workspaceId is likewise not part of this write's contract → rejected, zero write.
  res = await invoke(routes, 'POST', ROUTE, {
    user: ADMIN_USER,
    body: { syncRunId: 'r1', erpMaterials: [], workspaceId: 'ws_evil' },
  })
  assert.equal(res.statusCode, 400, 'a request workspaceId is rejected')
  assert.equal(res.body.error.details.field, 'workspaceId')
  assert.equal(wrote(), 0)

  // (7) MISSING TENANT: an admin whose authenticated principal carries no tenant fails closed (the tenant
  //     is derived from the user, never the request) — 400 TENANT_REQUIRED, no write.
  res = await invoke(routes, 'POST', ROUTE, {
    user: { id: 'user_admin_notenant', roles: ['admin'], permissions: ['integration:admin'] },
    body: { syncRunId: 'r1', erpMaterials: [] },
  })
  assert.equal(res.statusCode, 400, 'an admin with no authenticated tenant fails closed')
  assert.equal(res.body.error.code, 'TENANT_REQUIRED')
  assert.equal(wrote(), 0, 'no write when the authenticated tenant is absent')

  // (8) QUERY-STRING steering — the belt the body allowlist does NOT cover. resolveTenantId also reads
  //     req.query.tenantId, so trimming the body allowlist alone would leave `?tenantId=tenant_evil`
  //     open. resolveAuthUserTenantId ignores the request entirely, so a tenant_1 admin's query cannot
  //     redirect the write: it lands on the AUTHENTICATED tenant's staging project. This is the case that
  //     isolates the derivation fix (revert it to resolveTenantId → the write targets tenant_evil).
  {
    const steer = createStockPreparationTargetProvisioningApi({ sheetExists: true })
    const steerRecords = createTableActionRecordsApi()
    const mounted = mountRoutes(createMockServices().services, {
      provisioningApi: steer.api,
      recordsApi: steerRecords.recordsApi,
    })
    const steerRes = await invoke(mounted.routes, 'POST', ROUTE, {
      user: ADMIN_USER, // authenticated tenant_1
      query: { tenantId: 'tenant_evil' },
      body: { syncRunId: 'r1', erpMaterials: [] },
    })
    // The write proceeds (valid admin request) — the point is WHERE it lands, not that it is rejected.
    const targetedProjects = findCalls(steer.calls, 'findObjectSheet').map(([, inp]) => inp.projectId)
    assert.ok(targetedProjects.length > 0, 'the write reached target resolution')
    assert.ok(
      targetedProjects.every((pid) => pid === 'tenant_1:integration-core'),
      'the write targets the AUTHENTICATED tenant staging project, never the query-supplied tenant',
    )
    assert.ok(
      !targetedProjects.some((pid) => String(pid).includes('tenant_evil')),
      'the query-string tenant never reaches the write target',
    )
    void steerRes
  }
}

async function testFieldOptionsSyncDisableMissing() {
  // FOS-4 (prove-the-path / P2 wire-test): the 2nd catalog preset (disable_missing) drives the generic
  // route through the REAL getObjectField-backed closure (closing the wire-vs-fixture gap), and proves
  // disable_missing only DISABLES the missing option in the real route — never deletes it.
  const DISABLE_PRESET_ID = 'preset.stock-preparation.disable-missing.v1'
  const provisioning = createStockPreparationTargetProvisioningApi({
    sheetExists: true,
    currentOptionsByField: {
      materialType: [{ value: 'plate', label: 'Plate' }, { value: 'bar', label: 'Bar' }],
      blankType: [{ value: 'casting' }],
    },
  })
  const records = createTableActionRecordsApi()
  const { routes } = mountRoutes(createMockServices().services, {
    provisioningApi: provisioning.api,
    recordsApi: records.recordsApi,
  })

  // source DROPS 'bar' from materialType (present in current); disable_missing must keep+disable it.
  const res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: DISABLE_PRESET_ID,
      optionSets: {
        material_type: [{ value: 'plate' }],
        blank_type: [{ value: 'casting' }],
      },
    },
  })
  assertOkResponse(res, 200)

  // (1) the route REACHED the real getObjectField closure — the FOS-2b non-default path is now live (P2 closed)
  assert.ok(findCalls(provisioning.calls, 'getObjectField').length >= 1, 'route reached the real getObjectField closure')

  // (2) per-preset readiness binding (target-keyed) covered the 2nd preset — it got past readiness to patch
  const patches = findCalls(provisioning.calls, 'patchObjectFieldProperty')
  const materialPatch = patches.find((call) => call[1].fieldId === 'materialType')
  assert.ok(materialPatch, 'materialType patched via the disable-missing preset (readiness bound by target)')
  assert.equal(materialPatch[1].objectId, 'plm_stock_preparation_main', 'targets the canonical stock-prep objectId')

  // (3) disable_missing ONLY DISABLES the missing option (bar) — NEVER deletes it
  const opts = materialPatch[1].propertyPatch.options
  assert.deepEqual(opts.map((o) => o.value).sort(), ['bar', 'plate'], 'bar is KEPT (not deleted) under disable_missing')
  assert.equal(opts.find((o) => o.value === 'bar').disabled, true, 'bar is DISABLED (disable_missing only disables in the real route)')

  // (4) values-free evidence — no option values/labels leak
  assert.equal(
    /"plate"|"bar"|"Plate"|"Bar"/.test(JSON.stringify(res.body.data.evidence || {})),
    false,
    'evidence is values-free (no option values/labels)',
  )
}

async function testFieldOptionsSyncRoute() {
  const STOCK_PREP_PRESET_ID = 'preset.stock-preparation.v1'
  const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
  const records = createTableActionRecordsApi()
  const { routes, registered } = mountRoutes(createMockServices().services, {
    provisioningApi: provisioning.api,
    recordsApi: records.recordsApi,
  })

  assert.ok(
    registered.includes('POST /api/integration/field-options/sync'),
    'generic field-option-sync route registered',
  )

  // non-admin → 403, no provisioning reached
  let res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: WRITE_USER,
    body: { presetId: STOCK_PREP_PRESET_ID, optionSets: { material_type: [{ value: 'plate' }] } },
  })
  assert.equal(res.statusCode, 403, 'write user cannot run generic field-option-sync')
  assert.equal(findCalls(provisioning.calls, 'patchObjectFieldProperty').length, 0)

  // happy path: each supplied + mapped field patched with generic fieldOptionSync metadata
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: STOCK_PREP_PRESET_ID,
      optionSets: {
        material_type: [{ value: 'plate', label: 'Plate' }, { value: 'bar', enabled: false }],
        blank_type: [{ value: 'casting', label: 'Casting' }],
      },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.target.presetId, STOCK_PREP_PRESET_ID)
  assert.equal(res.body.data.target.targetTable, 'plm_stock_preparation_main')
  assert.equal(res.body.data.target.fieldCount, 2, 'two supplied fields synced')

  const patches = findCalls(provisioning.calls, 'patchObjectFieldProperty')
  assert.equal(patches.length, 2, 'generic route patches only supplied + mapped fields')
  const materialPatch = patches.find((call) => call[1].fieldId === 'materialType')
  assert.ok(materialPatch, 'materialType (mapped from material_type) patched')
  // The generic route sends preset.targetTable verbatim as objectId. FOS-2 corrected the FOS-1
  // preset.targetTable to the REAL stock-prep objectId 'plm_stock_preparation_main' (= STOCK_PREPARATION_
  // MAIN_TABLE_TEMPLATE.objectId; the host hashes objectId→sheetId, so it MUST match or it targets a
  // nonexistent sheet). Readiness is gated above (FIELD_OPTION_SYNC_TARGET_NOT_READY) before any patch.
  assert.equal(materialPatch[1].objectId, 'plm_stock_preparation_main', 'generic route targets the real stock-prep objectId (preset.targetTable corrected in FOS-2)')
  assert.deepEqual(materialPatch[1].propertyPatch.options, [
    { value: 'plate', label: 'Plate' },
    { value: 'bar', disabled: true },
  ])
  // GENERIC metadata key — NOT stockPreparation.
  assert.deepEqual(materialPatch[1].propertyPatch.fieldOptionSync, {
    presetId: STOCK_PREP_PRESET_ID,
    sourceKey: 'material_type',
    optionCount: 2,
  })
  assert.equal('stockPreparation' in materialPatch[1].propertyPatch, false, 'generic route does not write stock-prep metadata')

  // values-free evidence
  const evidenceText = JSON.stringify(res.body.data.evidence)
  assert.ok(evidenceText.includes('material_type'), 'evidence includes source key')
  assert.equal(evidenceText.includes('plate'), false, 'evidence hides option values')
  assert.equal(evidenceText.includes('Casting'), false, 'evidence hides option labels')
  assert.equal(evidenceText.includes('sheet_stock'), false, 'evidence hides sheet id')
  assert.equal(records.calls.length, 0, 'generic route never uses records API')

  // unknown presetId → 422
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: { presetId: 'preset.does-not-exist.v9', optionSets: { material_type: [{ value: 'plate' }] } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'FIELD_OPTION_SYNC_PRESET_UNKNOWN')

  // option-set key not declared by the preset → 422
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: { presetId: STOCK_PREP_PRESET_ID, optionSets: { materiel_type_typo: [{ value: 'plate' }] } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'FIELD_OPTION_SYNC_UNKNOWN_SOURCE')

  // missing presetId → 400 (closed allowlist + required field)
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: { optionSets: { material_type: [{ value: 'plate' }] } },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'FIELD_OPTION_SYNC_REQUEST_INVALID')

  // unsupported body field → 400 (closed allowlist)
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: { presetId: STOCK_PREP_PRESET_ID, sql: 'select 1' },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'FIELD_OPTION_SYNC_REQUEST_INVALID')

  // executable-shaped option value rejected (reused per-option safety) → 422
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: STOCK_PREP_PRESET_ID,
      optionSets: { material_type: [{ value: 'plate', script: 'rm -rf /' }] },
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'OPTION_SYNC_EXECUTABLE_REJECTED')

  // secret-shaped option value rejected → 422
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: STOCK_PREP_PRESET_ID,
      optionSets: { material_type: [{ value: '[redacted-secret-id]' }] },
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'OPTION_SYNC_CONFIG_INVALID')

  // FOS-4b-2: action bindings are DRY-RUN-ONLY. Non-dry-run + action bindings → fail-closed (apply not
  // enabled), no patch — even a VALID predefined actionId.
  const patchCountBeforeActionReject = findCalls(provisioning.calls, 'patchObjectFieldProperty').length
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: STOCK_PREP_PRESET_ID,
      optionSets: { material_type: [{ value: 'plate', actionBindings: [{ actionId: PLM_STOCK_PREPARATION_ACTION_ID }] }] },
    },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'FIELD_OPTION_SYNC_ACTIONS_DRY_RUN_ONLY')
  assert.equal(
    findCalls(provisioning.calls, 'patchObjectFieldProperty').length,
    patchCountBeforeActionReject,
    'non-dry-run action-binding request does not patch',
  )

  // FOS-4b-2 dry-run path: dryRun + a permitted action (with-actions preset) → values-free preview, NO write.
  const patchCountBeforeDryRun = findCalls(provisioning.calls, 'patchObjectFieldProperty').length
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: 'preset.stock-preparation.with-actions.v1',
      dryRun: true,
      optionSets: { material_type: [{ value: 'plate', actionBindings: [{ actionId: PLM_STOCK_PREPARATION_ACTION_ID, parameterBindings: { projectNo: 'projectNo' } }] }] },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.dryRun, true)
  assert.equal(res.body.data.written, false, 'dry-run writes nothing')
  assert.equal(findCalls(provisioning.calls, 'patchObjectFieldProperty').length, patchCountBeforeDryRun, 'dry-run issues ZERO patch calls')
  assert.equal(res.body.data.preview.actionBindings.length, 1, 'dry-run previews the validated action binding')
  assert.equal(res.body.data.preview.actionBindings[0].actionId, PLM_STOCK_PREPARATION_ACTION_ID)
  assert.equal(res.body.data.preview.actionBindings[0].requiresDryRun, true, 'gating copied from the registry')
  assert.equal(res.body.data.preview.actionBindings[0].parameterBindingCount, 1, 'param COUNT only, not values')
  assert.equal(JSON.stringify(res.body.data.preview).includes('projectNo'), false, 'preview is values-free (no param keys/values)')

  // dryRun + an action NOT permitted by the preset (v1 permits none) → fail-closed, no write.
  const patchCountBeforeDenied = findCalls(provisioning.calls, 'patchObjectFieldProperty').length
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: {
      presetId: STOCK_PREP_PRESET_ID,
      dryRun: true,
      optionSets: { material_type: [{ value: 'plate', actionBindings: [{ actionId: PLM_STOCK_PREPARATION_ACTION_ID }] }] },
    },
  })
  assert.equal(res.statusCode, 422, 'dry-run with an action the preset does not permit fails closed')
  assert.equal(findCalls(provisioning.calls, 'patchObjectFieldProperty').length, patchCountBeforeDenied, 'denied dry-run issues no patch')

  // nothing mapped supplied → no-fields-synced 422 (kernel error-if-none via generic factory)
  res = await invoke(routes, 'POST', '/api/integration/field-options/sync', {
    user: ADMIN_USER,
    body: { presetId: STOCK_PREP_PRESET_ID, optionSets: {} },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'FIELD_OPTION_SYNC_NO_FIELDS')
}

async function testTableActionRoutes() {
  const adapterCalls = []
  const records = createTableActionRecordsApi()
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        adapterCalls.push({ system, deps })
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    config: {
      stockPreparationTableActions: [tableActionConfig()],
      // FOS-4b-3 P0 sandbox gate: enable sandbox apply for the test target (non-canonical).
      stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: ['stockPreparationMain'] },
    },
  })

  for (const tenantId of [0, false, {}, [WRITE_USER.tenantId]]) {
    const invalid = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
      user: WRITE_USER, params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: 'P-001' } }, query: { tenantId },
    })
    assert.equal(invalid.statusCode, 403)
    assert.equal(invalid.body.error.code, 'OPERATOR_SCOPE_TENANT_MISMATCH')
    assert.equal(adapterCalls.length, 0)
  }

  let res = await invoke(routes, 'GET', '/api/integration/table-actions', {
    user: READ_USER,
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data[0].actionId, PLM_STOCK_PREPARATION_ACTION_ID)
  assert.equal(res.body.data[0].configured, true)
  assert.equal(JSON.stringify(res.body).includes('sheet_stock_configured'), false, 'list route does not expose target sheetId')
  assert.equal(JSON.stringify(res.body).includes('plm_sql_source'), false, 'list route does not expose source binding')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      sheetId: 'evil_sheet',
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'client-supplied sheetId is rejected at the route boundary')
  assert.equal(adapterCalls.length, 0, 'rejected body does not create a source adapter')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: ' P-001 ' } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'ready')
  assert.equal(typeof res.body.data.dryRunToken, 'string', 'dry-run returns a server token')
  assert.equal(adapterCalls[0].deps.principal, 'user_read', 'dry-run source read runs as the request user')
  assert.equal(records.calls[0][1].sheetId, 'sheet_stock_configured', 'existing-row read is scoped to configured target sheet')
  assert.deepEqual(records.calls[0][1].filters, { projectNo: 'P-001' }, 'existing-row read is project-scoped')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('P-001'), false, 'dry-run evidence is values-free')
  // Batch-refresh phase 0 step 1, review round 1: a READ-tier preview is answered in full but its token is
  // UNBOUND (it supersedes nothing, and apply refuses it). The apply sequence below plans as the write tier.
  // PADDED on purpose (review round 2): the token binds the NORMALIZED parameters, so this padded preview
  // must apply as the trimmed number below — a regression that hashed the raw parameters turns this red.
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: ' P-001 ' } },
  })
  assertOkResponse(res, 200)
  const dryRunToken = res.body.data.dryRunToken

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/apply', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      confirm: { dryRunToken },
    },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot apply')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/apply', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      confirm: { dryRunToken },
      plan: { decisions: [] },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'client-supplied C3 plan is rejected')

  // The prior rejected apply did not consume the token because the body was rejected before token validation.
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/apply', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      confirm: { dryRunToken },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.permission, 'admin', 'apply passes the authenticated admin permission, not hardcoded write')
  assert.equal(res.body.data.apply.counts.created, 1)
  const createCall = records.calls.find((call) => call[0] === 'createRecord')
  assert.equal(createCall[1].sheetId, 'sheet_stock_configured', 'apply writes only the configured target sheet')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('P-001'), false, 'apply evidence is values-free')
  assert.equal(JSON.stringify(res.body.data.evidence).includes('A-001'), false, 'apply evidence hides component code')

  // FOS-4b-3 P0 wiring: a mount WITHOUT sandbox config/env fails apply closed BEFORE the token check.
  const createsBefore = records.calls.filter((call) => call[0] === 'createRecord').length
  const gated = mountRoutes(services, {
    recordsApi: records.recordsApi,
    config: { stockPreparationTableActions: [tableActionConfig()] }, // no stockPrepApplySandbox, no env
  })
  const gatedApply = await invoke(gated.routes, 'POST', '/api/integration/table-actions/:actionId/apply', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' }, confirm: { dryRunToken: 'unused-token' } },
  })
  assert.equal(gatedApply.statusCode, 403, 'apply fail-closed when no sandbox config/env (prod default)')
  assert.equal(gatedApply.body.error.code, 'STOCK_PREP_APPLY_SANDBOX_ONLY', 'route wires config/env → P0 gate before the token check')
  assert.equal(
    records.calls.filter((call) => call[0] === 'createRecord').length,
    createsBefore,
    'gated apply wrote nothing (P0 gate fires before any write)',
  )
}

async function testTableActionMvpPersistRoute() {
  const previousGate = process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED
  delete process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED
  try {
  const store = createInMemoryMvpPersistStore()
  const adapterCalls = []
  const sourceCalls = []
  let sourceStatus = 'active'
  let sourceData = tableActionPlmData()
  let sourceReadError = null
  let sourceLoadError = null
  let archiveTablesProvisioned = true
  const findObjectSheet = (input) => archiveTablesProvisioned ? store.provisioningApi.findObjectSheet(input) : null
  const provisioningApi = { ...store.provisioningApi, findObjectSheet }
  let loggerUnavailable = false
  const archiveLogs = []
  const recordLog = (level, message, fields) => {
    if (!message.includes('mvp-persist')) return
    archiveLogs.push({ level, message, fields })
    if (loggerUnavailable) throw new Error('log sink unavailable')
  }
  function assertArchiveLog(res, outcome) {
    assert.deepEqual(archiveLogs.splice(0), [{
      level: outcome === 'fail' ? 'warn' : 'info',
      message: '[plugin-integration-core] archive completed: POST /api/integration/table-actions/:actionId/mvp-persist',
      fields: { outcome, status: res.statusCode, code: res.body.error?.code ?? null },
    }])
  }
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        if (sourceLoadError) throw sourceLoadError
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          status: sourceStatus,
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        adapterCalls.push({ system, deps })
        const adapter = createTableActionSourceAdapter(sourceData, sourceCalls)
        return {
          async read(input) {
            if (sourceReadError) throw sourceReadError
            return adapter.read(input)
          },
        }
      },
    },
  })
  const { routes, registered } = mountRoutes(services, {
    recordsApi: store.recordsApi,
    provisioningApi,
    logger: {
      info: (message, fields) => recordLog('info', message, fields),
      warn: (message, fields) => recordLog('warn', message, fields),
      logWithoutRequestContext: recordLog,
    },
    config: { stockPreparationTableActions: [tableActionConfig()] },
  })

  assert.ok(
    registered.includes('POST /api/integration/table-actions/:actionId/mvp-persist'),
    'MVP persist route is registered',
  )

  let res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 403, 'MVP persist stays fail-closed while its dedicated gate is absent')
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_DISABLED')
  assertArchiveLog(res, 'skip')
  assert.equal(adapterCalls.length, 0, 'disabled gate creates no source adapter')
  assert.equal(sourceCalls.length, 0, 'disabled gate performs no source read')
  assert.equal(store.writes.length, 0, 'disabled gate performs no internal write')

  process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED = 'true'

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot persist an internal MVP snapshot')
  assertArchiveLog(res, 'skip')
  assert.equal(adapterCalls.length, 0, 'authorization fails before the source adapter is created')
  assert.equal(store.writes.length, 0, 'authorization failure writes nothing')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' }, projectId: 'tenant_evil:integration-core' },
  })
  assert.equal(res.statusCode, 400, 'client-supplied target steering is rejected')
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED')
  assertArchiveLog(res, 'fail')
  assert.equal(adapterCalls.length, 0, 'invalid input fails before the source adapter is created')
  assert.equal(store.writes.length, 0, 'invalid input writes nothing')

  const sourceLookupsBeforeSteering = calls.filter((call) => call[0] === 'getExternalSystemForAdapter').length
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: { id: 'platform_admin', roles: ['admin'], permissions: ['integration:admin'] },
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    query: { tenantId: 'tenant_steered' },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 400, 'tenant steering is rejected before tenant or source resolution')
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED')
  assertArchiveLog(res, 'fail')
  assert.equal(calls.filter((call) => call[0] === 'getExternalSystemForAdapter').length, sourceLookupsBeforeSteering, 'steering performs zero source-system I/O')
  assert.equal(adapterCalls.length, 0, 'steering creates no adapter')
  assert.equal(sourceCalls.length, 0, 'steering performs no source read')
  assert.equal(store.writes.length, 0, 'steering performs no internal write')

  for (const [label, request] of [
    ['query carrier', { query: { ignored: 'not-allowed' } }],
    ['params carrier', { params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, workspaceId: 'workspace_steered' } }],
    ['body carrier', { body: { parameters: { projectNo: 'P-001' }, snapshotVersion: 99 } }],
  ]) {
    const sourceLookupsBeforeCarrier = calls.filter((call) => call[0] === 'getExternalSystemForAdapter').length
    const carrierRes = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
      user: ADMIN_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: 'P-001' } },
      ...request,
    })
    assert.equal(carrierRes.statusCode, 400, `${label} steering fails closed`)
    assert.equal(carrierRes.body.error.code, 'STOCK_PREPARATION_TABLE_ACTION_MVP_PERSIST_STEERING_NOT_ALLOWED')
    assertArchiveLog(carrierRes, 'fail')
    assert.equal(calls.filter((call) => call[0] === 'getExternalSystemForAdapter').length, sourceLookupsBeforeCarrier, `${label} performs zero source-system I/O`)
    assert.equal(sourceCalls.length, 0, `${label} performs zero source reads`)
    assert.equal(store.writes.length, 0, `${label} performs zero internal writes`)
  }

  const sourceLookupsBeforeNestedInput = calls.filter((call) => call[0] === 'getExternalSystemForAdapter').length
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001', tenantId: 'nested_steering' } },
  })
  assert.equal(res.statusCode, 400, 'unsupported nested parameters fail before source lookup')
  assert.equal(res.body.error.code, 'TABLE_ACTION_PARAMETERS_INVALID')
  assertArchiveLog(res, 'fail')
  assert.equal(calls.filter((call) => call[0] === 'getExternalSystemForAdapter').length, sourceLookupsBeforeNestedInput, 'unsupported nested parameters perform zero source-system I/O')
  assert.equal(sourceCalls.length, 0, 'unsupported nested parameters perform zero source reads')
  assert.equal(store.writes.length, 0, 'unsupported nested parameters perform zero internal writes')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: { id: 'platform_admin', roles: ['admin'], permissions: ['integration:admin'] },
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 400, 'tenantless admin is rejected before source resolution')
  assert.equal(res.body.error.code, 'TENANT_REQUIRED')
  assertArchiveLog(res, 'fail')
  assert.equal(adapterCalls.length, 0, 'tenantless admin creates no adapter')
  assert.equal(sourceCalls.length, 0, 'tenantless admin performs no source read')
  assert.equal(store.writes.length, 0, 'tenantless admin performs no internal write')

  sourceStatus = 'inactive'
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 409, 'inactive source is not approved for the internal persist path')
  assert.equal(res.body.error.code, 'TABLE_ACTION_SOURCE_NOT_ACTIVE')
  assertArchiveLog(res, 'fail')
  assert.equal(adapterCalls.length, 0, 'inactive source fails before adapter creation')
  assert.equal(sourceCalls.length, 0, 'inactive source performs no source read')
  assert.equal(store.writes.length, 0, 'inactive source performs no internal write')
  sourceStatus = undefined
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 409, 'a source with no status is not taken for an active one')
  assert.equal(res.body.error.code, 'TABLE_ACTION_SOURCE_NOT_ACTIVE')
  assertArchiveLog(res, 'fail')
  assert.equal(adapterCalls.length, 0)
  // Everything below runs on `error`: a failed connection test must not hold back the archive.
  sourceStatus = 'error'

  provisioningApi.findObjectSheet = undefined
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_MVP_PROVISIONING_API_UNAVAILABLE')
  assertArchiveLog(res, 'fail')
  provisioningApi.findObjectSheet = findObjectSheet

  archiveTablesProvisioned = false
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'PERSIST_TARGET_NOT_PROVISIONED')
  assertArchiveLog(res, 'skip')
  archiveTablesProvisioned = true

  const sheetId = tableActionConfig().target.sheetId
  const targetRows = store.sheetFor(sheetId)
  for (const [code, projectNo, idempotencyKey] of [
    ['TARGET_SHEET_FOREIGN_PROJECT', 'P-OTHER', 'other-row'],
    ['STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED', 'P-001', `split:v1:${'b'.repeat(64)}`],
  ]) {
    targetRows.set('row', { id: 'row', sheetId, data: { projectNo, idempotencyKey, active: true } })
    res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
      user: ADMIN_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: 'P-001' } },
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, code)
    assertArchiveLog(res, 'fail')
    assert.equal(store.writes.length, 0)
  }
  targetRows.delete('row')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.status, 'created')
  assert.equal(res.body.data.persisted, true)
  assertArchiveLog(res, 'ok')
  assert.ok(store.writes.length > 0, 'the approved expansion reaches the internal MVP write sink')
  assert.ok(sourceCalls.length > 0, 'the source is re-read immediately before persistence')
  assert.ok(store.findObjectSheetCalls.length > 0, 'the route resolves internal MVP target sheets')
  for (const call of store.findObjectSheetCalls) {
    assert.equal(call.projectId, `${ADMIN_USER.tenantId}:integration-core`, 'physical target derives from the authenticated tenant')
  }
  assert.equal(deepStringIncludes(store.writes, 'P-001'), true, 'positive control: the project value reaches the internal sink')
  for (const forbidden of ['P-001', 'A-001', 'Assembly']) {
    assert.equal(deepStringIncludes(res.body, forbidden), false, `values-free response hides ${forbidden}`)
  }

  const writesBeforeReplay = store.writes.length
  const readsBeforeReplay = sourceCalls.length
  loggerUnavailable = true
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'skipped_existing')
  assert.equal(res.body.data.persisted, false)
  assertArchiveLog(res, 'ok')
  loggerUnavailable = false
  assert.ok(sourceCalls.length > readsBeforeReplay, 'an exact replay re-reads the source')
  assert.equal(store.writes.length, writesBeforeReplay, 'an exact replay creates or patches no internal rows')

  sourceData = tableActionPlmData()
  sourceData.DN_PDM_PartLibraryInfo[0].SysVer = 'V2'
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.status, 'created', 'a changed source revision creates a new immutable batch')
  assertArchiveLog(res, 'ok')
  const batchVersionsAfterV2 = store.writes
    .filter((write) => write.op === 'create' && Object.prototype.hasOwnProperty.call(write.data, 'snapshotVersion'))
    .map((write) => write.data.snapshotVersion)
  assert.deepEqual(batchVersionsAfterV2, [1, 2], 'changed revision receives the next project-scoped snapshot version')

  sourceData = tableActionPlmData()
  sourceData.DN_PDM_PartLibraryInfo[0].SysVer = 'V3'
  const concurrent = await Promise.all([
    invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
      user: ADMIN_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: 'P-001' } },
    }),
    invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
      user: ADMIN_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { parameters: { projectNo: 'P-001' } },
    }),
  ])
  assert.deepEqual(concurrent.map((entry) => entry.statusCode).sort(), [200, 201], 'concurrent identical revision creates once and exact-replays once')
  assert.deepEqual(archiveLogs.splice(0).map(({ fields }) => fields.status).sort(), [200, 201])
  const finalBatchVersions = store.writes
    .filter((write) => write.op === 'create' && Object.prototype.hasOwnProperty.call(write.data, 'snapshotVersion'))
    .map((write) => write.data.snapshotVersion)
  assert.deepEqual(finalBatchVersions, [1, 2, 3], 'concurrent persistence preserves unique monotonic snapshot versions')

  const writesBeforeNotFound = store.writes.length
  sourceData = {
    DN_PDM_PathExAttrInfo: [],
    DN_PDM_PathInfo: [],
    DN_PDM_OrderHeadInfo: [],
    DN_PDM_OrderDetailInfo: [],
    DN_PDM_PartLibraryInfo: [],
    DN_PDM_BomHeadInfo: [],
    DN_PDM_BomDetailsInfo: [],
  }
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 404, 'source not-found fails closed')
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_MVP_SOURCE_PROJECT_NOT_FOUND')
  assertArchiveLog(res, 'fail')
  assert.equal(store.writes.length, writesBeforeNotFound, 'source not-found performs no internal write')

  const privateSourceFailure = 'PRIVATE_SOURCE_FAILURE_MUST_NOT_ESCAPE'
  sourceReadError = new Error(privateSourceFailure)
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 409, 'source driver failure is coarse')
  assertArchiveLog(res, 'fail')
  assert.equal(JSON.stringify(res.body).includes(privateSourceFailure), false, 'source driver failure hides private detail')
  assert.equal(store.writes.length, writesBeforeNotFound, 'source driver failure performs no internal write')

  sourceLoadError = new Error(privateSourceFailure)
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 500)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_ROUTE_FAILED')
  assertArchiveLog(res, 'fail')

  Object.assign(sourceLoadError, { status: 409, code: 'PERSIST_PRIVATE_SOURCE_FAILURE', details: { material: 'A-001' } })
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'UNLISTED')
  assertArchiveLog(res, 'fail')
  for (const forbidden of [privateSourceFailure, sourceLoadError.code, sourceLoadError.details.material]) {
    assert.equal(deepStringIncludes(res.body, forbidden), false)
  }

  // A recognized code on an arbitrary host error does not make its text or details safe.
  sourceLoadError.code = 'PERSIST_IDEMPOTENCY_CONFLICT'
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/mvp-persist', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'PERSIST_IDEMPOTENCY_CONFLICT')
  assertArchiveLog(res, 'fail')
  assert.equal(deepStringIncludes(res.body, privateSourceFailure), false)
  assert.equal(deepStringIncludes(res.body, sourceLoadError.details.material), false)
  } finally {
    if (previousGate === undefined) delete process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED
    else process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED = previousGate
  }
}

async function testDirectMvpSyncPersistDiagnostics() {
  const path = '/api/integration/stock-preparation/mvp/sync/persist'
  const store = createInMemoryMvpPersistStore()
  const logs = []
  const { routes } = mountRoutes(createMockServices().services, {
    recordsApi: store.recordsApi,
    provisioningApi: store.provisioningApi,
    logger: {
      logWithoutRequestContext(level, message, fields) { logs.push({ level, message, fields }) },
      warn() { logs.push('unexpected generic warning') },
    },
  })
  const input = {
    projectId: 'synthetic_project', syncRunId: 'synthetic_run', snapshotBatchId: 'synthetic_batch',
    sourceProjectNo: 'SYN-01',
    expansionResult: [{ componentSourceId: 'SYN', componentCode: 'SYN-02', path: '/root/SYN-02', rawQuantity: 1 }],
  }
  for (const [user, body, status, outcome, code] of [
    [ADMIN_USER, input, 201, 'ok', null],
    [ADMIN_USER, input, 200, 'ok', null],
    [READ_USER, input, 403, 'skip', 'FORBIDDEN'],
    [ADMIN_USER, {}, 422, 'fail', 'SYNC_RUN_PLAN_CONFIG_INVALID'],
    [ADMIN_USER, { SYN_PRIVATE_FIELD: true }, 400, 'fail', 'STOCK_PREPARATION_MVP_SYNC_PERSIST_REQUEST_INVALID'],
    [ADMIN_USER, { ...input, syncRunId: 'another_run' }, 409, 'fail', 'PERSIST_IDEMPOTENCY_CONFLICT'],
  ]) {
    const res = await invoke(routes, 'POST', path, { user, body })
    assert.equal(res.statusCode, status)
    assert.equal(res.body.error?.code ?? null, code)
    assert.equal(deepStringIncludes(res.body, 'SYN_PRIVATE_FIELD'), false)
    assert.deepEqual(logs.splice(0), [{
      level: outcome === 'fail' ? 'warn' : 'info',
      message: `[plugin-integration-core] archive completed: POST ${path}`,
      fields: { outcome, status, code },
    }])
  }
}

async function testLargeBomBackgroundExpansionJobRoutes() {
  const records = createTableActionRecordsApi()
  const calls = []
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          status: 'active',
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const config = {
    stockPreparationTableActions: [tableActionConfig()],
    // FOS-4b-3 P0 sandbox gate: enable sandbox apply for the test target so the large-BOM apply-job run
    // passes the route gate (the gate fires first otherwise).
    stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: ['stockPreparationMain'] },
  }
  let mount = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage: createMemoryStorage(),
    config,
  })

  assert.ok(
    mount.registered.includes('POST /api/integration/table-actions/:actionId/large-bom/expansion-jobs'),
    'large-BOM expansion job start route registered',
  )
  assert.ok(
    mount.registered.includes('GET /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId'),
    'large-BOM expansion job inspect route registered',
  )
  assert.ok(
    mount.registered.includes('POST /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run'),
    'large-BOM expansion job run route registered',
  )
  assert.ok(
    mount.registered.includes('POST /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan'),
    'large-BOM expansion job plan route registered',
  )
  assert.ok(
    mount.registered.includes('POST /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs'),
    'large-BOM checkpoint apply job start route registered',
  )
  assert.ok(
    mount.registered.includes('GET /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId'),
    'large-BOM checkpoint apply job inspect route registered',
  )
  assert.ok(
    mount.registered.includes('POST /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run'),
    'large-BOM checkpoint apply job run route registered',
  )
  assert.ok(
    mount.registered.includes('POST /api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/cancel'),
    'large-BOM expansion job cancel route registered',
  )

  let res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 501)
  assert.equal(res.body.error.code, 'LARGE_BOM_JOB_STORE_UNAVAILABLE', 'memory-only storage is rejected for background expansion')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, 0, 'missing durable store fails before source load')
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'missing durable store fails before adapter creation')
  assert.equal(records.calls.length, 0, 'missing durable store fails before target reads/writes')

  const storage = createDurableMemoryStorage()
  mount = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage,
    config,
  })

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      source: { externalSystemId: 'evil' },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'browser-supplied source is rejected')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: { tenantId: 'tenant_1', permissions: ['integration:read'] },
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'LARGE_BOM_JOB_PRINCIPAL_REQUIRED', 'missing principal fails closed without fallback')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 202)
  assert.equal(res.body.data.status, 'queued')
  assert.equal(res.body.data.largeBom, true)
  assert.equal(res.body.data.authoritative, false)
  assert.equal(res.body.data.projectNoPresent, true)
  assert.equal(res.body.data.jobIdPresent, true)
  assert.equal(typeof res.body.data.jobId, 'string')
  assert.equal(res.body.data.evidence.sourceKind, 'data-source:sql-readonly')
  const responseText = JSON.stringify(res.body.data)
  assert.equal(responseText.includes('P-001'), false, 'job start response is values-free')
  assert.equal(responseText.includes('user_read'), false, 'job start response hides principal')
  assert.equal(responseText.includes('sheet_stock_configured'), false, 'job start response hides target sheet')
  assert.equal(responseText.includes('plm_sql_source'), false, 'job start response hides source binding')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, 0, 'job start does not load source system')
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'job start does not create source adapter')
  assert.equal(records.calls.length, 0, 'job start does not read or write target rows')
  const jobId = res.body.data.jobId

  res = await invoke(mount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId', {
    user: { id: 'user_cross_tenant', tenantId: 'tenant_2', permissions: ['integration:read'] },
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assert.equal(res.statusCode, 404)
  assert.equal(res.body.error.code, 'LARGE_BOM_JOB_NOT_FOUND', 'known jobId is tenant-scoped')

  res = await invoke(mount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.jobId, jobId)
  assert.equal(res.body.data.status, 'queued')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'LARGE_BOM_ARTIFACT_NOT_AUTHORITATIVE')
  assert.equal(records.calls.length, 0, 'non-authoritative job plan fails before target rows are read')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, 0, 'non-authoritative job plan fails before source load')
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'non-authoritative job plan fails before adapter creation')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { source: { externalSystemId: 'evil' } },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'run rejects browser-supplied source scope')

  // A STORED JOB IS RUN BY ITS OWN CREATOR (#5460 round-2 C4). Every scope this route uses comes
  // from the stored artifact — including the identity the customer-source read is performed under —
  // so letting any caller who can reach the route drive somebody else's job meant driving it under
  // somebody else's data-source ownership. That was latent while only `integration:*` holders could
  // reach it; the stock-prep operator split admitted a new tier and made it reachable. The scope
  // guarantee below is UNCHANGED and still asserted — the run still reads as the job's stored
  // principal, never as the triggering request user — it is now simply also true that the triggering
  // user must BE the creator.
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', {
    user: OTHER_READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assert.equal(res.statusCode, 403, 'a stored large-BOM job is not runnable by another user')
  assert.equal(res.body.error.code, 'LARGE_BOM_JOB_ACTOR_MISMATCH')
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'and it is refused before any adapter is created')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'completed')
  assert.equal(res.body.data.authoritative, true)
  assert.equal(res.body.data.artifactRevisionPresent, true)
  assert.equal(res.body.data.progress.rowsExpanded, 1)
  // THE BACKGROUND LANE GOT ITS OWN CAPS. This action names no caps, so the
  // background numbers are the expander's interactive defaults (10000 rows /
  // 100 pages) times the background multipliers — NOT the interactive defaults
  // themselves, which is what shipped before and made every project large
  // enough to need this lane fail inside it.
  assert.deepEqual(res.body.data.budgets, {
    maxRows: 10000 * LARGE_BOM_BACKGROUND_CAP_MULTIPLIERS.maxRows,
    maxPages: 100 * LARGE_BOM_BACKGROUND_CAP_MULTIPLIERS.maxPages,
    // `null`, not 0: this action bounds neither reads nor elapsed time
    // interactively, so the background lane inherits "no bound" — and a 0 here
    // would read as "the bound is zero".
    maxReadCount: null,
    maxElapsedMs: null,
    maxDepth: 20,
    maxArtifactChunks: 1,
  }, 'the run route hands the worker the background caps, not the interactive ones')
  assert.equal(JSON.stringify(res.body.data).includes('P-001'), false, 'run response is values-free')
  assert.equal(JSON.stringify(res.body.data).includes('A-001'), false, 'run response hides component code')
  const adapterCall = findCalls(calls, 'createAdapter').at(-1)
  assert.equal(adapterCall[2].principal, 'user_read', 'large-BOM run source read uses the job creator principal')
  assert.notEqual(adapterCall[2].principal, 'user_other_read', 'large-BOM run must not switch owner-scope to the triggering request user')
  assert.ok(findCalls(calls, 'sourceRead').length > 0, 'large-BOM run reads through the source adapter')
  assert.equal(records.calls.length, 0, 'large-BOM run still does not touch target rows')

  records.rows.push({
    id: 'existing_1',
    sheetId: 'sheet_stock_configured',
    version: 1,
    data: {
      projectNo: 'P-001',
      idempotencyKey: 'EXISTING_TARGET_VALUE_SHOULD_NOT_APPEAR',
      componentSourceId: 'EXISTING_TARGET_VALUE_SHOULD_NOT_APPEAR',
      active: true,
    },
  })

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { target: { sheetId: 'evil' } },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'plan rejects browser-supplied target scope')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'completed')
  assert.equal(res.body.data.planRevisionPresent, true)
  assert.equal(res.body.data.evidence.plan.expandedRows, 1)
  assert.equal(res.body.data.evidence.plan.existingRows, 1)
  const targetRead = records.calls.find((call) => call[0] === 'queryRecords')
  assert.equal(targetRead[1].sheetId, 'sheet_stock_configured', 'plan reads only the configured target sheet')
  assert.deepEqual(targetRead[1].filters, { projectNo: 'P-001' }, 'plan target read is project-scoped')
  assert.equal(records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length, 0, 'plan never writes target rows')
  assert.equal(JSON.stringify(res.body.data).includes('P-001'), false, 'plan response is values-free')
  assert.equal(JSON.stringify(res.body.data).includes('A-001'), false, 'plan response hides component code')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { confirm: {} },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot create a checkpoint apply job')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { target: { sheetId: 'evil_sheet' } },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'apply-job start rejects browser-supplied target')

  const writesBeforeApplyJobStart = records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { confirm: {} },
  })
  assertOkResponse(res, 202)
  assert.equal(res.body.data.status, 'queued')
  assert.equal(res.body.data.planRevisionPresent, true)
  assert.equal(res.body.data.targetRevisionPresent, true)
  assert.equal(res.body.data.approvalPresent, true)
  assert.equal(typeof res.body.data.jobId, 'string')
  assert.equal(records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length, writesBeforeApplyJobStart, 'apply-job start does not write target rows')
  assert.equal(JSON.stringify(res.body.data).includes('P-001'), false, 'apply-job start response is values-free')
  assert.equal(JSON.stringify(res.body.data).includes('sheet_stock_configured'), false, 'apply-job start hides target sheet')
  const applyJobId = res.body.data.jobId

  res = await invoke(mount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId', {
    user: { id: 'user_cross_tenant', tenantId: 'tenant_2', permissions: ['integration:read'] },
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assert.equal(res.statusCode, 404)
  assert.equal(res.body.error.code, 'LARGE_BOM_APPLY_JOB_NOT_FOUND', 'known applyJobId is tenant-scoped')

  res = await invoke(mount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.jobId, applyJobId)
  assert.equal(res.body.data.status, 'queued')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot run checkpoint apply')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
    body: { sheetId: 'evil_sheet' },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'apply-job run rejects browser-supplied sheet scope')

  // FOS-4b-3 P0: a mount WITHOUT sandbox config/env fails the large-BOM apply run closed BEFORE any write
  // (the gate fires before the checkpoint run, so the job is untouched and the real run below still works).
  const writesBeforeGatedRun = records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length
  const ungatedMount = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage,
    config: { stockPreparationTableActions: [tableActionConfig()] }, // no stockPrepApplySandbox, no env
  })
  const gatedRun = await invoke(ungatedMount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assert.equal(gatedRun.statusCode, 403, 'large-BOM apply run fail-closed without sandbox config (the bypass is closed)')
  assert.equal(gatedRun.body.error.code, 'STOCK_PREP_APPLY_SANDBOX_ONLY', 'large-BOM route wires config → P0 sandbox gate')
  assert.equal(
    records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length,
    writesBeforeGatedRun,
    'gated large-BOM run wrote nothing (P0 gate fires before the checkpoint write)',
  )

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'succeeded')
  assert.equal(res.body.data.counts.created, 1)
  assert.equal(res.body.data.counts.inactive, 1)
  assert.equal(res.body.data.counts.failed, 0)
  const applyCreate = records.calls.find((call) => call[0] === 'createRecord')
  const applyPatch = records.calls.find((call) => call[0] === 'patchRecord')
  assert.equal(applyCreate[1].sheetId, 'sheet_stock_configured', 'checkpoint apply creates only on the configured target sheet')
  assert.equal(applyPatch[1].sheetId, 'sheet_stock_configured', 'checkpoint apply patches only on the configured target sheet')
  assert.equal(JSON.stringify(res.body.data).includes('P-001'), false, 'checkpoint apply response is values-free')
  assert.equal(JSON.stringify(res.body.data).includes('A-001'), false, 'checkpoint apply response hides component code')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 202)
  const cancelJobId = res.body.data.jobId

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/cancel', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId: cancelJobId },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot cancel a background job')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/cancel', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId: cancelJobId },
    body: { sheetId: 'evil_sheet' },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'cancel rejects browser-supplied scope')

  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/cancel', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId: cancelJobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'cancelled')
  assert.equal(res.body.data.authoritative, false)
}

// #5860 — one sheet = one project on the LARGE-BOM lane. The lane never plans through `computeDryRun`,
// so the guard is wired by hand into three routes; this test enumerates all three so an unwired one
// (the RUN route was, in the first round) turns red here rather than in a customer's sheet.
async function testLargeBomLaneRefusesForeignProjectOnPlanStartAndRun() {
  const records = createTableActionRecordsApi()
  const calls = []
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          status: 'active',
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter() {
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const mount = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage: createDurableMemoryStorage(),
    config: {
      stockPreparationTableActions: [tableActionConfig()],
      stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: ['stockPreparationMain'] },
    },
  })
  const FOREIGN_ID = 'foreign_active_row'
  const foreignRow = () => ({
    id: FOREIGN_ID,
    sheetId: 'sheet_stock_configured',
    version: 1,
    data: { projectNo: 'P-OTHER', idempotencyKey: 'FOREIGN_KEY', componentSourceId: 'FOREIGN_PART', active: true },
  })
  const addForeign = () => { records.rows.push(foreignRow()) }
  const removeForeign = () => { records.rows.splice(records.rows.findIndex((row) => row.id === FOREIGN_ID), 1) }
  const writeCount = () => records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length
  const assertForeignRefusal = (res, label) => {
    assert.equal(res.statusCode, 409, label + ': 409')
    assert.equal(res.body.error.code, 'TARGET_SHEET_FOREIGN_PROJECT', label + ': code')
    assert.deepEqual({ ...res.body.error.details }, { foreignProjectCount: 1, foreignActiveRowCount: 1 }, label + ': values-free details')
    const text = JSON.stringify(res.body)
    assert.equal(text.includes('P-OTHER') || text.includes('FOREIGN_PART') || text.includes('FOREIGN_KEY'), false, label + ': no row value leaks')
  }
  const SPLIT_ID = 'dispatched_split_row'
  const SPLIT_KEY = `split:v1:${'b'.repeat(64)}`
  const addSplit = () => records.rows.push({
    id: SPLIT_ID, sheetId: 'sheet_stock_configured', version: 1,
    data: { projectNo: 'P-001', idempotencyKey: SPLIT_KEY, active: true, quantity: 3 },
  })
  const removeSplit = () => records.rows.splice(records.rows.findIndex((row) => row.id === SPLIT_ID), 1)
  const assertSplitRefusal = (response) => {
    assert.equal(response.statusCode, 409)
    assert.equal(response.body.error.code, 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED')
    assert.deepEqual({ ...response.body.error.details }, { reason: 'selected_append_review_required', partial: false })
    assert.ok(!JSON.stringify(response.body).includes(SPLIT_KEY))
    assert.equal(writeCount(), 0, 'a refused legacy job leaves all business rows intact')
  }

  let res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 202)
  const jobId = res.body.data.jobId
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'completed')

  // PLAN
  addForeign()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertForeignRefusal(res, 'PLAN')
  assert.equal(writeCount(), 0, 'PLAN refusal writes nothing')
  removeForeign()
  addSplit()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertSplitRefusal(res)
  removeSplit()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/plan', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.planRevisionPresent, true, 'control: PLAN succeeds once the foreign row is gone')

  // START (approval)
  addForeign()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { confirm: {} },
  })
  assertForeignRefusal(res, 'START')
  assert.equal(writeCount(), 0, 'START refusal writes nothing')
  removeForeign()
  addSplit()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { confirm: {} },
  })
  assertSplitRefusal(res)
  removeSplit()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
    body: { confirm: {} },
  })
  assertOkResponse(res, 202)
  const applyJobId = res.body.data.jobId

  // RUN (per chunk; also the resume path) — a foreign row that lands AFTER approval still refuses.
  addForeign()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertForeignRefusal(res, 'RUN')
  assert.equal(writeCount(), 0, 'RUN refusal writes nothing (no partial chunk)')
  res = await invoke(mount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'queued', 'RUN refusal leaves the apply job in the state it was in')
  removeForeign()
  addSplit()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertSplitRefusal(res)
  res = await invoke(mount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'queued', 'split detected after approval does not advance the job')
  removeSplit()
  res = await invoke(mount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/apply-jobs/:applyJobId/run', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId, applyJobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'succeeded', 'control: the same apply job runs once the foreign row is gone')
  assert.ok(writeCount() > 0, 'control: the real run writes')
}

async function testLargeBomBackgroundExpansionJobsSurviveDurableRouteRemount() {
  const calls = []
  const records = createTableActionRecordsApi()
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          status: 'active',
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const backing = new Map()
  const config = {
    stockPreparationTableActions: [tableActionConfig()],
  }

  const firstMount = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage: createSharedDurableStorage(backing),
    config,
  })
  let res = await invoke(firstMount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 202)
  const jobId = res.body.data.jobId

  const secondMount = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage: createSharedDurableStorage(backing),
    config,
  })
  res = await invoke(secondMount.routes, 'GET', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'queued', 'second route mount reads the job from durable backing storage')

  res = await invoke(secondMount.routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'completed')
  assert.equal(res.body.data.progress.rowsExpanded, 1)
  assert.ok(findCalls(calls, 'sourceRead').length > 0, 'remounted route runs the real source read path')
  assert.equal(records.calls.length, 0, 'background expansion still does not touch target rows')
}

async function testLargeBomDurableStorageFailureIsValuesFree() {
  const records = createTableActionRecordsApi()
  const { calls, services } = createMockServices()
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage: createFailingDurableStorage('set'),
    config: {
      stockPreparationTableActions: [tableActionConfig()],
    },
  })

  const res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })

  assert.equal(res.statusCode, 501)
  assert.equal(res.body.error.code, 'PLUGIN_DURABLE_STORAGE_UNAVAILABLE')
  assert.equal(res.body.error.details.pluginName, 'plugin-integration-core')
  assert.equal(res.body.error.details.operation, 'set')
  assert.deepEqual(Object.keys(res.body.error.details).sort(), ['operation', 'pluginName'])
  const responseText = JSON.stringify(res.body.error)
  assert.equal(responseText.includes('P-001'), false, 'durable storage failure hides project values')
  assert.equal(responseText.includes('PART-A'), false, 'durable storage failure hides component values')
  assert.equal(responseText.includes('INSERT'), false, 'durable storage failure hides backing SQL')
  assert.equal(responseText.includes('stock-preparation:large-bom'), false, 'durable storage failure hides storage keys')
  assert.equal(calls.length, 0, 'durable storage failure fails before source adapter work')
  assert.equal(records.calls.length, 0, 'durable storage failure fails before target reads/writes')
}

// #5514 adversarial review: `stock-preparation-large-bom-jobs.test.cjs` proves `logLargeBomJobFailure`
// itself end to end, but every one of those tests calls the module directly with a hand-built
// `logger` — none of them touch http-routes.cjs at all. Nothing anywhere asserted that the ROUTE
// actually forwards `routeLogger` into the module's `logger` option (http-routes.cjs's
// `runLargeBomBackgroundExpansionJob` call site, `logger: routeLogger,`). Deleting that one line
// left every other suite in the repo green — this test is the guard: it fails the moment that
// wiring goes missing, because with no logger reaching the module `logLargeBomJobFailure` returns
// before calling `warn` at all.
async function testLargeBomJobRunWiresRouteLoggerIntoFailedRunWarn() {
  const records = createTableActionRecordsApi()
  const leakyMessage = 'mssql read failed for PART_VALUE_SHOULD_NOT_APPEAR'
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          status: 'active',
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter() {
        return {
          async read() {
            const error = new Error(leakyMessage)
            error.code = 'ECONNRESET'
            throw error
          },
        }
      },
    },
  })
  const logger = createRecordingLogger()
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage: createDurableMemoryStorage(),
    config: { stockPreparationTableActions: [tableActionConfig()] },
    logger,
  })

  let res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'PROJECT_VALUE_SHOULD_NOT_APPEAR' } },
  })
  assertOkResponse(res, 202)
  const jobId = res.body.data.jobId
  assert.equal(logger.warnCalls.length, 0, 'queuing a job does not warn')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID, jobId },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'failed', 'the adapter throw fails the run')

  assert.equal(logger.warnCalls.length, 1, 'the route-wired logger receives exactly one warn for the failed run')
  const [message, payload] = logger.warnCalls[0]
  assert.equal(typeof message, 'string')
  assert.equal(message.includes('failed'), true)
  assert.equal(payload.jobId, jobId)
  assert.equal(payload.actionId, PLM_STOCK_PREPARATION_ACTION_ID)
  assert.equal(payload.status, 'failed')
  assert.deepEqual(payload.errorTypes, ['read_failed'])

  const serialized = JSON.stringify(payload)
  assert.equal(serialized.includes('PROJECT_VALUE_SHOULD_NOT_APPEAR'), false, 'the project number never reaches the routed warn payload')
  assert.equal(serialized.includes(leakyMessage), false, 'the driver message text never reaches the routed warn payload')
  assert.equal(serialized.includes('cursor'), false)
  assert.equal('message' in payload, false, 'no key named message ever mounts')
}

async function testTableActionConflictPolicyRoutes() {
  const calls = []
  const adapterCalls = []
  const records = createTableActionRecordsApi()
  const duplicateData = {
    ...tableActionPlmData(),
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2', sort_id: '10' },
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '3', sort_id: '20' },
    ],
  }
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
          config: { dataSourceId: 'ds_plm', object: 'DN_PDM_PathExAttrInfo' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        adapterCalls.push({ system, deps })
        return createTableActionSourceAdapter(duplicateData, calls)
      },
    },
  })
  const storage = createMemoryStorage()
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    storage,
    config: {
      stockPreparationTableActions: [tableActionConfig()],
      // FOS-4b-3 P0 sandbox gate: enable sandbox apply for the test target so conflict-policy applies
      // reach the token/conflict logic (the gate fires first otherwise).
      stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: ['stockPreparationMain'] },
    },
  })

  let res = await invoke(routes, 'GET', '/api/integration/table-actions/:actionId/conflict-policies', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.scope, 'table_scope')
  assert.equal(res.body.data.policyCount, 0)
  assert.equal(calls.length, 0, 'conflict policy list does not load the source adapter')
  assert.equal(records.calls.length, 0, 'conflict policy list does not read target rows')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'manual_confirm_required')
  assert.equal(adapterCalls[0].deps.principal, 'user_read')
  const diagnostics = res.body.data.evidence.plan.duplicateExpandedKeyDiagnostics
  const fingerprint = diagnostics.groups[0].fingerprint
  assert.match(fingerprint, /^sha16:[0-9a-f]{16}$/)

  res = await invoke(routes, 'PUT', '/api/integration/table-actions/:actionId/conflict-policies', {
    user: WRITE_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint, policy: 'keep_multiple_rows' }],
    },
  })
  assert.equal(res.statusCode, 403, 'write user cannot persist table-scope conflict policy')

  res = await invoke(routes, 'PUT', '/api/integration/table-actions/:actionId/conflict-policies', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint, policy: 'keep_multiple_rows' }],
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.policyCount, 1)
  assert.equal(res.body.data.policies[0].approvedByPresent, true)
  assert.equal(JSON.stringify(res.body.data).includes('sheet_stock_configured'), false, 'policy response hides target sheet id')
  assert.equal(JSON.stringify(res.body.data).includes('user_admin'), false, 'policy response hides approver identity')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: WRITE_USER, // review round 1: an applied token must come from a caller who may apply (read-tier tokens are unbound)
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'ready', 'saved keep_multiple_rows policy resolves on the next fresh dry-run')
  assert.equal(res.body.data.counts.add, 2)
  assert.equal(res.body.data.counts.manual_confirm, 0)
  assert.equal(res.body.data.evidence.plan.duplicateExpandedKeyResolution.resolvedGroupCount, 1)
  assert.equal(res.body.data.evidence.plan.duplicateExpandedKeyResolution.tableScopeResolvedGroupCount, 1)
  const resolvedToken = res.body.data.dryRunToken

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/apply', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      confirm: { dryRunToken: resolvedToken },
    },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED', 'resolved duplicate groups need explicit apply acknowledgement')

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: WRITE_USER, // review round 1: see above
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      conflictPolicyReview: {
        conflictType: 'duplicate_expanded_key',
        scope: 'run_only',
        policies: [{ fingerprint, policy: 'source_correction_required' }],
      },
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.counts.manual_confirm, 1, 'policy review does not release duplicate rows from manual_confirm')
  const review = res.body.data.evidence.plan.conflictPolicyReview
  assert.equal(review.writeEffect, 'manual_confirm_held')
  assert.equal(review.selectedPolicies[0].policy, 'source_correction_required', 'run-only policy overrides table-scope evidence')
  assert.equal(review.selectedPolicies[0].scope, 'run_only')
  assert.equal(JSON.stringify(review).includes('P-001'), false, 'policy evidence is values-free')
  const token = res.body.data.dryRunToken

  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/apply', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      parameters: { projectNo: 'P-001' },
      confirm: { dryRunToken: token, acceptManualConfirmHold: true },
      conflictPolicyReview: {
        conflictType: 'duplicate_expanded_key',
        scope: 'run_only',
        policies: [{ fingerprint, policy: 'source_correction_required' }],
      },
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'TABLE_ACTION_REQUEST_INVALID', 'apply rejects client-supplied conflict policy review')

  // POLICY HONESTY at the route boundary: selecting an unimplemented duplicate policy fails 422 with
  // a named code, on BOTH the run-only (dry-run body) and table-scope (admin PUT) selection paths.
  // Previously the API accepted all six tokens and the three inert ones silently held the rows.
  for (const policy of ['merge_quantity', 'select_representative', 'skip_selected']) {
    res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
      user: READ_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: {
        parameters: { projectNo: 'P-001' },
        conflictPolicyReview: {
          conflictType: 'duplicate_expanded_key',
          scope: 'run_only',
          policies: [{ fingerprint, policy }],
        },
      },
    })
    assert.equal(res.statusCode, 422, `dry-run must refuse run-only ${policy}`)
    assert.equal(res.body.error.code, 'CONFLICT_POLICY_NOT_IMPLEMENTED')
    assert.deepEqual(res.body.error.details.allowedPolicies, ['hold', 'keep_multiple_rows', 'source_correction_required'])

    res = await invoke(routes, 'PUT', '/api/integration/table-actions/:actionId/conflict-policies', {
      user: ADMIN_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { conflictType: 'duplicate_expanded_key', policies: [{ fingerprint, policy }] },
    })
    assert.equal(res.statusCode, 422, `table-scope save must refuse ${policy}`)
    assert.equal(res.body.error.code, 'CONFLICT_POLICY_NOT_IMPLEMENTED')
  }

  // POSITIVE CONTROL at the route boundary — the working policies still go through both paths, so
  // the assertions above are not passing merely because everything is refused.
  for (const policy of ['hold', 'keep_multiple_rows', 'source_correction_required']) {
    res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
      user: READ_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: {
        parameters: { projectNo: 'P-001' },
        conflictPolicyReview: {
          conflictType: 'duplicate_expanded_key',
          scope: 'run_only',
          policies: [{ fingerprint, policy }],
        },
      },
    })
    assertOkResponse(res, 200)
    assert.equal(
      res.body.data.evidence.plan.conflictPolicyReview.selectedPolicies[0].policy,
      policy,
      `run-only ${policy} must still be accepted`,
    )

    res = await invoke(routes, 'PUT', '/api/integration/table-actions/:actionId/conflict-policies', {
      user: ADMIN_USER,
      params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
      body: { conflictType: 'duplicate_expanded_key', policies: [{ fingerprint, policy }] },
    })
    assertOkResponse(res, 200)
    assert.equal(res.body.data.policies[0].policy, policy, `table-scope ${policy} must still be accepted`)
  }

  // The dry-run diagnostics stop advertising the three refused tokens as choices, but still name
  // them so a stored selection can be explained rather than rendered as an unknown value.
  res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 200)
  const honestyDiagnostics = res.body.data.evidence.plan.duplicateExpandedKeyDiagnostics
  assert.deepEqual(honestyDiagnostics.allowedPolicies, ['hold', 'keep_multiple_rows', 'source_correction_required'])
  assert.deepEqual(honestyDiagnostics.unimplementedPolicies, ['merge_quantity', 'select_representative', 'skip_selected'])

  res = await invoke(routes, 'DELETE', '/api/integration/table-actions/:actionId/conflict-policies', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      conflictType: 'duplicate_expanded_key',
      fingerprints: [],
    },
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.code, 'CONFLICT_POLICY_DELETE_EMPTY')

  res = await invoke(routes, 'DELETE', '/api/integration/table-actions/:actionId/conflict-policies', {
    user: ADMIN_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: {
      conflictType: 'duplicate_expanded_key',
      fingerprints: [fingerprint],
    },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.policyCount, 0)
}

async function testTableActionRoutesSupportExplicitBridgeSource() {
  const adapterCalls = []
  const records = createTableActionRecordsApi()
  const bridgeAction = tableActionConfig({
    source: {
      externalSystemId: 'bridge_plm_source',
      kind: 'bridge:legacy-sql-readonly',
    },
  })
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly Bridge PLM',
          kind: 'bridge:legacy-sql-readonly',
          role: 'source',
          config: { baseUrl: 'http://127.0.0.1:19091/' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        adapterCalls.push({ system, deps })
        const source = createTableActionSourceAdapter(tableActionPlmData(), calls)
        // The Bridge adapter always reports the limit that the agent applied.
        return {
          ...source,
          async read(input) {
            const page = await source.read(input)
            return { ...page, metadata: { ...page.metadata, limit: input.limit } }
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    config: {
      stockPreparationTableActions: [bridgeAction],
    },
  })

  let res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'ready')
  assert.equal(adapterCalls[0].system.kind, 'bridge:legacy-sql-readonly', 'Bridge source action creates the Bridge adapter')
  assert.equal(adapterCalls[0].deps.principal, 'user_read', 'Bridge dry-run source read runs as the request user')
  const sourceReads = findCalls(calls, 'sourceRead')
  assert.ok(sourceReads.length > 0, 'Bridge dry-run reaches the source adapter')
  assert.equal(
    sourceReads.every((call) => call[1].filters && Object.keys(call[1].filters).length > 0),
    true,
    'Bridge dry-run uses equality-filtered flat reads',
  )

  const mismatch = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['mismatchGetExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Data Source PLM',
          kind: 'data-source:sql-readonly',
          role: 'source',
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['mismatchCreateAdapter', system, deps])
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const mismatchMount = mountRoutes(mismatch.services, {
    recordsApi: createTableActionRecordsApi().recordsApi,
    config: {
      stockPreparationTableActions: [bridgeAction],
    },
  })
  res = await invoke(mismatchMount.routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TABLE_ACTION_SOURCE_INVALID', 'source kind mismatch fails closed')
  assert.equal(findCalls(mismatch.calls, 'mismatchCreateAdapter').length, 0, 'kind mismatch fails before adapter creation')
}

async function testTableActionRoutesUseConfiguredSourceWorkspaceScope() {
  const adapterCalls = []
  const records = createTableActionRecordsApi()
  const action = tableActionConfig({
    source: {
      externalSystemId: 'plm_sql_source',
      workspaceId: 'workspace_source',
    },
  })
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        if (input.workspaceId !== 'workspace_source') {
          const error = new Error('external system not found')
          error.name = 'ExternalSystemNotFoundError'
          throw error
        }
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Scoped PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        adapterCalls.push({ system, deps })
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    config: {
      stockPreparationTableActions: [action],
    },
  })

  const res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    query: { workspaceId: 'wrong_workspace' },
    body: { parameters: { projectNo: 'P-001' } },
  })

  assertOkResponse(res, 200)
  assert.equal(res.body.data.status, 'ready')
  const lookup = findCall(calls, 'getExternalSystemForAdapter')
  assert.equal(lookup[1].workspaceId, 'workspace_source', 'action source.workspaceId wins over request query for source lookup')
  assert.equal(adapterCalls[0].system.workspaceId, 'workspace_source', 'adapter is created with the configured source workspace')
  assert.equal(adapterCalls[0].deps.principal, 'user_read', 'dry-run source read still runs as the request user')
  assert.equal(findCalls(calls, 'sourceRead').length > 0, true, 'configured workspace lookup reaches the source adapter')
}

async function testTableActionTargetPreflightBeforeSourceAdapter() {
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          name: 'Readonly PLM SQL',
          kind: 'data-source:sql-readonly',
          role: 'source',
        }
      },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', system, deps])
        return createTableActionSourceAdapter(tableActionPlmData(), calls)
      },
    },
  })
  const records = createTableActionRecordsApi()
  const { routes } = mountRoutes(services, {
    recordsApi: records.recordsApi,
    config: {
      stockPreparationTableActions: [tableActionConfigWithIncompleteTargetFieldMap()],
    },
  })

  const res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TARGET_SCHEMA_INCOMPLETE')
  assert.equal(res.body.error.details.fieldMapMode, 'explicit')
  assert.ok(res.body.error.details.missingFields.includes('idempotencyKey'), 'missing idempotencyKey is reported')
  assert.ok(res.body.error.details.missingFields.includes('path'), 'missing path is reported')
  const errorText = JSON.stringify(res.body.error)
  assert.equal(errorText.includes('sheet_stock_configured'), false, 'target sheetId is not exposed in target-schema error')
  assert.equal(errorText.includes('plm_sql_source'), false, 'source binding is not exposed in target-schema error')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, 0, 'target preflight fails before loading the source system')
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'target preflight fails before creating the source adapter')
  assert.equal(records.calls.length, 0, 'target preflight fails before target reads')
}

async function testTableActionUnconfiguredFailsClosed() {
  const { routes } = mountRoutes(createMockServices().services)
  const res = await invoke(routes, 'POST', '/api/integration/table-actions/:actionId/dry-run', {
    user: READ_USER,
    params: { actionId: PLM_STOCK_PREPARATION_ACTION_ID },
    body: { parameters: { projectNo: 'P-001' } },
  })
  assert.equal(res.statusCode, 422)
  assert.equal(res.body.error.code, 'TABLE_ACTION_NOT_CONFIGURED')
}

// S1b-3: the C6 dry-run->apply ROUTE drives the OWN metasheet:multitable target through the
// same safe lifecycle (server-side write-source + profile resolution, never request-sourced),
// writing only to own sheets, idempotent on re-pull, values-free. Wire-vs-fixture: asserts the
// real route request/response, not a hand-built fixture.
async function testPipelineExternalWriteMultitableRoute() {
  const calls = []
  const storage = createMemoryStorage()
  const rows = [
    { id: 'rec_mat2', sheetId: 'sheet_am', version: 1, data: { code: 'MAT-2', name: 'Gadget', qty: 5 } },
  ]
  const recordCalls = []
  const recordsApi = {
    async queryRecords(input) {
      recordCalls.push(['queryRecords', input])
      return rows
        .filter((r) => Object.entries(input.filters || {}).every(([f, v]) => r.data[f] === v))
        .slice(0, input.limit || 1000)
    },
    async createRecord(input) {
      recordCalls.push(['createRecord', input])
      const row = { id: `rec_${rows.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } }
      rows.push(row)
      return row
    },
    async patchRecord(input) {
      recordCalls.push(['patchRecord', input])
      const row = rows.find((r) => r.id === input.recordId && r.sheetId === input.sheetId)
      if (!row) throw new Error(`record not found: ${input.recordId}`)
      row.version += 1
      row.data = { ...row.data, ...input.changes }
      return row
    },
  }
  const sourceSystem = {
    id: 'source_mt', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'Readonly source',
    kind: 'data-source:sql-readonly', role: 'source', status: 'active',
    config: { dataSourceId: 'readonly-ds', object: 'src_items' },
  }
  const targetSystem = {
    id: 'target_mt', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'Own multitable target',
    kind: 'metasheet:multitable', role: 'target', status: 'active',
    config: {
      objects: {
        approved_materials: {
          name: 'Approved Materials', sheetId: 'sheet_am', keyFields: ['code'],
          fieldDetails: [{ id: 'code' }, { id: 'name' }, { id: 'qty' }],
        },
      },
    },
  }
  const pipeline = {
    id: 'pipe_mt', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'C6 multitable', status: 'active',
    sourceSystemId: sourceSystem.id, sourceObject: 'src_items',
    targetSystemId: targetSystem.id, targetObject: 'approved_materials', createdBy: 'owner-7',
    options: { source: { filters: { approvedSlice: 'fixture' } } },
    fieldMappings: [
      { sourceField: 'c', targetField: 'code' },
      { sourceField: 'n', targetField: 'name' },
      { sourceField: 'q', targetField: 'qty' },
    ],
  }
  const sourceRows = [
    { c: 'MAT-1', n: 'Bolt', q: 2 },   // new -> add
    { c: 'MAT-2', n: 'Gadget', q: 9 }, // exists with qty 5 -> update
  ]
  const { services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) { calls.push(['getExternalSystemForAdapter', input]); return input.id === sourceSystem.id ? { ...sourceSystem } : null },
      async getExternalSystem(input) { calls.push(['getExternalSystem', input]); return input.id === targetSystem.id ? publicTargetView(targetSystem) : null },
    },
    adapterRegistry: {
      createAdapter(system, deps) {
        calls.push(['createAdapter', { system, deps }])
        assert.equal(system.id, sourceSystem.id, 'external-write creates only the source adapter')
        return { async read() { return { records: sourceRows, done: true, nextCursor: null } } }
      },
    },
    pipelineRegistry: {
      async getPipeline(input) { calls.push(['getPipeline', input]); return { ...pipeline, id: input.id } },
    },
  })
  const { routes } = mountRoutes(services, { storage, recordsApi })

  // read-only user may dry-run; route resolves the multitable write-source + profile server-side.
  let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: READ_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.canApply, true)
  assert.equal(res.body.data.counts.add, 1, 'MAT-1 -> add')
  assert.equal(res.body.data.counts.update, 1, 'MAT-2 (qty 5->9) -> update')
  assert.equal(res.body.data.evidence.targetKind, 'metasheet:multitable', 'route resolved the multitable target by kind')
  const dryText = JSON.stringify(res.body)
  assert.equal(dryText.includes('MAT-1'), false, 'route dry-run evidence stays values-free')
  assert.equal(dryText.includes('Bolt'), false, 'route dry-run evidence stays values-free')
  assert.equal(recordCalls.some((c) => c[0] === 'createRecord' || c[0] === 'patchRecord'), false, 'dry-run performs no writes')

  // dry-run as the apply user (token is principal-bound), then apply.
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: WRITE_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  const token = res.body.data.dryRunToken
  assert.equal(typeof token, 'string')

  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: WRITE_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.counts.written, 2)
  assert.equal(recordCalls.filter((c) => c[0] === 'createRecord').length, 1, 'one add -> one own-sheet createRecord')
  assert.equal(recordCalls.filter((c) => c[0] === 'patchRecord').length, 1, 'one update -> one own-sheet patchRecord')
  assert.ok(recordCalls.filter((c) => c[0] === 'createRecord' || c[0] === 'patchRecord').every((c) => c[1].sheetId === 'sheet_am'), 'writes land on the OWN sheet')
  assert.equal(rows.length, 2, 'MAT-1 created; MAT-2 patched in place (no duplicate)')
  assert.equal(JSON.stringify(res.body).includes('MAT-1'), false, 'apply response stays values-free')

  // re-pull: same source -> idempotent skip, no new writes.
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', {
    user: WRITE_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.counts.skip, 2, 're-pull is idempotent (both skip)')
  assert.equal(res.body.data.counts.add, 0)
  assert.equal(res.body.data.counts.update, 0)
  assert.equal(rows.length, 2, 're-pull created no duplicate records')

  // read-only user cannot apply (perm gate fires before token).
  res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', {
    user: READ_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } },
  })
  assert.equal(res.statusCode, 403, 'read-only integration user cannot apply multitable C6 writes')
  assert.equal(rows.length, 2, 'rejected apply wrote nothing')
}

// Batch-refresh step 4 PR-6 (design §7.1 row 17, D-21): the C6 routes build the multitable write-source WITH the
// governed-sheet probe from `services` (index.cjs), so a governed stock-prep sheet is refused by the write-source's
// `test()` — before the token is minted (dry-run) and before any row (apply). The REAL probe over the refresh-store
// kit (real continuation store + real registry store on one fake plugin db) decides.
//   H-01 dry-run on a governed sheet (an open hold on it): 409 METASHEET_MULTITABLE_STOCK_PREP_GOVERNED_SHEET
//        `surface: c6_target_test`, no token in storage, zero record IO, values-free body.
//   H-02 apply with a token minted BEFORE the sheet was governed: 409, zero writes, the token gone from storage.
//   H-03 services WITHOUT the probe: an object key in the stock-prep namespace => 501
//        STOCK_PREP_GOVERNED_SHEET_PROBE_UNWIRED, nothing read or written (the probe-less legacy path for any other
//        key is testPipelineExternalWriteMultitableRoute above, unchanged).
async function testPipelineExternalWriteGovernedSheetRoute() {
  const refreshKit = require('./support/stock-preparation-refresh-store-kit.cjs')
  const storeModule = require('../lib/stock-preparation-continuation-store.cjs')
  const registryModule = require('../lib/stock-preparation-project-target-store.cjs')
  const probeModule = require('../lib/stock-preparation-governed-sheet-probe.cjs')
  const GOVERNED = probeModule.GOVERNED_SHEET_WRITE_CODES.REFUSED

  function world(objectKey = 'approved_materials', { probe = true, contextOptions = {} } = {}) {
    const storage = createMemoryStorage()
    const rows = [{ id: 'rec_g2', sheetId: 'sheet_governed_c6', version: 1, data: { code: 'G-2', name: 'Gadget', qty: 5 } }]
    const recordCalls = []
    const recordsApi = {
      async queryRecords(input) {
        recordCalls.push(['queryRecords', input.sheetId])
        return rows.filter((r) => r.sheetId === input.sheetId && Object.entries(input.filters || {}).every(([f, v]) => r.data[f] === v)).slice(0, input.limit || 1000)
      },
      async createRecord(input) { recordCalls.push(['createRecord', input.sheetId]); const row = { id: `rec_${rows.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...input.data } }; rows.push(row); return row },
      async patchRecord(input) { recordCalls.push(['patchRecord', input.sheetId]); const row = rows.find((r) => r.id === input.recordId); row.data = { ...row.data, ...input.changes }; return row },
    }
    const clock = refreshKit.createClock()
    const db = refreshKit.createFakeRefreshDb({ clock })
    const continuationStore = storeModule.createStockPreparationContinuationStore({ db, now: clock.now })
    const governedSheetProbe = probeModule.createStockPreparationGovernedSheetProbe({ continuationStore, projectTargetStore: registryModule.createStockPreparationProjectTargetStore({ db }) })
    const sourceSystem = { id: 'source_gc6', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'Readonly source', kind: 'data-source:sql-readonly', role: 'source', status: 'active', config: { dataSourceId: 'readonly-ds', object: 'src_items' } }
    const targetSystem = {
      id: 'target_gc6', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'Own multitable target', kind: 'metasheet:multitable', role: 'target', status: 'active',
      config: { objects: { [objectKey]: { name: 'Governed', sheetId: 'sheet_governed_c6', keyFields: ['code'], fieldDetails: [{ id: 'code' }, { id: 'name' }, { id: 'qty' }] } } },
    }
    const pipeline = {
      id: 'pipe_gc6', tenantId: 'tenant_1', workspaceId: 'workspace_1', name: 'C6 governed', status: 'active',
      sourceSystemId: sourceSystem.id, sourceObject: 'src_items', targetSystemId: targetSystem.id, targetObject: objectKey, createdBy: 'owner-7',
      options: { source: { filters: { approvedSlice: 'fixture' } } },
      fieldMappings: [{ sourceField: 'c', targetField: 'code' }, { sourceField: 'n', targetField: 'name' }, { sourceField: 'q', targetField: 'qty' }],
    }
    let sourceReads = 0
    const { services } = createMockServices({
      externalSystemRegistry: {
        async getExternalSystemForAdapter(input) { return input.id === sourceSystem.id ? { ...sourceSystem } : null },
        async getExternalSystem(input) { return input.id === targetSystem.id ? publicTargetView(targetSystem) : null },
      },
      adapterRegistry: {
        createAdapter() {
          return { async read() { sourceReads += 1; return { records: [{ c: 'G-1', n: 'CELLVALUE_BOLT', q: 2 }, { c: 'G-2', n: 'Gadget', q: 9 }], done: true, nextCursor: null } } }
        },
      },
      pipelineRegistry: { async getPipeline(input) { return { ...pipeline, id: input.id } } },
      ...(probe ? { stockPreparationGovernedSheetProbe: governedSheetProbe } : {}),
    })
    const { routes } = mountRoutes(services, { storage, recordsApi, ...contextOptions })
    const tokens = () => Array.from(storage.map.keys()).filter((key) => key.startsWith('integration:c6-write-dry-run-token:'))
    async function governSheet() {
      const fixture = await refreshKit.candidateHoldFixture()
      await continuationStore.reconcileHolds({ tenantId: 'tenant_1', projectNo: fixture.projectNo, sheetId: 'sheet_governed_c6', decisionVersionObserved: 0, holds: [fixture.hold], computation: { lane: 'small_preview', suspended: true, generationToken: 'g', sourceContentDigest: 's' } })
    }
    const dryRun = (user = WRITE_USER) => invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/dry-run', { user, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' } })
    const apply = (token) => invoke(routes, 'POST', '/api/integration/pipelines/:id/external-write/apply', { user: WRITE_USER, params: { id: pipeline.id }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', confirm: { dryRunToken: token } } })
    return { storage, rows, recordCalls, tokens, governSheet, dryRun, apply, sourceReads: () => sourceReads }
  }

  // H-01: governed => 409 before the source read and the mint.
  const h1 = world()
  await h1.governSheet()
  let res = await h1.dryRun(READ_USER)
  assert.equal(res.statusCode, 409, JSON.stringify(res.body))
  assert.equal(res.body.error.code, GOVERNED)
  assert.equal(res.body.error.details.surface, 'c6_target_test')
  assert.equal(res.body.error.details.reason, 'hold')
  assert.equal(res.body.error.details.object, 'approved_materials')
  assert.equal(res.body.error.details.partial, false)
  assert.deepEqual(h1.tokens(), [], 'no dry-run token minted')
  assert.equal(h1.sourceReads(), 0, 'no source read')
  assert.deepEqual(h1.recordCalls, [], 'no record IO at all')
  const text = JSON.stringify(res.body)
  for (const forbidden of ['sheet_governed_c6', 'CELLVALUE', 'G-1']) assert.equal(text.includes(forbidden), false, `${forbidden} leaked`)

  const unread = sheetReadPort(null)
  const h1b = world('approved_materials', { contextOptions: { sheetReadAuthority: unread } })
  await h1b.governSheet()
  res = await h1b.dryRun(READ_USER)
  assertSheetReadRefused(res, 'target sheet')
  assert.deepEqual(unread.calls, [{ userId: READ_USER.id, sheetId: 'sheet_governed_c6', purpose: 'target-lookup' }])
  assert.deepEqual(h1b.tokens(), [])
  assert.equal(h1b.sourceReads(), 0)

  // H-02: a token minted while NOT governed; the sheet becomes governed; the apply is refused and burns the token.
  const h2 = world()
  res = await h2.dryRun()
  assertOkResponse(res, 200)
  const token = res.body.data.dryRunToken
  assert.equal(typeof token, 'string')
  assert.equal(h2.tokens().length, 1)
  await h2.governSheet()
  res = await h2.apply(token)
  assert.equal(res.statusCode, 409, JSON.stringify(res.body))
  assert.equal(res.body.error.code, GOVERNED)
  assert.equal(res.body.error.details.surface, 'c6_target_test')
  assert.deepEqual(h2.tokens(), [], 'the token was consumed (burned) before the re-plan refused')
  assert.equal(h2.recordCalls.some(([name]) => name === 'createRecord' || name === 'patchRecord'), false, 'zero writes')
  assert.equal(h2.rows.length, 1)
  res = await h2.dryRun()
  assert.equal(res.statusCode, 409, 'a re-preview answers 409 and mints nothing')
  assert.deepEqual(h2.tokens(), [])

  // H-03: services without the probe and a namespace object key => 501 by name, nothing read.
  const h3 = world('plm_stock_preparation_main', { probe: false })
  res = await h3.dryRun()
  assert.equal(res.statusCode, 501, JSON.stringify(res.body))
  assert.equal(res.body.error.code, probeModule.GOVERNED_SHEET_WRITE_CODES.PROBE_UNWIRED)
  assert.equal(res.body.error.details.reason, 'probe_absent')
  assert.equal(h3.sourceReads(), 0)
  assert.deepEqual(h3.recordCalls, [])
  assert.deepEqual(h3.tokens(), [])
  // ...and the same services with an ordinary key still dry-run (the probe-less legacy path).
  const h3b = world('approved_materials', { probe: false })
  res = await h3b.dryRun()
  assertOkResponse(res, 200)
  assert.equal(res.body.data.canApply, true)
}

// Batch-refresh step 4 PR-6: the pipelines run and dead-letter replay routes surface a target refusal as the runner's
// PipelineRunnerError (422) whose `details.cause` carries the refusal code (pipeline-runner-governed-sheet.test.cjs
// R-01 / R-02 drive the real runner and the real adapter; here the route's mapping).
//   H-04 run => 422 PipelineRunnerError with the code in details.cause; replay => the same, and the route answers no
//        replayed letter.
async function testPipelineRunGovernedSheetRefusalRoute() {
  const { PipelineRunnerError } = require('../lib/pipeline-runner.cjs')
  const probeModule = require('../lib/stock-preparation-governed-sheet-probe.cjs')
  const refusal = probeModule.governedSheetRefusal({ surface: 'pipeline_upsert', reason: 'pilot', objectId: 'main' })
  const { services } = createMockServices()
  services.pipelineRunner = {
    async runPipeline() { throw new PipelineRunnerError('pipeline run failed', { run: { id: 'run_g', status: 'failed' }, cause: refusal.message }) },
    async replayDeadLetter() { throw new PipelineRunnerError('pipeline run failed', { run: { id: 'run_gr', status: 'failed' }, cause: refusal.message }) },
  }
  const { routes } = mountRoutes(services)
  let res = await invoke(routes, 'POST', '/api/integration/pipelines/:id/run', { user: WRITE_USER, params: { id: 'pipe_1' }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1', mode: 'manual' } })
  assert.equal(res.statusCode, 422, JSON.stringify(res.body))
  assert.equal(res.body.error.code, 'PipelineRunnerError')
  assert.ok(String(res.body.error.details.cause).startsWith(`${probeModule.GOVERNED_SHEET_WRITE_CODES.REFUSED}: object "main"`))
  res = await invoke(routes, 'POST', '/api/integration/dead-letters/:id/replay', { user: WRITE_USER, params: { id: 'dl_1' }, body: { tenantId: 'tenant_1', workspaceId: 'workspace_1' } })
  assert.equal(res.statusCode, 422, JSON.stringify(res.body))
  assert.ok(String(res.body.error.details.cause).includes(probeModule.GOVERNED_SHEET_WRITE_CODES.REFUSED))
}

// S3-1: integration-template object CRUD routes (declarative; no instantiation route exists).
async function testTemplatesCrudRoutes() {
  const { services, calls } = createMockServices()
  const { routes } = mountRoutes(services)

  // create -> 201
  let res = await invoke(routes, 'POST', '/api/integration/templates', {
    user: WRITE_USER,
    body: { tenantId: 'tenant_1', name: 'k3-material', targetKind: 'metasheet:multitable', targetObject: 'approved_materials', keyFields: ['code'] },
  })
  assertOkResponse(res, 201)
  const id = res.body.data.id
  assert.equal(typeof id, 'string')
  assert.equal(res.body.data.targetKind, 'metasheet:multitable')

  // read-only user cannot create
  res = await invoke(routes, 'POST', '/api/integration/templates', {
    user: READ_USER,
    body: { tenantId: 'tenant_1', name: 'nope', targetKind: 'http' },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot create templates')

  // get -> 200
  res = await invoke(routes, 'GET', '/api/integration/templates/:id', { user: READ_USER, params: { id }, query: {} })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.name, 'k3-material')

  // list -> 200
  res = await invoke(routes, 'GET', '/api/integration/templates', { user: READ_USER, query: {} })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.length, 1)
  assert.equal(res.body.data[0].id, id)

  // S3-3: reference-template catalog -> 200 (read-gated), values-free, multitable-first.
  // (Route is registered before '/templates/:id' so ':id' can't capture 'references'.)
  res = await invoke(routes, 'GET', '/api/integration/templates/references', { user: READ_USER, query: {} })
  assertOkResponse(res, 200)
  assert.ok(res.body.data.length >= 1, 'references catalog non-empty')
  assert.ok(res.body.data.some((d) => d.targetKind === 'metasheet:multitable'), 'catalog has a multitable reference')
  for (const ref of res.body.data) {
    for (const leakKey of ['tenantId', 'workspaceId', 'id', 'credentials', 'credentialsEncrypted', 'sheetId', 'config']) {
      assert.ok(!(leakKey in ref), `reference ${ref.refId} must not leak "${leakKey}"`)
    }
  }

  // delete -> 200 (write only)
  res = await invoke(routes, 'DELETE', '/api/integration/templates/:id', { user: WRITE_USER, params: { id } })
  assertOkResponse(res, 200)
  assert.equal(res.body.data.deleted, 1)

  // --- S3-2: instantiate route (binds to caller-supplied systems; provenance stamped) ---
  // fresh template (the one above was deleted)
  res = await invoke(routes, 'POST', '/api/integration/templates', {
    user: WRITE_USER,
    body: {
      tenantId: 'tenant_1', name: 'k3-material-inst',
      sourceKind: 'data-source:sql-readonly', sourceObject: 'dbo.mat',
      targetKind: 'metasheet:multitable', targetObject: 'approved_materials',
      keyFields: ['code'], mappingDef: [{ sourceField: 'c', targetField: 'code' }],
    },
  })
  assertOkResponse(res, 201)
  const instTemplateId = res.body.data.id

  // happy: instantiate -> 201, returns a pipeline carrying provenance + the bound system ids
  res = await invoke(routes, 'POST', '/api/integration/templates/:id/instantiate', {
    user: WRITE_USER,
    params: { id: instTemplateId },
    body: { tenantId: 'tenant_1', targetSystemId: 'sys_mt', sourceSystemId: 'sys_src' },
  })
  assertOkResponse(res, 201)
  assert.equal(res.body.data.targetSystemId, 'sys_mt', 'bound target system id flows through')
  assert.equal(res.body.data.sourceSystemId, 'sys_src', 'bound source system id flows through')
  assert.equal(res.body.data.options.provenance.instantiatedFromTemplateId, instTemplateId, 'provenance stamped from template id')
  const instCall = findCall(calls, 'instantiateTemplate')
  assert.equal(instCall[1].templateId, instTemplateId, 'templateId comes from the :id path param')
  assert.equal(instCall[1].targetSystemId, 'sys_mt')
  assert.equal(instCall[1].sourceSystemId, 'sys_src')
  assert.equal(instCall[1].createdBy, WRITE_USER.id, 'createdBy is the authed principal, never request-sourced')

  // body allowlist: a write-profile / credential field is NEVER request-sourced -> 400
  res = await invoke(routes, 'POST', '/api/integration/templates/:id/instantiate', {
    user: WRITE_USER,
    params: { id: instTemplateId },
    body: { tenantId: 'tenant_1', targetSystemId: 'sys_mt', sourceSystemId: 'sys_src', writeProfile: { kind: 'evil' } },
  })
  assert.equal(res.statusCode, 400, 'unknown body field rejected by the closed allowlist')
  assert.equal(res.body.error.code, 'TEMPLATE_INSTANTIATE_REQUEST_INVALID')

  // read-only user cannot instantiate (write-gated)
  res = await invoke(routes, 'POST', '/api/integration/templates/:id/instantiate', {
    user: READ_USER,
    params: { id: instTemplateId },
    body: { tenantId: 'tenant_1', targetSystemId: 'sys_mt', sourceSystemId: 'sys_src' },
  })
  assert.equal(res.statusCode, 403, 'read-only user cannot instantiate')
}

// #1709 follow-up: read-smoke preset route. Built-in preset only; read-only; values-free; backend credential
// context; no write path; system role/config untouched.
async function testReadSmokeRoute() {
  const readArgs = []
  const writeCalls = []
  const storedK3System = {
    id: 'sys_1',
    tenantId: 'tenant_1',
    kind: 'erp:k3-wise-webapi',
    role: 'target',
    credentials: { bearerToken: 'secret-token' },
    config: {
      objects: {
        material: {
          operations: ['upsert'],
          savePath: '/K3API/Material/Save',
          readListBodyKey: 'Payload',
        },
      },
    },
  }
  const storedK3SystemBefore = clone(storedK3System)
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return storedK3System
      },
    },
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async read(req) {
            readArgs.push(req)
            if (req.options && req.options.k3ReadMode === 'list') {
              return {
                records: [{ FName: 'SECRET-LIST-NAME', FNumber: 'M-LIST-001' }, { FName: 'SECRET-LIST-NAME-2', FNumber: 'M-LIST-002' }],
                metadata: {
                  readPath: 'https://k3host/K3API/Material/GetList',
                  dataRowCount: 2,
                  responseShapeProbe: {
                    dataObjectPresent: true,
                    dataRowCountPresent: true,
                    dataPageSizePresent: false,
                    dataPageIndexPresent: false,
                    dataDataType: 'missing',
                    dataDataArrayLength: null,
                    fixedContainers: {
                      dataPascalData: { type: 'array', arrayLength: 2, materialNumber: 'M-LIST-002' },
                      resultRows: { type: 'array', arrayLength: 2, materialNumber: 'M-LIST-001' },
                      topLevel: { type: 'object', arrayLength: null },
                      arbitraryContainer: { type: 'array', arrayLength: 1 },
                    },
                  },
                  listShapeProbe: {
                    dataData: false,
                    dataLowerData: false,
                    dataRows: false,
                    resultData: false,
                    resultRows: true,
                    rows: false,
                    topLevelArray: false,
                    materialNumber: 'M-LIST-001',
                  },
                },
              }
            }
            if (req.options && req.options.k3ReadMode === 'bom') {
              return {
                records: [{ FNumber: 'M-BOM-CHILD-1' }, { FNumber: 'M-BOM-CHILD-2' }, { FNumber: 'M-BOM-CHILD-3' }],
                metadata: {
                  readPath: 'https://k3host/K3API/BOM/GetDetail',
                  mode: 'material-bom-smoke',
                  bomHeaderPresent: true,
                  bomLinePresent: true,
                  bomHeaderCount: 1,
                  bomLineCount: 3,
                  bomShapeProbe: {
                    dataPage1: true,
                    dataPage2: true,
                    dataLowerPage1: false,
                    dataLowerPage2: false,
                    materialNumber: 'M-BOM-SECRET',
                  },
                  bomResponseShapeProbe: {
                    dataObjectPresent: true,
                    headerPresent: true,
                    linePresent: true,
                    fixedContainers: {
                      dataPage1: { type: 'array', arrayLength: 1, materialNumber: 'M-BOM-HEADER-SECRET' },
                      dataPage2: { type: 'array', arrayLength: 3, materialNumber: 'M-BOM-LINE-SECRET' },
                      arbitraryContainer: { type: 'array', arrayLength: 9 },
                    },
                  },
                },
              }
            }
            return {
              records: [{ _k3ReferenceObjects: { unit: {} }, FName: 'SECRET-NAME', FNumber: req.filters.FNumber }],
              metadata: { requestedNumber: req.filters.FNumber, readPath: 'https://k3host/x' },
            }
          },
          async upsert(b) { writeCalls.push(['upsert', b]); return {} },
          async save(b) { writeCalls.push(['save', b]); return {} },
          async submit(b) { writeCalls.push(['submit', b]); return {} },
          async audit(b) { writeCalls.push(['audit', b]); return {} },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)

  // success: read once, values-free evidence, backend credential context, no write, system untouched
  const ok = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, query: { workspaceId: 'workspace_1' },
    body: { presetId: 'k3wise.material-detail.v1', key: 'M-001' },
  })
  assertOkResponse(ok, 200)
  assert.equal(ok.body.data.ok, true)
  assert.equal(ok.body.data.presetId, 'k3wise.material-detail.v1')
  assert.equal(ok.body.data.object, 'material')
  assert.equal(ok.body.data.recordPresent, true)
  assert.equal(ok.body.data.referenceObjectCount, 1)
  assert.equal(readArgs.length, 1, 'adapter.read called exactly once')
  assert.deepEqual(readArgs[0], { object: 'material', filters: { FNumber: 'M-001' } })
  assert.equal(writeCalls.length, 0, 'no upsert/save/submit/audit called')
  assert.ok(findCall(calls, 'getExternalSystemForAdapter'), 'used backend getExternalSystemForAdapter')
  const adapterSystem = findCall(calls, 'createAdapter')[1]
  assert.deepEqual(adapterSystem.credentials, { bearerToken: 'secret-token' })
  assert.deepEqual(adapterSystem.config.objects.material, {
    operations: ['upsert', 'read'],
    savePath: '/K3API/Material/Save',
    readListBodyKey: 'Payload',
    readPath: '/K3API/Material/GetDetail',
    readMethod: 'POST',
  }, 'read-smoke applies a non-persisted Material/GetDetail overlay before adapter creation')
  assert.deepEqual(storedK3System, storedK3SystemBefore, 'stored external system object is not mutated')
  assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'read-smoke never persists/alters the system')
  const okStr = JSON.stringify(ok.body.data)
  for (const leak of ['M-001', 'SECRET-NAME', 'secret-token', 'k3host']) {
    assert.ok(!okStr.includes(leak), `read-smoke response must not leak ${leak}`)
  }

  // C2: the forward { presetId, intent } shape is accepted and drives the SAME single read as { presetId, key }
  const okIntent = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-detail.v1', intent: { object: 'material', mode: 'single_record_detail', key: 'M-002' } },
  })
  assertOkResponse(okIntent, 200)
  assert.equal(okIntent.body.data.ok, true)
  assert.equal(okIntent.body.data.recordPresent, true)
  assert.deepEqual(readArgs[readArgs.length - 1], { object: 'material', filters: { FNumber: 'M-002' } }, 'intent shape drives the same single FNumber read')
  assert.ok(!JSON.stringify(okIntent.body.data).includes('M-002'), 'intent-shape response is values-free')

  // C3: LIST-only preset accepts the explicit intent shape and drives a bounded preset-owned list read.
  const okList = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-list.v1', intent: { object: 'material', mode: 'list' } },
  })
  assertOkResponse(okList, 200)
  assert.equal(okList.body.data.ok, true)
  assert.equal(okList.body.data.presetId, 'k3wise.material-list.v1')
  assert.equal(okList.body.data.object, 'material')
  assert.equal(okList.body.data.mode, 'list')
  assert.equal(okList.body.data.recordCount, 2)
  assert.equal(okList.body.data.dataRowCount, 2)
  assert.deepEqual(okList.body.data.listShapeProbe, {
    dataData: false,
    dataLowerData: false,
    dataRows: false,
    resultData: false,
    resultRows: true,
    rows: false,
    topLevelArray: false,
  })
  assert.deepEqual(okList.body.data.responseShapeProbe, {
    dataObjectPresent: true,
    dataRowCountPresent: true,
    dataPageSizePresent: false,
    dataPageIndexPresent: false,
    dataDataType: 'missing',
    dataDataArrayLength: null,
    fixedContainers: {
      dataPascalData: { type: 'array', arrayLength: 2 },
      resultRows: { type: 'array', arrayLength: 2 },
      topLevel: { type: 'object', arrayLength: null },
    },
  })
  const listReadArg = readArgs[readArgs.length - 1]
  assert.equal(listReadArg.object, 'material')
  assert.equal(listReadArg.limit, 10)
  assert.equal(listReadArg.options.k3ReadMode, 'list')
  assert.equal(listReadArg.options[READ_SMOKE_LIST_REQUEST_MARKER], true, 'LIST route supplies the internal route-only marker')
  assert.equal(listReadArg.options.listKey, undefined)
  const listAdapterSystem = findCalls(calls, 'createAdapter').at(-1)[1]
  assert.deepEqual(listAdapterSystem.config.objects.material, {
    operations: ['upsert', 'read'],
    savePath: '/K3API/Material/Save',
    readPath: '/K3API/Material/GetList',
    readMethod: 'POST',
    readMode: 'list',
    readListBodyTemplate: { Data: { Top: 10, PageIndex: 1 } },
    readListBodyKey: 'Data',
    readListFields: ['FItemID', 'FNumber', 'FName', 'FModel', 'FUnitID'],
    readListOrderBy: 'FNumber',
    readListFilterField: 'FNumber',
    readListFilterMode: 'contains_like',
    readListFilterEscape: 'k3_freeform',
    topField: 'Top',
    pageIndexField: 'PageIndex',
    pageSizeField: 'PageSize',
    maxListLimit: 10,
  }, 'LIST applies the non-persisted Material/GetList overlay before adapter creation')
  const okListStr = JSON.stringify(okList.body.data)
  for (const leak of ['M-LIST-001', 'M-LIST-002', 'SECRET-LIST-NAME', 'k3host', 'readPath', 'materialNumber']) {
    assert.ok(!okListStr.includes(leak), `LIST read-smoke response must not leak ${leak}`)
  }

  const okListKey = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-list.v1', intent: { object: 'material', mode: 'list', key: 'M-004' } },
  })
  assertOkResponse(okListKey, 200)
  const keyedListReadArg = readArgs[readArgs.length - 1]
  assert.equal(keyedListReadArg.object, 'material')
  assert.equal(keyedListReadArg.limit, 10)
  assert.equal(keyedListReadArg.options.k3ReadMode, 'list')
  assert.equal(keyedListReadArg.options.listKey, 'M-004', 'LIST key maps only to the internal preset-owned LIST filter input')
  assert.equal(keyedListReadArg.options[READ_SMOKE_LIST_REQUEST_MARKER], true, 'keyed LIST route supplies the internal route-only marker')
  assert.ok(!JSON.stringify(okListKey.body.data).includes('M-004'), 'LIST key is not echoed in values-free evidence')

  // C4 BOM read (#1709): the route preserves values-free BOM evidence (header/line counts + Page1/Page2
  // container types) end-to-end and drops leak-bait; the parent bill key is plumbed to the adapter as
  // options.bomKey (bound value), never echoed in the evidence.
  const okBom = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, query: { workspaceId: 'workspace_1' },
    body: { presetId: 'k3wise.material-bom.v1', intent: { object: 'material-bom', mode: 'bom', key: 'BILL-001' } },
  })
  assertOkResponse(okBom, 200)
  assert.equal(okBom.body.data.ok, true)
  assert.equal(okBom.body.data.presetId, 'k3wise.material-bom.v1')
  assert.equal(okBom.body.data.object, 'material-bom')
  assert.equal(okBom.body.data.mode, 'bom')
  assert.equal(okBom.body.data.recordCount, 3)
  assert.equal(okBom.body.data.bomHeaderCount, 1)
  assert.equal(okBom.body.data.bomLineCount, 3)
  assert.deepEqual(okBom.body.data.bomShapeProbe, {
    dataPage1: true,
    dataPage2: true,
    dataLowerPage1: false,
    dataLowerPage2: false,
  })
  assert.deepEqual(okBom.body.data.bomResponseShapeProbe.fixedContainers, {
    dataPage1: { type: 'array', arrayLength: 1 },
    dataPage2: { type: 'array', arrayLength: 3 },
  }, 'route preserves the BOM Page1/Page2 container types/counts and drops arbitrary containers + leak-bait')
  const bomReadArg = readArgs[readArgs.length - 1]
  assert.equal(bomReadArg.object, 'material-bom')
  assert.equal(bomReadArg.options.k3ReadMode, 'bom')
  assert.equal(bomReadArg.options.bomKey, 'BILL-001', 'route plumbs the parent bill key to the adapter as options.bomKey')
  const okBomStr = JSON.stringify(okBom.body.data)
  for (const leak of ['M-BOM-CHILD-1', 'M-BOM-SECRET', 'M-BOM-HEADER-SECRET', 'M-BOM-LINE-SECRET', 'BILL-001', 'materialNumber', 'arbitraryContainer', 'k3host', 'readPath']) {
    assert.ok(!okBomStr.includes(leak), `BOM read-smoke response must not leak ${leak}`)
  }

  // C2/C3: unauthorized LIST/BOM/raw fields fail closed before any system load.
  const systemLoadCountBeforeInvalid = findCalls(calls, 'getExternalSystemForAdapter').length
  const intentBom = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-detail.v1', intent: { object: 'bom', mode: 'single_record_detail', key: 'M-003' } },
  })
  assert.equal(intentBom.statusCode, 400, 'intent.object=bom is fail-closed (not allowlisted)')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, systemLoadCountBeforeInvalid, 'invalid intent fails before system load')
  // C2: raw config in intent (readPath) cannot ride in
  const intentRaw = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-detail.v1', intent: { object: 'material', mode: 'single_record_detail', key: 'M-004', readPath: '/evil' } },
  })
  assert.equal(intentRaw.statusCode, 400, 'raw config in intent is fail-closed')
  const listRaw = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-list.v1', intent: { object: 'material', mode: 'list', limit: 500 } },
  })
  assert.equal(listRaw.statusCode, 400, 'LIST request-supplied pagination is fail-closed')
  const listBlankKey = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-list.v1', intent: { object: 'material', mode: 'list', key: '   ' } },
  })
  assert.equal(listBlankKey.statusCode, 400, 'blank LIST key is fail-closed')
  // C4: BOM key is REQUIRED (unlike LIST). A no-key BOM intent fails closed at the contract layer with a 400,
  // before any system load or adapter creation — values-free, no BOM call.
  const bomNoKey = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { presetId: 'k3wise.material-bom.v1', intent: { object: 'material-bom', mode: 'bom' } },
  })
  assert.equal(bomNoKey.statusCode, 400, 'BOM read without a parent bill key is fail-closed (key required)')
  assert.equal(bomNoKey.body.error.code, 'READ_SMOKE_CONTRACT_INVALID', 'no-key BOM maps to the coarse contract-invalid code')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, systemLoadCountBeforeInvalid, 'no-key BOM fails before system load')

  // write-gated: a read-only integration user cannot trigger the credentialed probe (existence-oracle risk)
  const denied = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: READ_USER, params: { id: 'sys_1' }, body: { presetId: 'k3wise.material-detail.v1', key: 'M-001' },
  })
  assert.equal(denied.statusCode, 403, 'read user cannot trigger read-smoke (requires integration write)')

  // wrong preset → 400 fail-closed
  const badPreset = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { presetId: 'evil.custom.v1', key: 'M-001' },
  })
  assert.equal(badPreset.statusCode, 400, 'unknown preset is fail-closed')

  // missing/blank key → 400 fail-closed
  const blankKey = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { presetId: 'k3wise.material-detail.v1', key: '   ' },
  })
  assert.equal(blankKey.statusCode, 400, 'blank key is fail-closed')

  // extra body keys → 400 (no custom-preset / object smuggling)
  const extra = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { presetId: 'k3wise.material-detail.v1', key: 'M-001', object: 'bom' },
  })
  assert.equal(extra.statusCode, 400, 'extra body keys are fail-closed')

  // wrong adapter kind → 409 fail-closed
  const wrong = createMockServices({
    externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'http' } } },
  })
  const { routes: wkRoutes } = mountRoutes(wrong.services)
  const wk = await invoke(wkRoutes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { presetId: 'k3wise.material-detail.v1', key: 'M-001' },
  })
  assert.equal(wk.statusCode, 409, 'wrong adapter kind is fail-closed')

  // adapter read failure → values-free error (ok:false), no write
  const failWrite = []
  const failSvc = createMockServices({
    externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'erp:k3-wise-webapi', credentials: {} } } },
    adapterRegistry: { createAdapter() { return {
      async read() {
        const e = new Error('material M-001 secret 42')
        e.name = 'K3WiseWebApiAdapterError'
        e.details = {
          code: 'K3_WISE_READ_LIST_REJECTED',
          dataDataPresent: true,
          dataRowCount: 1,
          responseShapeProbe: {
            dataObjectPresent: true,
            dataRowCountPresent: true,
            dataPageSizePresent: false,
            dataPageIndexPresent: false,
            dataDataType: 'array',
            dataDataArrayLength: 1,
            fixedContainers: {
              dataData: { type: 'array', arrayLength: 1, materialNumber: 'M-001' },
              topLevel: { type: 'object', arrayLength: null },
              arbitraryContainer: { type: 'array', arrayLength: 1 },
            },
          },
          listShapeProbe: {
            dataData: true,
            dataLowerData: false,
            dataRows: false,
            resultData: false,
            resultRows: false,
            rows: false,
            topLevelArray: false,
            materialNumber: 'M-001',
          },
        }
        throw e
      },
      async upsert(b) { failWrite.push(b); return {} },
    } } },
  })
  const { routes: fRoutes } = mountRoutes(failSvc.services)
  const fail = await invoke(fRoutes, 'POST', '/api/integration/external-systems/:id/read-smoke', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { presetId: 'k3wise.material-detail.v1', key: 'M-001' },
  })
  assertOkResponse(fail, 200)
  assert.equal(fail.body.data.ok, false)
  assert.equal(fail.body.data.errorCode, 'K3_WISE_READ_LIST_REJECTED')
  assert.equal(fail.body.data.errorType, 'K3WiseWebApiAdapterError')
  assert.equal(fail.body.data.dataDataPresent, true)
  assert.equal(fail.body.data.dataRowCount, 1)
  assert.deepEqual(fail.body.data.listShapeProbe, {
    dataData: true,
    dataLowerData: false,
    dataRows: false,
    resultData: false,
    resultRows: false,
    rows: false,
    topLevelArray: false,
  })
  assert.deepEqual(fail.body.data.responseShapeProbe, {
    dataObjectPresent: true,
    dataRowCountPresent: true,
    dataPageSizePresent: false,
    dataPageIndexPresent: false,
    dataDataType: 'array',
    dataDataArrayLength: 1,
    fixedContainers: {
      dataData: { type: 'array', arrayLength: 1 },
      topLevel: { type: 'object', arrayLength: null },
    },
  })
  const failStr = JSON.stringify(fail.body.data)
	  assert.ok(!failStr.includes('M-001') && !failStr.includes('42') && !failStr.includes('materialNumber') && !failStr.includes('arbitraryContainer'), 'read failure evidence is values-free')
  assert.equal(failWrite.length, 0, 'no write attempted on read failure')

  console.log('  testReadSmokeRoute OK')
}

// S2-b (#1709 self-service): fixed locate-container probe route. S1-validated config only; backend
// credential context; probe-time path re-guard; values-free evidence; no persistence; no write path.
async function testReadSourceProbeRoute() {
  const readArgs = []
  const writeCalls = []
  const storedK3System = {
    id: 'sys_1',
    tenantId: 'tenant_1',
    kind: 'erp:k3-wise-webapi',
    role: 'target',
    credentials: { bearerToken: 'secret-token' },
    config: {
      objects: {
        material: { operations: ['upsert'], savePath: '/K3API/Material/Save' },
      },
    },
  }
  const storedK3SystemBefore = clone(storedK3System)
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return storedK3System
      },
    },
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async read(req) {
            readArgs.push(req)
            return {
              records: [{ FName: 'SECRET-NAME', FNumber: req.filters.FNumber }],
              raw: { Data: { FName: 'SECRET-NAME', FNumber: req.filters.FNumber } },
            }
          },
          async upsert(b) { writeCalls.push(['upsert', b]); return {} },
          async save(b) { writeCalls.push(['save', b]); return {} },
          async submit(b) { writeCalls.push(['submit', b]); return {} },
          async audit(b) { writeCalls.push(['audit', b]); return {} },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)
  const probeConfig = {
    version: 1,
    systemId: 'sys_1',
    requiredKind: 'erp:k3-wise-webapi',
    object: 'material',
    mode: 'single_record',
    readPath: '/K3API/Material/GetDetail',
    readMethod: 'POST',
    operations: ['read'],
    keyField: 'FNumber',
    containerPaths: ['Data'],
  }

  // success: one read, values-free S2-a evidence, backend credential context, no write, system untouched
  const ok = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: WRITE_USER, params: { id: 'sys_1' }, query: { workspaceId: 'workspace_1' },
    body: { config: probeConfig, boundedSmoke: true, inputs: { key: 'M-001' } },
  })
  assertOkResponse(ok, 200)
  assert.equal(ok.body.data.ok, true)
  assert.equal(ok.body.data.object, 'material')
  assert.equal(ok.body.data.mode, 'single_record')
  assert.deepEqual(ok.body.data.containers, { primary: { type: 'object', arrayLength: null } })
  assert.equal(ok.body.data.containerLocated, true)
  assert.equal(ok.body.data.boundedSmokeExecuted, true)
  assert.equal(ok.body.data.recordCount, 1)
  assert.equal(readArgs.length, 1, 'adapter.read called exactly once')
  assert.deepEqual(readArgs[0], { object: 'material', filters: { FNumber: 'M-001' } })
  assert.equal(writeCalls.length, 0, 'no upsert/save/submit/audit called')
  assert.ok(findCall(calls, 'getExternalSystemForAdapter'), 'used backend getExternalSystemForAdapter')
  const adapterSystem = findCall(calls, 'createAdapter')[1]
  assert.deepEqual(adapterSystem.config.objects.material, {
    operations: ['upsert', 'read'],
    savePath: '/K3API/Material/Save',
    readPath: '/K3API/Material/GetDetail',
    readMethod: 'POST',
  }, 'probe applies a non-persisted read-only overlay before adapter creation')
  assert.deepEqual(storedK3System, storedK3SystemBefore, 'stored external system object is not mutated')
  assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'probe never persists/alters the system')
  const okStr = JSON.stringify(ok.body.data)
  for (const leak of ['M-001', 'SECRET-NAME', 'secret-token', '/K3API', 'GetDetail']) {
    assert.ok(!okStr.includes(leak), `probe response must not leak ${leak}`)
  }

  // read access is not enough: live credentialed outbound probe requires integration write
  const denied = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: READ_USER, params: { id: 'sys_1' }, body: { config: probeConfig, inputs: { key: 'M-001' } },
  })
  assert.equal(denied.statusCode, 403, 'read user cannot trigger the probe (requires integration write)')

  // contract-invalid → 400 with a coarse values-free reason (raw path/method/credential cannot ride in)
  const rawPath = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: WRITE_USER, params: { id: 'sys_1' },
    body: { config: { ...probeConfig, readPath: 'https://evil.example.com/x' }, inputs: { key: 'M-001' } },
  })
  assert.equal(rawPath.statusCode, 400, 'absolute readPath is fail-closed')
  assert.ok(!JSON.stringify(rawPath.body).includes('evil.example.com'), 'contract error is values-free')
  const missingKey = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { config: probeConfig },
  })
  assert.equal(missingKey.statusCode, 400, 'missing required key input is fail-closed')

  // URL :id must name the config's systemId → 409, and the system is never loaded
  const before = findCalls(calls, 'getExternalSystemForAdapter').length
  const mismatch = await invoke(routes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: WRITE_USER, params: { id: 'sys_other' }, body: { config: probeConfig, inputs: { key: 'M-001' } },
  })
  assert.equal(mismatch.statusCode, 409, 'systemId mismatch is fail-closed')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, before, 'mismatched probe never loads the system')

  // wrong system kind → 409 fail-closed
  const wrongKind = createMockServices({
    externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'http' } } },
  })
  const { routes: wkRoutes } = mountRoutes(wrongKind.services)
  const wk = await invoke(wkRoutes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { config: probeConfig, inputs: { key: 'M-001' } },
  })
  assert.equal(wk.statusCode, 409, 'wrong system kind is fail-closed')

  // adapter failure → 200 + coarse values-free error evidence (never the message/key/host)
  const failSvc = createMockServices({
    externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'erp:k3-wise-webapi', credentials: {} } } },
    adapterRegistry: { createAdapter() { return {
      async read() {
        const e = new Error('login to https://k3host failed for M-001')
        e.name = 'K3WiseWebApiAdapterError'
        e.details = { code: 'K3_WISE_LOGIN_FAILED' }
        throw e
      },
    } } },
  })
  const { routes: fRoutes } = mountRoutes(failSvc.services)
  const fail = await invoke(fRoutes, 'POST', '/api/integration/external-systems/:id/read-source-probe', {
    user: WRITE_USER, params: { id: 'sys_1' }, body: { config: probeConfig, inputs: { key: 'M-001' } },
  })
  assertOkResponse(fail, 200)
  assert.equal(fail.body.data.ok, false)
  assert.equal(fail.body.data.errorCode, 'READ_SOURCE_PROBE_AUTH_FAILED')
  assert.equal(fail.body.data.errorType, 'K3WiseWebApiAdapterError')
  const failStr = JSON.stringify(fail.body.data)
  for (const leak of ['M-001', 'k3host', 'login']) {
    assert.ok(!failStr.includes(leak), `probe failure evidence must not leak ${leak}`)
  }

  console.log('  testReadSourceProbeRoute OK')
}

// S2-c (#1709 self-service): consultant-tier persistence routes over the REAL store (mock db) —
// content-keyed idempotent save (201 new / 200 reused), fail-closed status lifecycle, values-free
// errors and audit, zero adapter creation.
async function testReadSourceConfigRoutes() {
  const dbTables = {
    integration_read_source_configs: [],
    integration_read_source_config_audit: [],
  }
  function matchesWhere(row, where) {
    return Object.entries(where || {}).every(([key, value]) => {
      if (value === null || value === undefined) return row[key] === null || row[key] === undefined
      return row[key] === value
    })
  }
  let idSeq = 0
  const store = createReadSourceConfigStore({
    db: {
      async selectOne(table, where) { return dbTables[table].find((row) => matchesWhere(row, where)) || null },
      // Required by the store since the external-system delete lock protocol: answers "live" for
      // any id — the existence-under-lock refusal is tested in the protocol's own suites.
      async selectOneForKeyShare(_table, where) { return { id: where.id, tenant_id: where.tenant_id } },
      // The lock protocol's isolation pin (external-system-pointer-lock.cjs pinLockProtocolIsolation →
      // SET TRANSACTION ISOLATION LEVEL READ COMMITTED, the FIRST statement of every participating
      // transaction). A no-op here — this fake has no isolation level to set; the pin's ordering and
      // its effect are the subject of external-systems-delete-bind-lock-protocol.test.cjs and the
      // real-Postgres suite.
      async setTransactionIsolationLevel() {},
      async insertOne(table, row) {
        const stored = { ...row, created_at: '2026-07-01T00:00:00.000Z', updated_at: '2026-07-01T00:00:00.000Z' }
        dbTables[table].push(stored)
        return [stored]
      },
      async updateRow(table, set, where) {
        const row = dbTables[table].find((candidate) => matchesWhere(candidate, where))
        if (!row) return []
        Object.assign(row, set)
        return [row]
      },
      async select(table, options = {}) {
        const filtered = dbTables[table].filter((row) => matchesWhere(row, options.where || {}))
        return filtered.slice(options.offset || 0, (options.offset || 0) + (options.limit || 1000))
      },
      async transaction(callback) {
        return callback(this)
      },
    },
    idGenerator: () => `rsc_${++idSeq}`,
  })
  const { calls, services } = createMockServices({ readSourceConfigStore: store })
  const { routes } = mountRoutes(services)

  const config = {
    version: 1,
    systemId: 'sys_1',
    requiredKind: 'erp:k3-wise-webapi',
    object: 'material',
    mode: 'single_record',
    readPath: '/K3API/Material/GetDetail',
    readMethod: 'POST',
    operations: ['read'],
    keyField: 'FNumber',
    containerPaths: ['Data'],
  }

  // save → 201 new draft v1
  const created = await invoke(routes, 'POST', '/api/integration/read-source-configs', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' }, body: { config },
  })
  assertOkResponse(created, 201)
  assert.equal(created.body.data.version, 1)
  assert.equal(created.body.data.status, 'draft')
  assert.equal(created.body.data.reused, false)
  assert.equal(created.body.data.systemId, 'sys_1')
  const configId = created.body.data.id

  // identical save → 200 reused, still one stored version
  const reused = await invoke(routes, 'POST', '/api/integration/read-source-configs', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' }, body: { config },
  })
  assertOkResponse(reused, 200)
  assert.equal(reused.body.data.reused, true)
  assert.equal(reused.body.data.id, configId)
  assert.equal(dbTables.integration_read_source_configs.length, 1)

  // changed save → 201 v2
  const second = await invoke(routes, 'POST', '/api/integration/read-source-configs', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' }, body: { config: { ...config, readMethod: 'GET' } },
  })
  assertOkResponse(second, 201)
  assert.equal(second.body.data.version, 2)

  // read tier cannot mint/approve/retire (write tier only, lock 10)
  for (const [method, route] of [
    ['POST', '/api/integration/read-source-configs'],
    ['POST', '/api/integration/read-source-configs/:id/approve'],
    ['POST', '/api/integration/read-source-configs/:id/retire'],
  ]) {
    const denied = await invoke(routes, method, route, {
      user: READ_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' }, body: { config },
    })
    assert.equal(denied.statusCode, 403, `${route} requires integration write`)
  }

  // invalid config → 400 values-free (S1 tuples ride through, endpoint never echoed)
  const invalid = await invoke(routes, 'POST', '/api/integration/read-source-configs', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' },
    body: { config: { ...config, readPath: 'https://evil.example.com/x' } },
  })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.body.error.code, 'READ_SOURCE_CONFIG_INVALID')
  assert.ok(Array.isArray(invalid.body.error.details.errors) && invalid.body.error.details.errors.length > 0)
  assert.ok(!JSON.stringify(invalid.body).includes('evil.example.com'), 'validation error is values-free')

  // unexpected-field key names are coarsened at the route boundary: a URL/secret-shaped KEY
  // must not ride into the 400 payload (review item 5).
  const urlKey = await invoke(routes, 'POST', '/api/integration/read-source-configs', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' },
    body: { config: { ...config, 'https://exfil.example.com/steal?token=abc': true } },
  })
  assert.equal(urlKey.statusCode, 400)
  const urlKeyStr = JSON.stringify(urlKey.body)
  for (const leak of ['exfil.example.com', 'https://', 'token=abc']) {
    assert.ok(!urlKeyStr.includes(leak), `unexpected-field 400 must not echo the raw key (${leak})`)
  }
  assert.ok(
    urlKey.body.error.details.errors.some((entry) => entry.code === 'READ_SOURCE_UNEXPECTED_FIELD' && entry.field === '(unexpected)'),
    'unexpected-field tuple is coarsened to the fixed sentinel',
  )

  // list + get (read tier)
  const listed = await invoke(routes, 'GET', '/api/integration/read-source-configs', {
    user: READ_USER, query: { workspaceId: 'workspace_1', systemId: 'sys_1' },
  })
  assertOkResponse(listed, 200)
  assert.equal(listed.body.data.length, 2)
  const fetched = await invoke(routes, 'GET', '/api/integration/read-source-configs/:id', {
    user: READ_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(fetched, 200)
  assert.equal(fetched.body.data.id, configId)
  const missing = await invoke(routes, 'GET', '/api/integration/read-source-configs/:id', {
    user: READ_USER, params: { id: 'rsc_missing' }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.body.error.code, 'READ_SOURCE_CONFIG_NOT_FOUND')

  // status lifecycle fail-closed: discard a draft → 200; approve → 200; approve again → 409
  const discarded = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/retire', {
    user: WRITE_USER, params: { id: second.body.data.id }, query: { workspaceId: 'workspace_1' }, body: { from: 'draft' },
  })
  assertOkResponse(discarded, 200)
  assert.equal(discarded.body.data.status, 'retired')
  const approved = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/approve', {
    user: WRITE_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(approved, 200)
  assert.equal(approved.body.data.status, 'approved')
  // whoever still sees the draft cannot retire what has been approved since
  const staleDiscard = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/retire', {
    user: WRITE_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' }, body: { from: 'draft' },
  })
  assert.equal(staleDiscard.statusCode, 409)
  assert.equal(staleDiscard.body.error.code, 'READ_SOURCE_CONFIG_STATUS_CONFLICT')
  const reApprove = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/approve', {
    user: WRITE_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(reApprove.statusCode, 409)
  const retired = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/retire', {
    user: WRITE_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(retired, 200)
  assert.equal(retired.body.data.status, 'retired')

  // audit (read tier): actions recorded, detail coarse-only, no config content anywhere
  const audit = await invoke(routes, 'GET', '/api/integration/read-source-configs/:id/audit', {
    user: READ_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(audit, 200)
  assert.deepEqual(
    audit.body.data.map((entry) => entry.action).sort(),
    ['reuse_version', 'save_version', 'status_change', 'status_change'],
  )
  const auditStr = JSON.stringify(audit.body.data)
  for (const leak of ['/K3API', 'GetDetail', 'FNumber', 'containerPaths', 'secret-token']) {
    assert.ok(!auditStr.includes(leak), `audit response must not leak ${leak}`)
  }

  // retired content cannot be silently revived through save → 409, and no audit row appears
  // (review item 3).
  const retiredSave = await invoke(routes, 'POST', '/api/integration/read-source-configs', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' }, body: { config },
  })
  assert.equal(retiredSave.statusCode, 409)
  assert.equal(retiredSave.body.error.code, 'READ_SOURCE_CONFIG_STATUS_CONFLICT')
  assert.equal(retiredSave.body.error.details.reason, 'content_retired')
  const auditAfter = await invoke(routes, 'GET', '/api/integration/read-source-configs/:id/audit', {
    user: READ_USER, params: { id: configId }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(auditAfter.body.data.length, audit.body.data.length, 'retired-content conflict appends no audit row')

  // persistence surface never creates adapters and never touches external-system storage
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'no adapter is created by config persistence routes')
  assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'external systems are never modified')

  console.log('  testReadSourceConfigRoutes OK')
}

// S3-2 (#1709 self-service): runtime-tier configured read route. Approved-config-only, key-only body,
// data-plane values to the caller, values-free evidence, read tier by design (S0 two-tier model).
async function testReadSourceConfiguredReadRoute() {
  const readArgs = []
  const writeCalls = []
  const approvedConfig = {
    version: 3,
    systemId: 'sys_1',
    requiredKind: 'erp:k3-wise-webapi',
    object: 'material',
    mode: 'single_record',
    readPath: '/K3API/Material/GetDetail',
    readMethod: 'POST',
    operations: ['read'],
    keyField: 'FNumber',
    containerPaths: ['Data'],
    fieldMap: [
      { source: 'FName', target: 'col_name' },
      { source: 'FModel', target: 'col_model' },
    ],
  }
  const storeCalls = []
  const systemLoads = []
  const services = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        systemLoads.push(input.id)
        return { id: input.id, kind: 'erp:k3-wise-webapi', credentials: { bearerToken: 'secret-token' }, config: { objects: {} } }
      },
    },
    readSourceConfigStore: {
      async saveVersion() { return {} },
      async list() { return [] },
      async get() { return {} },
      async approve() { return {} },
      async retire() { return {} },
      async listAudit() { return [] },
      async getForRuntime(input) {
        storeCalls.push(['getForRuntime', input])
        if (input.id === 'rsc_draft') {
          const error = new Error('read-source config version is not approved')
          error.name = 'ReadSourceConfigNotApprovedError'
          Object.setPrototypeOf(error, ReadSourceConfigNotApprovedError.prototype)
          error.details = { id: input.id, status: 'draft' }
          throw error
        }
        return { id: input.id, systemId: 'sys_1', object: 'material', mode: 'single_record', version: 3, status: 'approved', config: approvedConfig }
      },
    },
    adapterRegistry: {
      createAdapter() {
        return {
          async read(req) {
            readArgs.push(req)
            return {
              // #3889: a real adapter's RECORD plane is its normalized rows — not the same shape as the raw
              // upstream payload (here the normalizer renames FName -> col_name's source `name`).
              records: [{ name: 'SECRET-NAME', model: 'MX-9' }],
              raw: { Data: { FName: 'SECRET-NAME', FModel: 'MX-9', FNumber: req.filters.FNumber, FUnclassified: 'DROP-ME' } },
            }
          },
          async upsert(b) { writeCalls.push(['upsert', b]); return {} },
          async save(b) { writeCalls.push(['save', b]); return {} },
        }
      },
    },
  }).services
  const { routes } = mountRoutes(services)

  // success: read tier is ALLOWED (the designed runtime tier), data plane carries ONLY mapped targets,
  // evidence stays values-free.
  const ok = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_ok' }, query: { workspaceId: 'workspace_1' },
    body: { inputs: { key: 'M-001' } },
  })
  assertOkResponse(ok, 200)
  assert.equal(ok.body.data.evidence.ok, true)
  assert.deepEqual(ok.body.data.data.containers.primary.records, [{ col_name: 'SECRET-NAME', col_model: 'MX-9' }])
  assert.equal(ok.body.data.data.recordCount, 1)
  assert.equal(readArgs.length, 1, 'adapter.read called exactly once')
  assert.deepEqual(readArgs[0], { object: 'material', filters: { FNumber: 'M-001' } })
  assert.equal(writeCalls.length, 0, 'no write surface touched')
  const evidenceStr = JSON.stringify(ok.body.data.evidence)
  for (const leak of ['M-001', 'SECRET-NAME', 'MX-9', 'col_name', 'FName', 'DROP-ME', 'secret-token', '/K3API']) {
    assert.ok(!evidenceStr.includes(leak), `evidence must not leak ${leak}`)
  }
  const dataStr = JSON.stringify(ok.body.data.data)
  assert.ok(!dataStr.includes('DROP-ME') && !dataStr.includes('FUnclassified'), 'unmapped raw fields never reach the data plane')

  // #3889: this route is the only surface that returns MAPPED VALUES for an approved config, so it is the
  // only way to see what a config actually produces. The stock-preparation feeder maps the adapter's RECORD
  // plane, so this route must be able to run that same plane — otherwise the config an operator verifies
  // here and the config the feeder executes are two different things, and a fieldMap that resolves
  // perfectly here can resolve NOWHERE there and be written as null on every ingested row.
  const recordPlane = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_ok' }, query: { workspaceId: 'workspace_1' },
    body: { inputs: { key: 'M-001' }, rowSource: 'adapter_records' },
  })
  assertOkResponse(recordPlane, 200)
  assert.equal(recordPlane.body.data.evidence.ok, true)
  // The SAME config over the adapter's record plane: `FName`/`FModel` do not exist there, so the operator
  // SEES the nulls instead of discovering them in an ingested snapshot.
  assert.deepEqual(
    recordPlane.body.data.data.containers.primary.records,
    [{ col_name: null, col_model: null }],
    'the record plane is shown exactly as the feeder would map it',
  )
  const recordEvidenceStr = JSON.stringify(recordPlane.body.data.evidence)
  for (const leak of ['M-001', 'SECRET-NAME', 'MX-9', 'col_name', 'FName', 'secret-token']) {
    assert.ok(!recordEvidenceStr.includes(leak), `record-plane evidence must not leak ${leak}`)
  }
  // Closed enum, same as the runtime's — and rejected BEFORE the system (and therefore its credentials) is
  // resolved: a request we already know is invalid must not cause a credential lookup.
  const loadsBeforeBadPlane = systemLoads.length
  const badPlane = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_ok' }, body: { inputs: { key: 'M-001' }, rowSource: 'raw' },
  })
  assert.equal(badPlane.statusCode, 400)
  assert.equal(badPlane.body.error.details.reason, 'execution_row_source_invalid')
  assert.equal(systemLoads.length, loadsBeforeBadPlane, 'an invalid row source never resolves a system credential')
  const unexpectedField = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_ok' }, body: { inputs: { key: 'M-001' }, rowCap: 5000 },
  })
  assert.equal(unexpectedField.statusCode, 400)
  assert.equal(unexpectedField.body.error.details.reason, 'unexpected_field')

  // approved-only: draft/retired → 409 coarse
  const draft = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_draft' }, body: { inputs: { key: 'M-001' } },
  })
  assert.equal(draft.statusCode, 409, 'non-approved config is fail-closed')
  assert.equal(draft.body.error.code, 'READ_SOURCE_CONFIG_NOT_APPROVED')

  // strict body allowlist: a config (or any extra key) can never ride in from the runtime request
  const smuggle = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_ok' }, body: { inputs: { key: 'M-001' }, config: { readPath: 'https://evil.example.com' } },
  })
  assert.equal(smuggle.statusCode, 400, 'extra body keys are fail-closed')
  assert.ok(!JSON.stringify(smuggle.body).includes('evil.example.com'), 'error is values-free')

  // unauthenticated rejected
  const anon = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    params: { id: 'rsc_ok' }, body: { inputs: { key: 'M-001' } },
  })
  assert.equal(anon.statusCode, 401, 'unauthenticated caller rejected')

  // approved config whose registered system kind has drifted → 409 fail-closed, no adapter read
  const readsBefore = readArgs.length
  const wrongKind = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'http' } },
    },
    readSourceConfigStore: {
      async saveVersion() { return {} },
      async list() { return [] },
      async get() { return {} },
      async approve() { return {} },
      async retire() { return {} },
      async listAudit() { return [] },
      async getForRuntime(input) {
        return { id: input.id, systemId: 'sys_1', object: 'material', mode: 'single_record', version: 3, status: 'approved', config: approvedConfig }
      },
    },
  }).services
  const { routes: wkRoutes } = mountRoutes(wrongKind)
  const wk = await invoke(wkRoutes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_ok' }, body: { inputs: { key: 'M-001' } },
  })
  assert.equal(wk.statusCode, 409, 'kind drift is fail-closed')
  assert.equal(wk.body.error.code, 'READ_SOURCE_READ_KIND_MISMATCH')
  assert.equal(readArgs.length, readsBefore, 'no outbound read on kind mismatch')

  console.log('  testReadSourceConfiguredReadRoute OK')
}

// R2 (#1709): resolver_lookup end-to-end through the S3-2 route — approved-only, key-only, read-tier,
// standalone (data carries ONLY the resolver target+value), no write, values-free.
async function testReadSourceResolverReadRoute() {
  const readArgs = []
  const writeCalls = []
  const resolverConfig = {
    version: 1,
    systemId: 'sys_1',
    requiredKind: 'erp:k3-wise-webapi',
    object: 'material',
    mode: 'resolver_lookup',
    readPath: '/K3API/Material/GetList',
    readMethod: 'POST',
    operations: ['read'],
    keyField: 'FNumber',
    containerPaths: ['Data.Rows'],
    resolverRule: 'exactly_one',
    fieldMap: [{ source: 'FItemID', target: 'item_id' }],
  }
  const services = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        return { id: input.id, kind: 'erp:k3-wise-webapi', credentials: { bearerToken: 'secret-token' }, config: { objects: {} } }
      },
    },
    readSourceConfigStore: {
      async saveVersion() { return {} },
      async list() { return [] },
      async get() { return {} },
      async approve() { return {} },
      async retire() { return {} },
      async listAudit() { return [] },
      async getForRuntime(input) {
        if (input.id === 'rsc_draft') {
          const error = new Error('not approved')
          error.name = 'ReadSourceConfigNotApprovedError'
          Object.setPrototypeOf(error, ReadSourceConfigNotApprovedError.prototype)
          error.details = { id: input.id, status: 'draft' }
          throw error
        }
        return { id: input.id, systemId: 'sys_1', object: 'material', mode: 'resolver_lookup', version: 1, status: 'approved', config: resolverConfig }
      },
    },
    adapterRegistry: {
      createAdapter() {
        return {
          async read(req) {
            readArgs.push(req)
            return { records: [], raw: { Data: { Rows: [{ FItemID: 4242, FName: 'SECRET-NAME', FNumber: req.filters.FNumber }] } } }
          },
          async upsert(b) { writeCalls.push(['upsert', b]); return {} },
          async save(b) { writeCalls.push(['save', b]); return {} },
        }
      },
    },
  }).services
  const { routes } = mountRoutes(services)

  // exactly_one resolves; read-tier; keyed outbound read once; standalone data; no write; values-free.
  const ok = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_resolver' }, body: { inputs: { key: 'M-001' } },
  })
  assertOkResponse(ok, 200)
  assert.equal(ok.body.data.evidence.ok, true)
  assert.equal(ok.body.data.evidence.rule, 'exactly_one')
  assert.equal(ok.body.data.evidence.resolved, true)
  assert.deepEqual(ok.body.data.data, { resolver: { target: 'item_id', value: 4242 } })
  assert.equal(readArgs.length, 1, 'exactly one outbound keyed read — no composition/chaining')
  assert.deepEqual(readArgs[0], { object: 'material', filters: { FNumber: 'M-001' } })
  assert.equal(writeCalls.length, 0, 'resolver is read-only — no write surface touched')
  const evStr = JSON.stringify(ok.body.data.evidence)
  for (const leak of ['4242', 'FItemID', 'item_id', 'FNumber', 'SECRET-NAME', 'M-001', 'secret-token', '/K3API']) {
    assert.ok(!evStr.includes(leak), `resolver evidence must not leak ${leak}`)
  }

  // >1 candidate → AMBIGUOUS coarse code, data null (still 200 — a resolved outcome, not a route error).
  const many = createMockServices({
    externalSystemRegistry: { async getExternalSystemForAdapter(input) { return { id: input.id, kind: 'erp:k3-wise-webapi', credentials: {}, config: { objects: {} } } } },
    readSourceConfigStore: {
      async saveVersion() { return {} }, async list() { return [] }, async get() { return {} },
      async approve() { return {} }, async retire() { return {} }, async listAudit() { return [] },
      async getForRuntime(input) { return { id: input.id, systemId: 'sys_1', object: 'material', mode: 'resolver_lookup', version: 1, status: 'approved', config: resolverConfig } },
    },
    adapterRegistry: { createAdapter() { return { async read() { return { records: [], raw: { Data: { Rows: [{ FItemID: 1 }, { FItemID: 2 }] } } } }, async upsert() { return {} }, async save() { return {} } } } },
  }).services
  const ambRes = await invoke(mountRoutes(many).routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_resolver' }, body: { inputs: { key: 'M-001' } },
  })
  assertOkResponse(ambRes, 200)
  assert.equal(ambRes.body.data.evidence.ok, false)
  assert.equal(ambRes.body.data.evidence.errorCode, 'READ_SOURCE_RESOLVER_AMBIGUOUS')
  assert.equal(ambRes.body.data.data, null)

  // approved-only still holds for resolver configs.
  const draft = await invoke(routes, 'POST', '/api/integration/read-source-configs/:id/read', {
    user: READ_USER, params: { id: 'rsc_draft' }, body: { inputs: { key: 'M-001' } },
  })
  assert.equal(draft.statusCode, 409)
  assert.equal(draft.body.error.code, 'READ_SOURCE_CONFIG_NOT_APPROVED')

  console.log('  testReadSourceResolverReadRoute OK')
}

// C-R4-1 (#1709 composition): the composition HTTP surface — authoring routes + the approved-only,
// key-only, values-free, read-only RUN route wiring executeReadSourceComposition.
async function testReadSourceCompositionRoutes() {
  const ITEM_CONFIG = {
    version: 1, systemId: 'sys_1', requiredKind: 'erp:k3-wise-webapi', object: 'material',
    mode: 'resolver_lookup', readPath: '/K3API/Material/GetList', readMethod: 'POST', operations: ['read'],
    keyField: 'FNumber', containerPaths: ['Data.Rows'], resolverRule: 'exactly_one',
    fieldMap: [{ source: 'FItemID', target: 'internal_id' }],
  }
  const BOM_CONFIG = {
    version: 1, systemId: 'sys_1', requiredKind: 'erp:k3-wise-webapi', object: 'bom',
    mode: 'resolver_lookup', readPath: '/K3API/BOM/GetList', readMethod: 'POST', operations: ['read'],
    keyField: 'FItemId', containerPaths: ['Data.Rows'], resolverRule: 'exactly_one',
    fieldMap: [{ source: 'FBOMNumber', target: 'bom_number' }],
  }
  const COMPOSITION_CONFIG = {
    version: 1, name: 'material-to-bom', operations: ['read'],
    steps: [
      { id: 'a', readSourceConfigId: 'cfg-item' },
      { id: 'b', readSourceConfigId: 'cfg-bom', input: { fromStep: 'a', sourceTarget: 'internal_id', toInput: 'key' } },
    ],
  }

  function compositionServices({ itemRows, bomRows, compositionStatus = 'approved', bomConfigStatus = 'approved', bomConfigMode = 'resolver_lookup', systemStatus = 'active' } = {}) {
    const reads = []
    const writes = []
    const services = createMockServices({
      externalSystemRegistry: {
        async getExternalSystemForAdapter(input) {
          return { id: input.id, kind: 'erp:k3-wise-webapi', status: systemStatus, credentials: { bearerToken: 'secret-token' }, config: { objects: {} } }
        },
      },
      readSourceCompositionConfigStore: {
        async saveVersion() { return {} }, async list() { return [] }, async get() { return {} },
        async approve() { return {} }, async retire() { return {} }, async listAudit() { return [] },
        async getForRuntime(input) {
          if (compositionStatus !== 'approved') {
            const error = new Error('composition not approved')
            Object.setPrototypeOf(error, ReadSourceCompositionConfigNotApprovedError.prototype)
            error.details = { status: compositionStatus }
            throw error
          }
          return { id: input.id, status: 'approved', name: 'material-to-bom', config: COMPOSITION_CONFIG }
        },
      },
      readSourceConfigStore: {
        async saveVersion() { return {} }, async list() { return [] }, async get() { return {} },
        async approve() { return {} }, async retire() { return {} }, async listAudit() { return [] },
        async getForRuntime(input) {
          if (input.id === 'cfg-bom' && bomConfigStatus !== 'approved') {
            const error = new Error('read config not approved')
            Object.setPrototypeOf(error, ReadSourceConfigNotApprovedError.prototype)
            error.details = { id: input.id, status: bomConfigStatus }
            throw error
          }
          // bomConfigMode lets a test return an APPROVED (getForRuntime passes) but WRONG-SHAPE step
          // config, so the C-R2 planner's defense-in-depth re-validation is exercised at the route level.
          const config = input.id === 'cfg-bom' ? { ...BOM_CONFIG, mode: bomConfigMode } : ITEM_CONFIG
          return { id: input.id, systemId: 'sys_1', status: 'approved', config }
        },
      },
      adapterRegistry: {
        createAdapter() {
          return {
            async read(req) {
              reads.push({ object: req.object, filters: req.filters })
              if (req.object === 'material') return { raw: { Data: { Rows: itemRows } } }
              if (req.object === 'bom') return { raw: { Data: { Rows: bomRows } } }
              throw new Error(`unexpected object ${req.object}`)
            },
            async upsert(b) { writes.push(['upsert', b]); return {} },
            async save(b) { writes.push(['save', b]); return {} },
          }
        },
      },
    }).services
    return { services, reads, writes }
  }

  // ── happy path: approved two-hop chain, read-tier, derived intermediate key, last-hop-only data ──
  {
    const { services, reads, writes } = compositionServices({
      itemRows: [{ FItemID: 'ITEM-777' }], bomRows: [{ FBOMNumber: 'BOM-2026-X' }],
    })
    const { routes } = mountRoutes(services)
    const ok = await invoke(routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: READ_USER, params: { id: 'rscc_1' }, body: { inputs: { key: 'M-001' } },
    })
    assertOkResponse(ok, 200)
    assert.equal(ok.body.data.evidence.ok, true)
    assert.deepEqual(ok.body.data.data, { resolver: { target: 'bom_number', value: 'BOM-2026-X' } })
    // Hop 0 filters on the business key; hop 1 filters on the DERIVED intermediate key.
    assert.equal(reads.length, 2)
    assert.deepEqual(reads[0], { object: 'material', filters: { FNumber: 'M-001' } })
    assert.deepEqual(reads[1], { object: 'bom', filters: { FItemId: 'ITEM-777' } })
    assert.equal(writes.length, 0, 'composition run is read-only')
    // Evidence is values-free; the intermediate ITEM-777 appears nowhere in evidence.
    const evStr = JSON.stringify(ok.body.data.evidence)
    for (const leak of ['ITEM-777', 'internal_id', 'FItemID', 'FBOMNumber', 'M-001', 'secret-token', '/K3API', 'bom_number']) {
      assert.ok(!evStr.includes(leak), `composition evidence must not leak ${leak}`)
    }
  }

  // ── a disabled system is not read, by a chain or by a single approved config; `error` (a failed
  //    connection test) is still read ──
  for (const [route, id] of [
    ['/api/integration/read-source-compositions/:id/run', 'rscc_1'],
    ['/api/integration/read-source-configs/:id/read', 'cfg-item'],
  ]) {
    for (const systemStatus of ['inactive', 'error']) {
      const { services, reads } = compositionServices({
        itemRows: [{ FItemID: 'I' }], bomRows: [{ FBOMNumber: 'B' }], systemStatus,
      })
      const res = await invoke(mountRoutes(services).routes, 'POST', route, {
        user: READ_USER, params: { id }, body: { inputs: { key: 'M-001' } },
      })
      if (systemStatus === 'error') {
        assertOkResponse(res, 200)
        continue
      }
      assert.equal(res.statusCode, 409)
      assert.equal(res.body.error.code, 'READ_SOURCE_SYSTEM_INACTIVE')
      assert.equal(reads.length, 0, 'the disabled system is never contacted')
    }
  }

  // ── approved-only gate #1: composition not approved → 409 ──
  {
    const { services, reads } = compositionServices({ itemRows: [{ FItemID: 'I' }], bomRows: [{ FBOMNumber: 'B' }], compositionStatus: 'draft' })
    const res = await invoke(mountRoutes(services).routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: READ_USER, params: { id: 'rscc_draft' }, body: { inputs: { key: 'M-001' } },
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'READ_SOURCE_COMPOSITION_CONFIG_NOT_APPROVED')
    assert.equal(reads.length, 0, 'no hop runs when the composition is not approved')
  }

  // ── approved-only gate #2: a step read config not approved → 409, no chain execution ──
  {
    const { services, reads } = compositionServices({ itemRows: [{ FItemID: 'I' }], bomRows: [{ FBOMNumber: 'B' }], bomConfigStatus: 'draft' })
    const res = await invoke(mountRoutes(services).routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: READ_USER, params: { id: 'rscc_1' }, body: { inputs: { key: 'M-001' } },
    })
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'READ_SOURCE_CONFIG_NOT_APPROVED')
    assert.equal(reads.length, 0, 'no hop runs when a step config is not approved')
  }

  // ── approved-only gate #2b (planner defense-in-depth): a step config that is APPROVED (getForRuntime
  //    passes) but WRONG-SHAPE (not resolver_lookup) is rejected by the C-R2 planner inside the executor —
  //    values-free PLAN_INVALID, no hop runs. This is the "planner re-validates the bundle" layer the
  //    design-lock requires; without it, gate #2 (approval) alone would let a wrong-mode config through. ──
  {
    const { services, reads } = compositionServices({ itemRows: [{ FItemID: 'I' }], bomRows: [{ FBOMNumber: 'B' }], bomConfigMode: 'single_record' })
    const res = await invoke(mountRoutes(services).routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: READ_USER, params: { id: 'rscc_1' }, body: { inputs: { key: 'M-001' } },
    })
    assertOkResponse(res, 200)
    assert.equal(res.body.data.evidence.ok, false)
    assert.equal(res.body.data.evidence.errorCode, 'READ_SOURCE_COMPOSITION_PLAN_INVALID')
    assert.ok(Array.isArray(res.body.data.evidence.planErrors) && res.body.data.evidence.planErrors.length > 0)
    assert.equal(res.body.data.data, null)
    assert.equal(reads.length, 0, 'an approved-but-wrong-shape step config must be rejected by the planner before any hop runs')
    const evStr = JSON.stringify(res.body.data.evidence)
    for (const leak of ['secret-token', '/K3API', 'FBOMNumber', 'FItemId']) {
      assert.ok(!evStr.includes(leak), `planner-rejection evidence must not leak ${leak}`)
    }
  }

  // ── key-only allowlist: a config override / extra body field → 400, before any store access ──
  {
    const { services, reads } = compositionServices({ itemRows: [{ FItemID: 'I' }], bomRows: [{ FBOMNumber: 'B' }] })
    const { routes } = mountRoutes(services)
    for (const badBody of [{ inputs: { key: 'M-001' }, config: { steps: [] } }, { inputs: { key: 'M-001' }, sheetId: 'x' }]) {
      const res = await invoke(routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
        user: READ_USER, params: { id: 'rscc_1' }, body: badBody,
      })
      assert.equal(res.statusCode, 400)
      assert.equal(res.body.error.code, 'READ_SOURCE_COMPOSITION_RUN_CONTRACT_INVALID')
    }
    assert.equal(reads.length, 0, 'a config-override request must be rejected before any store/adapter access')
    // A per-hop key inside inputs (only { key } allowed) → contract invalid from the executor's normalizer.
    const perHopKey = await invoke(routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: READ_USER, params: { id: 'rscc_1' }, body: { inputs: { key: 'M-001', key1: 'ITEM-777' } },
    })
    assert.equal(perHopKey.statusCode, 400)
    assert.equal(perHopKey.body.error.code, 'READ_SOURCE_COMPOSITION_RUN_CONTRACT_INVALID')
  }

  // ── hop-0 abort: ambiguous → chain aborts, hop 1 never reads, 200 values-free ──
  {
    const { services, reads } = compositionServices({ itemRows: [{ FItemID: 'I1' }, { FItemID: 'I2' }], bomRows: [{ FBOMNumber: 'B' }] })
    const res = await invoke(mountRoutes(services).routes, 'POST', '/api/integration/read-source-compositions/:id/run', {
      user: READ_USER, params: { id: 'rscc_1' }, body: { inputs: { key: 'M-001' } },
    })
    assertOkResponse(res, 200)
    assert.equal(res.body.data.evidence.ok, false)
    assert.equal(res.body.data.evidence.failedStep, 0)
    assert.equal(res.body.data.evidence.steps[0].errorCode, 'READ_SOURCE_RESOLVER_AMBIGUOUS')
    assert.deepEqual(res.body.data.evidence.steps[1], { step: 1, ok: false, errorCode: 'READ_SOURCE_COMPOSITION_STEP_NOT_RUN' })
    assert.equal(res.body.data.data, null)
    assert.equal(reads.length, 1, 'hop 1 must not read after hop 0 aborts')
  }

  // ── authoring tier: run is read-tier; save/approve/retire are write-tier ──
  {
    const { services } = compositionServices({ itemRows: [{ FItemID: 'I' }], bomRows: [{ FBOMNumber: 'B' }] })
    const { routes } = mountRoutes(services)
    // Save requires write; a read-only principal is rejected.
    const denied = await invoke(routes, 'POST', '/api/integration/read-source-compositions', {
      user: READ_USER, body: { config: COMPOSITION_CONFIG },
    })
    assert.equal(denied.statusCode, 403, 'authoring a composition is write-tier')
  }

  // ── authoring lifecycle against the default mock store: methods called, tiers enforced ──
  {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const saved = await invoke(routes, 'POST', '/api/integration/read-source-compositions', {
      user: WRITE_USER, body: { config: COMPOSITION_CONFIG },
    })
    assert.equal(saved.statusCode, 201)
    findCall(calls, 'readSourceCompositionSaveVersion')
    const listed = await invoke(routes, 'GET', '/api/integration/read-source-compositions', { user: READ_USER, query: {} })
    assertOkResponse(listed, 200)
    findCall(calls, 'readSourceCompositionList')
    const approved = await invoke(routes, 'POST', '/api/integration/read-source-compositions/:id/approve', {
      user: WRITE_USER, params: { id: 'rscc_1' },
    })
    assertOkResponse(approved, 200)
    findCall(calls, 'readSourceCompositionApprove')
    const audited = await invoke(routes, 'GET', '/api/integration/read-source-compositions/:id/audit', {
      user: READ_USER, params: { id: 'rscc_1' }, query: {},
    })
    assertOkResponse(audited, 200)
    findCall(calls, 'readSourceCompositionListAudit')
  }

  console.log('  testReadSourceCompositionRoutes OK')
}

// BA-APPLY-2a: the bridge-agent change-checklist routes, driven end-to-end through the REAL store
// against a mock db. Proves: permission gate (write-tier for save/approve/retire), approval gate
// (GET returns approved-only, fail-closed on draft/retired), values-free responses/errors, and — the
// core hard lock — that NO route contacts the Bridge Agent (no adapter created, no external system
// touched).
async function testBridgeAgentChecklistRoutes() {
  const dbTables = {
    integration_bridge_agent_checklists: [],
    integration_bridge_agent_checklist_audit: [],
  }
  function matchesWhere(row, where) {
    return Object.entries(where || {}).every(([key, value]) => {
      if (value === null || value === undefined) return row[key] === null || row[key] === undefined
      return row[key] === value
    })
  }
  let idSeq = 0
  const store = createBridgeAgentChecklistStore({
    db: {
      async selectOne(table, where) { return dbTables[table].find((row) => matchesWhere(row, where)) || null },
      async insertOne(table, row) {
        const stored = { ...row, created_at: '2026-07-08T00:00:00.000Z', updated_at: '2026-07-08T00:00:00.000Z' }
        dbTables[table].push(stored)
        return [stored]
      },
      async updateRow(table, set, where) {
        const row = dbTables[table].find((candidate) => matchesWhere(candidate, where))
        if (!row) return []
        Object.assign(row, set)
        return [row]
      },
      async select(table, options = {}) {
        const filtered = dbTables[table].filter((row) => matchesWhere(row, options.where || {}))
        return filtered.slice(options.offset || 0, (options.offset || 0) + (options.limit || 1000))
      },
      async transaction(callback) { return callback(this) },
    },
    idGenerator: () => `bac_${++idSeq}`,
  })
  const { calls, services } = createMockServices({ bridgeAgentChecklistStore: store })
  const { routes } = mountRoutes(services)

  const checklist = {
    schemaVersion: 1,
    operations: [
      { op: 'add_readonly_object', objectName: 'material', fieldKeys: [] },
      { op: 'add_readonly_field', objectName: 'bom_child', fieldKeys: ['FQty'] },
    ],
  }

  // save → 201 new draft v1 (write tier)
  const created = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' }, body: { checklist },
  })
  assertOkResponse(created, 201)
  assert.equal(created.body.data.version, 1)
  assert.equal(created.body.data.status, 'draft')
  assert.equal(created.body.data.reused, false)
  const checklistId = created.body.data.id

  // identical save → 200 reused
  const reused = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' }, body: { checklist },
  })
  assertOkResponse(reused, 200)
  assert.equal(reused.body.data.reused, true)
  assert.equal(dbTables.integration_bridge_agent_checklists.length, 1)

  // PERMISSION GATE: read tier cannot save/approve/retire (write tier only)
  for (const [method, route] of [
    ['POST', '/api/integration/bridge-agent-checklists'],
    ['POST', '/api/integration/bridge-agent-checklists/:id/approve'],
    ['POST', '/api/integration/bridge-agent-checklists/:id/retire'],
  ]) {
    const denied = await invoke(routes, method, route, {
      user: READ_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' }, body: { checklist },
    })
    assert.equal(denied.statusCode, 403, `${route} requires integration write`)
  }

  // OP-WHITELIST HARD LOCK: a delete/make-writable op is rejected 400, values-free
  const badOp = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' },
    body: { checklist: { schemaVersion: 1, operations: [{ op: 'delete_object', objectName: 'material', fieldKeys: [] }] } },
  })
  assert.equal(badOp.statusCode, 400)
  assert.equal(badOp.body.error.code, 'BRIDGE_AGENT_CHECKLIST_INVALID')
  assert.ok(badOp.body.error.details.errors.some((e) => e.code === 'BRIDGE_AGENT_CHECKLIST_OP_NOT_ALLOWED'))

  // VALUES-FREE / SENTINEL: a host/secret pasted into an object name is rejected and never echoed
  const sentinel = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists', {
    user: WRITE_USER, query: { workspaceId: 'workspace_1' },
    body: { checklist: { schemaVersion: 1, operations: [{ op: 'add_readonly_object', objectName: 'server=10.0.0.9;pwd=SENTINEL_S3cr3t', fieldKeys: [] }] } },
  })
  assert.equal(sentinel.statusCode, 400)
  const sentinelStr = JSON.stringify(sentinel.body)
  for (const leak of ['SENTINEL_S3cr3t', '10.0.0.9', 'server=']) {
    assert.ok(!sentinelStr.includes(leak), `checklist 400 must not echo the submitted value (${leak})`)
  }

  // APPROVAL GATE: GET a draft → fail-closed 409 NOT_APPROVED (status-only, no content)
  const draftGet = await invoke(routes, 'GET', '/api/integration/bridge-agent-checklists/:id', {
    user: READ_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(draftGet.statusCode, 409)
  assert.equal(draftGet.body.error.code, 'BRIDGE_AGENT_CHECKLIST_NOT_APPROVED')
  assert.equal(draftGet.body.error.details.status, 'draft')
  assert.ok(!JSON.stringify(draftGet.body).includes('material'), 'draft-gate 409 must not leak checklist content')

  // NOT_FOUND on unknown id
  const missing = await invoke(routes, 'GET', '/api/integration/bridge-agent-checklists/:id', {
    user: READ_USER, params: { id: 'bac_missing' }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.body.error.code, 'BRIDGE_AGENT_CHECKLIST_NOT_FOUND')

  // lifecycle: retire a draft → 409; approve → 200; GET now returns the approved checklist content
  const earlyRetire = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists/:id/retire', {
    user: WRITE_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(earlyRetire.statusCode, 409)
  assert.equal(earlyRetire.body.error.code, 'BRIDGE_AGENT_CHECKLIST_STATUS_CONFLICT')

  const approved = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists/:id/approve', {
    user: WRITE_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(approved, 200)
  assert.equal(approved.body.data.status, 'approved')

  // APPROVAL GATE: GET an approved checklist → the apply consumer receives the values-free checklist
  const approvedGet = await invoke(routes, 'GET', '/api/integration/bridge-agent-checklists/:id', {
    user: READ_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(approvedGet, 200)
  assert.equal(approvedGet.body.data.status, 'approved')
  assert.deepEqual(approvedGet.body.data.checklist.operations.map((o) => o.op), ['add_readonly_object', 'add_readonly_field'])

  // retire → 200; GET now fail-closed again (retired terminal)
  const retired = await invoke(routes, 'POST', '/api/integration/bridge-agent-checklists/:id/retire', {
    user: WRITE_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(retired, 200)
  assert.equal(retired.body.data.status, 'retired')
  const retiredGet = await invoke(routes, 'GET', '/api/integration/bridge-agent-checklists/:id', {
    user: READ_USER, params: { id: checklistId }, query: { workspaceId: 'workspace_1' },
  })
  assert.equal(retiredGet.statusCode, 409)
  assert.equal(retiredGet.body.error.details.status, 'retired')

  // ZERO-AGENT-WRITE: the whole checklist surface never creates an adapter and never touches
  // external-system storage — nothing here can contact / write the Bridge Agent.
  assert.equal(findCalls(calls, 'createAdapter').length, 0, 'no adapter is created by checklist routes')
  assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'external systems are never modified')
  assert.equal(findCalls(calls, 'getExternalSystemForAdapter').length, 0, 'no external system is loaded for a checklist route')

  console.log('  testBridgeAgentChecklistRoutes OK')
}

function normalizedSourceConfig(systemId, requiredKind, fieldMap) {
  const validation = validateReadSourceConfig({
    version: 1,
    systemId,
    requiredKind,
    object: 'stock-preparation-source',
    mode: 'list_page',
    readPath: '/readonly/stock-preparation',
    readMethod: 'POST',
    operations: ['read'],
    containerPaths: ['Rows'],
    fieldMap,
  })
  assert.equal(validation.valid, true, JSON.stringify(validation.errors))
  return validation.normalized
}

// #3889: route-level proof that only an approved config reference reaches the feeder, the response
// stays values-free, no internal/external write surface runs, and raw payload controls are rejected.
async function testStockPreparationReadonlySourceRunRoutes() {
  const PLM_CONFIG_ID = 'private_plm_config_3889'
  const ERP_CONFIG_ID = 'private_erp_config_3889'
  const PLM_SYSTEM_ID = 'private_plm_system_3889'
  const ERP_SYSTEM_ID = 'private_erp_system_3889'
  const RAW_PLM_VALUE = 'RAW-PLM-VALUE-3889'
  const RAW_ERP_VALUE = 'RAW-ERP-VALUE-3889'
  const plmConfig = normalizedSourceConfig(PLM_SYSTEM_ID, 'plm:yuantus-wrapper', [
    { source: 'path', target: 'pathKey' },
    { source: 'childCode', target: 'childDrawingNo' },
    { source: 'quantity', target: 'designQty' },
  ])
  const erpConfig = normalizedSourceConfig(ERP_SYSTEM_ID, 'erp:k3-wise-webapi', [
    { source: 'FItemID', target: 'erpMaterialInternalId' },
    { source: 'FNumber', target: 'erpMaterialCode' },
    { source: 'FName', target: 'erpMaterialName' },
  ])
  const sourceReadCalls = []
  const externalWriteCalls = []
  let internalRecordCalls = 0
  let provisioningCalls = 0
  const { services } = createMockServices({
    readSourceConfigStore: {
      async getForRuntime(input) {
        if (input.id === PLM_CONFIG_ID) {
          return { id: PLM_CONFIG_ID, status: 'approved', systemId: PLM_SYSTEM_ID, config: plmConfig }
        }
        if (input.id === ERP_CONFIG_ID) {
          return { id: ERP_CONFIG_ID, status: 'approved', systemId: ERP_SYSTEM_ID, config: erpConfig }
        }
        throw new Error('unexpected config reference')
      },
    },
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        const kind = input.id === PLM_SYSTEM_ID ? 'plm:yuantus-wrapper' : 'erp:k3-wise-webapi'
        return {
          id: input.id,
          tenantId: input.tenantId,
          kind,
          credentials: { password: 'PRIVATE-CREDENTIAL-3889' },
          config: {},
        }
      },
    },
    adapterRegistry: {
      createAdapter(system) {
        return {
          // Shaped like a REAL adapter read result: `records` IS the row plane (that is where every
          // shipped adapter puts its normalized, paged rows) and `raw` echoes the upstream payload.
          async read(request) {
            sourceReadCalls.push({ kind: system.kind, request })
            if (system.kind === 'plm:yuantus-wrapper') {
              const rows = [{ path: '/root/part-1', childCode: RAW_PLM_VALUE, quantity: 2 }]
              return {
                records: rows,
                raw: { Rows: rows },
                metadata: { totalCount: 1, returnedRecordCount: rows.length },
              }
            }
            const rows = [{ FItemID: 'erp_internal_1', FNumber: RAW_ERP_VALUE, FName: 'Material Secret' }]
            return {
              records: rows,
              raw: { Rows: rows },
              metadata: { dataRowCount: 1, dataPageIndex: 1, returnedRecordCount: rows.length },
            }
          },
          async upsert(input) { externalWriteCalls.push(['upsert', input]) },
          async save(input) { externalWriteCalls.push(['save', input]) },
          async submit(input) { externalWriteCalls.push(['submit', input]) },
          async audit(input) { externalWriteCalls.push(['audit', input]) },
        }
      },
    },
  })
  // No stockPreparationAuditStore is mounted. The source-run routes are read/dry-run surfaces and
  // must not consult multitable provisioning or records APIs either.
  const recordsApi = {
    async queryRecords() { internalRecordCalls += 1; throw new Error('records API must not run') },
    async createRecord() { internalRecordCalls += 1; throw new Error('records API must not run') },
    async patchRecord() { internalRecordCalls += 1; throw new Error('records API must not run') },
  }
  const provisioningApi = {
    async findObjectSheet() { provisioningCalls += 1; throw new Error('provisioning API must not run') },
  }
  const { routes } = mountRoutes(services, { recordsApi, provisioningApi })

  const plm = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/plm-bom', {
    user: ADMIN_USER,
    body: {
      workspaceId: 'workspace_1',
      projectId: 'business_project_1',
      sourceProjectNo: 'SOURCE-PROJECT-SECRET',
      projectName: 'Secret project name',
      readSourceConfigId: PLM_CONFIG_ID,
      syncRunId: 'plm_source_run_1',
      snapshotBatchId: 'plm_snapshot_1',
      snapshotVersion: 1,
    },
  })
  assertOkResponse(plm, 200)
  assert.equal(plm.body.data.mode, 'dry_run')
  assert.equal(plm.body.data.evidence.intake.result.projectRows, 1)
  assert.equal(plm.body.data.evidence.intake.result.bomSnapshotLines, 1)
  assert.equal(plm.body.data.evidence.internalWriteExecuted, false)

  const erp = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
    user: ADMIN_USER,
    body: {
      workspaceId: 'workspace_1',
      readSourceConfigId: ERP_CONFIG_ID,
      syncRunId: 'erp_source_run_1',
    },
  })
  assertOkResponse(erp, 200)
  assert.equal(erp.body.data.mode, 'dry_run')
  assert.equal(erp.body.data.evidence.intake.result.erpMaterialRows, 1)
  assert.equal(erp.body.data.evidence.internalWriteExecuted, false)
  assert.equal(sourceReadCalls.length, 2)
  assert.equal(sourceReadCalls[0].request.limit, 1000, 'PLM/SQL page = the trusted-execution row cap')
  assert.equal(sourceReadCalls[1].request.limit, 10, 'K3 route preserves the adapter page bound')
  assert.equal(externalWriteCalls.length, 0, 'source-run routes never call an external write operation')
  assert.equal(internalRecordCalls, 0, 'dry-run feeder never reads or writes MVP records')
  assert.equal(provisioningCalls, 0, 'dry-run feeder never resolves an MVP target')

  const publicText = JSON.stringify({ plm: plm.body, erp: erp.body })
  for (const forbidden of [
    PLM_CONFIG_ID, ERP_CONFIG_ID, PLM_SYSTEM_ID, ERP_SYSTEM_ID, RAW_PLM_VALUE, RAW_ERP_VALUE,
    'SOURCE-PROJECT-SECRET', 'PRIVATE-CREDENTIAL-3889',
  ]) {
    assert.ok(!publicText.includes(forbidden), `public source-run evidence must not expose ${forbidden}`)
  }
  assert.equal(Object.prototype.hasOwnProperty.call(plm.body.data, 'bomSnapshotLines'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(erp.body.data, 'erpMaterials'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(plm.body.data, 'intake'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(erp.body.data, 'intake'), false)

  const readsBeforeInvalidVersion = sourceReadCalls.length
  const invalidVersion = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/plm-bom', {
    user: ADMIN_USER,
    body: {
      workspaceId: 'workspace_1',
      projectId: 'business_project_1',
      sourceProjectNo: 'SOURCE-PROJECT-SECRET',
      readSourceConfigId: PLM_CONFIG_ID,
      syncRunId: 'plm_source_run_invalid_version',
      snapshotBatchId: 'plm_snapshot_invalid_version',
      snapshotVersion: true,
    },
  })
  assert.equal(invalidVersion.statusCode, 422)
  assert.equal(invalidVersion.body.error.code, 'SOURCE_RUN_CONFIG_INVALID')
  assert.equal(invalidVersion.body.error.details.field, 'snapshotVersion')
  assert.equal(sourceReadCalls.length, readsBeforeInvalidVersion, 'invalid snapshot version fails before external read')

  const readsBeforeRejectedBody = sourceReadCalls.length
  for (const forbiddenInput of [
    { rawRows: [{ FNumber: RAW_ERP_VALUE }] },
    { rawSql: 'SELECT * FROM private_materials' },
    { autoApply: true },
  ]) {
    const rejected = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
      user: ADMIN_USER,
      body: {
        readSourceConfigId: ERP_CONFIG_ID,
        syncRunId: 'erp_source_run_rejected',
        ...forbiddenInput,
      },
    })
    assert.equal(rejected.statusCode, 400)
    assert.equal(rejected.body.error.code, 'STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_INVALID')
  }
  assert.equal(sourceReadCalls.length, readsBeforeRejectedBody, 'raw/SQL/apply controls are rejected before external read')

  // Both source-run endpoints are admin-only, and the gate closes BEFORE any external read. Nothing here
  // used to cover it: the `requireAccess(req, 'admin')` line could be deleted from both handlers and this
  // whole suite still passed.
  const readsBeforeDeniedUsers = sourceReadCalls.length
  for (const user of [WRITE_USER, READ_USER]) {
    const deniedPlm = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/plm-bom', {
      user,
      body: {
        projectId: 'business_project_1',
        sourceProjectNo: 'SOURCE-PROJECT-SECRET',
        readSourceConfigId: PLM_CONFIG_ID,
        syncRunId: 'plm_source_run_denied',
        snapshotBatchId: 'plm_snapshot_denied',
        snapshotVersion: 1,
      },
    })
    assert.equal(deniedPlm.statusCode, 403, 'PLM source-run is admin-only')
    assert.equal(deniedPlm.body.error.code, 'FORBIDDEN')

    const deniedErp = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
      user,
      body: {
        readSourceConfigId: ERP_CONFIG_ID,
        syncRunId: 'erp_source_run_denied',
      },
    })
    assert.equal(deniedErp.statusCode, 403, 'ERP source-run is admin-only')
    assert.equal(deniedErp.body.error.code, 'FORBIDDEN')
  }
  // Unauthenticated is 401, and likewise never reaches the source.
  const anonymous = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
    body: { readSourceConfigId: ERP_CONFIG_ID, syncRunId: 'erp_source_run_anonymous' },
  })
  assert.equal(anonymous.statusCode, 401)
  assert.equal(
    sourceReadCalls.length,
    readsBeforeDeniedUsers,
    'a denied caller never reaches the external source (403/401 before any IO)',
  )

  // `readSourceConfigId` is what binds a run to an APPROVED config. Without it there is nothing to
  // authorize against, so the run must not start.
  const missingConfigId = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
    user: ADMIN_USER,
    body: { syncRunId: 'erp_source_run_no_config' },
  })
  assert.equal(missingConfigId.statusCode, 400)
  assert.equal(missingConfigId.body.error.details.field, 'readSourceConfigId')
  assert.equal(sourceReadCalls.length, readsBeforeDeniedUsers, 'no config reference, no external read')

  // The only thing a caller may supply for an approved config is its PRESET-DECLARED named key. `inputs` is
  // a closed sub-allowlist: anything else is an attempt to steer the outbound read (a filter, a path, a page
  // control) through a config that was approved without it.
  for (const inputs of [
    { key: 'M-001', filters: { FNumber: 'X' } },
    { key: 'M-001', readPath: '/K3API/Anything' },
    { limit: 5000 },
  ]) {
    const steered = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
      user: ADMIN_USER,
      body: {
        readSourceConfigId: ERP_CONFIG_ID,
        syncRunId: 'erp_source_run_steered',
        inputs,
      },
    })
    assert.equal(steered.statusCode, 400, 'inputs is a closed allowlist: only the named key')
    assert.equal(steered.body.error.code, 'STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_INVALID')
    assert.equal(steered.body.error.details.field, 'inputs.<unexpected>')
  }
  assert.equal(sourceReadCalls.length, readsBeforeDeniedUsers, 'a steered input never reaches the source')

  // The ERP material run caches the ERP material master; it is not project-scoped. A field accepted and
  // then ignored invites the belief that it scopes something, so the body does not take one.
  const projectScoped = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
    user: ADMIN_USER,
    body: {
      projectId: 'business_project_1',
      readSourceConfigId: ERP_CONFIG_ID,
      syncRunId: 'erp_source_run_project_scoped',
    },
  })
  assert.equal(projectScoped.statusCode, 400, 'the ERP run does not take a projectId')
  assert.equal(projectScoped.body.error.code, 'STOCK_PREPARATION_ERP_SOURCE_RUN_REQUEST_INVALID')
}

// #3889: a config approved for one system KIND must not be executed against a system of another kind. The
// config carries the requiredKind its containerPaths/fieldMap/readPath were approved against; a system that
// is not that kind speaks a different dialect entirely.
async function testStockPreparationSourceRunRejectsSystemKindMismatch() {
  let adapterCalls = 0
  const validation = validateReadSourceConfig({
    version: 1,
    systemId: 'private_kind_system_3889',
    requiredKind: 'plm:yuantus-wrapper',
    object: 'stock-preparation-source',
    mode: 'list_page',
    readPath: '/readonly/stock-preparation',
    readMethod: 'POST',
    operations: ['read'],
    containerPaths: ['Rows'],
    fieldMap: [
      { source: 'path', target: 'pathKey' },
      { source: 'childCode', target: 'childDrawingNo' },
      { source: 'quantity', target: 'designQty' },
    ],
  })
  assert.equal(validation.valid, true, JSON.stringify(validation.errors))
  const { services } = createMockServices({
    readSourceConfigStore: {
      async getForRuntime() {
        return {
          id: 'private_kind_config_3889',
          status: 'approved',
          systemId: 'private_kind_system_3889',
          config: validation.normalized,
        }
      },
    },
    externalSystemRegistry: {
      // The registered system is a BRIDGE, but the approved config was written for the PLM wrapper.
      async getExternalSystemForAdapter(input) {
        return {
          id: input.id,
          tenantId: input.tenantId,
          kind: 'bridge:legacy-sql-readonly',
          credentials: {},
          config: {},
        }
      },
    },
    adapterRegistry: {
      createAdapter() {
        adapterCalls += 1
        throw new Error('adapter must not run on a kind mismatch')
      },
    },
  })
  const { routes } = mountRoutes(services)

  const res = await invoke(routes, 'POST', '/api/integration/stock-preparation/mvp/source-runs/plm-bom', {
    user: ADMIN_USER,
    body: {
      projectId: 'business_project_1',
      sourceProjectNo: 'SOURCE-PROJECT-1',
      readSourceConfigId: 'private_kind_config_3889',
      syncRunId: 'plm_source_run_kind_mismatch',
      snapshotBatchId: 'plm_snapshot_kind_mismatch',
      snapshotVersion: 1,
    },
  })
  assert.equal(res.statusCode, 409)
  assert.equal(res.body.error.code, 'STOCK_PREPARATION_SOURCE_KIND_MISMATCH')
  assert.equal(adapterCalls, 0, 'a kind mismatch fails before any adapter is built')
  console.log('  testStockPreparationSourceRunRejectsSystemKindMismatch OK')
}

// A source somebody switched off feeds neither run; `error` only records a failed connection test, so
// the run goes on to the source, which answers for itself.
async function testStockPreparationSourceRunHonoursSystemStatus() {
  let status
  let adapterCalls = 0
  const { services } = createMockServices({
    readSourceConfigStore: {
      async getForRuntime(input) {
        const erp = input.id === 'private_status_erp_config'
        return {
          id: input.id,
          status: 'approved',
          systemId: 'private_status_system',
          config: normalizedSourceConfig('private_status_system', erp ? 'erp:k3-wise-webapi' : 'plm:yuantus-wrapper', erp
            ? [
                { source: 'FItemID', target: 'erpMaterialInternalId' },
                { source: 'FNumber', target: 'erpMaterialCode' },
                { source: 'FName', target: 'erpMaterialName' },
              ]
            : [
                { source: 'path', target: 'bomLinePath' },
                { source: 'childCode', target: 'childDrawingNo' },
                { source: 'quantity', target: 'designQty' },
              ]),
        }
      },
    },
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        return { id: input.id, tenantId: input.tenantId, kind: currentKind, status, credentials: {}, config: {} }
      },
    },
    adapterRegistry: {
      createAdapter() {
        adapterCalls += 1
        throw new Error('stop at the adapter')
      },
    },
  })
  let currentKind
  const { routes } = mountRoutes(services)
  for (const [kind, route, body] of [
    ['plm:yuantus-wrapper', '/api/integration/stock-preparation/mvp/source-runs/plm-bom', {
      projectId: 'business_project_1',
      sourceProjectNo: 'SOURCE-PROJECT-1',
      readSourceConfigId: 'private_status_plm_config',
      syncRunId: 'plm_source_run_status',
      snapshotBatchId: 'plm_snapshot_status',
      snapshotVersion: 1,
    }],
    ['erp:k3-wise-webapi', '/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
      readSourceConfigId: 'private_status_erp_config',
      syncRunId: 'erp_source_run_status',
    }],
  ]) {
    currentKind = kind
    adapterCalls = 0
    status = 'inactive'
    const refused = await invoke(routes, 'POST', route, { user: ADMIN_USER, body })
    assert.equal(refused.statusCode, 409, `${kind}: an inactive source is refused`)
    assert.equal(refused.body.error.code, 'READ_SOURCE_SYSTEM_INACTIVE')
    assert.equal(adapterCalls, 0, `${kind}: no adapter is built for an inactive source`)
    for (const readable of ['error', 'active']) {
      adapterCalls = 0
      status = readable
      await invoke(routes, 'POST', route, { user: ADMIN_USER, body })
      assert.equal(adapterCalls, 1, `${kind}: ${readable} goes on to the source`)
    }
  }
  console.log('  testStockPreparationSourceRunHonoursSystemStatus OK')
}

// #3889: the approved-only gate lives in the config store, and the route must surrender to it. The happy
// path above mounts a store that only ever answers "approved", so a draft/retired config was never once
// exercised through these routes.
async function testStockPreparationSourceRunRejectsUnapprovedConfig() {
  let getForRuntimeCalls = 0
  let adapterCalls = 0
  const { services } = createMockServices({
    readSourceConfigStore: {
      async getForRuntime() {
        getForRuntimeCalls += 1
        throw new ReadSourceConfigNotApprovedError('read source config is not approved')
      },
    },
    externalSystemRegistry: {
      async getExternalSystemForAdapter() {
        throw new Error('system must not be loaded for an unapproved config')
      },
    },
    adapterRegistry: {
      createAdapter() {
        adapterCalls += 1
        throw new Error('adapter must not run for an unapproved config')
      },
    },
  })
  const { routes } = mountRoutes(services)

  for (const [route, body] of [
    ['/api/integration/stock-preparation/mvp/source-runs/plm-bom', {
      projectId: 'business_project_1',
      sourceProjectNo: 'SOURCE-PROJECT-1',
      readSourceConfigId: 'private_draft_config_3889',
      syncRunId: 'plm_source_run_draft',
      snapshotBatchId: 'plm_snapshot_draft',
      snapshotVersion: 1,
    }],
    ['/api/integration/stock-preparation/mvp/source-runs/erp-materials', {
      readSourceConfigId: 'private_draft_config_3889',
      syncRunId: 'erp_source_run_draft',
    }],
  ]) {
    const res = await invoke(routes, 'POST', route, { user: ADMIN_USER, body })
    assert.equal(res.statusCode, 409, 'an unapproved config cannot feed a source run')
    assert.equal(res.body.error.code, 'READ_SOURCE_CONFIG_NOT_APPROVED')
  }
  assert.equal(getForRuntimeCalls, 2, 'the route always goes through the approved-only store accessor')
  assert.equal(adapterCalls, 0, 'an unapproved config never reaches an adapter')
  console.log('  testStockPreparationSourceRunRejectsUnapprovedConfig OK')
}

// ── T3a: ERP source-run server-side auto-persist (flag MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED) ──
// design-lock: docs/development/stock-preparation-t3a-erp-source-autopersist-design-lock-20260714.md
const T3A_ERP_CONFIG_ID = 'private_erp_config_t3a_7788'
const T3A_ERP_SYSTEM_ID = 'private_erp_system_t3a_7788'
const T3A_ERP_CODE = 'RAW-ERP-CODE-T3A-7788' // FNumber -> erpMaterialCode (a REQUIRED field, so it reaches persist)
const T3A_ERP_NAME = 'RAW-ERP-NAME-T3A-7788' // FName -> erpMaterialName
const T3A_ERP_CREDENTIAL = 'PRIVATE-ERP-CRED-T3A-7788'
const T3A_SOURCE_RUN_PATH = '/api/integration/stock-preparation/mvp/source-runs/erp-materials'

// One recursive "does any string anywhere contain `needle`" scan, applied in BOTH directions of the
// leak-bait so the positive leg (value present in the internal write sink) proves the scan works before
// the negative leg (value absent from the HTTP response) is trusted.
function deepStringIncludes(value, needle) {
  if (typeof value === 'string') return value.includes(needle)
  if (Array.isArray(value)) return value.some((entry) => deepStringIncludes(entry, needle))
  if (value && typeof value === 'object') return Object.values(value).some((entry) => deepStringIncludes(entry, needle))
  return false
}

// Faithful in-memory multitable records+provisioning for the internal MVP cache. `resolveFieldIds`
// returns an IDENTITY map so the real createTargetScopedRecordsApi translation layer runs as a no-op;
// records are a per-sheet key/value store honoring the frozen key fields. `writes` captures every
// createRecord data / patchRecord changes — that IS the internal write sink the leak-bait scans.
function createInMemoryMvpPersistStore() {
  const sheets = new Map() // sheetId -> Map(recordId -> { id, sheetId, data })
  const writes = []
  const findObjectSheetCalls = []
  let seq = 0
  let unitOfWorkTail = Promise.resolve()
  const sheetFor = (sheetId) => {
    if (!sheets.has(sheetId)) sheets.set(sheetId, new Map())
    return sheets.get(sheetId)
  }
  const recordsApi = {
    async queryRecords({ sheetId, filters } = {}) {
      const rows = [...sheetFor(sheetId).values()]
      const predicate = filters && typeof filters === 'object' ? filters : {}
      return rows
        .filter((row) => Object.entries(predicate).every(([key, val]) => row.data[key] === val))
        .map((row) => ({ id: row.id, sheetId: row.sheetId, data: { ...row.data } }))
    },
    async createRecord({ sheetId, data } = {}) {
      seq += 1
      const id = `rec_t3a_${seq}`
      sheetFor(sheetId).set(id, { id, sheetId, data: { ...data } })
      writes.push({ op: 'create', sheetId, data: { ...data } })
      return { id, sheetId, data: { ...data } }
    },
    async patchRecord({ sheetId, recordId, changes } = {}) {
      const existing = sheetFor(sheetId).get(recordId)
      if (!existing) throw new Error(`patchRecord: unknown record ${recordId}`)
      const data = { ...existing.data }
      for (const [key, val] of Object.entries(changes || {})) {
        if (val === null) delete data[key]
        else data[key] = val
      }
      sheetFor(sheetId).set(recordId, { id: recordId, sheetId, data })
      writes.push({ op: 'patch', sheetId, data: { ...changes } })
      return { id: recordId, sheetId, data: { ...data } }
    },
    async runStockPreparationPersistUnitOfWork(_input, operation) {
      const previous = unitOfWorkTail
      let release
      unitOfWorkTail = new Promise((resolve) => { release = resolve })
      await previous
      try {
        return await operation(recordsApi)
      } finally {
        release()
      }
    },
  }
  const provisioningApi = {
    async findObjectSheet({ projectId, objectId } = {}) {
      findObjectSheetCalls.push({ projectId, objectId })
      return { id: `sheet_${objectId}` }
    },
    async resolveFieldIds({ fieldIds } = {}) {
      return Object.fromEntries((fieldIds || []).map((fieldId) => [fieldId, fieldId]))
    },
  }
  return { recordsApi, provisioningApi, writes, findObjectSheetCalls, sheetFor }
}

// A records+provisioning facade that COUNTS and THROWS on every call — for the guard/OFF paths, which
// must reach NO records or provisioning I/O at all.
function createCountingThrowMvpApis() {
  const state = { calls: 0 }
  const bomb = (name) => async () => {
    state.calls += 1
    throw new Error(`${name} must not run on this path`)
  }
  return {
    state,
    recordsApi: { queryRecords: bomb('queryRecords'), createRecord: bomb('createRecord'), patchRecord: bomb('patchRecord') },
    provisioningApi: { findObjectSheet: bomb('findObjectSheet'), resolveFieldIds: bomb('resolveFieldIds') },
  }
}

function t3aNormalizedErpConfig() {
  const validation = validateReadSourceConfig({
    version: 1,
    systemId: T3A_ERP_SYSTEM_ID,
    requiredKind: 'erp:k3-wise-webapi',
    object: 'stock-preparation-source',
    mode: 'list_page',
    readPath: '/readonly/stock-preparation',
    readMethod: 'POST',
    operations: ['read'],
    containerPaths: ['Rows'],
    fieldMap: [
      { source: 'FItemID', target: 'erpMaterialInternalId' },
      { source: 'FNumber', target: 'erpMaterialCode' },
      { source: 'FName', target: 'erpMaterialName' },
    ],
  })
  assert.equal(validation.valid, true, JSON.stringify(validation.errors))
  return validation.normalized
}

// Approved ERP read-source + a mock K3 adapter emitting ONE material row carrying sentinel business
// values, mounted with the caller-supplied records/provisioning facade.
function createErpAutoPersistHarness({ recordsApi, provisioningApi } = {}) {
  const erpConfig = t3aNormalizedErpConfig()
  const sourceReadCalls = []
  const externalWriteCalls = []
  const { services } = createMockServices({
    readSourceConfigStore: {
      async getForRuntime(input) {
        if (input.id === T3A_ERP_CONFIG_ID) {
          return { id: T3A_ERP_CONFIG_ID, status: 'approved', systemId: T3A_ERP_SYSTEM_ID, config: erpConfig }
        }
        throw new Error('unexpected config reference')
      },
    },
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        return { id: input.id, tenantId: input.tenantId, kind: 'erp:k3-wise-webapi', credentials: { password: T3A_ERP_CREDENTIAL }, config: {} }
      },
    },
    adapterRegistry: {
      createAdapter(system) {
        return {
          async read(request) {
            sourceReadCalls.push({ kind: system.kind, request })
            const rows = [{ FItemID: 'erp_internal_t3a_1', FNumber: T3A_ERP_CODE, FName: T3A_ERP_NAME }]
            return { records: rows, raw: { Rows: rows }, metadata: { dataRowCount: 1, dataPageIndex: 1, returnedRecordCount: rows.length } }
          },
          async upsert(input) { externalWriteCalls.push(['upsert', input]) },
          async save(input) { externalWriteCalls.push(['save', input]) },
          async submit(input) { externalWriteCalls.push(['submit', input]) },
          async audit(input) { externalWriteCalls.push(['audit', input]) },
        }
      },
    },
  })
  const { routes } = mountRoutes(services, { recordsApi, provisioningApi })
  return { routes, sourceReadCalls, externalWriteCalls }
}

function withAutoPersistFlag(value, run) {
  const prev = process.env.MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED
  if (value === undefined) delete process.env.MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED
  else process.env.MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED = value
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (prev === undefined) delete process.env.MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED
      else process.env.MULTITABLE_STOCK_PREP_ERP_AUTOPERSIST_ENABLED = prev
    })
}

async function testStockPreparationErpSourceRunAutoPersistOn() {
  await withAutoPersistFlag('true', async () => {
    const store = createInMemoryMvpPersistStore()
    const { routes, sourceReadCalls, externalWriteCalls } = createErpAutoPersistHarness({
      recordsApi: store.recordsApi,
      provisioningApi: store.provisioningApi,
    })

    const first = await invoke(routes, 'POST', T3A_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: { workspaceId: 'workspace_1', readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'erp_autopersist_run_1' },
    })
    // Flag ON: the read gains a real internal write — the read-only projector's fixed mode:'dry_run' and
    // evidence.internalWriteExecuted:false are OVERRIDDEN, and a landed row makes it 201 (design-lock OD-4).
    assertOkResponse(first, 201)
    assert.equal(first.body.data.mode, 'internal_persist')
    assert.equal(first.body.data.evidence.internalWriteExecuted, true)
    assert.equal(first.body.data.autoPersist.persisted, true)
    assert.equal(first.body.data.autoPersist.mode, 'created')
    assert.equal(first.body.data.autoPersist.created.materials, 1)
    assert.equal(first.body.data.autoPersist.evidence.valuesFree, true)
    // externalWrite invariant stays false on the auto-persist path (internal MVP cache only).
    assert.equal(externalWriteCalls.length, 0, 'auto-persist never calls an external write operation')
    assert.equal(first.body.data.evidence.externalWriteExecuted, false)
    assert.equal(first.body.data.evidence.productionWrite, false)
    assert.equal(first.body.data.evidence.k3SaveSubmitAudit, false)

    // Target derives from the AUTHENTICATED principal only (never the request): the staging project is
    // `${authTenant}:integration-core`, and provisioning resolves under exactly that project.
    assert.ok(store.findObjectSheetCalls.length > 0, 'the auto-persist resolves at least one MVP target sheet')
    for (const call of store.findObjectSheetCalls) {
      assert.equal(call.projectId, `${ADMIN_USER.tenantId}:integration-core`, 'persist target project derives from the auth tenant')
    }

    // Leak-bait, BOTH directions with the SAME scan: the sentinel reached the internal write sink (positive
    // control) yet never appears in the values-free HTTP response.
    assert.equal(deepStringIncludes(store.writes, T3A_ERP_CODE), true, 'positive control: the ERP code reached the internal write sink')
    assert.equal(deepStringIncludes(first.body, T3A_ERP_CODE), false, 'values-free: the ERP code never crosses the HTTP response')
    assert.equal(deepStringIncludes(first.body, T3A_ERP_NAME), false, 'values-free: the ERP name never crosses the HTTP response')
    assert.equal(deepStringIncludes(first.body, T3A_ERP_CREDENTIAL), false, 'values-free: source credentials never cross the HTTP response')
    assert.equal(Object.prototype.hasOwnProperty.call(first.body.data, 'intake'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(first.body.data, 'erpMaterials'), false)

    // Re-run the SAME rows under the SAME syncRunId: upsertErpMaterials patches UNCONDITIONALLY, so the
    // second run refreshes → still HTTP 201 (there is no "no change → 200" path) (design-lock P2-1).
    const readsBeforeSecond = sourceReadCalls.length
    const second = await invoke(routes, 'POST', T3A_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: { workspaceId: 'workspace_1', readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'erp_autopersist_run_1' },
    })
    assertOkResponse(second, 201)
    assert.equal(second.body.data.autoPersist.mode, 'refreshed')
    assert.equal(second.body.data.autoPersist.patched.materials, 1)
    assert.equal(second.body.data.autoPersist.created.materials, 0)
    assert.ok(sourceReadCalls.length > readsBeforeSecond, 'the re-run reads the source again')
  })
  console.log('  testStockPreparationErpSourceRunAutoPersistOn OK')
}

async function testStockPreparationErpSourceRunAutoPersistSteering() {
  await withAutoPersistFlag('true', async () => {
    // Every steering vector must be rejected with the DEDICATED code BEFORE any source read or records I/O
    // (guard runs before the body allowlist AND before I/O). projectId is not in the allowlist, so if the
    // guard ran after normalize a body projectId would 400 with the GENERIC invalid-key code instead.
    const vectors = [
      ['body.tenantId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'steer_1', tenantId: 'tenant_evil' } }],
      ['body.projectId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'steer_2', projectId: 'tenant_evil:integration-core' } }],
      ['query.tenantId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'steer_3' }, query: { tenantId: 'tenant_evil' } }],
      ['query.projectId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'steer_4' }, query: { projectId: 'tenant_evil:integration-core' } }],
      ['params.tenantId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'steer_5' }, params: { tenantId: 'tenant_evil' } }],
      ['params.projectId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'steer_6' }, params: { projectId: 'tenant_evil:integration-core' } }],
    ]
    for (const [label, reqExtra] of vectors) {
      const bomb = createCountingThrowMvpApis()
      const { routes, sourceReadCalls, externalWriteCalls } = createErpAutoPersistHarness({
        recordsApi: bomb.recordsApi,
        provisioningApi: bomb.provisioningApi,
      })
      const res = await invoke(routes, 'POST', T3A_SOURCE_RUN_PATH, { user: ADMIN_USER, ...reqExtra })
      assert.equal(res.statusCode, 400, `${label}: steering rejected`)
      assert.equal(res.body.error.code, 'STOCK_PREPARATION_ERP_AUTOPERSIST_STEERING_NOT_ALLOWED', `${label}: DEDICATED steering code`)
      assert.equal(sourceReadCalls.length, 0, `${label}: guard fires before any source read`)
      assert.equal(externalWriteCalls.length, 0, `${label}: guard fires before any external write`)
      assert.equal(bomb.state.calls, 0, `${label}: guard fires before any records/provisioning I/O`)
    }

    // workspaceId is a SAME-TENANT scope selector, NOT a steering vector — a request carrying only
    // workspaceId proceeds past the guard and persists (201), never 400'd.
    const store = createInMemoryMvpPersistStore()
    const { routes } = createErpAutoPersistHarness({ recordsApi: store.recordsApi, provisioningApi: store.provisioningApi })
    const ok = await invoke(routes, 'POST', T3A_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: { workspaceId: 'workspace_9', readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'workspace_allowed_1' },
    })
    assert.equal(ok.statusCode, 201, 'workspaceId alone is allowed through the steering guard and persists')
  })
  console.log('  testStockPreparationErpSourceRunAutoPersistSteering OK')
}

async function testStockPreparationErpSourceRunAutoPersistOffInert() {
  await withAutoPersistFlag(undefined, async () => {
    // Flag OFF remains a readonly dry-run for an unsteered request: no internal persist and no
    // response-shape change. Tenant confinement is an authorization correction, not a write path.
    {
      const bomb = createCountingThrowMvpApis()
      const { routes, sourceReadCalls, externalWriteCalls } = createErpAutoPersistHarness({
        recordsApi: bomb.recordsApi,
        provisioningApi: bomb.provisioningApi,
      })
      const res = await invoke(routes, 'POST', T3A_SOURCE_RUN_PATH, {
        user: ADMIN_USER,
        body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'off_inert_1' },
      })
      assertOkResponse(res, 200)
      assert.equal(res.body.data.mode, 'dry_run')
      assert.equal(res.body.data.evidence.internalWriteExecuted, false)
      assert.equal(Object.prototype.hasOwnProperty.call(res.body.data, 'autoPersist'), false, 'OFF adds no autoPersist field')
      assert.ok(sourceReadCalls.length > 0, 'the legitimate readonly request still reaches the approved source')
      assert.equal(bomb.state.calls, 0, 'OFF never touches records/provisioning')
      assert.equal(externalWriteCalls.length, 0)
    }

    // A tenant-bound admin is not a platform-global principal. Every request tenant carrier must
    // fail before config/source/records I/O instead of selecting another tenant's approved source.
    const vectors = [
      ['body.tenantId', { body: { tenantId: 'tenant_evil', readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'off_steer_1' } }],
      ['query.tenantId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'off_steer_2' }, query: { tenantId: 'tenant_evil' } }],
      ['params.tenantId', { body: { readSourceConfigId: T3A_ERP_CONFIG_ID, syncRunId: 'off_steer_3' }, params: { tenantId: 'tenant_evil' } }],
    ]
    for (const [label, request] of vectors) {
      const bomb = createCountingThrowMvpApis()
      const { routes, sourceReadCalls, externalWriteCalls } = createErpAutoPersistHarness({
        recordsApi: bomb.recordsApi,
        provisioningApi: bomb.provisioningApi,
      })
      const res = await invoke(routes, 'POST', T3A_SOURCE_RUN_PATH, { user: ADMIN_USER, ...request })
      assert.equal(res.statusCode, 403, `${label}: tenant-bound admin steering is rejected`)
      assert.equal(res.body.error.code, 'TENANT_MISMATCH', `${label}: stable authorization code`)
      assert.equal(sourceReadCalls.length, 0, `${label}: rejected before approved-config/source I/O`)
      assert.equal(bomb.state.calls, 0, `${label}: rejected before records/provisioning I/O`)
      assert.equal(externalWriteCalls.length, 0, `${label}: rejected before external adapter I/O`)
    }
  })
  console.log('  testStockPreparationErpSourceRunAutoPersistOffInert OK')
}

async function testStockPreparationTenantResolverScopes() {
  const { resolveTenantId, resolveAuthUserTenantId } = httpRoutes.__internals
  const tenantBoundAdmin = {
    user: { id: 'tenant_admin', tenantId: 'tenant_1', roles: ['admin'], permissions: ['integration:admin'] },
    query: { tenantId: 'tenant_evil' },
    params: {},
  }
  assert.throws(
    () => resolveTenantId(tenantBoundAdmin),
    (error) => error && error.code === 'TENANT_MISMATCH',
    'a tenant-bound admin cannot steer a read to another tenant',
  )
  assert.equal(
    resolveAuthUserTenantId(tenantBoundAdmin),
    'tenant_1',
    'the write-safe resolver remains bound to the authenticated tenant',
  )

  const tenantlessPlatformAdmin = {
    user: { id: 'platform_admin', roles: ['admin'], permissions: ['integration:admin'] },
    query: { tenantId: 'tenant_2' },
    params: {},
  }
  assert.equal(
    resolveTenantId(tenantlessPlatformAdmin),
    'tenant_2',
    'a tenantless platform admin retains the explicit cross-tenant read capability',
  )

  const tenantlessDelegatedAdmin = {
    user: { id: 'delegated_admin', permissions: ['integration:admin'] },
    query: { tenantId: 'tenant_2' },
    params: {},
  }
  assert.throws(
    () => resolveTenantId(tenantlessDelegatedAdmin),
    (error) => error && error.code === 'TENANT_CONTEXT_REQUIRED',
    'a tenantless delegated integration admin is not promoted to platform-global scope',
  )

  const headerScopedLegacyAdmin = {
    user: { id: 'legacy_admin', tenantId: 'tenant_header', roles: ['admin'], permissions: ['integration:admin'] },
    query: {},
    params: {},
  }
  assert.equal(
    resolveTenantId(headerScopedLegacyAdmin),
    'tenant_header',
    'a legacy tenantless admin backfilled from x-tenant-id retains its selected read scope',
  )
  console.log('  testStockPreparationTenantResolverScopes OK')
}

// ── T3b-1c: PLM source-run server-side auto-persist (flag MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED) ──
// design-lock: docs/development/stock-preparation-t3b-plm-source-autopersist-design-lock-20260716.md
const T3B_PLM_CONFIG_ID = 'private_plm_config_t3b_9911'
const T3B_PLM_SYSTEM_ID = 'private_plm_system_t3b_9911'
const T3B_PLM_CHILD_1 = 'RAW-PLM-CHILD-T3B-9911' // childCode -> childDrawingNo (business value sentinel)
const T3B_PLM_CHILD_2 = 'RAW-PLM-CHILD2-T3B-9911'
const T3B_PLM_CREDENTIAL = 'PRIVATE-PLM-CRED-T3B-9911'
const T3B_SOURCE_PROJECT_NO = 'SOURCE-PROJECT-SECRET-T3B-9911'
const T3B_PROJECT_NAME = 'Secret project name T3B 9911'
const T3B_SOURCE_RUN_PATH = '/api/integration/stock-preparation/mvp/source-runs/plm-bom'
const T3B_DEFAULT_FIELD_MAP = Object.freeze([
  { source: 'path', target: 'pathKey' },
  { source: 'childCode', target: 'childDrawingNo' },
  { source: 'quantity', target: 'designQty' },
])
const T3B_DEFAULT_ROWS = Object.freeze([
  { path: '/root/asm-1', childCode: T3B_PLM_CHILD_1, quantity: 2 },
  { path: '/root/asm-1/part-2', childCode: T3B_PLM_CHILD_2, quantity: 1 },
])

function t3bNormalizedPlmConfig(fieldMap) {
  const validation = validateReadSourceConfig({
    version: 1,
    systemId: T3B_PLM_SYSTEM_ID,
    requiredKind: 'plm:yuantus-wrapper',
    object: 'stock-preparation-source',
    mode: 'list_page',
    readPath: '/readonly/stock-preparation',
    readMethod: 'POST',
    operations: ['read'],
    containerPaths: ['Rows'],
    fieldMap,
  })
  assert.equal(validation.valid, true, JSON.stringify(validation.errors))
  return validation.normalized
}

// Approved PLM read-source + a mock adapter emitting BOM rows carrying sentinel business values. The
// harness counts adapter CREATION separately from reads: the config-guard rejection path must show the
// adapter was never even constructed (design-lock: rejection with records/provisioning/source-adapter
// call counts at ZERO).
function createPlmAutoPersistHarness({ recordsApi, provisioningApi, writerActivity, fieldMap = T3B_DEFAULT_FIELD_MAP, rows = T3B_DEFAULT_ROWS } = {}) {
  const plmConfig = t3bNormalizedPlmConfig(Array.isArray(fieldMap) ? fieldMap.map((entry) => ({ ...entry })) : fieldMap)
  const sourceReadCalls = []
  const adapterCreateCalls = []
  const externalWriteCalls = []
  const { services } = createMockServices({
    readSourceConfigStore: {
      async getForRuntime(input) {
        if (input.id === T3B_PLM_CONFIG_ID) {
          return { id: T3B_PLM_CONFIG_ID, status: 'approved', systemId: T3B_PLM_SYSTEM_ID, config: plmConfig }
        }
        throw new Error('unexpected config reference')
      },
    },
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        return { id: input.id, tenantId: input.tenantId, kind: 'plm:yuantus-wrapper', credentials: { password: T3B_PLM_CREDENTIAL }, config: {} }
      },
    },
    adapterRegistry: {
      createAdapter(system) {
        adapterCreateCalls.push(system.kind)
        return {
          async read(request) {
            sourceReadCalls.push({ kind: system.kind, tenantId: system.tenantId, request })
            const pageRows = rows.map((row) => ({ ...row }))
            return { records: pageRows, raw: { Rows: pageRows }, metadata: { totalCount: pageRows.length, returnedRecordCount: pageRows.length } }
          },
          async upsert(input) { externalWriteCalls.push(['upsert', input]) },
          async save(input) { externalWriteCalls.push(['save', input]) },
          async submit(input) { externalWriteCalls.push(['submit', input]) },
          async audit(input) { externalWriteCalls.push(['audit', input]) },
        }
      },
    },
  })
  const logs = []
  const logger = { logWithoutRequestContext(_level, message, fields) {
    if (message.endsWith(T3B_SOURCE_RUN_PATH)) logs.push(fields)
  } }
  const { routes } = mountRoutes(services, { recordsApi, provisioningApi, writerActivity, logger })
  return { routes, sourceReadCalls, adapterCreateCalls, externalWriteCalls, logs }
}

function t3bRequestBody(overrides = {}) {
  return {
    workspaceId: 'workspace_1',
    projectId: 'business_project_t3b',
    sourceProjectNo: T3B_SOURCE_PROJECT_NO,
    projectName: T3B_PROJECT_NAME,
    readSourceConfigId: T3B_PLM_CONFIG_ID,
    syncRunId: 'plm_autopersist_run_1',
    snapshotBatchId: 'plm_autopersist_snapshot_1',
    snapshotVersion: 1,
    ...overrides,
  }
}

function withPlmAutoPersistFlag(value, run) {
  const prev = process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED
  if (value === undefined) delete process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED
  else process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED = value
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (prev === undefined) delete process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED
      else process.env.MULTITABLE_STOCK_PREP_PLM_AUTOPERSIST_ENABLED = prev
    })
}

async function testStockPreparationPlmSourceRunAutoPersistOn() {
  await withPlmAutoPersistFlag('true', async () => {
    const store = createInMemoryMvpPersistStore()
    const { routes, sourceReadCalls, externalWriteCalls, logs } = createPlmAutoPersistHarness({
      recordsApi: store.recordsApi,
      provisioningApi: store.provisioningApi,
    })

    const first = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
    // OD-5 created leg: a real internal write happened — the read-only projector's fixed mode:'dry_run' /
    // internalWriteExecuted:false are overridden and a landed batch makes it 201.
    assertOkResponse(first, 201)
    assert.equal(first.body.data.mode, 'internal_persist')
    assert.equal(first.body.data.evidence.internalWriteExecuted, true)
    assert.equal(first.body.data.autoPersist.persisted, true)
    assert.equal(first.body.data.autoPersist.mode, 'created')
    // externalWrite invariant: the auto-persist path never touches an external write operation.
    assert.equal(externalWriteCalls.length, 0, 'auto-persist never calls an external write operation')
    assert.equal(first.body.data.evidence.externalWriteExecuted, false)
    assert.equal(first.body.data.evidence.productionWrite, false)
    assert.equal(first.body.data.evidence.k3SaveSubmitAudit, false)
    assert.equal(first.body.data.evidence.plmExternalWrite, false)

    // OD-2: the physical target derives from the AUTHENTICATED principal's staging project only — the
    // body projectId is a business key on the rows, never a target selector.
    assert.ok(store.findObjectSheetCalls.length > 0, 'the auto-persist resolves at least one MVP target sheet')
    for (const call of store.findObjectSheetCalls) {
      assert.equal(call.projectId, `${ADMIN_USER.tenantId}:integration-core`, 'persist target project derives from the auth tenant')
    }

    // OD-3 "not one row dropped", proven in the write sink: BOTH source rows landed on the snapshot-line
    // sheet, and the default 'imported' intake status crossed the bridge as canonical 'active'.
    const lineObjectIds = store.findObjectSheetCalls.map((call) => call.objectId).filter((objectId) => /line/i.test(String(objectId)))
    assert.ok(lineObjectIds.length > 0, 'a snapshot-line sheet was resolved')
    const lineSheetIds = new Set(lineObjectIds.map((objectId) => `sheet_${objectId}`))
    const lineCreates = store.writes.filter((write) => write.op === 'create' && lineSheetIds.has(write.sheetId))
    assert.equal(lineCreates.length, T3B_DEFAULT_ROWS.length, 'every intake row lands as exactly one snapshot-line create')
    assert.equal(deepStringIncludes(lineCreates, 'active'), true, "default 'imported' intake status persists as canonical 'active'")
    assert.equal(deepStringIncludes(store.writes, 'imported'), false, "the raw 'imported' vocabulary never reaches the write sink")

    // Leak-bait, BOTH directions with the SAME scan: the sentinels reached the internal write sink
    // (positive control proves the scan works) yet never appear in the values-free HTTP response.
    assert.equal(deepStringIncludes(store.writes, T3B_PLM_CHILD_1), true, 'positive control: the PLM child code reached the internal write sink')
    for (const forbidden of [T3B_PLM_CHILD_1, T3B_PLM_CHILD_2, T3B_PLM_CREDENTIAL, T3B_SOURCE_PROJECT_NO, T3B_PROJECT_NAME, T3B_PLM_CONFIG_ID, T3B_PLM_SYSTEM_ID]) {
      assert.equal(deepStringIncludes(first.body, forbidden), false, `values-free: ${forbidden} never crosses the HTTP response`)
    }
    assert.equal(Object.prototype.hasOwnProperty.call(first.body.data, 'intake'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(first.body.data, 'bomSnapshotLines'), false)

    // OD-4/OD-5 exact-replay leg: the SAME request is an internal NOOP — 200 + mode:'internal_noop' +
    // internalWriteExecuted:false (never a hard-coded internal-write claim), and the sink gains no rows.
    const createsBeforeReplay = store.writes.filter((write) => write.op === 'create').length
    const readsBeforeReplay = sourceReadCalls.length
    const replay = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
    assertOkResponse(replay, 200)
    assert.equal(replay.body.data.mode, 'internal_noop')
    assert.equal(replay.body.data.evidence.internalWriteExecuted, false)
    assert.equal(replay.body.data.autoPersist.persisted, false)
    assert.equal(replay.body.data.autoPersist.mode, 'skipped_existing')
    await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: READ_USER, body: t3bRequestBody() })
    assert.deepEqual(logs, [
      { outcome: 'ok', status: 201, code: null },
      { outcome: 'ok', status: 200, code: null },
      { outcome: 'skip', status: 403, code: 'FORBIDDEN' },
    ])
    assert.ok(sourceReadCalls.length > readsBeforeReplay, 'the replay reads the source again')
    assert.equal(store.writes.filter((write) => write.op === 'create').length, createsBeforeReplay, 'an exact replay creates no new rows')
  })
  console.log('  testStockPreparationPlmSourceRunAutoPersistOn OK')
}

async function testStockPreparationPlmSourceRunAutoPersistSteering() {
  await withPlmAutoPersistFlag('true', async () => {
    // OD-2 layered semantics: tenantId is rejected on EVERY carrier; projectId is rejected only on the
    // ambiguous query/params carriers. Every rejection carries the DEDICATED code and fires BEFORE the
    // body allowlist AND any I/O (adapter creation, source read, records, provisioning).
    const vectors = [
      ['body.tenantId', { body: t3bRequestBody({ tenantId: 'tenant_evil' }) }],
      ['query.tenantId', { body: t3bRequestBody(), query: { tenantId: 'tenant_evil' } }],
      ['params.tenantId', { body: t3bRequestBody(), params: { tenantId: 'tenant_evil' } }],
      ['query.projectId', { body: t3bRequestBody(), query: { projectId: 'tenant_evil:integration-core' } }],
      ['params.projectId', { body: t3bRequestBody(), params: { projectId: 'tenant_evil:integration-core' } }],
    ]
    for (const [label, reqExtra] of vectors) {
      const bomb = createCountingThrowMvpApis()
      const { routes, sourceReadCalls, adapterCreateCalls, externalWriteCalls } = createPlmAutoPersistHarness({
        recordsApi: bomb.recordsApi,
        provisioningApi: bomb.provisioningApi,
      })
      const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, ...reqExtra })
      assert.equal(res.statusCode, 400, `${label}: steering rejected`)
      assert.equal(res.body.error.code, 'STOCK_PREPARATION_PLM_AUTOPERSIST_STEERING_NOT_ALLOWED', `${label}: DEDICATED steering code`)
      assert.equal(adapterCreateCalls.length, 0, `${label}: guard fires before any source adapter exists`)
      assert.equal(sourceReadCalls.length, 0, `${label}: guard fires before any source read`)
      assert.equal(externalWriteCalls.length, 0, `${label}: guard fires before any external write`)
      assert.equal(bomb.state.calls, 0, `${label}: guard fires before any records/provisioning I/O`)
    }

    // The BODY projectId is REQUIRED — omitting it fails the source-run's own validation with ZERO
    // records/provisioning I/O (it is a business key, not an optional decoration).
    const bomb = createCountingThrowMvpApis()
    const missing = createPlmAutoPersistHarness({ recordsApi: bomb.recordsApi, provisioningApi: bomb.provisioningApi })
    const noProject = await invoke(missing.routes, 'POST', T3B_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: t3bRequestBody({ projectId: undefined }),
    })
    assert.equal(noProject.statusCode, 422, 'a missing body projectId is rejected')
    assert.equal(noProject.body.error.code, 'SOURCE_RUN_CONFIG_INVALID')
    assert.equal(noProject.body.error.details.field, 'projectId')
    assert.equal(bomb.state.calls, 0, 'a missing body projectId causes no records/provisioning I/O')

    // A body projectId SHAPED like another tenant's staging project id is still just a business key:
    // the run persists (201) but every physical target stays under the AUTH tenant's staging project.
    const store = createInMemoryMvpPersistStore()
    const { routes } = createPlmAutoPersistHarness({ recordsApi: store.recordsApi, provisioningApi: store.provisioningApi })
    const shaped = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: t3bRequestBody({ projectId: 'tenant_evil:integration-core', syncRunId: 'plm_autopersist_shaped_1', snapshotBatchId: 'plm_autopersist_snapshot_shaped_1' }),
    })
    assert.equal(shaped.statusCode, 201, 'a staging-shaped BODY projectId is a business key, not a steering vector')
    assert.ok(store.findObjectSheetCalls.length > 0)
    for (const call of store.findObjectSheetCalls) {
      assert.equal(call.projectId, `${ADMIN_USER.tenantId}:integration-core`, 'the body projectId can never move the physical target')
    }
  })
  console.log('  testStockPreparationPlmSourceRunAutoPersistSteering OK')
}

async function testStockPreparationPlmSourceRunAutoPersistConfigGuard() {
  // OD-3 amendment (owner P2): a config that maps ANY column onto the internal `missingChildBom` marker
  // is structurally rejected on the auto-persist path BEFORE the source adapter is even constructed —
  // the value-level status vocabulary cannot catch the combined-mapping bypass (marker + explicit
  // lineStatus), so the CONFIG is the enforcement point.
  const forbiddenFieldMap = [
    { source: 'path', target: 'pathKey' },
    { source: 'childCode', target: 'childDrawingNo' },
    { source: 'quantity', target: 'designQty' },
    { source: 'secretSourceColumn9911', target: 'missingChildBom' },
    { source: 'state', target: 'lineStatus' },
  ]
  // The EXACT combined-mapping bypass rows the lock describes: the marker is TRUE while an explicit
  // canonical lineStatus rides beside it — value-level checks see only 'active' and the missing-child
  // signal would vanish end-to-end. (The read runtime itself 422s on fieldMap sources absent from the
  // returned rows, so these columns must really exist on the wire.)
  const bypassRows = [
    { path: '/root/asm-1', childCode: T3B_PLM_CHILD_1, quantity: 2, state: 'active', secretSourceColumn9911: false },
    { path: '/root/asm-1/part-2', childCode: T3B_PLM_CHILD_2, quantity: 1, state: 'active', secretSourceColumn9911: true },
  ]
  await withPlmAutoPersistFlag('true', async () => {
    const bomb = createCountingThrowMvpApis()
    const { routes, sourceReadCalls, adapterCreateCalls, externalWriteCalls, logs } = createPlmAutoPersistHarness({
      recordsApi: bomb.recordsApi,
      provisioningApi: bomb.provisioningApi,
      fieldMap: forbiddenFieldMap,
      rows: bypassRows,
    })
    const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
    assert.equal(res.statusCode, 422, 'forbidden marker target rejects the whole run')
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PLM_AUTOPERSIST_CONFIG_TARGET_FORBIDDEN')
    assert.deepEqual(logs, [{ outcome: 'fail', status: 422, code: res.body.error.code }])
    // The rejection names only the forbidden TARGET vocabulary — never the source column.
    assert.equal(deepStringIncludes(res.body, 'missingChildBom'), true, 'the forbidden target vocabulary is named')
    assert.equal(deepStringIncludes(res.body, 'secretSourceColumn9911'), false, 'the source column name never crosses the response')
    assert.equal(adapterCreateCalls.length, 0, 'config guard fires before any source adapter exists')
    assert.equal(sourceReadCalls.length, 0, 'config guard fires before any source read')
    assert.equal(externalWriteCalls.length, 0, 'config guard fires before any external write')
    assert.equal(bomb.state.calls, 0, 'config guard fires before any records/provisioning I/O')
  })
  await withPlmAutoPersistFlag(undefined, async () => {
    // Flag OFF: the same config keeps today's READ-ONLY behavior — the guard is an auto-persist
    // precondition, not a new restriction on the existing dry-run surface.
    const bomb = createCountingThrowMvpApis()
    const { routes } = createPlmAutoPersistHarness({
      recordsApi: bomb.recordsApi,
      provisioningApi: bomb.provisioningApi,
      fieldMap: forbiddenFieldMap,
      rows: bypassRows,
    })
    const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
    assertOkResponse(res, 200)
    assert.equal(res.body.data.mode, 'dry_run')
    assert.equal(bomb.state.calls, 0, 'the read-only path still never touches records/provisioning')
  })
  console.log('  testStockPreparationPlmSourceRunAutoPersistConfigGuard OK')
}

async function testStockPreparationPlmSourceRunAutoPersistLineStatus() {
  const statusFieldMap = [
    { source: 'path', target: 'pathKey' },
    { source: 'childCode', target: 'childDrawingNo' },
    { source: 'quantity', target: 'designQty' },
    { source: 'state', target: 'lineStatus' },
  ]
  await withPlmAutoPersistFlag('true', async () => {
    // OD-3: a source-mapped RAW lifecycle value outside the bridge input vocabulary rejects the WHOLE
    // envelope with the dedicated 422 — after the (read-only) source read, but with persist/provisioning
    // at ZERO calls — and the raw lifecycle value never crosses the response.
    for (const rawLifecycle of ['released', 'obsolete', 'WIP']) {
      const bomb = createCountingThrowMvpApis()
      const { routes, sourceReadCalls, logs } = createPlmAutoPersistHarness({
        recordsApi: bomb.recordsApi,
        provisioningApi: bomb.provisioningApi,
        fieldMap: statusFieldMap,
        rows: [
          { path: '/root/asm-1', childCode: T3B_PLM_CHILD_1, quantity: 2, state: rawLifecycle },
          { path: '/root/asm-1/part-2', childCode: T3B_PLM_CHILD_2, quantity: 1, state: 'active' },
        ],
      })
      const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
      assert.equal(res.statusCode, 422, `${rawLifecycle}: unsupported lifecycle rejects the whole envelope`)
      assert.equal(res.body.error.code, 'STOCK_PREPARATION_PLM_AUTOPERSIST_LINE_STATUS_UNSUPPORTED', `${rawLifecycle}: dedicated coarse code`)
      assert.deepEqual(logs, [{ outcome: 'fail', status: 422, code: res.body.error.code }])
      assert.equal(res.body.error.details.unsupportedRowCount, 1, `${rawLifecycle}: only the stable row count is disclosed`)
      assert.equal(deepStringIncludes(res.body, rawLifecycle), false, `${rawLifecycle}: the raw lifecycle value never crosses the response`)
      assert.equal(sourceReadCalls.length, 1, `${rawLifecycle}: the read-only source read ran`)
      assert.equal(bomb.state.calls, 0, `${rawLifecycle}: persist/provisioning never ran`)
    }

    // Option A (ratified): the config guard already bars MAPPING the missingChildBom marker on this
    // path, so the one remaining way intake can carry the internal 'missing_child_bom' status is a
    // source-mapped status column whose VALUE is that marker. It rejects the WHOLE envelope — never a
    // silent normalization to active/incomplete, never a partial write.
    const bomb = createCountingThrowMvpApis()
    const marker = createPlmAutoPersistHarness({
      recordsApi: bomb.recordsApi,
      provisioningApi: bomb.provisioningApi,
      fieldMap: statusFieldMap,
      rows: [
        { path: '/root/asm-1', childCode: T3B_PLM_CHILD_1, quantity: 2, state: 'active' },
        { path: '/root/asm-1/part-2', childCode: T3B_PLM_CHILD_2, quantity: 1, state: 'missing_child_bom' },
      ],
    })
    const res = await invoke(marker.routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
    assert.equal(res.statusCode, 422, 'a missing-child marker row rejects the whole envelope (Option A)')
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_PLM_AUTOPERSIST_LINE_STATUS_UNSUPPORTED')
    assert.equal(deepStringIncludes(res.body, 'missing_child_bom'), false, 'the internal marker status never crosses the response')
    assert.equal(bomb.state.calls, 0, 'the marker rejection reaches no records/provisioning I/O')

    // A source-mapped status that is ALREADY canonical passes through unchanged (inactive stays inactive).
    const store = createInMemoryMvpPersistStore()
    const canonical = createPlmAutoPersistHarness({
      recordsApi: store.recordsApi,
      provisioningApi: store.provisioningApi,
      fieldMap: statusFieldMap,
      rows: [
        { path: '/root/asm-1', childCode: T3B_PLM_CHILD_1, quantity: 2, state: 'inactive' },
        { path: '/root/asm-1/part-2', childCode: T3B_PLM_CHILD_2, quantity: 1, state: 'active' },
      ],
    })
    const ok = await invoke(canonical.routes, 'POST', T3B_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: t3bRequestBody({ syncRunId: 'plm_autopersist_canonical_1', snapshotBatchId: 'plm_autopersist_snapshot_canonical_1' }),
    })
    assert.equal(ok.statusCode, 201, 'canonical source-mapped statuses persist')
    assert.equal(deepStringIncludes(store.writes, 'inactive'), true, "canonical 'inactive' survives the bridge into the write sink")
  })
  console.log('  testStockPreparationPlmSourceRunAutoPersistLineStatus OK')
}

async function testStockPreparationPlmSourceRunWriterCoordination() {
  const lockKeys = []
  const writerActivity = { withConnection: work => work({ async query(sql, [, key]) {
    assert.match(sql, /pg_try_advisory_lock_shared/)
    lockKeys.push(JSON.parse(key))
    return [{ locked: false }]
  } }) }
  const { routes, sourceReadCalls } = createPlmAutoPersistHarness({ writerActivity })
  const body = t3bRequestBody()
  const tenantId = 'synthetic-read-tenant'
  await withPlmAutoPersistFlag('false', async () => {
    const read = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: TENANTLESS_ADMIN, query: { tenantId }, body })
    assertOkResponse(read, 200)
    assert.equal(read.body.data.mode, 'dry_run')
    assert.equal(read.body.data.evidence.internalWriteExecuted, false)
    assert.deepEqual(sourceReadCalls.map(call => call.tenantId), [tenantId])
    assert.deepEqual(lockKeys, [])
  })
  await withPlmAutoPersistFlag('true', async () => {
    const write = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, authenticatedTenantId: ADMIN_USER.tenantId, body })
    assert.equal(write.statusCode, 409)
    assert.equal(write.body.error.code, 'STOCK_PREPARATION_PROJECT_DELETE_BUSY')
    assert.deepEqual(lockKeys, [[ADMIN_USER.tenantId, null]])
    assert.equal(sourceReadCalls.length, 1)
  })
}

async function testStockPreparationPlmSourceRunAutoPersistOffInert() {
  const offBody = t3bRequestBody({ syncRunId: 'plm_autopersist_off_1', snapshotBatchId: 'plm_autopersist_snapshot_off_1' })
  const responses = []
  for (const flagValue of [undefined, 'false']) {
    await withPlmAutoPersistFlag(flagValue, async () => {
      {
        const bomb = createCountingThrowMvpApis()
        const { routes, externalWriteCalls, sourceReadCalls } = createPlmAutoPersistHarness({
          recordsApi: bomb.recordsApi,
          provisioningApi: bomb.provisioningApi,
        })
        // OFF remains byte-identical for a legitimate readonly request: one source read, no internal
        // persist, no external write, and no autoPersist response field.
        const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: { ...offBody } })
        assertOkResponse(res, 200)
        assert.equal(res.body.data.mode, 'dry_run')
        assert.equal(res.body.data.evidence.internalWriteExecuted, false)
        assert.equal(Object.prototype.hasOwnProperty.call(res.body.data, 'autoPersist'), false, 'OFF adds no autoPersist field')
        assert.equal(bomb.state.calls, 0, 'OFF never touches records/provisioning')
        assert.equal(externalWriteCalls.length, 0)
        assert.equal(sourceReadCalls.length, 1, 'OFF still performs exactly the one read-only source read')
        responses.push(JSON.parse(JSON.stringify(res.body)))
      }

      const vectors = [
        ['body.tenantId', { body: { ...offBody, tenantId: 'tenant_evil' } }],
        ['query.tenantId', { body: { ...offBody }, query: { tenantId: 'tenant_evil' } }],
        ['params.tenantId', { body: { ...offBody }, params: { tenantId: 'tenant_evil' } }],
      ]
      for (const [label, request] of vectors) {
        const bomb = createCountingThrowMvpApis()
        const { routes, externalWriteCalls, sourceReadCalls } = createPlmAutoPersistHarness({
          recordsApi: bomb.recordsApi,
          provisioningApi: bomb.provisioningApi,
        })
        const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, ...request })
        assert.equal(res.statusCode, 403, `${flagValue ?? 'unset'} ${label}: tenant-bound admin steering is rejected`)
        assert.equal(res.body.error.code, 'TENANT_MISMATCH', `${flagValue ?? 'unset'} ${label}: stable authorization code`)
        assert.equal(sourceReadCalls.length, 0, `${flagValue ?? 'unset'} ${label}: rejected before approved-config/source I/O`)
        assert.equal(bomb.state.calls, 0, `${flagValue ?? 'unset'} ${label}: rejected before records/provisioning I/O`)
        assert.equal(externalWriteCalls.length, 0, `${flagValue ?? 'unset'} ${label}: rejected before external adapter I/O`)
      }
    })
  }
  // Byte-equivalence between the two OFF spellings: the response is deterministic and identical.
  assert.deepEqual(responses[0], responses[1], "flag unset and flag 'false' produce identical read-only responses")
  console.log('  testStockPreparationPlmSourceRunAutoPersistOffInert OK')
}

async function testStockPreparationPlmSourceRunAutoPersistFailureIsCoarse() {
  await withPlmAutoPersistFlag('true', async () => {
    // Upstream validation normally catches these shapes first. Exercise the route wrapper
    // with the actual bridge refusals at an injected failure point.
    const bridge = require('../lib/stock-preparation-plm-source-persist-bridge.cjs')
    for (const [suffix, reject, details] of [
      ['CONFIG_SHAPE_INVALID', () => bridge.assertPlmAutoPersistSourceConfigSafe({ fieldMap: [] }),
        { field: 'fieldMap', reason: 'fieldmap_empty' }],
      ['INTAKE_INVALID', () => bridge.buildPlmSourcePersistInput({ request: {}, intake: {} }),
        { field: 'intake.rowErrors', reason: 'empty_array_required' }],
    ]) {
      const { recordsApi, provisioningApi } = createInMemoryMvpPersistStore()
      provisioningApi.findObjectSheet = reject
      const { routes, logs } = createPlmAutoPersistHarness({ recordsApi, provisioningApi })
      const reply = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
      assert.equal(reply.statusCode, 422)
      assert.equal(reply.body.error.code, 'STOCK_PREPARATION_PLM_AUTOPERSIST_' + suffix)
      assert.deepEqual({ ...reply.body.error.details }, details)
      assert.deepEqual(logs, [{ outcome: 'fail', status: 422, code: reply.body.error.code }])
    }

    for (const code of ['SYN_UNKNOWN', 'STOCK_PREPARATION_PLM_AUTOPERSIST_INTAKE_INVALID']) {
      const { recordsApi, provisioningApi } = createInMemoryMvpPersistStore()
      provisioningApi.findObjectSheet = async () => {
        throw Object.assign(new Error('SYN_HOST_MESSAGE'), { status: 503, code, details: { field: 'SYN_HOST_FIELD' } })
      }
      const { routes, logs } = createPlmAutoPersistHarness({ recordsApi, provisioningApi })
      const reply = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, { user: ADMIN_USER, body: t3bRequestBody() })
      assert.equal(reply.statusCode, 503)
      assert.equal(deepStringIncludes(reply.body, 'SYN_HOST_MESSAGE'), false)
      assert.deepEqual(reply.body.error.details, {})
      assert.equal(reply.body.error.code, code === 'SYN_UNKNOWN' ? 'UNLISTED' : code)
      assert.deepEqual(logs, [{ outcome: 'fail', status: 503, code: reply.body.error.code }])
    }

    // OD-4/OD-5: a mid-persist failure surfaces as a coarse values-free error — no intake echo, no
    // partial counters, no business values — and the response never claims the write succeeded.
    const store = createInMemoryMvpPersistStore()
    const failingRecordsApi = {
      queryRecords: store.recordsApi.queryRecords,
      patchRecord: store.recordsApi.patchRecord,
      async createRecord(input) {
        const creates = store.writes.filter((write) => write.op === 'create').length
        if (creates >= 2) throw new Error('injected mid-persist storage failure')
        return store.recordsApi.createRecord(input)
      },
    }
    const { routes } = createPlmAutoPersistHarness({ recordsApi: failingRecordsApi, provisioningApi: store.provisioningApi })
    const res = await invoke(routes, 'POST', T3B_SOURCE_RUN_PATH, {
      user: ADMIN_USER,
      body: t3bRequestBody({ syncRunId: 'plm_autopersist_fail_1', snapshotBatchId: 'plm_autopersist_snapshot_fail_1' }),
    })
    assert.ok(res.statusCode >= 500, `mid-persist failure is a server-side error (got ${res.statusCode})`)
    assert.equal(res.body.ok, false)
    for (const forbidden of [T3B_PLM_CHILD_1, T3B_PLM_CHILD_2, T3B_PLM_CREDENTIAL, T3B_SOURCE_PROJECT_NO, T3B_PROJECT_NAME]) {
      assert.equal(deepStringIncludes(res.body, forbidden), false, `coarse failure: ${forbidden} never crosses the error response`)
    }
    assert.equal(deepStringIncludes(res.body, 'internal_persist'), false, 'a failed persist never claims internal_persist')
  })
  console.log('  testStockPreparationPlmSourceRunAutoPersistFailureIsCoarse OK')
}

async function testStockPreparationSqlServerSealedSnapshotInternalRoute() {
  const routePath =
    '/api/integration/internal/stock-preparation/sqlserver-sealed-snapshot/run'
  const withoutRuntime = createMockServices()
  const disabled = mountRoutes(withoutRuntime.services)
  assert.equal(
    disabled.routes.has(`POST ${routePath}`),
    false,
    'flag-off construction does not register the controlled runtime route',
  )

  const calls = []
  const withRuntime = createMockServices({
    stockPreparationSqlServerRuntime: {
      async run(input) {
        calls.push(input)
        return Object.freeze({
          externalWrite: false,
          mode: 'internal_persist',
          status: 'COMPLETED',
          valuesFree: true,
        })
      },
    },
  })
  const { routes, registered } = mountRoutes(withRuntime.services)
  assert.ok(registered.includes(`POST ${routePath}`))
  const admin = {
    id: 'admin-1',
    permissions: ['integration:admin'],
    tenantId: 'tenant-1',
  }
  const accepted = await invoke(routes, 'POST', routePath, {
    body: { operationId: 'operation-1' },
    user: admin,
  })
  assertOkResponse(accepted, 200)
  assert.deepEqual(calls, [{
    actor: 'admin-1',
    operationId: 'operation-1',
    tenantId: 'tenant-1',
    workspaceId: null,
  }])
  assert.equal(accepted.body.data.externalWrite, false)

  for (const invalid of [
    { body: { operationId: 'operation-2', table: 'dbo.bom' } },
    { body: { operationId: 'operation-2', sql: 'SELECT 1' } },
    { body: { operationId: 'operation-2' }, query: { tenantId: 'other' } },
    { body: { operationId: ' operation-2' } },
  ]) {
    const before = calls.length
    const refused = await invoke(routes, 'POST', routePath, {
      user: admin,
      ...invalid,
    })
    assert.equal(refused.statusCode, 400)
    assert.equal(
      refused.body.error.code,
      'STOCK_PREPARATION_SQLSERVER_SEALED_SNAPSHOT_REQUEST_INVALID',
    )
    assert.equal(calls.length, before, 'invalid input never reaches runtime')
  }

  // A deletion in progress excludes the run before it reads its source, and a run in progress
  // holds the tenant activity lock (the project is unknown until decode) until it has persisted.
  const lockEvents = []
  let available = false
  const writerActivity = { withConnection: work => work({ async query(sql, [, key]) {
    const releasing = sql.includes('pg_advisory_unlock_shared')
    lockEvents.push([releasing ? 'unlock' : 'lock', JSON.parse(key)])
    return [releasing ? { released: true } : { locked: available }]
  } }) }
  const coordinated = createMockServices({
    stockPreparationSqlServerRuntime: { async run() { lockEvents.push(['run']); return { status: 'COMPLETED' } } },
  })
  const fenced = mountRoutes(coordinated.services, { writerActivity })
  const attempt = () => invoke(fenced.routes, 'POST', routePath, { body: { operationId: 'operation-4' }, user: admin, authenticatedTenantId: 'tenant-1' })
  const busy = await attempt()
  assert.equal(busy.statusCode, 409)
  assert.equal(busy.body.error.code, 'STOCK_PREPARATION_PROJECT_DELETE_BUSY')
  assert.deepEqual(lockEvents, [['lock', ['tenant-1', null]]])
  available = true
  lockEvents.length = 0
  assertOkResponse(await attempt(), 200)
  assert.deepEqual(lockEvents, [['lock', ['tenant-1', null]], ['run'], ['unlock', ['tenant-1', null]]])

  const nonAdmin = await invoke(routes, 'POST', routePath, {
    body: { operationId: 'operation-3' },
    user: {
      id: 'reader-1',
      permissions: ['integration:read'],
      tenantId: 'tenant-1',
    },
  })
  assert.equal(nonAdmin.statusCode, 403)
  assert.equal(calls.length, 1)
}

async function testC6AdapterBackedTargetLoadsWithCredentials() {
  // The C6 route loaded the SOURCE via getExternalSystemForAdapter but the TARGET via
  // getExternalSystem — the PUBLIC accessor, which STRIPS credentials. For targets served by
  // dataSourceWrites (SQL write-gated, multitable) that is correct and deliberate. For an
  // ADAPTER-BACKED target it is fatal: the K3 write source builds a real adapter, which then
  // throws K3_WISE_CREDENTIALS_MISSING before a single wire call.
  //
  // No existing test caught it: none used an adapter-backed target, AND the fixtures returned the
  // whole system from getExternalSystem — a mock more permissive than production. This asserts the
  // ACCESSOR CHOICE, which is the property, rather than a downstream symptom.
  const routesSrc = require('node:fs').readFileSync(HTTP_ROUTES_PATH, 'utf8')
  assert.ok(
    /ADAPTER_BACKED_C6_TARGET_KINDS\s*=\s*new Set\(\[K3_WISE_C6_WRITE_TARGET_KIND\]\)/.test(routesSrc),
    'the route must declare which C6 target kinds build an adapter',
  )
  assert.ok(
    /getExternalSystemForAdapter\(targetSystemScope\)/.test(routesSrc),
    'an adapter-backed C6 target must be re-loaded through the adapter-capable accessor',
  )
  // Both C6 handlers (dry-run and apply) must do it — one alone leaves apply broken.
  const reloads = (routesSrc.match(/getExternalSystemForAdapter\(targetSystemScope\)/g) || []).length
  assert.equal(reloads, 2, `both C6 handlers must re-load the target (found ${reloads})`)

  // Behavioural half: the selection logic the route performs, against a registry that strips
  // credentials exactly like production.
  const targetSystem = {
    id: 'k3_target', tenantId: 'tenant_1', kind: 'erp:k3-wise-webapi', role: 'target',
    status: 'active', config: { baseUrl: 'https://k3.example.test' },
    credentials: { username: 'u', password: 'p', acctId: 'A' },
  }
  const seen = []
  const registry = {
    async getExternalSystemForAdapter(input) { seen.push(['forAdapter', input.id]); return { ...targetSystem } },
    async getExternalSystem(input) { seen.push(['public', input.id]); return publicTargetView(targetSystem) },
  }
  const ADAPTER_BACKED = new Set(['erp:k3-wise-webapi'])
  const scope = { id: targetSystem.id, tenantId: 'tenant_1', workspaceId: null }
  let loaded = await registry.getExternalSystem(scope)
  assert.equal(loaded.credentials, undefined, 'precondition: the public accessor strips credentials')
  if (loaded && ADAPTER_BACKED.has(loaded.kind)) loaded = await registry.getExternalSystemForAdapter(scope)
  assert.ok(loaded.credentials, 'an adapter-backed C6 target MUST end up with credentials')

  // POSITIVE CONTROL — a dataSourceWrites target must NOT reach the credentialed accessor.
  const sqlTarget = { ...targetSystem, id: 'sql_target', kind: 'data-source:sql-write-gated' }
  const seen2 = []
  const registry2 = {
    async getExternalSystemForAdapter(input) { seen2.push(['forAdapter', input.id]); return { ...sqlTarget } },
    async getExternalSystem(input) { seen2.push(['public', input.id]); return publicTargetView(sqlTarget) },
  }
  let loaded2 = await registry2.getExternalSystem({ id: sqlTarget.id })
  if (loaded2 && ADAPTER_BACKED.has(loaded2.kind)) loaded2 = await registry2.getExternalSystemForAdapter({ id: sqlTarget.id })
  assert.equal(loaded2.credentials, undefined, 'a dataSourceWrites target stays config-only')
  assert.equal(seen2.some(([fn]) => fn === 'forAdapter'), false,
    'the credentialed accessor must NOT be reached for a non-adapter-backed target')
  console.log('  PASS  C6 adapter-backed target loads with credentials')
}

async function main() {
  const priorApplyDisabled = process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
  delete process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
  try {
  await testC6AdapterBackedTargetLoadsWithCredentials()
  await testTemplatesCrudRoutes()
  await testUnauthenticatedWriteRequestIsRejected()
  await testK3WiseCallAuditRouteIsAdminOnlyAndValuesFree()
  await testStockPreparationTargetProvisioningRoutes()
  await testStockPreparationOptionSyncRoute()
  await testStockPreparationErpMaterialSyncRoute()
  await testFieldOptionsSyncRoute()
  await testFieldOptionsSyncDisableMissing()
  await testTableActionRoutes()
  await testTableActionMvpPersistRoute()
  await testDirectMvpSyncPersistDiagnostics()
  await testLargeBomBackgroundExpansionJobRoutes()
  await testLargeBomLaneRefusesForeignProjectOnPlanStartAndRun()
  await testLargeBomBackgroundExpansionJobsSurviveDurableRouteRemount()
  await testLargeBomDurableStorageFailureIsValuesFree()
  await testLargeBomJobRunWiresRouteLoggerIntoFailedRunWarn()
  await testTableActionConflictPolicyRoutes()
  await testTableActionRoutesSupportExplicitBridgeSource()
  await testTableActionRoutesUseConfiguredSourceWorkspaceScope()
  await testTableActionTargetPreflightBeforeSourceAdapter()
  await testTableActionUnconfiguredFailsClosed()
  await testTemplatePreviewReferenceMappingResolution()
  await testTemplatePreviewLiveBulkRead()
  await testTemplatePreviewBulkReadGuards()
  await testStrictOrganizationAcrossRoutes()
  await testStrictOrganizationOfATenantlessPlatformAdmin()
  await testEverySourceReadNamesTheRequester()
  await testRunRoutesNameTheRequester()
  await testExternalWriteReadsBothSheetsForTheRequester()
  await testStockPreparationPullEntries()
  await testExternalSystemRoutes()
  await testReadSmokeRoute()
  await testReadSourceProbeRoute()
  await testReadSourceConfigRoutes()
  await testReadSourceConfiguredReadRoute()
  await testReadSourceResolverReadRoute()
  await testReadSourceCompositionRoutes()
  await testBridgeAgentChecklistRoutes()
  await testStockPreparationReadonlySourceRunRoutes()
  await testStockPreparationSourceRunRejectsUnapprovedConfig()
  await testStockPreparationSourceRunHonoursSystemStatus()
  await testStockPreparationSourceRunRejectsSystemKindMismatch()
  await testStockPreparationErpSourceRunAutoPersistOn()
  await testStockPreparationErpSourceRunAutoPersistSteering()
  await testStockPreparationErpSourceRunAutoPersistOffInert()
  await testStockPreparationTenantResolverScopes()
  await testStockPreparationPlmSourceRunAutoPersistOn()
  await testStockPreparationPlmSourceRunAutoPersistSteering()
  await testStockPreparationPlmSourceRunAutoPersistConfigGuard()
  await testStockPreparationPlmSourceRunAutoPersistLineStatus()
  await testStockPreparationPlmSourceRunAutoPersistOffInert()
  await testStockPreparationPlmSourceRunWriterCoordination()
  await testStockPreparationPlmSourceRunAutoPersistFailureIsCoarse()
  await testStockPreparationSqlServerSealedSnapshotInternalRoute()
  await testExternalSystemUpsertPreservesObjectSchema()
  await testExternalSystemTestPersistsFailureAndPreservesInactive()
  await testExternalSystemTestClearsErrorToActiveOnSuccess()
  await testExternalSystemTestSavesUnderMatchedScope()
  await testSqlBindingUpsertRequiresVerifiedTenantClaimWhenFlagOn()
  await testSqlBindingUpsertDerivesTenantFromPrincipalOnly()
  await testExternalSystemTestRequiresSavedSystem()
  await testExternalSystemTestOfASqlConnectionIsForItsOwner()
  await testExternalSystemTestRedactsAdapterResultSecrets()
  await testDiscoveryRoutes()
  await testDiscoveryObjectsRouteDoesNotDefaultTruncateAdapterObjects()
  await testDiscoveryRoutesRejectUnknownSystem()
  await testBridgeDanglingDataSourceMapsTo4xxNot500()
  await testDocumentTemplateValidation()
  await testPipelineRoutes()
  await testPipelineExternalWriteDryRunRoute()
  await testPipelineExternalWriteApplyRoute()
  await testPipelineExternalWriteApplyDerivesTenantFromAuthenticatedPrincipal()
  await testPipelineExternalWriteMultitableRoute()
  await testPipelineExternalWriteGovernedSheetRoute()
  await testPipelineRunGovernedSheetRefusalRoute()
  await testPipelineExternalWriteApplyTestFailureInjectionRoute()
  await testPipelineExternalWriteApplyPersistsDeadLetterAndProvenance()
  await testPipelineExternalWriteApplyDoesNotOverstateProvenancePersistence()
  await testPipelineExternalWriteDryRunPreflightFailsClosed()
  await testTemplatePreviewRoute()
  await testTemplatesDeriveRoute()
  await testStagingRoutes()
  await testRunAndDeadLetterRoutes()
  await testProvenanceReadRoute()
  await testRunProvenanceSubRoute()
  await testErrorResponseShape()
  await testTenantGuards()
  await testCursorStringGuard()
  await testSampleLimitCap()
  await testListOffsetCap()
  await testStockPreparationWritesRefuseWithoutAuditStore()
  await testStockPreparationMappingWritesRejectUnimplementedVersionPolicy()
  await testStockPreparationTenantScopedWriteSteeringHasNoEffect()
  await testStockPreparationStructureWriteSteeringHasNoEffect()
  await testStockPreparationWriteRejectsExplicitBaseId()
  await testStagingInstallSteeringHasNoEffect()

  console.log('http-routes: REST auth/list/upsert/run/dry-run/staging/replay tests passed')
  } finally {
    if (priorApplyDisabled === undefined) delete process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED
    else process.env.INTEGRATION_C6_WRITE_APPLY_DISABLED = priorApplyDisabled
  }
}

// W5b (#3890) P2-1: the headline fail-closed claim — WITHOUT the audit store every stock-prep write
// route refuses 501 AUDIT_STORE_UNAVAILABLE (gate fires BEFORE parsing/multitable access); WITH a
// fake store present the same call proceeds past the gate (fails later on a DIFFERENT dependency),
// proving the 501 comes from the audit gate specifically. Read routes stay unaffected.
async function testStockPreparationWritesRefuseWithoutAuditStore() {
  const { services } = createMockServices()
  delete services.stockPreparationAuditStore
  const { routes } = mountRoutes(services)
  const admin = { id: 'admin_1', tenantId: 'tenant_1', permissions: ['integration:admin'] }
  const writeCases = [
    ['POST', '/api/integration/stock-preparation/material-mappings/candidates/sync', { projectId: 'proj_1', defaultVersionPolicy: 'drawing_only' }],
    ['POST', '/api/integration/stock-preparation/material-mappings/confirm', { projectId: 'proj_1', mappingId: 'm1' }],
    ['POST', '/api/integration/stock-preparation/material-mappings/retire', { projectId: 'proj_1', mappingId: 'm1' }],
    ['POST', '/api/integration/stock-preparation/unit-conversions/confirm', { projectId: 'proj_1', conversionRuleId: 'r1' }],
    ['POST', '/api/integration/stock-preparation/unit-conversions/retire', { projectId: 'proj_1', conversionRuleId: 'r1' }],
    ['POST', '/api/integration/stock-preparation/generation/run', { projectId: 'proj_1' }],
    ['POST', '/api/integration/stock-preparation/exceptions/resolve', { projectId: 'proj_1', exceptionId: 'e1', resolutionAction: 'manual_hold' }],
    ['POST', '/api/integration/stock-preparation/exceptions/bulk-resolve', { projectId: 'proj_1', exceptionIds: ['e1'], resolutionAction: 'manual_hold' }],
  ]
  for (const [method, routePath, body] of writeCases) {
    const res = await invoke(routes, method, routePath, { user: admin, body })
    assert.equal(res.statusCode, 501, `${routePath} refuses without the audit store`)
    assert.equal(res.body.error.code, 'AUDIT_STORE_UNAVAILABLE', `${routePath} names the audit gate`)
  }
  // The trail read requires the store too.
  const listRes = await invoke(routes, 'GET', '/api/integration/stock-preparation/audit', { user: admin, query: {} })
  assert.equal(listRes.statusCode, 501)
  assert.equal(listRes.body.error.code, 'AUDIT_STORE_UNAVAILABLE')
  // A stock-prep READ route stays unaffected by the missing store.
  const readRes = await invoke(routes, 'GET', '/api/integration/stock-preparation/exceptions', { user: admin, query: { projectId: 'proj_1' } })
  assert.notEqual(readRes.body && readRes.body.error && readRes.body.error.code, 'AUDIT_STORE_UNAVAILABLE', 'read routes never consult the audit gate')
  // With a fake store present the gate passes: the SAME write call now fails on a DIFFERENT
  // dependency (multitable API absent in this fixture) — never on the audit gate.
  const appended = []
  services.stockPreparationAuditStore = {
    async append(entry) { appended.push(entry) },
    async list() { return { rowCount: 0, entries: [] } },
  }
  const { routes: routesWithStore } = mountRoutes(services)
  const res2 = await invoke(routesWithStore, 'POST', '/api/integration/stock-preparation/material-mappings/retire', { user: admin, body: { projectId: 'proj_1', mappingId: 'm1' } })
  assert.notEqual(res2.body && res2.body.error && res2.body.error.code, 'AUDIT_STORE_UNAVAILABLE', 'with the store present the gate opens')
}

// OD2 round-1 hardening: the mapping candidate-sync and confirm routes surface the module's
// fail-closed version-policy gate — an UNIMPLEMENTED value (the reserved category_rule and junk
// alike; the guard is allowlist-shaped) => 422 STOCK_PREPARATION_VERSION_POLICY_UNSUPPORTED with
// ONLY the field NAME in details (values-free). Positive control: the SAME sync call with an
// implemented policy proceeds PAST the policy gate and fails on a different dependency (the empty
// batch fixture), proving the 422 comes from the policy gate specifically.
async function testStockPreparationMappingWritesRejectUnimplementedVersionPolicy() {
  const admin = { id: 'admin_1', tenantId: 'tenant_1', permissions: ['integration:admin'] }
  const setup = () => {
    const { services } = createMockServices()
    services.stockPreparationAuditStore = { async append() {}, async list() { return { rowCount: 0, entries: [] } } }
    const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
    const records = createTableActionRecordsApi()
    const { routes } = mountRoutes(services, { provisioningApi: provisioning.api, recordsApi: records.recordsApi })
    return { routes, records }
  }
  for (const unimplementedPolicy of ['category_rule', 'totally_bogus']) {
    // Candidate-sync: body defaultVersionPolicy (OD2: required per request, no server default).
    const sync = setup()
    const syncRes = await invoke(sync.routes, 'POST', '/api/integration/stock-preparation/material-mappings/candidates/sync', {
      user: admin,
      body: { projectId: 'proj_1', defaultVersionPolicy: unimplementedPolicy },
    })
    assert.equal(syncRes.statusCode, 422, `candidate-sync refuses the unimplemented policy`)
    assert.equal(syncRes.body.error.code, 'STOCK_PREPARATION_VERSION_POLICY_UNSUPPORTED')
    assert.deepEqual({ ...syncRes.body.error.details }, { field: 'defaultVersionPolicy' }, 'details carry ONLY the field name')
    assert.equal(String(syncRes.body.error.message).includes(unimplementedPolicy), false, 'message is values-free')
    assert.equal(sync.records.calls.filter(([name]) => name === 'createRecord').length, 0, 'refusal happens before any write')

    // Confirm create-mode: mapping.versionPolicy.
    const confirm = setup()
    const confirmRes = await invoke(confirm.routes, 'POST', '/api/integration/stock-preparation/material-mappings/confirm', {
      user: admin,
      body: { projectId: 'proj_1', mapping: { plmDrawingNo: 'D', erpMaterialCode: 'C', erpMaterialInternalId: 'I', versionPolicy: unimplementedPolicy } },
    })
    assert.equal(confirmRes.statusCode, 422, `confirm create-mode refuses the unimplemented policy`)
    assert.equal(confirmRes.body.error.code, 'STOCK_PREPARATION_VERSION_POLICY_UNSUPPORTED')
    assert.deepEqual({ ...confirmRes.body.error.details }, { field: 'versionPolicy' }, 'details carry ONLY the field name')
    assert.equal(String(confirmRes.body.error.message).includes(unimplementedPolicy), false, 'message is values-free')
    assert.equal(confirm.records.calls.filter(([name]) => name === 'createRecord').length, 0, 'refusal happens before any write')
  }
  // Positive control: an implemented policy passes the policy gate (it then fails on the EMPTY
  // batch fixture — a DIFFERENT, non-policy error — never on the policy gate).
  const control = setup()
  const controlRes = await invoke(control.routes, 'POST', '/api/integration/stock-preparation/material-mappings/candidates/sync', {
    user: admin,
    body: { projectId: 'proj_1', defaultVersionPolicy: 'drawing_only' },
  })
  assert.notEqual(
    controlRes.body.error && controlRes.body.error.code,
    'STOCK_PREPARATION_VERSION_POLICY_UNSUPPORTED',
    'implemented policy passes the policy gate',
  )
}

// GHSA (private) step 1: a tenant-scoped WRITE route must derive its write target from the AUTHENTICATED
// principal only. A tenant_1 admin that tries to steer the write to another tenant — via a body tenantId,
// a ?tenantId= query param, OR a projectId shaped like another tenant's staging project
// (tenant_evil:integration-core) — has ZERO side effect: every staging resolution (findObjectSheet) still
// targets tenant_1's own `tenant_1:integration-core`, never tenant_evil's.
async function testStockPreparationTenantScopedWriteSteeringHasNoEffect() {
  const admin = { id: 'admin_1', tenantId: 'tenant_1', permissions: ['integration:admin'] }
  // Representative step-1 write routes with a body that reaches the staging resolution (findObjectSheet).
  const routesUnderTest = [
    ['/api/integration/stock-preparation/material-mappings/candidates/sync', { projectId: 'proj_1', defaultVersionPolicy: 'drawing_only' }],
    ['/api/integration/stock-preparation/generation/run', { projectId: 'proj_1' }],
    ['/api/integration/stock-preparation/exceptions/resolve', { projectId: 'proj_1', exceptionId: 'e1', resolutionAction: 'manual_hold' }],
  ]
  // Three steering shapes: body tenantId, query tenantId, projectId = another tenant's staging project.
  const steerings = [
    { label: 'body tenantId', body: { tenantId: 'tenant_evil' }, query: {} },
    { label: 'query tenantId', body: {}, query: { tenantId: 'tenant_evil' } },
    { label: 'projectId=tenant_evil:integration-core', body: { projectId: 'tenant_evil:integration-core' }, query: {} },
  ]
  for (const [routePath, baseBody] of routesUnderTest) {
    for (const steer of steerings) {
      const { services } = createMockServices()
      services.stockPreparationAuditStore = { async append() {}, async list() { return { rowCount: 0, entries: [] } } }
      const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
      const records = createTableActionRecordsApi()
      const { routes } = mountRoutes(services, { provisioningApi: provisioning.api, recordsApi: records.recordsApi })
      await invoke(routes, 'POST', routePath, { user: admin, body: { ...baseBody, ...steer.body }, query: steer.query })
      const targeted = findCalls(provisioning.calls, 'findObjectSheet').map(([, inp]) => inp.projectId)
      assert.ok(targeted.length > 0, `${routePath} [${steer.label}] reached staging resolution`)
      assert.ok(
        targeted.every((pid) => pid === 'tenant_1:integration-core'),
        `${routePath} [${steer.label}] resolves staging to the AUTHENTICATED tenant (got ${JSON.stringify([...new Set(targeted)])})`,
      )
      assert.ok(
        !targeted.some((pid) => String(pid).includes('tenant_evil')),
        `${routePath} [${steer.label}] never resolves staging to the steered tenant`,
      )
    }
  }
}

// GHSA-m6qv-2rpf-q7mh step-1 FOLLOW-UP (owner re-review P1): the step-1 sweep covered only the 10
// business-ROW write handlers. These SIX additional handlers are the same class — they also derive the
// tenant/target from the REQUEST (a tenantless platform admin can select a read tenant, and
// resolveIntegrationStagingProjectId returns a request "X:integration-core" projectId VERBATIM) — but
// they write STRUCTURE (bases/tables) or FIELD METADATA rather than rows. Same two vectors, same fix.
//
// The assertion is deliberately BROAD: no provisioning call of ANY method may carry a projectId that
// mentions the steered tenant. That covers ensureObject/findObjectSheet/patch alike, so a handler that
// reaches the target through a different provisioning method is still caught.
async function testStockPreparationStructureWriteSteeringHasNoEffect() {
  const admin = { id: 'admin_1', tenantId: 'tenant_1', permissions: ['integration:admin'] }
  const routesUnderTest = [
    ['/api/integration/stock-preparation/target/ensure', {}],
    ['/api/integration/stock-preparation/sandbox-target/ensure', { label: 'probe' }],
    ['/api/integration/stock-preparation/options/sync', {}],
    ['/api/integration/stock-preparation/mvp/ensure', {}],
    ['/api/integration/stock-preparation/mvp/repair', {}],
    ['/api/integration/stock-preparation/mvp/options/sync', {}],
    ['/api/integration/field-options/sync', { presetId: 'stock-preparation-v1' }],
  ]
  const steerings = [
    { label: 'body tenantId', body: { tenantId: 'tenant_evil' }, query: {} },
    { label: 'query tenantId', body: {}, query: { tenantId: 'tenant_evil' } },
    { label: 'projectId=tenant_evil:integration-core', body: { projectId: 'tenant_evil:integration-core' }, query: {} },
  ]
  let reached = 0
  for (const [routePath, baseBody] of routesUnderTest) {
    const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
    const { routes } = mountRoutes(createMockServices().services, { provisioningApi: provisioning.api })
    for (const carrier of ['body', 'query', 'params']) {
      for (const tenantId of [42, false, {}, []]) {
        const request = { user: admin, body: { ...baseBody }, query: {}, params: {} }
        request[carrier].tenantId = tenantId
        const res = await invoke(routes, 'POST', routePath, request)
        if (routePath.endsWith('/repair') && res.statusCode === 400) {
          assert.match(res.body.error.code, /^STOCK_PREPARATION_MVP_REPAIR_(STEERING_NOT_ALLOWED|REQUEST_INVALID)$/)
        } else {
          assert.equal(res.statusCode, 403, routePath + ' ' + carrier)
          assert.equal(res.body.error.code, 'OPERATOR_SCOPE_TENANT_MISMATCH')
        }
        assert.equal(provisioning.calls.length, 0)
      }
    }
    for (const steer of steerings) {
      const { services } = createMockServices()
      services.stockPreparationAuditStore = { async append() {}, async list() { return { rowCount: 0, entries: [] } } }
      const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: true })
      const records = createTableActionRecordsApi()
      const { routes } = mountRoutes(services, { provisioningApi: provisioning.api, recordsApi: records.recordsApi })
      await invoke(routes, 'POST', routePath, { user: admin, body: { ...baseBody, ...steer.body }, query: steer.query })
      // Every projectId this request caused the provisioning layer to touch, whatever the method.
      const touched = provisioning.calls
        .map(([, inp]) => inp && inp.projectId)
        .filter((pid) => typeof pid === 'string')
      reached += touched.length
      assert.ok(
        !touched.some((pid) => pid.includes('tenant_evil')),
        `${routePath} [${steer.label}] must never touch the steered tenant's project (got ${JSON.stringify([...new Set(touched)])})`,
      )
      assert.ok(
        touched.every((pid) => pid === 'tenant_1:integration-core' || !pid.includes(':integration-core')),
        `${routePath} [${steer.label}] staging target must be the AUTHENTICATED tenant's (got ${JSON.stringify([...new Set(touched)])})`,
      )
    }
  }
  // POSITIVE CONTROL: if no route reached the provisioning layer at all, the assertions above are
  // vacuous (all-fail-closed green) — this suite would "pass" while proving nothing.
  assert.ok(reached > 0, 'at least one structure-write route must reach the provisioning layer (else the steering assertions are vacuous)')
}

// GHSA-m6qv-2rpf-q7mh step-1 follow-up (owner decision A): a WRITE request carrying an explicit baseId
// must be REJECTED fail-closed (400) BEFORE any provisioning call — baseId is a third steering axis
// (host writes meta_sheets.base_id verbatim, no base-ownership check). RED against the pre-decision-A
// code (which forwarded input.baseId into provisioning); GREEN after.
async function testStockPreparationWriteRejectsExplicitBaseId() {
  const admin = { id: 'admin_1', tenantId: 'tenant_1', permissions: ['integration:admin'] }
  const routesUnderTest = [
    ['/api/integration/stock-preparation/target/ensure', {}],
    ['/api/integration/stock-preparation/sandbox-target/ensure', { objectId: 'obj1', label: 'x' }],
    ['/api/integration/stock-preparation/mvp/ensure', {}],
    ['/api/integration/stock-preparation/mvp/repair', {}],
  ]
  for (const [routePath, baseBody] of routesUnderTest) {
    const { services } = createMockServices()
    services.stockPreparationAuditStore = { async append() {}, async list() { return { rowCount: 0, entries: [] } } }
    const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: false })
    const records = createTableActionRecordsApi()
    const { routes } = mountRoutes(services, { provisioningApi: provisioning.api, recordsApi: records.recordsApi })
    const res = await invoke(routes, 'POST', routePath, { user: admin, body: { ...baseBody, baseId: 'base_of_tenant_evil' }, query: {} })
    assert.equal(res.statusCode, 400, `${routePath} must reject an explicit baseId with 400 (got ${res.status})`)
    assert.equal(res.body && res.body.error && res.body.error.code, 'STOCK_PREPARATION_BASE_ID_NOT_ALLOWED', `${routePath} must fail with STOCK_PREPARATION_BASE_ID_NOT_ALLOWED`)
    assert.equal(provisioning.calls.length, 0, `${routePath} must fail-closed BEFORE any provisioning call (got ${provisioning.calls.length})`)
  }
  // Control: WITHOUT an explicit baseId the same routes are NOT rejected on that ground (they proceed to
  // provisioning / validation) — proving the reject keys on the explicit baseId, not on the route itself.
  const { services } = createMockServices()
  services.stockPreparationAuditStore = { async append() {}, async list() { return { rowCount: 0, entries: [] } } }
  const provisioning = createStockPreparationTargetProvisioningApi({ sheetExists: false })
  const records = createTableActionRecordsApi()
  const { routes } = mountRoutes(services, { provisioningApi: provisioning.api, recordsApi: records.recordsApi })
  const ok = await invoke(routes, 'POST', '/api/integration/stock-preparation/target/ensure', { user: admin, body: {}, query: {} })
  assert.notEqual(ok.body && ok.body.error && ok.body.error.code, 'STOCK_PREPARATION_BASE_ID_NOT_ALLOWED', 'no explicit baseId must NOT trip the baseId reject')
}

// GHSA-m6qv step-1 follow-up (owner P1): stagingInstall must not be steerable by a request
// tenant/projectId/baseId. RED against the pre-fix inline derivation (resolveTenantId(req, body) +
// request projectId passthrough + request baseId), GREEN after.
async function testStagingInstallSteeringHasNoEffect() {
  const admin = { id: 'admin_1', tenantId: 'tenant_1', permissions: ['integration:admin', 'integration:write'] }
  // baseId steering -> hard 400 before provisioning, from EITHER the body OR the query string (the query
  // is a distinct vector: stagingInstall read baseId from firstString(body.baseId, query.baseId)).
  for (const where of [
    { label: 'body', body: { baseId: 'base_of_tenant_evil', workspaceId: 'w1' }, query: {} },
    { label: 'query', body: { workspaceId: 'w1' }, query: { baseId: 'base_of_tenant_evil' } },
  ]) {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/staging/install', { user: admin, body: where.body, query: where.query })
    assert.equal(res.statusCode, 400, `stagingInstall must reject an explicit baseId (${where.label})`)
    assert.equal(res.body && res.body.error && res.body.error.code, 'STOCK_PREPARATION_BASE_ID_NOT_ALLOWED', `stagingInstall baseId reject code (${where.label})`)
    assert.equal(findCalls(calls, 'installStaging').length, 0, `stagingInstall must fail-closed before installStaging (${where.label})`)
  }
  // tenant + projectId steering -> resolved to the AUTHENTICATED tenant, never tenant_evil.
  for (const steer of [{ tenantId: 'tenant_evil' }, { projectId: 'tenant_evil:integration-core' }, { projectId: 'tenant_evil:plugin-integration-core' }]) {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/staging/install', { user: admin, body: { workspaceId: 'w1', ...steer }, query: {} })
    assert.equal(res.statusCode, 201, `stagingInstall proceeds for ${JSON.stringify(steer)}`)
    const installed = findCall(calls, 'installStaging')[1]
    assert.equal(installed.tenantId, 'tenant_1', `stagingInstall resolves tenant to the authenticated principal (got ${installed.tenantId})`)
    assert.equal(installed.projectId, 'tenant_1:integration-core', `stagingInstall pins the staging project to the authenticated tenant (got ${installed.projectId})`)
    assert.ok(!String(installed.projectId).includes('tenant_evil'), 'stagingInstall never resolves to the steered tenant')
  }
}

main().catch((err) => {
  console.error('http-routes FAILED')
  console.error(err)
  process.exit(1)
})

// --- test-connection persists under the ROW's scope, not the caller's workspace hint ------------
//
// #5471 let the by-id reads fall back from a workspace hint to the same tenant's tenant-wide row.
// The test-connection route then wrote its status update under the REQUEST scope, missed
// `findExisting` (writes are exact-scope by design) and took the INSERT branch: "connectionId is
// required" for a canonical SQL binding, a duplicate-id insert for everything else. The write must
// land on the row that was actually read.
async function testExternalSystemTestSavesUnderMatchedScope() {
  // (a) Mock registry: the loaded system is tenant-wide (workspaceId null) while the request
  //     carries a workspace hint. The write must use the row's scope.
  const { calls, services } = createMockServices({
    externalSystemRegistry: {
      async getExternalSystemForAdapter(input) {
        calls.push(['getExternalSystemForAdapter', input])
        return {
          id: input.id,
          tenantId: input.tenantId,
          workspaceId: null,
          projectId: null,
          name: 'Tenant-wide ERP',
          kind: 'erp',
          role: 'target',
          status: 'error',
          credentials: { bearerToken: 'secret-token' },
        }
      },
    },
    adapterRegistry: {
      createAdapter(input) {
        calls.push(['createAdapter', input])
        return {
          async testConnection() {
            calls.push(['testConnection'])
            return { ok: true, status: 200 }
          },
        }
      },
    },
  })
  const { routes } = mountRoutes(services)
  const res = await invoke(routes, 'POST', '/api/integration/external-systems/:id/test', {
    user: WRITE_USER,
    params: { id: 'sys_tenant_wide' },
    query: { workspaceId: 'workspace_1' },
  })
  assertOkResponse(res, 200)
  assert.equal(findCall(calls, 'getExternalSystemForAdapter')[1].workspaceId, 'workspace_1',
    'the read still carries the caller hint — the registry owns the fallback decision')
  const saved = findCall(calls, 'upsertExternalSystem')[1]
  assert.equal(saved.workspaceId, null, 'the status write targets the row\'s own (tenant-wide) scope, not the hint')
  assert.equal(saved.tenantId, 'tenant_1')
  assert.equal(saved.id, 'sys_tenant_wide')
  assert.equal(saved.status, 'active')

  // (b) Real registry round trip over an in-memory db: read via hint -> test -> save lands on the
  //     SAME row, with no duplicate insert, for both failure shapes the bug produced (an HTTP row and
  //     a canonical SQL binding).
  const { createExternalSystemRegistry } = require(path.join(__dirname, '..', 'lib', 'external-systems.cjs'))
  const { createConnectionResolver } = require(path.join(__dirname, '..', 'lib', 'connection-resolver.cjs'))
  const rows = []
  const matchesWhere = (row, where) => Object.entries(where || {}).every(([key, value]) => {
    if (value === null || value === undefined) return row[key] === null || row[key] === undefined
    return row[key] === value
  })
  const db = {
    async selectOne(table, where) { return rows.find((row) => matchesWhere(row, where)) || null },
    async insertOne(table, row) { const stored = { ...row, created_at: '2026-09-01T00:00:00.000Z', updated_at: '2026-09-01T00:00:00.000Z' }; rows.push(stored); return [stored] },
    async updateRow(table, set, where) { const row = rows.find((candidate) => matchesWhere(candidate, where)); if (!row) return []; Object.assign(row, set, { updated_at: '2026-09-01T01:00:00.000Z' }); return [row] },
    async select(table, options = {}) { return rows.filter((row) => matchesWhere(row, options.where || {})) },
    async countRows(table, where) { return rows.filter((row) => matchesWhere(row, where)).length },
    async deleteRows(table, where) { const before = rows.length; for (let i = rows.length - 1; i >= 0; i -= 1) { if (matchesWhere(rows[i], where)) rows.splice(i, 1) } return before - rows.length },
  }
  const credentialStore = {
    source: 'host-security',
    format: 'enc',
    async encrypt(value) { return `enc:${Buffer.from(value, 'utf8').toString('base64')}` },
    async decrypt(value) { return Buffer.from(value.slice(4), 'base64').toString('utf8') },
    async fingerprint(value) { return `fp_${Buffer.from(value).toString('hex').slice(0, 13)}` },
  }
  const registry = createExternalSystemRegistry({
    db,
    credentialStore,
    idGenerator: () => 'unused',
    // The REAL resolver over a stub host facade, so the canonical SQL binding takes the production
    // producer path (cloneBinding/adapterBinding spreads) before the route persists the result.
    connectionResolver: createConnectionResolver({
      facade: {
        async resolveConnectionRegistration(id, context) {
          return { id, tenantId: context.tenantId, type: 'sqlserver', scopeKind: 'private' }
        },
      },
    }),
  })
  const base = {
    tenant_id: 'tenant_1',
    workspace_id: null,
    project_id: null,
    role: 'source',
    credentials_encrypted: null,
    capabilities: {},
    status: 'error',
    last_tested_at: null,
    last_error: 'previous failure',
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-09-01T00:00:00.000Z',
  }
  rows.push(
    { ...base, id: 'sys_http_tw', name: 'Tenant-wide HTTP', kind: 'http', config: { baseUrl: 'https://tenant-wide.example.test' } },
    { ...base, id: 'sys_sql_tw', name: 'Tenant-wide SQL', kind: 'data-source:sql-readonly', connection_id: 'connection_1', legacy_connection_fallback_eligible: false, config: { schema: 'dbo' } },
  )
  const { services: realServices } = createMockServices({
    externalSystemRegistry: registry,
    adapterRegistry: {
      createAdapter() {
        return { async testConnection() { return { ok: true, status: 200 } } }
      },
    },
  })
  const { routes: realRoutes } = mountRoutes(realServices)
  for (const id of ['sys_http_tw', 'sys_sql_tw']) {
    const roundTrip = await invoke(realRoutes, 'POST', '/api/integration/external-systems/:id/test', {
      user: WRITE_USER,
      params: { id },
      query: { workspaceId: 'workspace_1' },
    })
    assertOkResponse(roundTrip, 200)
    assert.equal(roundTrip.body.data.ok, true, `${id}: the connection test itself succeeds`)
    const stored = rows.filter((row) => row.id === id)
    assert.equal(stored.length, 1, `${id}: no duplicate row was inserted under the hint scope`)
    assert.equal(stored[0].workspace_id, null, `${id}: the row keeps its tenant-wide scope`)
    assert.equal(stored[0].status, 'active', `${id}: the tested status landed on the row that was read`)
    assert.equal(stored[0].last_error, null, `${id}: a successful test clears the previous error`)
    assert.ok(typeof stored[0].last_tested_at === 'string' && !Number.isNaN(Date.parse(stored[0].last_tested_at)), `${id}: last_tested_at was recorded`)
  }
  assert.equal(rows.find((row) => row.id === 'sys_sql_tw').connection_id, 'connection_1',
    'the canonical SQL binding keeps its connection_id through a status-only update')
  assert.equal(rows.length, 2, 'exactly the two seeded rows remain')
}

// W4 (MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED) applied to the canonical SQL-binding write path:
// `POST /api/integration/external-systems` with `kind: 'data-source:sql-readonly'` calls
// `scopedAuthenticatedWriteInput` -> `resolveAuthenticatedWriteTenantId` -> `resolveAuthUserTenantId`,
// which resolves the tenant from `user.tenantId` and then hands it to `assertVerifiedTenantClaim`.
// With the flag OFF (default, tested in (d) below) that assertion is a no-op and `user.tenantId` is
// trusted outright — including a value the jwt-middleware only put there because a claimless-token
// caller sent an `x-tenant-id` header. With the flag ON (a)-(c) below, a write whose tenant cannot be
// traced to `req.authenticatedTenantId` (the VERIFIED token claim) is refused before
// `upsertExternalSystem` is ever called.
// Shared by the W4 tests below: run `fn` with the flag in a known state and restore it exactly.
const TENANT_CLAIM_FLAG = 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED'

/** Run `fn` with the flag in a known state, and leave the environment exactly as it was found. */
async function withTenantClaimFlag(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, TENANT_CLAIM_FLAG)
  const previous = process.env[TENANT_CLAIM_FLAG]
  if (value === null) delete process.env[TENANT_CLAIM_FLAG]
  else process.env[TENANT_CLAIM_FLAG] = value
  try {
    return await fn()
  } finally {
    if (had) process.env[TENANT_CLAIM_FLAG] = previous
    else delete process.env[TENANT_CLAIM_FLAG]
  }
}

async function testSqlBindingUpsertRequiresVerifiedTenantClaimWhenFlagOn() {

  // Same shape as the `canonicalSqlBody` fixture above — no credentials in the body. `config` carries
  // no private key (the only one for this kind is `lookupProjection`), so `hasPrivateConfigMutation`
  // returns FALSE and the route takes the integration:write `data-source:sql-readonly` branch, not the
  // admin private-config branch.
  const SQL_BINDING_BODY = {
    id: 'sys_sql_tenant_claim_probe',
    workspaceId: 'workspace_1',
    name: 'Tenant claim probe SQL source',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    connectionId: 'connection_1',
    config: { schema: 'dbo' },
  }

  // (a) Flag ON. `user.tenantId` is header-filled ('attacker-tenant', simulating a claimless token
  //     whose x-tenant-id header the middleware copied onto the user object) and the request also
  //     echoes that tenant on the query string. `authenticatedTenantId` is named explicitly as
  //     `undefined` so `invoke()` passes NO verified claim through, rather than applying its
  //     claim-bearing-token default. The write must be refused before the registry is ever reached.
  await withTenantClaimFlag('true', async () => {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: { ...TENANTLESS_ADMIN, tenantId: 'attacker-tenant' },
      authenticatedTenantId: undefined,
      query: { tenantId: 'attacker-tenant' },
      body: SQL_BINDING_BODY,
    })
    assertErrorResponse(res, [403])
    assert.equal(res.body.error.code, 'OPERATOR_SCOPE_TENANT_REQUIRED',
      'a sql-readonly binding write from a claimless caller is refused once the tenant-claim door is on')
    assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0,
      'the write never reaches the registry when the tenant claim is missing')
  })

  // (b) Flag ON. A real verified token: `authenticatedTenantId` names the claim explicitly and it
  //     agrees with the carried `user.tenantId` (which is what jwt-middleware produces for a
  //     claim-bearing token). The write proceeds and persists under that tenant.
  await withTenantClaimFlag('true', async () => {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: { ...ADMIN_USER },
      authenticatedTenantId: 'tenant_1',
      body: SQL_BINDING_BODY,
    })
    assertOkResponse(res, 201)
    const saved = findCall(calls, 'upsertExternalSystem')[1]
    assert.equal(saved.tenantId, 'tenant_1', 'a verified-claim caller authors the binding under its own tenant')
  })

  // (c) Flag ON. `authenticatedTenantId` ('tenant_2') is named explicitly and disagrees with
  //     `user.tenantId` ('tenant_1'). Traced against `assertVerifiedTenantClaim`: its SECOND check
  //     (`carried && carried !== claimed`) refuses with OPERATOR_SCOPE_TENANT_CONTRADICTED. The third
  //     check (resolved tenant vs. claim, OPERATOR_SCOPE_TENANT_MISMATCH) is structurally UNREACHABLE
  //     from this call site — `resolveAuthUserTenantId` passes the very `user.tenantId` the second
  //     check already compared. Note the repo's own jwt-middleware cannot produce carried != claimed
  //     (it derives the claim from `user.tenantId` BEFORE the header fill, which only runs when that
  //     field is empty); this sub-case pins the guard's defense in depth against any other producer.
  await withTenantClaimFlag('true', async () => {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: { ...ADMIN_USER },
      authenticatedTenantId: 'tenant_2',
      body: SQL_BINDING_BODY,
    })
    assertErrorResponse(res, [403])
    assert.equal(res.body.error.code, 'OPERATOR_SCOPE_TENANT_CONTRADICTED',
      'a carried tenant that disagrees with the verified claim is refused before any mismatch check runs')
    assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0,
      'the write never reaches the registry when the carried tenant contradicts the claim')
  })

  // (d) Flag OFF (the default). THE SAME claimless + header-echoed request as (a) — but this records
  //     the CURRENT, deliberately staged pre-cutover posture: with the door shut, `user.tenantId` is
  //     trusted outright and the write succeeds under the header-filled tenant. This is exactly what
  //     the flag exists to narrow (see its own comment in http-routes.cjs). If this assertion ever
  //     needs to change — i.e. the default flips to ON — that must be a DELIBERATE edit to this test,
  //     not a silent side effect of some other change.
  await withTenantClaimFlag(null, async () => {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: { ...TENANTLESS_ADMIN, tenantId: 'attacker-tenant' },
      authenticatedTenantId: undefined,
      query: { tenantId: 'attacker-tenant' },
      body: SQL_BINDING_BODY,
    })
    assertOkResponse(res, 201)
    const saved = findCall(calls, 'upsertExternalSystem')[1]
    assert.equal(saved.tenantId, 'attacker-tenant',
      'W4 OFF (default staged posture): a header-filled tenant is trusted outright — narrowing this is the flag\'s entire purpose')
  })
}

// --- SQL-binding upsert derives its tenant from the PRINCIPAL on both branches ------------------
//
// Independent of the W4 door: the two branches that persist a `data-source:sql-readonly` row (the
// admin private-config branch and the integration:write canonical branch) both go through
// `scopedAuthenticatedWriteInput`, never `scopedInput`. The difference is load-bearing:
// `resolveTenantId` (behind `scopedInput`) honors a REQUEST-supplied tenant for a tenantless platform
// admin, while `resolveAuthUserTenantId` fail-closes on it. A mutant that downgrades either branch to
// `scopedInput` would let a tenantless platform admin author a SQL binding into any tenant it names.
async function testSqlBindingUpsertDerivesTenantFromPrincipalOnly() {
  const body = {
    id: 'sys_sql_principal_probe',
    workspaceId: 'workspace_1',
    name: 'Principal-only tenant probe SQL source',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    connectionId: 'connection_1',
    config: { schema: 'dbo' },
  }

  // (e) Flag OFF (default). A tenantless platform admin names a target tenant on the body AND the
  //     query. The canonical (integration:write) branch must refuse 400 TENANT_REQUIRED with no
  //     write — this is the assertion that pins `scopedAuthenticatedWriteInput` on that branch.
  {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: TENANTLESS_ADMIN,
      query: { tenantId: 'tenant_other' },
      body: { ...body, tenantId: 'tenant_other' },
    })
    assertErrorResponse(res, [400])
    assert.equal(res.body.error.code, 'TENANT_REQUIRED',
      'a tenantless platform admin cannot steer a canonical SQL binding into a request-named tenant')
    assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'no write reaches the registry')
  }

  // (e2) A tenant-bound admin carrying a DIFFERENT explicit tenant is refused as a mismatch, not
  //      silently re-scoped.
  {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: ADMIN_USER,
      authenticatedTenantId: 'tenant_1',
      body: { ...body, tenantId: 'tenant_other' },
    })
    assertErrorResponse(res, [403])
    assert.equal(res.body.error.code, 'TENANT_MISMATCH', 'an explicit tenant that contradicts the principal is refused')
    assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'no write reaches the registry')
  }

  // (f) The OTHER entry to the same row: a body whose config carries the private `lookupProjection`
  //     key takes the admin private-config branch first. With the W4 door ON and a claimless caller,
  //     that branch must refuse exactly like the canonical one.
  await withTenantClaimFlag('true', async () => {
    const { calls, services } = createMockServices()
    const { routes } = mountRoutes(services)
    const res = await invoke(routes, 'POST', '/api/integration/external-systems', {
      user: { ...TENANTLESS_ADMIN, tenantId: 'attacker-tenant' },
      authenticatedTenantId: undefined,
      body: { ...body, config: { schema: 'dbo', lookupProjection: { object: 'dbo.Item', keyFields: ['id'] } } },
    })
    assertErrorResponse(res, [403])
    assert.equal(res.body.error.code, 'OPERATOR_SCOPE_TENANT_REQUIRED',
      'the private-config branch is behind the same tenant-claim door')
    assert.equal(findCalls(calls, 'upsertExternalSystem').length, 0, 'no write reaches the registry')
  })
}

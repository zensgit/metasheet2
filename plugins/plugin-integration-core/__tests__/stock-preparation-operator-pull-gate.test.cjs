'use strict'

const freshProjectWriteLock = () => require('./support/stock-preparation-project-write-lock-kit.cjs').createInMemoryProjectWriteLock({ timers: 'real' }).lock

// 拉取人员拉数据 — THE PULL GATE SPLIT (was 一线自己拉数据), across the routes it touches.
//
// THE RULING, AND ITS REVERSAL. The owner first ruled that a floor operator may self-serve the PLM
// pull. Round-1 moved dry-run and apply onto the operator tier (operate ∧ read); round-2 (decision
// C13, #5460) additionally moved reconcile, because leaving it admin-only put an operator whose
// plan had human-confirm rows into a closed loop (see below); the large-BOM background channel
// followed (P-07). On 2026-10-08 the owner REVERSED the tier (ADR
// adr-stock-prep-project-sheets-20261008 addendum A; register R-33): the floor fills the sheet and
// decides held rows but does NOT pull — pulling belongs to the 拉取人员, a holder of
// `stock-prep:pull` on top of operate and read. The split's routes and its shape did not change;
// the tier it admits did. What NO round moved is mvp-persist, which R-11(b) names as owner-level:
//
//   dry-run     was integration:read        -> ALSO stock-prep pull ∧ operate ∧ read, for ONE action id
//   apply       was integration:write       -> ALSO stock-prep pull ∧ operate ∧ read, for ONE action id
//   reconcile   requireAccess(req, 'admin') -> ALSO stock-prep pull ∧ operate ∧ read, for ONE action id (round-2 C13)
//   mvp-persist requireAccess(req, 'admin')  UNCHANGED
//
// NAMING. `PULLER` below is the 拉取人员 (read + operate + pull) and is the actor every admission
// case runs as. `OPERATOR` is the floor operator (read + operate, NO pull) and is now a REFUSED
// actor everywhere in this file — P-14 is the block that pins the reversal route by route.
//
// WHAT THIS SUITE EXISTS TO CATCH. A gate split is the easiest change in this repository to get
// silently wrong, because the routes it touches are GENERIC — `/table-actions/:actionId/...`
// serves every table action there is. So the assertions below are not "the operator can pull"; they
// are:
//
//   P-01 the operator reaches dry-run and apply, for the pull-bom action id.
//   P-02 the operator is ADMITTED for reconcile (round-2 C13) and REFUSED mvp-persist — the one
//        route that stayed admin-only, stayed.
//   P-03 the split is SCOPED TO ONE ACTION ID. The same operator, on any other actionId, is refused
//        exactly as before — the widening is not a wildcard over the table-action namespace.
//   P-04 NOBODY ELSE GAINS ANYTHING. The legacy tiers admit exactly whom they admitted; a caller
//        holding neither the legacy tier nor the operator tier is still refused; and an orphan
//        `stock-prep:operate` without `stock-prep:read` confers nothing, because the operator tier
//        is a CONJUNCTION.
//   P-05 the decision is a pure function of (permissions, actionId) and is exported, so the web
//        mirror can be asserted byte-equal against it rather than re-deriving the rule.
//   P-06 THE OPERATOR BRANCH VERIFIES ITS TENANT. These routes resolve their tenant with
//        `resolveTenantId`, which accepts `user.tenantId` — a field the host's auth middleware fills
//        from the `x-tenant-id` REQUEST HEADER when the token carries no tenant claim. For the
//        legacy `integration:*` tiers that is pre-existing; for the operator tier it would be a NEW
//        cross-tenant capability on a route that reads the customer's PLM through a per-tenant source
//        binding. So an operator admitted through the split also passes `resolveOperatorValueScope`
//        (verified claim preferred, contradicting header refused, tenantless refused, steering
//        refused, HOST vouches for the pairing) — and the legacy branch returns before any of it, so
//        no existing caller changes shape.
//   P-10 W4 THE TENANT-CLAIM HARD DOOR, both halves: with
//        MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED armed, a tenant that was carried rather than
//        PROVEN is refused before any host work; with it unset (the default) every one of those same
//        request shapes behaves exactly as it does today. P-10g additionally pins that arming it
//        changes NONE of P-06's operator-scope refusals — the door backs that scope, it does not
//        shadow it — and states, rather than leaving to be discovered, the one thing it does cost:
//        a claimless operator, admitted today, is refused until their token carries the claim.
//        (P-09 is above, on the data plane; this block is P-10 because that number was taken.)

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')

const httpRoutes = require(path.join(LIB, 'http-routes.cjs'))
const {
  STOCK_PREP_ADMIN,
  STOCK_PREP_OPERATE,
  STOCK_PREP_OPERATOR_PULL_ACTION_ID,
  STOCK_PREP_OPERATOR_PULL_STEPS,
  STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS,
  STOCK_PREP_PULL,
  STOCK_PREP_READ,
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  operatorMayRunStockPrepPull,
  satisfiesStockPrepAccess,
} = require(path.join(LIB, 'stock-preparation-workbench-access.cjs'))
const {
  normalizeStockPreparationActionConfig,
} = require(path.join(LIB, 'stock-preparation-table-actions.cjs'))

const TENANT = 'tenant-a'
const OTHER_ACTION_ID = 'k3.material.pull.v1'

const ANONYMOUS = undefined
const LOGGED_IN = Object.freeze({ id: 'u_plain', tenantId: TENANT, permissions: [] })
const INTEGRATION_READER = Object.freeze({ id: 'u_int_r', tenantId: TENANT, permissions: ['integration:read'] })
const INTEGRATION_WRITER = Object.freeze({ id: 'u_int_w', tenantId: TENANT, permissions: ['integration:write'] })
const OPERATOR_READ = Object.freeze({ id: 'u_op_r', tenantId: TENANT, permissions: [STOCK_PREP_READ] })
// The FLOOR OPERATOR — read + operate, no pull. Admitted to the split until 2026-10-08; refused since.
const OPERATOR = Object.freeze({ id: 'u_op', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] })
const OPERATOR_ORPHAN = Object.freeze({ id: 'u_op_o', tenantId: TENANT, permissions: [STOCK_PREP_OPERATE] })
// The 拉取人员 — read + operate + pull. The one non-admin stock-prep actor the split admits (R-33).
const PULLER = Object.freeze({ id: 'u_pull', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] })
// The two DEGENERATE pull grants: pull without operate, and pull alone. Each must confer nothing.
const PULLER_NO_OPERATE = Object.freeze({ id: 'u_pull_no_op', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_PULL] })
const PULLER_ORPHAN = Object.freeze({ id: 'u_pull_o', tenantId: TENANT, permissions: [STOCK_PREP_PULL] })
const WORKBENCH_ADMIN = Object.freeze({ id: 'u_wb', tenantId: TENANT, permissions: [STOCK_PREP_ADMIN] })
const PLATFORM_ADMIN = Object.freeze({ id: 'u_adm', tenantId: TENANT, roles: ['admin'], permissions: ['integration:admin'] })

function permissionsOf(user) {
  if (!user) return []
  const permissions = [...(user.permissions || [])]
  for (const role of user.roles || []) permissions.push(`role:${role}`)
  return permissions
}

function inertService(methods) {
  const service = {}
  for (const method of methods) {
    service[method] = async () => {
      throw new Error(`unexpected service call: ${method}`)
    }
  }
  return service
}

/**
 * THE HARNESS IS DELIBERATELY INERT BELOW THE GATE, and that is what makes it a gate test.
 *
 * No table action is configured (`context.config` carries none), so the registry answers 422
 * TABLE_ACTION_NOT_CONFIGURED to anything that reaches it, and the multitable surfaces throw. So:
 *   * a caller the gate ADMITS fails with one of those, never with a gate code -> 'admitted';
 *   * a caller the gate REFUSES fails with a gate code and never reaches the action lookup at all
 *     -> 'refused'.
 * The classification therefore measures the gate and nothing but the gate, on the real route table.
 */
const PAST_THE_GATE = 'PAST_THE_GATE'

function mount({ tenantPrincipalDirectory = { async verifyTenantMembership() { return { member: true } } } } = {}) {
  const routes = new Map()
  // EVERY host touch, counted. A refusal that is a real gate refusal costs ZERO of these: the gate is
  // the first thing each of these handlers does, so a refused caller must not reach a sheet, a record
  // or an external system. Counting is what turns "it 403'd" into "it 403'd before doing anything".
  let hostCalls = 0
  const context = {
    api: {
      http: {
        addRoute(method, routePath, handler) {
          routes.set(`${method.toUpperCase()} ${routePath}`, handler)
        },
      },
      multitable: {
        provisioning: {
          async findObjectSheet() { hostCalls += 1; throw new Error(PAST_THE_GATE) },
          async resolveFieldIds() { hostCalls += 1; throw new Error(PAST_THE_GATE) },
        },
        records: {
          async queryRecords() { hostCalls += 1; throw new Error(PAST_THE_GATE) },
        },
      },
    },
    storage: new Map(),
    config: {},
  }
  const services = {
    // Batch-refresh phase 0 step 1: apply holds the project write lease (fails closed 501 without the lock).
    stockPreparationProjectWriteLock: freshProjectWriteLock(),
    externalSystemRegistry: inertService(['upsertExternalSystem', 'getExternalSystem', 'getExternalSystemForAdapter', 'deleteExternalSystem', 'listExternalSystems']),
    adapterRegistry: inertService(['createAdapter', 'listAdapterKinds']),
    pipelineRegistry: inertService(['upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns']),
    pipelineRunner: inertService(['runPipeline']),
    deadLetterStore: inertService(['listDeadLetters']),
    stagingInstaller: inertService(['installStaging', 'listStagingDescriptors']),
    templateRegistry: inertService(['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate']),
    readSourceConfigStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
    readSourceCompositionConfigStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
    bridgeAgentChecklistStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForApply']),
    stockPreparationAuditStore: { async append() { return { ok: true } } },
    ...(tenantPrincipalDirectory ? { tenantPrincipalDirectory } : {}),
    stockPreparationConfirmationReconcileLease: {
      async acquire() { return { leaseId: 'lease_1' } },
      async release() { return true },
      async renew() { return true },
    },
  }
  httpRoutes.registerIntegrationRoutes({
    context,
    services,
    logger: { info() {}, warn() {}, error() {} },
  })
  routes.hostCallCount = () => hostCalls
  routes.resetHostCalls = () => { hostCalls = 0 }
  return routes
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
}

/**
 * Call one table-action route and classify the outcome as seen from the GATE:
 *   'refused'   — 401/403 with the gate's own error code, and no action lookup happened
 *   'admitted'  — execution reached past the gate (the sentinel, or any non-gate failure)
 */
const GATE_REFUSAL_CODES = new Set([
  'UNAUTHENTICATED',
  'FORBIDDEN',
  // The operator branch's own refusals — every one of them is a gate refusal, decided before the
  // route touches an action, a source or a sheet.
  'TENANT_MISMATCH',
  'TENANT_CONTEXT_REQUIRED',
  'OPERATOR_SCOPE_UNAUTHENTICATED',
  'OPERATOR_SCOPE_TIER_REQUIRED',
  'OPERATOR_SCOPE_TENANT_CONTRADICTED',
  'OPERATOR_SCOPE_TENANT_REQUIRED',
  'OPERATOR_SCOPE_TENANT_MISMATCH',
  'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN',
  'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED',
])

// The large-BOM routes carry job handles in the path. They are supplied for every call because a
// route that reads them AFTER its gate must behave identically whether they are present or not — the
// gate is the first statement, and nothing below it runs for a refused caller.
const JOB_PARAMS = Object.freeze({ jobId: 'job_1', applyJobId: 'applyjob_1' })

async function gateVerdict(routes, { method, routePath, user, actionId, body = {}, query = {}, authenticatedTenantId } = {}) {
  const handler = routes.get(`${method.toUpperCase()} ${routePath}`)
  assert.ok(handler, `route ${method} ${routePath} is registered`)
  const res = createResponse()
  const req = { user, body, query, params: { ...JOB_PARAMS, actionId } }
  if (authenticatedTenantId !== undefined) req.authenticatedTenantId = authenticatedTenantId
  try {
    await handler(req, res)
  } catch (error) {
    // Anything thrown that is NOT a gate refusal means we got past the gate.
    if (error && (error.status === 401 || error.status === 403) && GATE_REFUSAL_CODES.has(error.code)) {
      return 'refused'
    }
    return 'admitted'
  }
  const code = res.body && res.body.error && res.body.error.code
  if ((res.statusCode === 401 || res.statusCode === 403) && GATE_REFUSAL_CODES.has(code)) {
    return 'refused'
  }
  return 'admitted'
}

/** Call a route and return the RESPONSE — for assertions past the gate. */
async function rawCall(routes, { method, routePath, user, actionId, jobId, body = {}, query = {} }) {
  const handler = routes.get(`${method.toUpperCase()} ${routePath}`)
  assert.ok(handler, `route ${method} ${routePath} is registered`)
  const res = createResponse()
  const req = { user, body, query, params: { ...JOB_PARAMS, actionId, ...(jobId ? { jobId } : {}) } }
  try {
    await handler(req, res)
  } catch (error) {
    res.statusCode = error && error.status ? error.status : 500
    res.body = { ok: false, error: { code: error && error.code ? error.code : 'THREW' } }
  }
  return res
}

/** The exact refusal code, for the assertions that care WHICH refusal happened. */
async function refusalCode(routes, input) {
  const handler = routes.get(`${input.method.toUpperCase()} ${input.routePath}`)
  assert.ok(handler, 'route is registered')
  const res = createResponse()
  const req = { user: input.user, body: input.body || {}, query: input.query || {}, params: { ...JOB_PARAMS, actionId: input.actionId } }
  if (input.authenticatedTenantId !== undefined) req.authenticatedTenantId = input.authenticatedTenantId
  try {
    await handler(req, res)
  } catch (error) {
    return error && error.code ? String(error.code) : 'THREW'
  }
  return res.body && res.body.error && res.body.error.code ? String(res.body.error.code) : `OK_${res.statusCode}`
}

// ---------------------------------------------------------------------------
// A HARNESS THAT GOES PAST THE GATE — because P-01..P-07 deliberately do not
// ---------------------------------------------------------------------------
//
// Every case above measures the GATE and stops there: the mount has no configured action and an
// inert adapter registry, so "admitted" means "reached the action lookup". That was the right shape
// for a gate test and it is exactly why it could not see P-08's bug — the split moved the HTTP gate
// and nothing else, so an admitted operator went on to fail in the DATA plane, every time, on the
// default source kind. This second harness configures the action and records the principal the
// source read is actually performed as.
const DATA_SOURCE_OWNER = 'u_source_owner'
const SOURCE_SYSTEM_ID = 'ext_plm_sql'

function mountWithSource({
  sourceKind = 'data-source:sql-readonly',
  dataSourceOwnerId = DATA_SOURCE_OWNER,
  actionId = STOCK_PREP_OPERATOR_PULL_ACTION_ID,
  // THE HALF THE ORIGINAL HARNESS DID NOT MODEL, and therefore could not see (P-12).
  //
  // A real `data-source:sql-readonly` registry does not hand back a row: `getExternalSystemForAdapter`
  // RESOLVES the bound Connection first, under whatever principal it is given, and the host facade
  // refuses anyone but the owner. Set `connectionOwner` to model that refusal; leave it null to keep
  // the original no-connection stub (which is what every case before P-12 exercises).
  connectionOwner = null,
  // `canonical` -> the row names its Connection in `connection_id` and its config carries no legacy
  // pointer, which is the 222 shape. `legacy` -> the pre-cutover `config.dataSourceId` shape.
  bindingShape = 'canonical',
  // 对账不做按项目限制 (P-13). `null` keeps the original doubles — no MVP project sheet at all. An
  // ARRAY provisions the project sheet and fills it with exactly these project numbers, which is what
  // lets a test say "this number is in the caller's directory and that one is not".
  //
  // WHAT IT IS FOR NOW THAT THE GATE IS GONE, since "reconcile ignores the directory" could be
  // tested with no directory at all. Two things, and the second is the load-bearing one:
  //   - P-13 asserts the difference makes NO difference to RECONCILE, which is a claim about a
  //     distinction that has to exist to be ignored. With the fixture at `null` the two arms would
  //     be identical for a second reason (no sheet), and the experiment would prove less.
  //   - it is what makes the P-13 CALIBRATION run possible: the directory route only reaches its
  //     project-table read and its audit append when this sheet resolves, and that run is the only
  //     thing in this file proving the `objectSheetLookups` / `auditAppends` counters can be
  //     non-zero at all.
  // `[]` is the third state and the one the field actually starts in: the sheet EXISTS (mvp/ensure
  // provisions it) and holds no archived project, because the project row is written by mvp-persist
  // alone — platform-admin and flag-gated.
  directoryProjectNos = null,
} = {}) {
  const routes = new Map()
  const adapterPrincipals = []
  // The principal the CONNECTION RESOLUTION ran under — the thing the delegation has to reach, and
  // the thing the first cut never changed.
  const loadPrincipals = []
  // The scopes the pre-load identity peek asked for, so "it does not peek for other actions" is
  // observable rather than asserted by reading the source.
  const peeks = []
  // P-13's "and it did nothing on the way out" instrument.
  const auditAppends = []
  // P-13's OTHER instrument: every objectId the route asked the provisioning facade to resolve, in
  // order. Reconcile must never look the PROJECT table up at all — that, not merely "it was not
  // refused", is what "there is no project gate on this route" is asserted on. It measured the
  // default-off flag while #5516's gate existed; with the gate deleted it measures the route.
  const objectSheetLookups = []
  const context = {
    api: {
      http: {
        addRoute(method, routePath, handler) {
          routes.set(`${method.toUpperCase()} ${routePath}`, handler)
        },
      },
      multitable: {
        provisioning: {
          // Only the PROJECT table is ever provisioned here, and only when a test asked for it. The
          // confirmation ledger stays absent on purpose: the directory degrades to `ledgerReady:false`
          // there, which keeps this harness about VISIBILITY and nothing else.
          async findObjectSheet({ objectId } = {}) {
            objectSheetLookups.push(objectId)
            if (Array.isArray(directoryProjectNos) && objectId === 'plm_stock_preparation_project') {
              return { id: 'sheet_project' }
            }
            return null
          },
          // Identity mapping: the frozen template's logical field ids ARE the physical ids in this
          // double, so the rows below can be written in the same vocabulary the module reads.
          async resolveFieldIds({ fieldIds } = {}) {
            const map = {}
            for (const fieldId of Array.isArray(fieldIds) ? fieldIds : []) map[fieldId] = fieldId
            return map
          },
        },
        records: {
          async queryRecords({ sheetId, filters } = {}) {
            if (sheetId !== 'sheet_project' || !Array.isArray(directoryProjectNos)) return []
            const wanted = filters && typeof filters.sourceProjectNo === 'string' ? filters.sourceProjectNo : null
            return directoryProjectNos
              .filter((projectNo) => wanted === null || projectNo === wanted)
              .map((projectNo, index) => ({
                id: `rec_${index}`,
                sheetId: 'sheet_project',
                data: {
                  projectId: `proj_${index}`,
                  sourceProjectNo: projectNo,
                  projectName: `项目 ${index}`,
                  projectStatus: 'active',
                },
              }))
          },
        },
      },
    },
    // The large-BOM channel refuses a non-durable store outright (it drives a job across requests),
    // so this harness supplies the same durable key/value shape the plugin's own storage exposes.
    storage: Object.assign(new Map(), {
      durable: true,
      async get(key) { return Map.prototype.get.call(this, key) ?? null },
      async set(key, value) { Map.prototype.set.call(this, key, value); return value },
      async delete(key) { return Map.prototype.delete.call(this, key) },
    }),
    config: {
      stockPreparationTableActions: [{
        actionId,
        source: { kind: sourceKind, externalSystemId: SOURCE_SYSTEM_ID },
        target: { sheetId: 'sheet_main', objectId: 'plm_stock_preparation_main', fieldIdMap: {} },
      }],
    },
  }
  // The SERVER-STAMPED binding owner. external-systems.cjs writes this on every upsert that asserts
  // a binding — legacy `config.dataSourceId` and canonical `connection_id` alike — discarding
  // whatever the client sent, so it is the one trustworthy answer to "who may read through this
  // connection".
  const storedConfig = {
    ...(bindingShape === 'legacy' ? { dataSourceId: 'ds_1' } : { schema: 'dbo' }),
    ...(dataSourceOwnerId ? { dataSourceOwnerId } : {}),
  }
  const storedRow = {
    id: SOURCE_SYSTEM_ID,
    kind: sourceKind,
    status: 'active',
    connectionId: bindingShape === 'legacy' ? null : 'conn_1',
    config: storedConfig,
  }
  const registry = {
    async getExternalSystem() { return storedRow },
    async upsertExternalSystem() { throw new Error('unexpected') },
    async deleteExternalSystem() { throw new Error('unexpected') },
    async listExternalSystems() { return { items: [] } },
  }
  // G4/M2 (#5553 §3): the decrypting accessor is a REGISTRATION requirement now, so it exists on
  // every mount, not only on the owner-modelling ones. The default shape resolves for anybody
  // (this harness models no connection owner) and records NOTHING, so `loadPrincipals` keeps
  // meaning exactly what P-12 and P-13 read it as: owner-constrained connection resolutions.
  registry.getExternalSystemForAdapter = async () => storedRow
  if (connectionOwner) {
    // The NON-DECRYPTING guard accessor the identity peek is contracted to use. It resolves no
    // connection, so it answers for every caller — which is the whole reason the peek can precede
    // the load.
    registry.getExternalSystemAdapterConfig = async (input) => {
      peeks.push(input)
      return { id: storedRow.id, kind: storedRow.kind, connectionId: storedRow.connectionId, config: storedRow.config }
    }
    // The REAL accessor's shape: resolve the Connection under the supplied principal, and refuse
    // anyone but its owner exactly the way the host facade does.
    registry.getExternalSystemForAdapter = async (input) => {
      loadPrincipals.push(input && input.principal !== undefined ? input.principal : null)
      if (!input || input.principal !== connectionOwner) {
        const error = new Error('canonical connection is unavailable')
        error.name = 'ExternalSystemValidationError'
        error.code = bindingShape === 'legacy' ? 'CONNECTION_LEGACY_UNAVAILABLE' : 'CONNECTION_CANONICAL_UNAVAILABLE'
        error.details = { field: 'connectionId', code: error.code }
        throw error
      }
      return storedRow
    }
  }
  const services = {
    // Batch-refresh phase 0 step 1: apply holds the project write lease (fails closed 501 without the lock).
    stockPreparationProjectWriteLock: freshProjectWriteLock(),
    externalSystemRegistry: registry,
    // RECORDS the principal each adapter is built for, then refuses the read — this suite is about
    // WHOSE identity the read runs as, not about what the source returns.
    adapterRegistry: {
      async createAdapter(system, deps = {}) {
        adapterPrincipals.push(deps.principal ?? null)
        return {
          kind: system.kind,
          async readObjects() { throw new Error('source read not exercised here') },
        }
      },
      async listAdapterKinds() { return [] },
    },
    pipelineRegistry: inertService(['upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns']),
    pipelineRunner: inertService(['runPipeline']),
    deadLetterStore: inertService(['listDeadLetters']),
    stagingInstaller: inertService(['installStaging', 'listStagingDescriptors']),
    templateRegistry: inertService(['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate']),
    readSourceConfigStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
    readSourceCompositionConfigStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
    bridgeAgentChecklistStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForApply']),
    // COUNTED, not merely stubbed (P-13): "the refusal left no trail" is a claim about this store,
    // and a stub that swallows appends silently cannot support it.
    stockPreparationAuditStore: { async append(row) { auditAppends.push(row); return { ok: true } } },
    // reconcile is refused outright (501) without a lease service, so the route needs one before any
    // of its later behaviour is measurable at all.
    stockPreparationConfirmationDecisionLease: {
      async acquire() { return { leaseId: 'lease_1', held: true } },
      async release() { return true },
      async renew() { return { held: true } },
    },
    tenantPrincipalDirectory: { async verifyTenantMembership() { return { member: true } } },
  }
  // The values-free delegation record. It carries a boolean and the frozen action id and NOTHING
  // else — naming either identity here would hand the operator the owner id the delegation exists
  // to keep from them.
  const logLines = []
  httpRoutes.registerIntegrationRoutes({
    context,
    // Batch-refresh step 4 PR-3b: the large expansion start / run / plan / approve consult the REAL refresh governance
    // (support/stock-preparation-refresh-governance-wiring.cjs) right after their pilot gate — a not-governed project
    // pays one consult and is served exactly as before; an unwired deployment would be 501 by name.
    services: require('./support/stock-preparation-refresh-governance-wiring.cjs').withRefreshGovernance(services),
    logger: { info(message, detail) { logLines.push({ message, detail }) }, warn() {}, error() {} },
  })
  return {
    routes,
    adapterPrincipals,
    loadPrincipals,
    peeks,
    logLines,
    auditAppends,
    objectSheetLookups,
  }
}

// ---------------------------------------------------------------------------
// P-09 — THE PULL'S DATA-PLANE IDENTITY
// ---------------------------------------------------------------------------
//
// THE BUG. The split moved the HTTP gate; the source read still ran as the REQUEST principal. On the
// DEFAULT source kind (`data-source:sql-readonly`) the host facade authorizes by STRICT OWNER
// EQUALITY with no admin bypass — `DataSourceManager.assertAccess` throws unless `ownerId === userId`
// — and a floor operator is never the person who bound the connection. So every operator pull
// returned `status:"failed"`, `canApply:false`, `dryRunToken:null`: the tier was admitted to the
// route and refused the data, silently, for every operator except the single user who owns the row.
//
// THE FIX, and its exact scope: for the ONE frozen action id, the source read is performed as the
// SERVER-HELD BINDING OWNER (`config.dataSourceOwnerId`, stamped server-side by the external-system
// registry and never client-settable). It is a delegation, so it is auditable as one — the audit row
// carries the operator as `actor` and the owner as the read `principal`. No other action id gets it.
// ---------------------------------------------------------------------------
// P-10 — A STORED JOB IS RUN BY ITS OWN CREATOR, NOT BY WHOEVER FINDS IT
// ---------------------------------------------------------------------------
//
// `POST …/large-bom/expansion-jobs/:jobId/run` drives a job off a STORED artifact, and every scope
// it uses comes from that artifact — including, before this fix, the `principal:` it performed the
// customer-source read under. That was harmless while only `integration:*` holders could reach the
// route; the operator split made it a way for a newly-admitted tier to drive a source read under
// SOMEBODY ELSE'S identity, simply by naming a job id they did not create.
//
// The job now records two separate facts — the ACTOR who created it and the PRINCIPAL its reads run
// as (the binding owner, per P-09) — and the run route refuses a caller who is not the actor, before
// the B2a registration and before the adapter is loaded, so a refusal costs no claim and no
// credential lookup.
async function aStoredLargeBomJobIsRunOnlyByItsCreator() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID
  const RUN = {
    method: 'POST',
    routePath: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs/:jobId/run',
  }

  const { routes } = mountWithSource()
  // The operator starts a job of their own.
  const started = await rawCall(routes, {
    method: 'POST',
    routePath: '/api/integration/table-actions/:actionId/large-bom/expansion-jobs',
    user: PULLER,
    actionId: pull,
    body: { parameters: { projectNo: '200000006' } },
  })
  assert.equal(started.statusCode, 202, `P-10: the operator starts their own job (got ${JSON.stringify(started.body)})`)
  const jobId = started.body && started.body.data && started.body.data.jobId
  assert.ok(jobId, 'P-10: the job has an id')

  // ANOTHER puller of the same tenant and tier names that job id. (Same tier is the point: a floor
  // operator would be refused one door earlier, by the pull gate, and never reach the actor guard.)
  const intruder = Object.freeze({ id: 'u_pull_other', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] })
  const stolen = await rawCall(routes, { ...RUN, user: intruder, actionId: pull, jobId })
  assert.equal(stolen.statusCode, 403, `P-10: a job's run belongs to its creator (got ${stolen.statusCode})`)
  assert.equal(
    stolen.body && stolen.body.error && stolen.body.error.code,
    'LARGE_BOM_JOB_ACTOR_MISMATCH',
    'P-10: and it says so with its own code',
  )

  // The creator themselves is not refused by this guard (it fails later, in the inert source read).
  const own = await rawCall(routes, { ...RUN, user: PULLER, actionId: pull, jobId })
  assert.notEqual(
    own.body && own.body.error && own.body.error.code,
    'LARGE_BOM_JOB_ACTOR_MISMATCH',
    'P-10: the creator is never refused by the actor guard',
  )
}

// ---------------------------------------------------------------------------
// P-11 — THE HUMAN-CONFIRM LOOP CLOSES, END TO END
// ---------------------------------------------------------------------------
//
// THE CLOSED LOOP THIS BREAKS. A plan whose rows the system is unsure about does not write them; it
// HOLDS them for a person. The queue they are held in is filled by `confirmation-decisions/reconcile`
// — and that step was platform-admin. So an operator's run went:
//
//   1. 试算  -> 「算好了,但其中有几行系统拿不准」
//   2. reconcile -> 403, reported as 「跳过它不影响这次导入」 (false: it is exactly what decides
//      whether those rows are ever queued)
//   3. 写入  -> skipped, no token
//   4. and the page points at a confirmation queue that will never contain those rows, because the
//      only thing that puts them there is the step that was refused.
//
// Three sentences, each locally plausible, forming a room with no door. This asserts the door: the
// operator reaches every step of that loop for the frozen action id.
async function theHumanConfirmLoopIsReachableByTheOperator() {
  const routes = mount()
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  // Every step of the loop, in the order an operator walks it.
  for (const [label, route] of [
    ['1. 试算 — plan the pull', DRY_RUN],
    ['2. reconcile — put the held rows in the queue', RECONCILE],
    ['3. 写入 — apply what was decided', APPLY],
  ]) {
    assert.equal(
      await gateVerdict(routes, { ...route, user: PULLER, actionId: pull }),
      'admitted',
      `P-11: ${label} must be reachable — a loop with one refused step is a room with no door`,
    )
  }

  // The two READ surfaces the operator is pointed AT are already theirs (the confirmation queue and
  // its value readback ride stock-prep:read / :operate), so the only step that was missing was the
  // one that fills them. Asserted here so the loop is proved end to end from this suite rather than
  // inferred across three of them.
  for (const [label, method, routePath] of [
    ['the queue the operator is sent to', 'GET', '/api/integration/stock-preparation/confirmation-decisions'],
    ['the decision they then make', 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm'],
  ]) {
    assert.equal(
      await gateVerdict(routes, { method, routePath, user: PULLER, actionId: pull }),
      'admitted',
      `P-11: ${label} is reachable`,
    )
  }

  // AND THE STEP THAT STAYED still refuses them — the split moved what the loop needs and nothing
  // more. mvp-persist's absence costs an operator nothing on their own run.
  assert.equal(
    await gateVerdict(routes, { ...MVP_PERSIST, user: PULLER, actionId: pull }),
    'refused',
    'P-11: mvp-persist is not part of the loop and did not move',
  )

  // …and none of it leaks to another action id.
  assert.equal(
    await gateVerdict(routes, { ...RECONCILE, user: PULLER, actionId: OTHER_ACTION_ID }),
    'refused',
    'P-11: reconcile is admitted for the frozen action id ONLY',
  )
}

async function theOperatorPullReadsAsTheBindingOwner() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  // 1. THE OPERATOR'S dry-run reads as the BINDING OWNER, not as themselves.
  {
    const { routes, adapterPrincipals } = mountWithSource()
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull })
    assert.deepEqual(
      adapterPrincipals,
      [DATA_SOURCE_OWNER],
      'P-09: an operator admitted by the split must read through the connection as its server-held '
      + 'owner — reading as themselves is a guaranteed refusal on the default source kind',
    )
  }

  // 2. …and so does APPLY, which re-expands the source in its own right.
  {
    const { routes, adapterPrincipals } = mountWithSource()
    // Batch-refresh phase 0 step 1: apply validates the project number FIRST (it names the write scope
    // whose lease is held around the source load), so this call carries a well-formed synthetic one to
    // reach the adapter load it is about. An empty body now refuses 400 before any IO.
    await gateVerdict(routes, { ...APPLY, user: PULLER, actionId: pull, body: { parameters: { projectNo: 'SYN-SWL-0003' } } })
    assert.deepEqual(adapterPrincipals, [DATA_SOURCE_OWNER], 'P-09: apply too')
  }

  // 3. THE DELEGATION IS SCOPED TO THE FROZEN ACTION ID, compared for EQUALITY. Two layers say so
  //    and both are asserted: this registry accepts no other actionId in its config at all
  //    (TABLE_ACTION_CONFIG_INVALID on anything else), and a request that NAMES another id never
  //    resolves an action, so no adapter is ever built for it. The equality check inside
  //    resolveTableActionReadPrincipal is the defence-in-depth layer under those two.
  {
    const { routes, adapterPrincipals } = mountWithSource()
    await gateVerdict(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: OTHER_ACTION_ID })
    assert.deepEqual(
      adapterPrincipals,
      [],
      'P-09: a request naming another action id builds no adapter at all, so no identity is delegated',
    )
    assert.throws(
      () => normalizeStockPreparationActionConfig({ actionId: OTHER_ACTION_ID }),
      (error) => error && error.code === 'TABLE_ACTION_CONFIG_INVALID',
      'P-09: and no other action id can even be configured into this registry',
    )
  }

  // 4. THE LEGACY TIER ON THE PULL ACTION IS ALSO UNCHANGED in the one case that matters: an
  //    integration admin who IS the owner reads as themselves either way, and one who is NOT was
  //    already refused by the facade — the delegation only ever removes a guaranteed failure.
  {
    const { routes, adapterPrincipals } = mountWithSource({ dataSourceOwnerId: PLATFORM_ADMIN.id })
    await gateVerdict(routes, { ...DRY_RUN, user: PLATFORM_ADMIN, actionId: pull })
    assert.deepEqual(adapterPrincipals, [PLATFORM_ADMIN.id], 'P-09: the owner still reads as themselves')
  }

  // 5. NO OWNER STAMPED (a self-contained kind, or a binding predating the stamp) -> the request
  //    principal, i.e. exactly today's behaviour. The delegation never invents an identity.
  {
    const { routes, adapterPrincipals } = mountWithSource({ dataSourceOwnerId: null })
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull })
    assert.deepEqual(
      adapterPrincipals,
      [PULLER.id],
      'P-09: with no server-held owner there is nothing to delegate to, so nothing changes',
    )
  }
}

// ---------------------------------------------------------------------------
// P-12 — THE DELEGATION HAS TO REACH THE CONNECTION RESOLUTION, NOT JUST THE ADAPTER
// ---------------------------------------------------------------------------
//
// WHAT P-09 PROVED, AND WHAT IT COULD NOT. P-09 asserts the principal handed to
// `adapterRegistry.createAdapter`. Its registry stub exposes only `getExternalSystem`, which returns
// a row and resolves nothing — so the step that actually refuses a non-owner was not in the harness
// at all. In production `getExternalSystemForAdapter` RESOLVES the bound Connection itself, inside
// the load, under whatever principal it is handed, and the host facade refuses anyone but the owner
// (`DataSourceManager.assertAccess`, strict equality, no admin bypass on the data plane). The first
// cut resolved the delegated identity AFTER that load. So on the default source kind the sequence
// was: load as the OPERATOR -> `CONNECTION_CANONICAL_UNAVAILABLE` -> 400 -> the delegated principal
// handed to an adapter that was never constructed. The delegation was inert in BOTH binding shapes,
// for every caller who was not the binder, from the day it shipped.
//
// So this case models the resolving accessor and asserts the identity at the step that refuses.
async function theDelegationReachesTheConnectionResolution() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  // 1. CANONICAL BINDING (`connection_id`, no legacy pointer — the 222 shape), requester is NOT the
  //    owner. The connection resolution must run as the owner, and so must the adapter.
  {
    const { routes, adapterPrincipals, loadPrincipals } = mountWithSource({ connectionOwner: DATA_SOURCE_OWNER })
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull })
    assert.deepEqual(
      loadPrincipals,
      [DATA_SOURCE_OWNER],
      'P-12: the CONNECTION RESOLUTION runs as the binding owner — resolving it as the requester is '
      + 'the 400 every operator got',
    )
    assert.deepEqual(adapterPrincipals, [DATA_SOURCE_OWNER], 'P-12: and so does the adapter, as one value')
    assert.notEqual(DATA_SOURCE_OWNER, PULLER.id, 'P-12: the case is only meaningful while the two differ')
  }

  // 2. THE LEGACY POINTER SHAPE BEHAVES IDENTICALLY — it was equally broken, for the same reason,
  //    and it is fixed by the same ordering rather than by a second code path.
  {
    const { routes, adapterPrincipals, loadPrincipals } = mountWithSource({
      connectionOwner: DATA_SOURCE_OWNER,
      bindingShape: 'legacy',
    })
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull })
    assert.deepEqual(loadPrincipals, [DATA_SOURCE_OWNER], 'P-12: legacy pointer, same resolution identity')
    assert.deepEqual(adapterPrincipals, [DATA_SOURCE_OWNER], 'P-12: legacy pointer, same adapter identity')
  }

  // 3. APPLY re-expands the source in its own right, so it takes the same path.
  {
    const { routes, loadPrincipals } = mountWithSource({ connectionOwner: DATA_SOURCE_OWNER })
    // A well-formed synthetic project number, for the reason P-09 gives (apply validates it first).
    await gateVerdict(routes, { ...APPLY, user: PULLER, actionId: pull, body: { parameters: { projectNo: 'SYN-SWL-0003' } } })
    assert.deepEqual(loadPrincipals, [DATA_SOURCE_OWNER], 'P-12: apply too')
  }

  // 4. NO STAMP -> NOTHING TO DELEGATE TO, and the behaviour is byte-identical to before: the load
  //    runs as the requester and the facade refuses them. The fix removes a guaranteed failure; it
  //    never invents an identity to remove one.
  {
    const { routes, adapterPrincipals, loadPrincipals } = mountWithSource({
      connectionOwner: DATA_SOURCE_OWNER,
      dataSourceOwnerId: null,
    })
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull })
    assert.deepEqual(loadPrincipals, [PULLER.id], 'P-12: with no stamp the load is the requester`s, as before')
    assert.deepEqual(adapterPrincipals, [], 'P-12: and the refusal happens in the load, so no adapter is built')
  }

  // 5. THE OWNER READS AS THEMSELVES. Identical value, so identical behaviour — the delegation is
  //    invisible on the one path that already worked.
  {
    const { routes, loadPrincipals } = mountWithSource({
      connectionOwner: PLATFORM_ADMIN.id,
      dataSourceOwnerId: PLATFORM_ADMIN.id,
    })
    await gateVerdict(routes, { ...DRY_RUN, user: PLATFORM_ADMIN, actionId: pull })
    assert.deepEqual(loadPrincipals, [PLATFORM_ADMIN.id], 'P-12: the owner still reads as themselves')
  }

  // 6. NO OTHER ACTION ID PAYS FOR THIS — not even the extra row read. The peek is inside the
  //    equality check, so a request naming another action never asks the registry anything.
  {
    const { routes, peeks, loadPrincipals } = mountWithSource({ connectionOwner: DATA_SOURCE_OWNER })
    await gateVerdict(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: OTHER_ACTION_ID })
    assert.deepEqual(peeks, [], 'P-12: another action id costs no identity peek')
    assert.deepEqual(loadPrincipals, [], 'P-12: and never reaches a source load in this harness')
  }

  // 7. THE DELEGATION IS RECORDED, VALUES-FREE. A boolean and the frozen action id — never the
  //    operator's id and never the owner's, because the operator must not learn who the owner is.
  {
    const { routes, logLines } = mountWithSource({ connectionOwner: DATA_SOURCE_OWNER })
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull })
    const delegated = logLines.filter((entry) => entry.detail && entry.detail.delegated === true)
    assert.equal(delegated.length, 1, 'P-12: the delegation is logged exactly once per read')
    assert.deepEqual(delegated[0].detail, { actionId: pull, delegated: true })
    const serialized = JSON.stringify(logLines)
    assert.equal(serialized.includes(DATA_SOURCE_OWNER), false, 'P-12: the owner id is not in the record')
    assert.equal(serialized.includes(PULLER.id), false, 'P-12: nor the operator id')
  }

  // 8. …AND NOTHING IS LOGGED WHEN NOTHING IS DELEGATED.
  {
    const { routes, logLines } = mountWithSource({
      connectionOwner: PLATFORM_ADMIN.id,
      dataSourceOwnerId: PLATFORM_ADMIN.id,
    })
    await gateVerdict(routes, { ...DRY_RUN, user: PLATFORM_ADMIN, actionId: pull })
    assert.deepEqual(
      logLines.filter((entry) => entry.detail && entry.detail.delegated === true),
      [],
      'P-12: reading as yourself is not a delegation and is not recorded as one',
    )
  }
}

const DRY_RUN = { method: 'POST', routePath: '/api/integration/table-actions/:actionId/dry-run' }
const APPLY = { method: 'POST', routePath: '/api/integration/table-actions/:actionId/apply' }
const RECONCILE = { method: 'POST', routePath: '/api/integration/table-actions/:actionId/confirmation-decisions/reconcile' }
const MVP_PERSIST = { method: 'POST', routePath: '/api/integration/table-actions/:actionId/mvp-persist' }

/**
 * THE BOUNDED BACKGROUND CHANNEL — the eight routes the 项目备料 panel switches to on its own the
 * moment a BOM is too large to expand inline. Read out of the shared manifest rather than retyped,
 * so a route that joins the split without joining this suite is impossible.
 */
const LARGE_BOM_ROUTES = STOCK_PREP_OPERATOR_PULL_STEPS
  .filter((step) => step.step.startsWith('large-bom-'))
  .map((step) => ({ method: step.method, routePath: step.path, step: step.step }))

/** Every moved step, small and large, as callable route descriptors. */
const ALL_MOVED_ROUTES = STOCK_PREP_OPERATOR_PULL_STEPS
  .map((step) => ({ method: step.method, routePath: step.path, step: step.step }))

// ---------------------------------------------------------------------------
// P-01 / P-02 — what moved (dry-run, apply, reconcile), and what did not (mvp-persist)
// ---------------------------------------------------------------------------

async function theOperatorPullsAndReconcilesButDoesNotArchive() {
  const routes = mount()
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  assert.equal(
    await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull }),
    'admitted',
    'P-01: the operator may DRY-RUN the stock-prep pull',
  )
  assert.equal(
    await gateVerdict(routes, { ...APPLY, user: PULLER, actionId: pull }),
    'admitted',
    'P-01: the operator may APPLY the stock-prep pull',
  )
  // RECONCILE MOVED (round-2 C13). It is the step that puts HELD rows into the confirmation queue,
  // so leaving it behind put an operator whose plan had human-confirm rows into a closed loop: the
  // write step skipped for want of a token, and the page then pointed them at a queue that could
  // never contain their work, because the only thing that fills it was the step they were refused.
  assert.equal(
    await gateVerdict(routes, { ...RECONCILE, user: PULLER, actionId: pull }),
    'admitted',
    'P-02: the operator may RECONCILE the stock-prep pull — it is what puts their held rows in the queue',
  )
  assert.equal(
    await gateVerdict(routes, { ...MVP_PERSIST, user: PULLER, actionId: pull }),
    'refused',
    'P-02: mvp-persist stayed platform-admin — its absence costs the operator nothing on their own run',
  )
}

// ---------------------------------------------------------------------------
// P-03 — the split is scoped to ONE action id
// ---------------------------------------------------------------------------

async function theWideningIsNotAWildcardOverTheTableActionNamespace() {
  const routes = mount()
  for (const route of [DRY_RUN, APPLY]) {
    assert.equal(
      await gateVerdict(routes, { ...route, user: PULLER, actionId: OTHER_ACTION_ID }),
      'refused',
      `P-03: the operator is refused ${route.routePath} for a table action that is not the stock-prep pull`,
    )
  }
  // The PULLER's permissions, so each false below is the ACTION ID's doing and not the tier's.
  assert.equal(operatorMayRunStockPrepPull(PULLER.permissions, STOCK_PREP_OPERATOR_PULL_ACTION_ID), true, 'P-03 calibration')
  assert.equal(operatorMayRunStockPrepPull(PULLER.permissions, OTHER_ACTION_ID), false)
  assert.equal(operatorMayRunStockPrepPull(PULLER.permissions, ''), false)
  assert.equal(operatorMayRunStockPrepPull(PULLER.permissions, null), false)
  assert.equal(operatorMayRunStockPrepPull(PULLER.permissions, `${STOCK_PREP_OPERATOR_PULL_ACTION_ID}.evil`), false)
}

// ---------------------------------------------------------------------------
// P-04 — nobody else gains, nobody else loses
// ---------------------------------------------------------------------------

async function theLegacyTiersAreExactlyWhatTheyWere() {
  const routes = mount()
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  // Unchanged admissions: integration:read still dry-runs, integration:write still dry-runs AND
  // applies, the platform admin still does everything.
  assert.equal(await gateVerdict(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull }), 'admitted')
  assert.equal(await gateVerdict(routes, { ...DRY_RUN, user: INTEGRATION_WRITER, actionId: pull }), 'admitted')
  assert.equal(await gateVerdict(routes, { ...APPLY, user: INTEGRATION_WRITER, actionId: pull }), 'admitted')
  assert.equal(await gateVerdict(routes, { ...RECONCILE, user: PLATFORM_ADMIN, actionId: pull }), 'admitted')

  // Unchanged refusals: integration:read still cannot APPLY.
  assert.equal(
    await gateVerdict(routes, { ...APPLY, user: INTEGRATION_READER, actionId: pull }),
    'refused',
    'P-04: integration:read did not gain the write half',
  )

  // The tiers that hold nothing relevant are still refused everywhere. Since R-33 that list
  // includes the FLOOR OPERATOR (read + operate, no pull) and the two degenerate pull grants.
  for (const user of [ANONYMOUS, LOGGED_IN, OPERATOR_READ, OPERATOR_ORPHAN, OPERATOR, PULLER_NO_OPERATE, PULLER_ORPHAN]) {
    for (const route of [DRY_RUN, APPLY, RECONCILE, MVP_PERSIST]) {
      assert.equal(
        await gateVerdict(routes, { ...route, user, actionId: pull }),
        'refused',
        `P-04: ${user ? user.id : 'anonymous'} must be refused ${route.routePath}`,
      )
    }
  }

  // stock-prep:admin satisfies pull through the ladder, so it pulls AND reconciles — and still
  // does not archive.
  assert.equal(await gateVerdict(routes, { ...DRY_RUN, user: WORKBENCH_ADMIN, actionId: pull }), 'admitted')
  assert.equal(await gateVerdict(routes, { ...APPLY, user: WORKBENCH_ADMIN, actionId: pull }), 'admitted')
  assert.equal(await gateVerdict(routes, { ...RECONCILE, user: WORKBENCH_ADMIN, actionId: pull }), 'admitted')
  assert.equal(await gateVerdict(routes, { ...MVP_PERSIST, user: WORKBENCH_ADMIN, actionId: pull }), 'refused')
}

// ---------------------------------------------------------------------------
// P-13 — 对账不做按项目限制: reconcile admits ANY projectNo of the caller's own tenant,
//        and a malformed projectNo is still 400
// ---------------------------------------------------------------------------
//
// WHAT THIS SECTION USED TO BE, so the change is legible rather than a silent shrinkage. #5516 put a
// project-visibility gate on reconcile behind `MULTITABLE_STOCK_PREP_RECONCILE_PROJECT_DIRECTORY_GATE`
// (default off) and this section asserted both halves of it: armed, the narrowing behaved as designed
// (cases 1-5); off, the route was byte-for-byte the one main had (P-13f). The owner ruled on
// 2026-09-06 that stock-prep will NOT do project ownership and that the gate be DELETED rather than
// left as a switch nobody would turn on. Two structural reasons, both established in the design's
// falsification round: the operator project directory is TENANT-WIDE by construction, so the
// strongest thing the gate could prove was 限本租户的项目 — it cannot tell two operators of one
// factory apart, which is the complaint that motivated it — and its only pass-through ("this tenant
// has archived nothing") inverts into "a never-archived project is refused its FIRST reconcile" the
// moment the tenant archives anything, while archiving is `mvp-persist`, which the operator's own
// four-step pull SKIPs. See docs/development/takeover-beiliao-20260821/
// design-project-ownership-20260906.md §2 方案 B.
//
// SO THIS IS NOW THE OPPOSITE ASSERTION, AND IT IS DELIBERATE RATHER THAN AN ABSENCE. A suite that
// merely stopped mentioning the gate would leave the next reader unable to tell "ruled out" from
// "forgotten", and the first person to notice that one operator can supersede another project's
// PENDING rows would file it as a bug. It is not a bug; it is the boundary this route has, and the
// answer to "who reconciled someone else's project" is the audit trail. What is pinned:
//
//   1. NOT NARROWED BY PROJECT. An operator reconciling a number its own directory does NOT list is
//      not refused, reaches the source read, and gets the SAME outcome as it does for a number the
//      directory DOES list — the projectNo does not change the answer, which is the claim, stated as
//      an equality rather than as the absence of one refusal code.
//   2. THE PROJECT TABLE IS NEVER LOOKED UP. Zero `findObjectSheet` calls for it: the route does not
//      read a directory and admit, it does not read one at all. That is the difference between "same
//      answer" and "same code path", and only the second says the gate is gone.
//   3. THE OPERATOR'S WHOLE HOST-CALL TRACE EQUALS THE PLATFORM ADMIN'S on the identical request —
//      same outcome, same adapter builds, same connection resolutions, same object lookups in the
//      same order, same audit rows. The admin branch returns from `requireTableActionAccess` before
//      anything operator-specific, so it is the baseline, carried in the same process rather than
//      quoted from memory. (Inherited verbatim from P-13f, which measured exactly this while the flag
//      was off; deleting the flag makes it unconditional, not obsolete.)
//   4. THE MALFORMED-projectNo 400 SURVIVED THE GATE. A `projectNo` that is PRESENT but not a usable
//      string — {"projectNo": 200000006}, the shape this domain hands out constantly — is refused
//      400 with the downstream validator's own code and field, before the action lookup, the B2a
//      fence and the source adapter: no external read, no credential decrypt, no audit row. It was
//      never part of the narrowing (it is the malformed-request answer the request was going to get
//      anyway) and it did not go with it.
//   5. DRY-RUN AND APPLY ARE UNCHANGED, as they always were.
// ---------------------------------------------------------------------------

const VISIBLE_PROJECT_NO = '2-20000001'
const FOREIGN_PROJECT_NO = '9-99999999'
const PROJECT_OBJECT_ID = 'plm_stock_preparation_project'
// The deleted gate's refusal code, kept as a NAMED constant with no producer anywhere in the tree:
// the assertions below use it to say "this must never come back", which reads as an intention rather
// than as a stale string somebody forgot to delete.
const RECONCILE_PROJECT_GATE_CODE = 'STOCK_PREPARATION_RECONCILE_PROJECT_NOT_VISIBLE'

function reconcileBody(projectNo) {
  return { parameters: { projectNo } }
}

/** How many times the run asked the provisioning facade for the PROJECT table. */
function projectSheetLookups(harness) {
  return harness.objectSheetLookups.filter((objectId) => objectId === PROJECT_OBJECT_ID).length
}

async function reconcileIsNotNarrowedByProject() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID
  const foreign = { ...RECONCILE, actionId: pull, body: reconcileBody(FOREIGN_PROJECT_NO) }

  // (1) + (2): one directory listing exactly one number, and a reconcile of a DIFFERENT one.
  const operator = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  const operatorCode = await refusalCode(operator.routes, { ...foreign, user: PULLER })
  assert.notEqual(
    operatorCode,
    RECONCILE_PROJECT_GATE_CODE,
    `P-13: reconcile does not narrow by project — a number outside the caller's directory is admitted (got ${operatorCode})`,
  )
  assert.ok(
    operator.adapterPrincipals.length > 0,
    `P-13: ...and the run really went on to the source read (got ${operatorCode})`,
  )
  assert.equal(
    projectSheetLookups(operator),
    0,
    'P-13: ...having never looked the project table up at all — this route reads no directory, rather than reading one that admits',
  )

  // (2') THE INSTRUMENTS, CALIBRATED — the positive control the armed half of P-13f used to be.
  //
  // While #5516's gate existed, this file had a branch that asserted the SAME counter was NON-zero
  // for a refused reconcile ("...and the refusal came from an actual directory read, so P-13f's
  // 'zero lookups' measures the flag"). Deleting the gate deleted that branch — and a zero-count
  // assertion with nothing proving the counter can ever be non-zero is an assertion about a stopped
  // clock. Both of P-13's own instruments were in that state, and both were measured to be, by
  // disabling each recorder in turn and watching this suite stay green:
  //   - `objectSheetLookups` — carries (2) above and the two deepEquals below;
  //   - `auditAppends` — carries "appended no audit row" at (4) and "same audit rows" at (3).
  // (`loadPrincipals`, the third, is NOT in that state: P-09/P-12 drive it off zero, and disabling
  // its recorder turns this suite red. It needs nothing here.)
  //
  // So both are exercised against a route that MUST do the thing they count: the operator project
  // directory, which reads the project table and writes a `project_directory_read` audit row, on the
  // same harness with the same mount options and the same caller. This is not a claim about
  // reconcile — it is the calibration that makes the reconcile claims falsifiable.
  const directoryReader = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  await rawCall(directoryReader.routes, {
    method: 'GET',
    routePath: '/api/integration/stock-preparation/operator/projects',
    user: PULLER,
  })
  assert.ok(
    projectSheetLookups(directoryReader) > 0,
    `P-13: the zeroes above are measurements, not a broken instrument — the directory route drives this same counter off zero (got ${JSON.stringify(directoryReader.objectSheetLookups)})`,
  )
  assert.ok(
    directoryReader.auditAppends.length > 0,
    `P-13: ...and the same for the audit recorder, so "appended no audit row" below is a measurement too (got ${JSON.stringify(directoryReader.auditAppends.map((row) => row && row.action))})`,
  )

  // ...and the number itself changes nothing: the SAME request with a number the directory DOES list
  // gets the SAME answer. This is the positive form of "not narrowed by project"; the notEqual above
  // alone would keep passing if the route grew a different refusal code for the same reason.
  const listed = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  const listedCode = await refusalCode(listed.routes, {
    ...RECONCILE,
    user: PULLER,
    actionId: pull,
    body: reconcileBody(VISIBLE_PROJECT_NO),
  })
  assert.equal(
    operatorCode,
    listedCode,
    'P-13: a projectNo the directory lists and one it does not are the same request to this route',
  )
  assert.deepEqual(
    operator.objectSheetLookups,
    listed.objectSheetLookups,
    'P-13: ...down to the object-sheet lookups, in the same order',
  )

  // (3) the platform admin is the main baseline: same request, same everything.
  const admin = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  const adminCode = await refusalCode(admin.routes, { ...foreign, user: PLATFORM_ADMIN })
  assert.equal(
    operatorCode,
    adminCode,
    "P-13: the operator's outcome is the platform admin's, whose branch returns before anything operator-specific",
  )
  assert.equal(operator.adapterPrincipals.length, admin.adapterPrincipals.length, 'P-13: ...same adapter builds')
  assert.equal(operator.loadPrincipals.length, admin.loadPrincipals.length, 'P-13: ...same connection resolutions')
  assert.deepEqual(operator.objectSheetLookups, admin.objectSheetLookups, 'P-13: ...same object-sheet lookups, in the same order')
  assert.equal(operator.auditAppends.length, admin.auditAppends.length, 'P-13: ...same audit rows')

  // (4) the malformed projectNo: a JSON NUMBER. STATUS AND CODE BOTH — the code alone would keep
  // passing if the thrown error's 400 became a 500 or a 200.
  const numeric = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  const numericResponse = await rawCall(numeric.routes, {
    ...RECONCILE,
    user: PULLER,
    actionId: pull,
    body: { parameters: { projectNo: 99999999 } },
  })
  assert.equal(
    numericResponse.body && numericResponse.body.error && numericResponse.body.error.code,
    'TABLE_ACTION_PARAMETERS_INVALID',
    'P-13: a non-string projectNo is refused as the malformed request it is',
  )
  assert.equal(numericResponse.statusCode, 400, 'P-13: ...with the same 400 the downstream validator would have used')
  assert.equal(numeric.adapterPrincipals.length, 0, 'P-13: ...and it reached no source adapter')
  assert.equal(numeric.loadPrincipals.length, 0, 'P-13: ...no connection resolution / credential decrypt')
  assert.deepEqual(numeric.auditAppends, [], 'P-13: ...and appended no audit row')

  // (5) the other two steps of the operator's own four-step run: unchanged, as they always were. The
  // notEqual is kept deliberately — the gate's code has no producer left in the tree, so it now
  // guards against the narrowing reappearing on the wrong route, while the equality beside it is what
  // actually measures "the projectNo does not narrow these".
  const untouchedForeign = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  const untouchedListed = mountWithSource({ directoryProjectNos: [VISIBLE_PROJECT_NO] })
  for (const route of [DRY_RUN, APPLY]) {
    const foreignCode = await refusalCode(untouchedForeign.routes, {
      ...route,
      user: PULLER,
      actionId: pull,
      body: reconcileBody(FOREIGN_PROJECT_NO),
    })
    assert.notEqual(
      foreignCode,
      RECONCILE_PROJECT_GATE_CODE,
      'P-13: dry-run and apply keep the behaviour they had',
    )
    const listedStepCode = await refusalCode(untouchedListed.routes, {
      ...route,
      user: PULLER,
      actionId: pull,
      body: reconcileBody(VISIBLE_PROJECT_NO),
    })
    assert.equal(
      foreignCode,
      listedStepCode,
      `P-13: ...and neither is narrowed by which project the number belongs to (${route.routePath})`,
    )
  }
}

// ---------------------------------------------------------------------------
// P-05 — the rule is one exported pure function, and the manifest names both halves
// ---------------------------------------------------------------------------

function theRuleIsDeclaredOnceAndTheSplitIsNamed() {
  assert.equal(STOCK_PREP_OPERATOR_PULL_ACTION_ID, 'plm.stock-preparation.pull-bom.v1')

  assert.deepEqual(
    STOCK_PREP_OPERATOR_PULL_STEPS.map((step) => step.step),
    [
      'dry-run',
      // R67 ④: the same dry-run, enqueued and polled.
      'dry-run-job-start',
      'dry-run-job-get',
      'apply',
      // The bounded background channel — the same pull, taken in pieces because the BOM is too big
      // to expand in one request. See P-07.
      'large-bom-expansion-start',
      'large-bom-expansion-get',
      'large-bom-expansion-run',
      'large-bom-expansion-plan',
      'large-bom-apply-start',
      'large-bom-apply-get',
      'large-bom-apply-run',
      'large-bom-expansion-cancel',
      // The step that fills the confirmation queue an operator is pointed at.
      'reconcile',
    ],
    'P-05: exactly these steps moved to the operator tier',
  )
  assert.deepEqual(
    STOCK_PREP_PLATFORM_ADMIN_PULL_STEPS.map((step) => step.step),
    ['mvp-persist'],
    'P-05: exactly one step stayed platform-admin',
  )
  for (const step of STOCK_PREP_OPERATOR_PULL_STEPS) {
    assert.ok(['GET', 'POST'].includes(step.method), `P-05: ${step.step} names a real method`)
    assert.ok(step.path.startsWith('/api/integration/table-actions/:actionId/'))
    assert.ok(['read', 'write', 'admin'].includes(step.legacyGate), 'P-05: each moved step names the legacy gate it keeps')
  }

  // The CONJUNCTION, restated at this boundary — now three-way (R-33): pull AND operate AND read.
  // Operate ∧ read alone (the floor operator) confers nothing here since 2026-10-08.
  const id = STOCK_PREP_OPERATOR_PULL_ACTION_ID
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_OPERATE], id), false)
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_READ], id), false)
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_READ, STOCK_PREP_OPERATE], id), false, 'P-05: the floor operator no longer pulls')
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_PULL], id), false, 'P-05: pull alone confers nothing')
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_READ, STOCK_PREP_PULL], id), false, 'P-05: pull without operate confers nothing')
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_OPERATE, STOCK_PREP_PULL], id), false, 'P-05: pull without read confers nothing')
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL], id), true, 'P-05: the 拉取人员 pulls')
  assert.equal(operatorMayRunStockPrepPull([STOCK_PREP_ADMIN], id), true)
  assert.equal(operatorMayRunStockPrepPull(permissionsOf(PLATFORM_ADMIN), id), true)
  assert.equal(operatorMayRunStockPrepPull([], id), false)
  assert.equal(operatorMayRunStockPrepPull(null, id), false)
  // …and it is `satisfiesStockPrepAccess` at the PULL code, not a second ladder.
  for (const permissions of [[], [STOCK_PREP_READ, STOCK_PREP_OPERATE], PULLER.permissions, [STOCK_PREP_ADMIN], permissionsOf(PLATFORM_ADMIN)]) {
    assert.equal(operatorMayRunStockPrepPull(permissions, id), satisfiesStockPrepAccess(permissions, STOCK_PREP_PULL))
  }
}

// ---------------------------------------------------------------------------
// P-14 — THE REVERSAL (R-33, 2026-10-08): the floor operator is refused EVERY split route,
//        the 拉取人员 is admitted to every one, and nothing the floor kept moved
// ---------------------------------------------------------------------------
//
// Every case before this block ran its admissions as PULLER, so none of them can show that the
// OPERATOR is refused — a suite that renamed its actor would stay green with the gate still on
// OPERATE. This block is the one that reddens on that: route by route, all thirteen members of the
// split, the operate-only actor is refused and the pull actor is admitted. Then the complement: the
// manifest routes the owner kept for the floor (confirm, value read-back, export, handoff, board,
// directory) still admit the operate-only actor, so the reversal narrowed the pull and nothing else.
async function theFloorOperatorNoLongerPullsAndThePullerDoes() {
  const routes = mount()
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID
  // Thirteen since R67 ④ added the background dry-run's enqueue and poll.
  assert.equal(ALL_MOVED_ROUTES.length, 13, 'P-14: the split has exactly thirteen members')

  for (const route of ALL_MOVED_ROUTES) {
    routes.resetHostCalls()
    assert.equal(
      await gateVerdict(routes, { ...route, user: OPERATOR, actionId: pull }),
      'refused',
      `P-14: the floor operator (read+operate, no pull) is refused ${route.step}`,
    )
    assert.equal(routes.hostCallCount(), 0, `P-14: …and the refusal at ${route.step} cost no host call`)
    assert.equal(
      await gateVerdict(routes, { ...route, user: PULLER, actionId: pull }),
      'admitted',
      `P-14: the 拉取人员 (read+operate+pull) passes the gate at ${route.step}`,
    )
    assert.equal(
      await gateVerdict(routes, { ...route, user: PULLER_NO_OPERATE, actionId: pull }),
      'refused',
      `P-14: pull WITHOUT operate is refused ${route.step} — the tier is a three-way conjunction`,
    )
    assert.equal(
      await gateVerdict(routes, { ...route, user: PULLER_ORPHAN, actionId: pull }),
      'refused',
      `P-14: pull alone is refused ${route.step}`,
    )
    assert.equal(
      await gateVerdict(routes, { ...route, user: WORKBENCH_ADMIN, actionId: pull }),
      'admitted',
      `P-14: stock-prep:admin still passes the gate at ${route.step} (the ladder short-circuit is unchanged)`,
    )
    assert.equal(
      await gateVerdict(routes, { ...route, user: PLATFORM_ADMIN, actionId: pull }),
      'admitted',
      `P-14: the platform admin still passes the gate at ${route.step}`,
    )
    // The pull tier is as action-scoped as the operator tier was.
    assert.equal(
      await gateVerdict(routes, { ...route, user: PULLER, actionId: OTHER_ACTION_ID }),
      'refused',
      `P-14: the 拉取人员 is refused ${route.step} for a table action that is not the stock-prep pull`,
    )
  }
  // mvp-persist did not move — not to the puller either.
  assert.equal(await gateVerdict(routes, { ...MVP_PERSIST, user: PULLER, actionId: pull }), 'refused', 'P-14: mvp-persist stays platform-admin')

  // THE COMPLEMENT — what the floor KEPT. Every OPERATE-tier capability in the workbench manifest
  // still admits the operate-only actor, so the reversal touched the pull and nothing else. The
  // routes are read out of the manifest rather than retyped, so a capability that is re-tiered
  // without this list changing cannot slip past. 'admitted' here means "past the permission gate"
  // (the inert harness fails every one of them later, on data it does not have).
  const keptByTheFloor = STOCK_PREP_WORKBENCH_CAPABILITIES.filter((entry) => entry.code === STOCK_PREP_OPERATE)
  assert.deepEqual(
    keptByTheFloor.map((entry) => entry.capability).sort(),
    [
      'confirmationQueue.confirm',
      'confirmationQueue.export',
      'confirmationQueue.projectBoard',
      'confirmationQueue.projectDirectory',
      'confirmationQueue.valueEntry',
      'handoff.advance',
      // S3 (R-37): the O2(a) project-level columns (read / update) and the overview refresh are
      // OPERATE as the ADR writes them (§5) — a floor operator sets 负责人 / 备注 / 计划完成 on the
      // project they work and rebuilds the read-only overview; none of the three pulls anything.
      'projectFields.read',
      'projectFields.update',
      'projectOverview.refresh',
      // 一个项目一张备料表 (S2, R-36): the floor READS its project's sheet state and the registry
      // list; creating a sheet is the PULL tier and is not in this list.
      'projectTarget.list',
      'projectTarget.read',
    ],
    'P-14: the eleven OPERATE capabilities the floor holds (six kept by the owner + the two project-sheet reads + the three S3 routes)',
  )
  for (const entry of keptByTheFloor) {
    assert.equal(
      await gateVerdict(routes, { method: entry.method, routePath: entry.path, user: OPERATOR, actionId: pull, query: { projectNo: 'P-14', decisionId: 'd_1' } }),
      'admitted',
      `P-14: the floor operator still passes the gate at ${entry.capability}`,
    )
  }
  // …and a bare `stock-prep:pull` opens none of them: the code is a pull code, not a value code.
  for (const entry of keptByTheFloor) {
    assert.equal(
      await gateVerdict(routes, { method: entry.method, routePath: entry.path, user: PULLER_ORPHAN, actionId: pull, query: { projectNo: 'P-14', decisionId: 'd_1' } }),
      'refused',
      `P-14: pull alone is refused ${entry.capability}`,
    )
  }

  // S4 (R-38) — THE PULL-TIER MEMBERS OF THE MANIFEST. The project-sheet create (S2) and, since S4,
  // archive / restore — the owner gave 归档 / 恢复 to the 拉取人员 (Q2), not to the floor. Read out of
  // the manifest and pinned by NAME (so a re-tiered capability, or a fourth PULL member, reds here),
  // then driven actor by actor: the floor operator is refused at the gate with zero host work, the
  // 拉取人员 / stock-prep:admin / platform admin pass, and pull without operate (or alone) is refused.
  const pullTier = STOCK_PREP_WORKBENCH_CAPABILITIES.filter((entry) => entry.code === STOCK_PREP_PULL)
  assert.deepEqual(
    pullTier.map((entry) => entry.capability).sort(),
    // S3 fix round 1 (R6): + the overview ENSURE — creating the read-only overview is provisioning, the
    // PULL tier's (R-35), so the OPERATE refresh no longer creates it.
    [
      'projectOverview.ensure', 'projectTarget.archive', 'projectTarget.create', 'projectTarget.restore',
      'projectTarget.sharedRecreate', 'projectTarget.sharedRecreationStatus',
      // Batch-refresh step 4 PR-4 (R-59, D-14): the puller confirms — the six refresh routes (the private hold page,
      // the evidence behind a hold, a relationship's detail, confirm / 「暂不处理」 / end) are PULL members.
      'refresh.confirm', 'refresh.continuation', 'refresh.end', 'refresh.evidence', 'refresh.holds', 'refresh.keep',
      'refresh.deferredSummary',
      // Batch-refresh step 5 PR-8 (R-63): the change plan — its page, its confirm and the review (the puller reviews).
      'refresh.changePlan', 'refresh.changePlanConfirm', 'refresh.changePlanSelectionCheck', 'refresh.reviewComplete',
      // The puller reviews registered archives, allocates a reduction and recovers committed receipts.
      'refresh.projectSnapshotBatches', 'refresh.snapshotReceivedLines', 'refresh.snapshotChanges', 'refresh.snapshotDispatchHistory',
      'refresh.changePlanDispatchSelected', 'refresh.changePlanPreflightReduction', 'refresh.changePlanApplyReduction',
      'refresh.changePlanRecoverReduction', 'refresh.changePlanRecoverMyReductions', 'refresh.reductionHistory',
      // Batch-refresh step 6a-2 (R-91): the puller lists the executions and recovers one (close-unverified stays ADMIN).
      'refresh.executions', 'refresh.executionConfirmation', 'refresh.recover',
      // 人工补充行 B4 fix round 1 (OQ4; R-68): the puller READS the per-sheet switch and the last pull's reminder (the
      // SET stays ADMIN, OQ6).
      'projectTarget.manualRowsRead',
      'projectTarget.materialChangeRulesRead',
      'projectTarget.materialChangeRulesUsage',
      'projectTarget.materialRulePlansRead',
    ].sort(),
    'P-14: the PULL-tier manifest includes shared recreation alongside its existing project and refresh controls',
  )
  for (const entry of pullTier) {
    for (const [user, expected, who] of [
      [OPERATOR, 'refused', 'the floor operator (read+operate, no pull)'],
      [PULLER_NO_OPERATE, 'refused', 'pull without operate'],
      [PULLER_ORPHAN, 'refused', 'pull alone'],
      [PULLER, 'admitted', 'the 拉取人员'],
      [WORKBENCH_ADMIN, 'admitted', 'stock-prep:admin (the ladder)'],
      [PLATFORM_ADMIN, 'admitted', 'the platform admin'],
    ]) {
      routes.resetHostCalls()
      assert.equal(
        await gateVerdict(routes, { method: entry.method, routePath: entry.path, user, authenticatedTenantId: TENANT,
          actionId: pull, body: { confirmProjectNo: 'P-14' } }),
        expected,
        `P-14: ${who} is ${expected} at ${entry.capability}`,
      )
      if (expected === 'refused') assert.equal(routes.hostCallCount(), 0, `P-14: …and the refusal at ${entry.capability} cost no host call`)
    }
  }
}

// ---------------------------------------------------------------------------
// P-06 — the operator branch verifies its tenant; the legacy branch is untouched
// ---------------------------------------------------------------------------

const TENANT_B = 'tenant-b'

async function theOperatorBranchCannotBeSteeredAcrossTenants() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  // A request that CARRIES another tenant is refused outright, never resolved toward it.
  {
    const routes = mount()
    for (const route of [DRY_RUN, APPLY]) {
      const code = await refusalCode(routes, { ...route, user: PULLER, actionId: pull, query: { tenantId: TENANT_B } })
      assert.equal(code, 'OPERATOR_SCOPE_TENANT_MISMATCH', `P-06: ${route.routePath} refuses a steered tenant`)
    }
  }

  // A carried tenant that CONTRADICTS the verified token claim is refused rather than resolved —
  // the header-against-header case that makes `resolveTenantId` alone insufficient here.
  {
    const routes = mount()
    for (const route of [DRY_RUN, APPLY]) {
      const code = await refusalCode(routes, { ...route, user: PULLER, actionId: pull, authenticatedTenantId: TENANT_B })
      assert.equal(code, 'OPERATOR_SCOPE_TENANT_CONTRADICTED', `P-06: ${route.routePath} refuses a contradicted tenant`)
    }
  }

  // The HOST says this principal is not a member of the tenant it claims -> refused. On a
  // tenant-claimless deployment this is the check that makes a spoofed x-tenant-id header useless.
  {
    const routes = mount({ tenantPrincipalDirectory: { async verifyTenantMembership() { return { member: false } } } })
    for (const route of [DRY_RUN, APPLY]) {
      const code = await refusalCode(routes, { ...route, user: PULLER, actionId: pull })
      assert.equal(code, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', `P-06: ${route.routePath} refuses a non-member`)
    }
  }

  // No membership seam at all -> fail CLOSED (501), never proceed on the request's own say-so.
  {
    const routes = mount({ tenantPrincipalDirectory: null })
    for (const route of [DRY_RUN, APPLY]) {
      const code = await refusalCode(routes, { ...route, user: PULLER, actionId: pull })
      assert.equal(code, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', `P-06: ${route.routePath} fails closed without the seam`)
    }
  }

  // A principal with NO tenant of its own holding only the operator tier is refused — the operator
  // branch has no notion of a tenantless caller to serve.
  {
    const routes = mount()
    const tenantless = { id: 'u_pull_tenantless', permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
    for (const route of [DRY_RUN, APPLY]) {
      const code = await refusalCode(routes, { ...route, user: tenantless, actionId: pull })
      assert.equal(code, 'OPERATOR_SCOPE_TENANT_REQUIRED', `P-06: ${route.routePath} refuses a tenantless operator`)
    }
  }

  // THE LEGACY BRANCH IS UNTOUCHED: it returns before any of the above, so an integration:* caller
  // never reaches the scope — proven by the seam being ABSENT and them still getting through.
  {
    const routes = mount({ tenantPrincipalDirectory: null })
    assert.equal(
      await gateVerdict(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull }),
      'admitted',
      'P-06: the legacy tier does not pay for the operator branch',
    )
    assert.equal(
      await gateVerdict(routes, { ...APPLY, user: INTEGRATION_WRITER, actionId: pull }),
      'admitted',
      'P-06: nor does the legacy write tier',
    )
    assert.equal(
      await gateVerdict(routes, { ...DRY_RUN, user: PLATFORM_ADMIN, actionId: pull }),
      'admitted',
      'P-06: nor does the platform admin',
    )
  }
}

// ---------------------------------------------------------------------------
// P-07 — THE BOUNDED BACKGROUND CHANNEL IS THE SAME PULL, SO IT TAKES THE SAME RULE
// ---------------------------------------------------------------------------
//
// THE BUG THIS PINS. The split originally moved dry-run and apply only. But the moment a BOM is too
// large to expand inline, the 项目备料 panel switches to the eight large-BOM routes BY ITSELF — and
// every one of them 403'd for the operator tier, underneath copy that promised
// 「不用重新点同步,也不用联系我们」. The operator was admitted to the easy pull and refused the hard
// one, which is the wrong way round: the projects that need the background channel are the big ones.
//
// Everything the small routes are asserted for is asserted here, route by route, from the manifest.
async function theOperatorReachesTheBoundedBackgroundChannel() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID
  assert.equal(LARGE_BOM_ROUTES.length, 8, 'P-07: all eight background-channel routes are in the split')

  // 1. ADMITTED for the pull-bom action id.
  {
    const routes = mount()
    for (const route of LARGE_BOM_ROUTES) {
      assert.equal(
        await gateVerdict(routes, { ...route, user: PULLER, actionId: pull }),
        'admitted',
        `P-07: the operator may run ${route.step}`,
      )
    }
  }

  // 2. SCOPED TO ONE ACTION ID. The same operator, on any other table action, is refused exactly as
  //    before — the widening is not a wildcard over the table-action namespace, on these routes any
  //    more than on the small ones. AND IT COSTS NO IO.
  {
    const routes = mount()
    for (const route of LARGE_BOM_ROUTES) {
      routes.resetHostCalls()
      assert.equal(
        await gateVerdict(routes, { ...route, user: PULLER, actionId: OTHER_ACTION_ID }),
        'refused',
        `P-07: ${route.step} is refused for a table action that is not the stock-prep pull`,
      )
      assert.equal(routes.hostCallCount(), 0, `P-07: ${route.step} refuses a foreign action id with zero IO`)
    }
  }

  // 3. NOBODY ELSE GAINS. The tiers that hold neither the legacy gate nor the operator conjunction
  //    are still refused everywhere, and still for free.
  {
    const routes = mount()
    for (const user of [ANONYMOUS, LOGGED_IN, OPERATOR_READ, OPERATOR_ORPHAN]) {
      for (const route of LARGE_BOM_ROUTES) {
        routes.resetHostCalls()
        assert.equal(
          await gateVerdict(routes, { ...route, user, actionId: pull }),
          'refused',
          `P-07: ${user ? user.id : 'anonymous'} must be refused ${route.step}`,
        )
        assert.equal(routes.hostCallCount(), 0, `P-07: and reaches no host API doing it`)
      }
    }
  }

  // 4. THE LEGACY TIERS ARE UNCHANGED on these routes too. integration:read still reaches the read
  //    half and still cannot reach the write half.
  {
    const routes = mount()
    for (const route of LARGE_BOM_ROUTES) {
      const step = STOCK_PREP_OPERATOR_PULL_STEPS.find((entry) => entry.step === route.step)
      const legacyUser = step.legacyGate === 'write' ? INTEGRATION_WRITER : INTEGRATION_READER
      assert.equal(
        await gateVerdict(routes, { ...route, user: legacyUser, actionId: pull }),
        'admitted',
        `P-07: the legacy ${step.legacyGate} tier still reaches ${route.step}`,
      )
      if (step.legacyGate === 'write') {
        assert.equal(
          await gateVerdict(routes, { ...route, user: INTEGRATION_READER, actionId: pull }),
          'refused',
          `P-07: integration:read did not gain ${route.step}`,
        )
      }
    }
  }

  // 5. THE TENANT IS VERIFIED, exactly as on the small routes — the whole reason the operator branch
  //    cannot lean on `resolveTenantId`, whose `user.tenantId` is filled from the x-tenant-id REQUEST
  //    HEADER on a tenant-claimless deployment. Every refusal below happens with zero IO.
  {
    const routes = mount()
    for (const route of LARGE_BOM_ROUTES) {
      routes.resetHostCalls()
      assert.equal(
        await refusalCode(routes, { ...route, user: PULLER, actionId: pull, query: { tenantId: TENANT_B } }),
        'OPERATOR_SCOPE_TENANT_MISMATCH',
        `P-07: ${route.step} refuses a steered tenant`,
      )
      assert.equal(routes.hostCallCount(), 0, `P-07: ${route.step} refuses a steered tenant with zero IO`)

      routes.resetHostCalls()
      assert.equal(
        await refusalCode(routes, { ...route, user: PULLER, actionId: pull, authenticatedTenantId: TENANT_B }),
        'OPERATOR_SCOPE_TENANT_CONTRADICTED',
        `P-07: ${route.step} refuses a header contradicting the verified claim`,
      )
      assert.equal(routes.hostCallCount(), 0, `P-07: ${route.step} refuses a contradicted tenant with zero IO`)

      routes.resetHostCalls()
      const tenantless = { id: 'u_pull_tenantless', permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
      assert.equal(
        await refusalCode(routes, { ...route, user: tenantless, actionId: pull }),
        'OPERATOR_SCOPE_TENANT_REQUIRED',
        `P-07: ${route.step} refuses a tenantless operator`,
      )
      assert.equal(routes.hostCallCount(), 0, `P-07: ${route.step} refuses a tenantless operator with zero IO`)
    }
  }

  // The host cannot vouch -> fail CLOSED on every one of them.
  {
    const routes = mount({ tenantPrincipalDirectory: null })
    for (const route of LARGE_BOM_ROUTES) {
      assert.equal(
        await refusalCode(routes, { ...route, user: PULLER, actionId: pull }),
        'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE',
        `P-07: ${route.step} fails closed without the membership seam`,
      )
    }
    // …and the LEGACY branch still returns before any of it, so no existing caller pays for it.
    for (const route of LARGE_BOM_ROUTES) {
      const step = STOCK_PREP_OPERATOR_PULL_STEPS.find((entry) => entry.step === route.step)
      assert.equal(
        await gateVerdict(routes, { ...route, user: step.legacyGate === 'write' ? INTEGRATION_WRITER : INTEGRATION_READER, actionId: pull }),
        'admitted',
        `P-07: the legacy tier does not pay for the operator branch on ${route.step}`,
      )
    }
  }

  // 6. WHAT STAYED, STAYED. mvp-persist is still refused for the operator tier, and the background
  //    channel changes nothing about that.
  {
    const routes = mount()
    assert.equal(
      await gateVerdict(routes, { ...MVP_PERSIST, user: PULLER, actionId: pull }),
      'refused',
      'P-07: mvp-persist is still platform-admin',
    )
  }
}

// ---------------------------------------------------------------------------
// P-08 — THE MANIFEST AND THE ROUTE TABLE AGREE, STEP FOR STEP
// ---------------------------------------------------------------------------
//
// Every moved step must name a route that is actually registered, and every large-BOM route the
// plugin registers must be in the split — otherwise the panel can auto-start a route the manifest
// does not know about, which is exactly how the first cut shipped eight silent 403s.
function everyLargeBomRouteIsInTheSplit() {
  const routes = mount()
  for (const route of ALL_MOVED_ROUTES) {
    assert.ok(
      routes.get(`${route.method.toUpperCase()} ${route.routePath}`),
      `P-08: the manifest names ${route.step}, so the route table must register it`,
    )
  }
  const registeredLargeBom = [...routes.keys()].filter((key) => key.includes('/large-bom/'))
  assert.equal(
    registeredLargeBom.length,
    LARGE_BOM_ROUTES.length,
    `P-08: every registered large-BOM route must be in the split (registered: ${JSON.stringify(registeredLargeBom)})`,
  )
}

// ---------------------------------------------------------------------------
// P-10 — W4: THE TENANT-CLAIM HARD DOOR (MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED)
// ---------------------------------------------------------------------------
//
// NUMBERING. P-09 above is already taken (the pull's data-plane identity), so this block is P-10.
//
// WHAT IT PINS. `auth/jwt-middleware.ts` copies the `x-tenant-id` REQUEST HEADER onto `user.tenantId`
// whenever the verified token carries no tenant claim. Every tenancy check in http-routes.cjs that
// reads `user.tenantId` is therefore, on a claimless deployment, comparing a request header against
// itself — which is why the operator plane was moved to `resolveOperatorValueScope` in #5445. The
// LEGACY `integration:*` tiers were left where they were, because narrowing them is a deployment
// decision rather than a code one. W4 makes the narrowing available and leaves it OFF: with the flag
// set, the tenant a route acts under must have come from the VERIFIED TOKEN PAYLOAD.
//
// The two halves of the claim, and both are asserted below:
//   ON  — a principal whose tenant is only carried (or absent) is refused, before any host work.
//   OFF — every one of those same requests behaves exactly as it does today. That half is the one
//         that makes the flag safe to merge, so it is asserted request-shape for request-shape
//         rather than in the abstract.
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

// THE PRINCIPAL THE FLAG EXISTS FOR: a platform admin on a claimless deployment, whose `tenantId`
// the middleware filled from the header they themselves sent. Indistinguishable, today, from an
// admin whose token really does say `tenant-b`.
const HEADER_FILLED_ADMIN = Object.freeze({ id: 'u_hdr_adm', tenantId: 'tenant-evil', roles: ['admin'], permissions: ['integration:admin'] })
// The same admin with NO tenant at all — `isTenantlessPlatformAdmin`, the one principal
// `resolveTenantId` still lets steer the tenant from the request.
const TENANTLESS_ADMIN = Object.freeze({ id: 'u_tl_adm', roles: ['admin'], permissions: ['integration:admin'] })

/** The five request shapes the flag is about, named once and replayed under ON and OFF. */
const TENANT_CLAIM_CASES = Object.freeze([
  {
    id: 'P-10a',
    what: 'a header-filled admin with NO verified claim',
    call: { user: HEADER_FILLED_ADMIN },
    on: 'OPERATOR_SCOPE_TENANT_REQUIRED',
  },
  {
    id: 'P-10b',
    what: 'the same admin naming the header tenant explicitly on the query string',
    // The explicit tenant is not what decides this: provenance is checked FIRST, so a caller with no
    // claim is refused for having no claim, whatever else the request says.
    call: { user: HEADER_FILLED_ADMIN, query: { tenantId: 'tenant-evil' } },
    on: 'OPERATOR_SCOPE_TENANT_REQUIRED',
  },
  {
    id: 'P-10c',
    what: 'a legacy integration:read holder whose token DOES carry its tenant',
    // Read-only tier, so this one is asserted on DRY-RUN alone: `integration:read` is refused APPLY
    // today for want of the write half (P-04), and replaying it there would measure that, not this.
    routes: [DRY_RUN],
    call: { user: INTEGRATION_READER, authenticatedTenantId: TENANT },
    on: null, // admitted — the flag narrows provenance, not permission
  },
  {
    id: 'P-10c2',
    what: 'a legacy integration:write holder whose token DOES carry its tenant',
    routes: [APPLY],
    call: { user: INTEGRATION_WRITER, authenticatedTenantId: TENANT },
    on: null,
  },
  {
    id: 'P-10d',
    what: 'a tenantless platform admin steering to another tenant from the query string',
    call: { user: TENANTLESS_ADMIN, authenticatedTenantId: TENANT, query: { tenantId: TENANT_B } },
    on: 'OPERATOR_SCOPE_TENANT_MISMATCH',
  },
  {
    id: 'P-10e',
    what: 'a carried tenant that contradicts the verified claim',
    call: { user: HEADER_FILLED_ADMIN, authenticatedTenantId: TENANT },
    on: 'OPERATOR_SCOPE_TENANT_CONTRADICTED',
  },
])

async function theTenantClaimDoorRefusesUnprovenTenantsWhenArmed() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  // P-10a..e — ARMED. Each shape gets its own named refusal, and none of them costs a host call:
  // the door is inside the gate helpers every one of these routes calls first.
  await withTenantClaimFlag('true', async () => {
    const routes = mount()
    for (const testCase of TENANT_CLAIM_CASES) {
      for (const route of testCase.routes || [DRY_RUN, APPLY]) {
        routes.resetHostCalls()
        const code = await refusalCode(routes, { ...route, ...testCase.call, actionId: pull })
        if (testCase.on === null) {
          assert.notEqual(
            code,
            'OPERATOR_SCOPE_TENANT_REQUIRED',
            `${testCase.id}: ${testCase.what} keeps its access — the flag narrows PROVENANCE, not permission`,
          )
          assert.equal(
            await gateVerdict(routes, { ...route, ...testCase.call, actionId: pull }),
            'admitted',
            `${testCase.id}: ${testCase.what} is admitted with the door armed`,
          )
          continue
        }
        assert.equal(code, testCase.on, `${testCase.id}: ${testCase.what} is refused on ${route.routePath}`)
        assert.equal(
          routes.hostCallCount(),
          0,
          `${testCase.id}: …and reaches no host API doing it — the refusal precedes every sheet and record touch`,
        )
      }
    }
  })

  // P-10f — DISARMED IS TODAY, request shape for request shape. All five walk through right now,
  // which is the fact that makes the flag necessary and the default that makes it safe to merge.
  await withTenantClaimFlag(null, async () => {
    const routes = mount()
    for (const testCase of TENANT_CLAIM_CASES) {
      for (const route of testCase.routes || [DRY_RUN, APPLY]) {
        assert.equal(
          await gateVerdict(routes, { ...route, ...testCase.call, actionId: pull }),
          'admitted',
          `${testCase.id}: with the flag unset, ${testCase.what} behaves exactly as it does today`,
        )
      }
    }
  })

  // …and an explicitly falsy value is the same as unset. A gate whose OFF state depended on the var
  // being absent would arm itself the first time someone wrote `=false` into an env file.
  for (const value of ['false', '', 'TRUE_ISH', '1', 'yes']) {
    await withTenantClaimFlag(value, async () => {
      const routes = mount()
      assert.equal(
        await gateVerdict(routes, { ...DRY_RUN, user: HEADER_FILLED_ADMIN, actionId: pull }),
        'admitted',
        `P-10f: ${JSON.stringify(value)} is not 'true', so the door stays open`,
      )
    })
  }
  // Only the exact token arms it (trimmed and case-folded, same idiom as every other MULTITABLE_ gate).
  for (const value of ['true', ' TRUE ', 'True']) {
    await withTenantClaimFlag(value, async () => {
      const routes = mount()
      assert.equal(
        await refusalCode(routes, { ...DRY_RUN, user: HEADER_FILLED_ADMIN, actionId: pull }),
        'OPERATOR_SCOPE_TENANT_REQUIRED',
        `P-10f: ${JSON.stringify(value)} arms the door`,
      )
    })
  }
}

// P-10h — P1 HAS ITS OWN FENCE, WHICH P2 CANNOT STAND IN FOR.
//
// WHY THIS EXISTS. P-10a..f above all reach `resolveTenantId` eventually, so DELETING the P1 call in
// `requireTableActionAccess`'s legacy branch left every one of them green — P2 caught the same
// requests one statement later and answered the same code. A guard whose removal no test notices is
// not a guard, so this pins the thing that is true of P1 ALONE: it is part of the GATE, and the gate
// runs before the route touches the request at all.
//
// THE PROPERTY, STATED PLAINLY: a caller whose tenant is not proven may not probe this route's
// REQUEST VALIDATION. `tableActionDryRun` reads its body one line after the gate
// (`normalizeTableActionBody`, then W3a's `includeMissingComponents` type check), so with P1 in place
// a malformed body from an unproven caller is never even parsed — the answer is the tenancy refusal.
// Delete P1 and the same request answers 400 instead, because it now gets to run the validator first
// and only meets the door afterwards, inside `resolveTenantId`.
//
// That difference is not cosmetic. The gate's whole contract in this file is "401/403 precedes every
// other validation and every IO" (see the handler's own opening comment); an unproven caller who can
// learn which body keys a route accepts, and which types it wants, has been told something by a route
// that was supposed to have refused them.
async function theLegacyBranchDoorPrecedesTheRoutesOwnValidation() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID

  await withTenantClaimFlag('true', async () => {
    const routes = mount()
    // (a) A body the route would reject as malformed. With the door in the gate this is a tenancy
    //     refusal; without it, a 400 that describes the route's own schema.
    for (const body of [
      { includeMissingComponents: 'yes' },  // right key, wrong type — W3a's own check, one line later
      { notARealKey: true },                // unknown key — normalizeTableActionBody, immediately after the gate
    ]) {
      routes.resetHostCalls()
      assert.equal(
        await refusalCode(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull, body }),
        'OPERATOR_SCOPE_TENANT_REQUIRED',
        `P-10h: an unproven caller is refused at the GATE, before ${JSON.stringify(body)} is ever parsed`,
      )
      assert.equal(routes.hostCallCount(), 0, 'P-10h: and reaches no host API')
    }

    // (b) The value-bearing opt-in, which the legacy branch is deliberately NOT entitled to. Without
    //     P1 this answers OPERATOR_SCOPE_TIER_REQUIRED (the W3a scope refusing a caller with no
    //     stock-prep tier) — a true statement about permission that says nothing about provenance,
    //     and one that would arrive AFTER the body was parsed. With P1 the provenance answer comes
    //     first, which is the correct order: we do not tell an unproven caller which tier they lack.
    routes.resetHostCalls()
    assert.equal(
      await refusalCode(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull, body: { includeMissingComponents: true } }),
      'OPERATOR_SCOPE_TENANT_REQUIRED',
      'P-10h: provenance is decided before tier, because the gate runs before the handler',
    )
    assert.equal(routes.hostCallCount(), 0, 'P-10h: still no host work')
  })

  // DISARMED, the same three requests behave exactly as they do today — a 400 for each malformed
  // body, and the W3a tier refusal for the opt-in. This is the half that proves the assertions above
  // are measuring the DOOR and not merely restating what the route already did.
  await withTenantClaimFlag(null, async () => {
    const routes = mount()
    assert.equal(
      await refusalCode(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull, body: { includeMissingComponents: 'yes' } }),
      'TABLE_ACTION_REQUEST_INVALID',
      'P-10h: with the door shut the route validates the body, exactly as today',
    )
    assert.equal(
      await refusalCode(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull, body: { notARealKey: true } }),
      'TABLE_ACTION_REQUEST_INVALID',
      'P-10h: …including the unknown-key refusal',
    )
    assert.equal(
      await refusalCode(routes, { ...DRY_RUN, user: INTEGRATION_READER, actionId: pull, body: { includeMissingComponents: true } }),
      'OPERATOR_SCOPE_TIER_REQUIRED',
      'P-10h: …and W3a still refuses the legacy tier the value-bearing opt-in',
    )
  })
}

// P-10g — THE OPERATOR TIER'S OWN REFUSALS ARE UNCHANGED BY THE FLAG.
//
// The operator branch already resolves the host-vouched scope, and it does so BEFORE the route
// reaches `resolveTenantId`. So the five refusals P-06 pins must answer with the same code whether
// the door is armed or not: if arming it changed any of them, the door would be shadowing the scope
// rather than backing it, and P-06's assurance would have quietly moved to a flagged code path.
async function theOperatorScopeRefusalsAreIdenticalArmedAndDisarmed() {
  const pull = STOCK_PREP_OPERATOR_PULL_ACTION_ID
  const tenantless = { id: 'u_pull_tenantless', permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
  const combinations = [
    { what: 'a steered tenant', mountOptions: undefined, call: { user: PULLER, query: { tenantId: TENANT_B } }, expected: 'OPERATOR_SCOPE_TENANT_MISMATCH' },
    { what: 'a contradicted tenant', mountOptions: undefined, call: { user: PULLER, authenticatedTenantId: TENANT_B }, expected: 'OPERATOR_SCOPE_TENANT_CONTRADICTED' },
    { what: 'a non-member', mountOptions: { tenantPrincipalDirectory: { async verifyTenantMembership() { return { member: false } } } }, call: { user: PULLER }, expected: 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED' },
    { what: 'no membership seam', mountOptions: { tenantPrincipalDirectory: null }, call: { user: PULLER }, expected: 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE' },
    { what: 'a tenantless operator', mountOptions: undefined, call: { user: tenantless }, expected: 'OPERATOR_SCOPE_TENANT_REQUIRED' },
  ]
  for (const flag of [null, 'true']) {
    await withTenantClaimFlag(flag, async () => {
      for (const combination of combinations) {
        const routes = mount(combination.mountOptions)
        for (const route of [DRY_RUN, APPLY]) {
          routes.resetHostCalls()
          assert.equal(
            await refusalCode(routes, { ...route, ...combination.call, actionId: pull }),
            combination.expected,
            `P-10g: ${combination.what} answers the same with the door ${flag === 'true' ? 'ARMED' : 'disarmed'}`,
          )
          assert.equal(routes.hostCallCount(), 0, 'P-10g: and costs no host work either way')
        }
      }
    })
  }

  // WHAT THE FLAG *DOES* COST THE OPERATOR TIER, STATED RATHER THAN LEFT TO BE DISCOVERED IN 222.
  // An operator whose token carries no tenant claim is admitted TODAY (the host membership check is
  // what makes that safe) and is REFUSED once the door is armed — not by the scope, but by
  // `resolveTenantId` downstream of it. That is the whole blast radius of the flag on this plane,
  // and it is why the rollout order in the delivery guide re-issues tokens before setting the var.
  await withTenantClaimFlag(null, async () => {
    const routes = mount()
    assert.equal(
      await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull }),
      'admitted',
      'P-10g: a claimless operator is admitted today',
    )
  })
  await withTenantClaimFlag('true', async () => {
    const routes = mount()
    routes.resetHostCalls()
    assert.equal(
      await refusalCode(routes, { ...DRY_RUN, user: PULLER, actionId: pull }),
      'OPERATOR_SCOPE_TENANT_REQUIRED',
      'P-10g: …and refused once the door is armed, because their tenant was never proven',
    )
    assert.equal(routes.hostCallCount(), 0, 'P-10g: with no host work')
    assert.equal(
      await gateVerdict(routes, { ...DRY_RUN, user: PULLER, actionId: pull, authenticatedTenantId: TENANT }),
      'admitted',
      'P-10g: the SAME operator, once their token carries the claim, is admitted again — the fix is a token, not a grant',
    )
  })
}

async function main() {
  await theOperatorPullsAndReconcilesButDoesNotArchive()
  await theHumanConfirmLoopIsReachableByTheOperator()
  await theOperatorPullReadsAsTheBindingOwner()
  await theDelegationReachesTheConnectionResolution()
  await aStoredLargeBomJobIsRunOnlyByItsCreator()
  await theOperatorReachesTheBoundedBackgroundChannel()
  everyLargeBomRouteIsInTheSplit()
  await reconcileIsNotNarrowedByProject()
  await theOperatorBranchCannotBeSteeredAcrossTenants()
  await theTenantClaimDoorRefusesUnprovenTenantsWhenArmed()
  await theLegacyBranchDoorPrecedesTheRoutesOwnValidation()
  await theOperatorScopeRefusalsAreIdenticalArmedAndDisarmed()
  await theWideningIsNotAWildcardOverTheTableActionNamespace()
  await theLegacyTiersAreExactlyWhatTheyWere()
  theRuleIsDeclaredOnceAndTheSplitIsNamed()
  await theFloorOperatorNoLongerPullsAndThePullerDoes()
  console.log('✓ stock-preparation-operator-pull-gate')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-operator-pull-gate.test.cjs', main)

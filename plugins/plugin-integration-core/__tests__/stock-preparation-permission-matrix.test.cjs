'use strict'

const freshProjectWriteLock = () => require('./support/stock-preparation-project-write-lock-kit.cjs').createInMemoryProjectWriteLock({ timers: 'real' }).lock

const { consumableMap } = require('./support/consumable-storage.cjs')

// O2 / R-11 — the `/stock-prep` confirmation-queue workbench PERMISSION MATRIX.
//
// R-11 (decision-register.md) approves the vocabulary `stock-prep:read | :operate | :admin` with a
// zero-automatic mapping, and states the alignment principle this suite exists to enforce:
//
//     what is visible must be actionable, and what is not permitted must not be visible.
//
// The suite is structured as an ACTOR x ROUTE matrix, and the assertion that carries the principle is
// M-04: for every actor, the capability set the front end may RENDER equals the capability set the
// back end actually ANSWERS — asserted in BOTH directions, so neither "visible but 403s" nor
// "permitted but hidden" can survive. Because both sides are computed from the one frozen manifest in
// stock-preparation-workbench-access.cjs, the equality holds for every permission subset, not just
// the tiers enumerated here.
//
// Guards (each RED-witnessed by mutation; see the PR body's mutation table):
//   M-01 the three changed routes are gated on the NEW codes, and the four actor tiers land on the
//        exact expected status per route (the matrix golden itself)
//   M-02 NO PRIVILEGE REGRESSION: today's platform admin still passes every route in the manifest,
//        including the platform-admin routes
//   M-03 NO PRIVILEGE GAIN: a bare logged-in user, an integration:read holder and an
//        integration:write holder gain NOTHING — R-11's zero-automatic mapping, asserted rather
//        than assumed. Anonymous is refused everywhere with 401.
//   M-04 ALIGNMENT, both directions, per actor: rendered-capability set == answered-route set
//   M-05 the degenerate grant `stock-prep:operate` WITHOUT `stock-prep:read` confers NOTHING on
//        either side — the conjunction is what makes M-04 hold for every subset, not just tidy ones
//   M-06 IN THIS MANIFEST, reconcile and ensure did NOT move: both still refuse every stock-prep
//        code holder through the confirmation-queue control set. (The reconcile ROUTE gained a
//        second, additive tier under the operator pull split — round-2 C13, see M-10 — but that is
//        a different request shape than the one this manifest governs.)
//   M-07 the gate refuses BEFORE any host work (no provisioning/records call on a refused request)
//   M-08 every `stock-prep:*` token appearing in a requireAccess() call in http-routes.cjs is a
//        member of the frozen vocabulary, and every manifest route is really registered
//   M-09 the value-entry read is on OPERATE, not READ: a read-only actor is refused it, and the
//        values-free queue stays readable to them (the deliberate split, pinned)
//   M-10 项目接入 + THE OPERATOR PULL SPLIT: the four table-action routes the project-sync entry
//        drives keep their LEGACY gates; dry-run, apply and reconcile additionally admit the
//        stock-prep operator tier for ONE frozen action id (reconcile joined in round-2 C13); only
//        mvp-persist did not move and still refuses it; the split is not a wildcard over the
//        table-action namespace; and every refusal still costs no host work
//   M-12 (S2 fix round 1; S4) the five project-target routes with the switch ON: gate cells refused
//        by the gate, pass cells served a real 2xx (create 201, read 200, list 200; S4: archive of
//        an active row 200, restore of an archived row 200 — each with its typed confirmation)
//   M-11 W4 THE TENANT-CLAIM HARD DOOR, over the whole manifest: with
//        MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED armed, the capabilities whose tenancy the shared
//        helpers decide refuse a CARRIED tenant (403 OPERATOR_SCOPE_TENANT_REQUIRED, zero host work,
//        zero audit rows), the capabilities already on the host-vouched operator scope are unchanged,
//        and the DIFFERENCE between armed and disarmed is exactly that pinned split — which is also
//        the F3 witness, since converting the confirm write moved it from one side to the other
//
// Hermetic: no DB, no network. Every service the route module requires that these routes must NOT
// touch is stubbed to throw.

const assert = require('node:assert/strict')
const { withRefreshGovernance } = require('./support/stock-preparation-refresh-governance-wiring.cjs')
const fs = require('node:fs')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')

const httpRoutes = require(path.join(LIB, 'http-routes.cjs'))
const {
  PLATFORM_ADMIN_GATE,
  STOCK_PREP_ADMIN,
  STOCK_PREP_LANDING_KEYS,
  STOCK_PREP_OPERATE,
  STOCK_PREP_PERMISSION_CODES,
  STOCK_PREP_PERMISSION_DESCRIPTORS,
  STOCK_PREP_PULL,
  STOCK_PREP_RAIL_GATES,
  STOCK_PREP_RAIL_GATE_OPERATOR_BOARD,
  STOCK_PREP_RAIL_GATE_PULL,
  STOCK_PREP_RAIL_GATE_ROUTE,
  STOCK_PREP_RAIL_GROUPS,
  STOCK_PREP_READ,
  STOCK_PREP_ROUTE_PERMISSION,
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  grantedStockPrepCapabilities,
  requireAccessGateExpressionsInSource,
  satisfiesStockPrepAccess,
  satisfiesStockPrepRailGate,
  stockPrepGateTokensInSource,
  stockPrepWorkbenchLandingKey,
} = require(path.join(LIB, 'stock-preparation-workbench-access.cjs'))
const {
  OBJECT_ID,
  FIRST_CUT_CONFLICT_TYPE,
  STATUSES,
  RESOLUTION_ACTIONS,
} = require(path.join(LIB, 'stock-preparation-confirmation-decisions.cjs'))
const {
  makeFakeProvisioning,
  makeStrictRecordsApi,
  physicalRow,
} = require(path.join(__dirname, 'fixtures', 'stock-preparation-multitable-fakes.cjs'))

const TENANT_ID = 'tenant-a'
const STAGING = `${TENANT_ID}:integration-core`
const LEDGER_SHEET = 'sheet_confirmation_decisions'
const PROJECT_NO = 'PRJ-0001'
const DECISION_ID = 'decision_matrix_1'
const FINGERPRINT = 'sha16:0123456789abcdef'
const HTTP_ROUTES_SOURCE = fs.readFileSync(path.join(LIB, 'http-routes.cjs'), 'utf8')
// R-69 1b-i: a delegating route handler's chain lives in the governed entry it calls; see the module.
const { governedEntrySourceFor } = require(path.join(__dirname, 'support', 'governed-entry-source.cjs'))

// ---------------------------------------------------------------------------
// actors
// ---------------------------------------------------------------------------
//
// All tenant-BOUND to TENANT_ID: the write routes derive the project from the authenticated tenant,
// so a tenantless principal would be refused for a reason unrelated to the permission gate and the
// matrix would be measuring the wrong thing. Synthetic ids only — values-free.

const ANONYMOUS = undefined
const LOGGED_IN = Object.freeze({ id: 'u_plain', tenantId: TENANT_ID, permissions: [] })
const INTEGRATION_READER = Object.freeze({ id: 'u_int_reader', tenantId: TENANT_ID, permissions: ['integration:read'] })
const INTEGRATION_WRITER = Object.freeze({ id: 'u_int_writer', tenantId: TENANT_ID, permissions: ['integration:write'] })
const OPERATOR_READ = Object.freeze({ id: 'u_op_read', tenantId: TENANT_ID, permissions: [STOCK_PREP_READ] })
const OPERATOR_CONFIRM = Object.freeze({ id: 'u_op_confirm', tenantId: TENANT_ID, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] })
// The DEGENERATE grant: operate without read. Must confer nothing (see M-05).
const OPERATOR_ORPHAN_OPERATE = Object.freeze({ id: 'u_op_orphan', tenantId: TENANT_ID, permissions: [STOCK_PREP_OPERATE] })
const WORKBENCH_ADMIN = Object.freeze({ id: 'u_wb_admin', tenantId: TENANT_ID, permissions: [STOCK_PREP_ADMIN] })
const PLATFORM_ADMIN = Object.freeze({ id: 'u_admin', tenantId: TENANT_ID, roles: ['admin'], permissions: ['integration:admin'] })
// R-33 (2026-10-08): the 拉取人员 — read + operate + pull. The pull-bom routes are not manifest
// members (see the operator-pull-gate suite); since S2 (R-36) the manifest carries pull-tier
// capabilities — `projectTarget.create`, and since S4 (R-38) `projectTarget.archive` /
// `projectTarget.restore` — so this actor answers as `operatorConfirm` plus exactly those three.
const PULLER = Object.freeze({ id: 'u_puller', tenantId: TENANT_ID, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] })
// The DEGENERATE pull grant: pull alone. Must confer nothing — it is a pull code, not a value code.
const PULL_ORPHAN = Object.freeze({ id: 'u_pull_orphan', tenantId: TENANT_ID, permissions: [STOCK_PREP_PULL] })

function permissionsOf(user) {
  if (!user) return []
  const permissions = [...(user.permissions || [])]
  for (const role of user.roles || []) permissions.push(`role:${role}`)
  return permissions
}

// ---------------------------------------------------------------------------
// substrate
// ---------------------------------------------------------------------------

function inertService(methods) {
  const service = {}
  for (const method of methods) {
    service[method] = async () => {
      throw new Error(`unexpected service call: ${method}`)
    }
  }
  return service
}

function baseServices() {
  return {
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
    bridgeAgentChecklistStore: inertService(['saveVersion', 'approve', 'retire', 'getForApply']),
  }
}

/** A pending decision row the operator may confirm and read back. Values-free ids only. */
function pendingRow() {
  const row = physicalRow(STAGING, OBJECT_ID, {
    decisionId: DECISION_ID,
    projectNo: PROJECT_NO,
    conflictType: FIRST_CUT_CONFLICT_TYPE,
    status: STATUSES.PENDING,
    inputFingerprint: FINGERPRINT,
    sourceRevision: 'rev-1',
  }, 'rec_seed_1')
  row.sheetId = LEDGER_SHEET
  return row
}

// `tenantPrincipalDirectory` is a PARAMETER because "the host cannot vouch" is a real deployment
// state with its own fail-closed answer (501), and a suite that could only mount the vouching case
// could never tell a route that requires the seam from one that merely happens to have it.
// `ledgerReadFails` is the "multitable is down" deployment state, and it exists for exactly one
// assertion: 对账/确认的审计行带项目号 inserted a ledger READ ahead of the confirm's intent audit
// append, and a read that could take the append down with it would turn today's "audit row + 5xx"
// into "no audit row + 5xx" — the very invariant the append's placement protects.
function mount({
  tenantPrincipalDirectory = { async verifyTenantMembership() { return { member: true } } },
  ledgerReadFails = false,
} = {}) {
  const routes = new Map()
  const provisioning = {
    ...makeFakeProvisioning({
      stagingProjectId: STAGING,
      sheetIdByObjectId: { [OBJECT_ID]: LEDGER_SHEET },
    }),
    // The provisioning API contract requires ensureObject to EXIST (getProvisioningApi checks all
    // three methods before any read). It throws because none of the routes this matrix drives may
    // create a sheet — readiness inspects, and ensure is platform-admin and asserted refused for
    // every stock-prep tier. If a gate ever slipped and let an operator reach a create path, this
    // throws instead of quietly provisioning.
    async ensureObject() {
      throw new Error('unexpected provisioning write: ensureObject')
    },
  }
  const records = makeStrictRecordsApi({
    stagingProjectId: STAGING,
    objectIdBySheetId: { [LEDGER_SHEET]: OBJECT_ID },
    rowsBySheet: { [LEDGER_SHEET]: [pendingRow()] },
  })
  // Counted so M-07 can assert a REFUSED request performs no host work at all.
  let hostCalls = 0
  const countedProvisioning = new Proxy(provisioning, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args) => {
        hostCalls += 1
        return value.apply(target, args)
      }
    },
  })
  const countedRecords = new Proxy(records, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args) => {
        hostCalls += 1
        if (ledgerReadFails && prop === 'queryRecords') {
          throw new Error('records service unavailable')
        }
        return value.apply(target, args)
      }
    },
  })
  const auditAppends = []
  const context = {
    api: {
      http: {
        addRoute(method, routePath, handler) {
          routes.set(`${method.toUpperCase()} ${routePath}`, handler)
        },
      },
      multitable: { provisioning: countedProvisioning, records: countedRecords },
    },
    storage: consumableMap({ durable: false }),
    config: {},
  }
  const services = baseServices()
  services.stockPreparationAuditStore = {
    async append(entry) {
      auditAppends.push(entry)
      return { ok: true }
    },
  }
  // Present so reconcile passes the lease accessor and reaches its NEXT dependency — which is what
  // lets the matrix tell "refused by the gate" apart from "gate passed, failed downstream".
  // 一线看得见自己工厂的项目: the host tenant principal directory. Present (and admitting) so the
  // project-directory route reaches its READ for a permitted actor — otherwise every 'pass' cell for
  // that capability would be a 501 for a reason unrelated to the permission gate, and the matrix
  // would be measuring the wrong thing. The gate cells are unaffected: they refuse before this.
  if (tenantPrincipalDirectory) services.tenantPrincipalDirectory = tenantPrincipalDirectory
  services.stockPreparationConfirmationReconcileLease = {
    async acquire() {
      return { leaseId: 'lease_1' }
    },
    async release() {
      return true
    },
    async renew() {
      return true
    },
  }
  httpRoutes.registerIntegrationRoutes({
    context,
    services: withRefreshGovernance(services),
    logger: { info() {}, warn() {}, error() {} },
  })
  return {
    routes,
    auditAppends,
    hostCallCount: () => hostCalls,
  }
}

function createResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
  }
}

async function call(routes, method, routePath, req = {}) {
  const handler = routes.get(`${method.toUpperCase()} ${routePath}`)
  assert.ok(handler, `route ${method} ${routePath} is registered`)
  const res = createResponse()
  // `authenticatedTenantId` is the host's VERIFIED token claim, and it is set ONLY when a case asks
  // for one. Every actor above therefore models the deployment this plugin actually ships to: tokens
  // with no tenant claim, whose `user.tenantId` the auth middleware filled from the `x-tenant-id`
  // REQUEST HEADER. That is not a convenience of the harness — it is the condition under which the
  // tenancy assertions below mean anything.
  const request = { user: req.user, body: req.body || {}, query: req.query || {}, params: req.params || {} }
  if (req.authenticatedTenantId !== undefined) request.authenticatedTenantId = req.authenticatedTenantId
  await handler(request, res)
  assert.notEqual(res.body, undefined, `${method} ${routePath} produced a body`)
  return res
}

/**
 * "The GATE refused this caller" — narrower than "the response was 4xx".
 *
 * Only requireAccess emits UNAUTHENTICATED / FORBIDDEN. Matching the CODE, not merely the status,
 * keeps a downstream 403 (a tenant-scope refusal, say) from being miscounted as a permission
 * refusal, which would let a broken gate read as a working one.
 */
function refusedByGate(res) {
  if (![401, 403].includes(res.statusCode)) return false
  const code = res.body && res.body.error && res.body.error.code
  return code === 'UNAUTHENTICATED' || code === 'FORBIDDEN'
}

/** The per-capability request shape, so one loop can drive every route in the manifest. */
const REQUEST_BY_CAPABILITY = Object.freeze({
  'confirmationQueue.readiness': () => ({ query: {} }),
  'confirmationQueue.list': () => ({ query: { projectNo: PROJECT_NO } }),
  'confirmationQueue.valueEntry': () => ({ query: { decisionId: DECISION_ID } }),
  'confirmationQueue.confirm': () => ({
    body: {
      decisionId: DECISION_ID,
      inputFingerprint: FINGERPRINT,
      resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    },
  }),
  'shortage.read': () => ({ query: {}, authenticatedTenantId: TENANT_ID }),
  'inventory.status': () => ({ query: {}, authenticatedTenantId: TENANT_ID }),
  'inventory.refresh': () => ({ body: {}, authenticatedTenantId: TENANT_ID }),
  'confirmationQueue.ensure': () => ({ body: {} }),
  'confirmationQueue.reconcile': () => ({ params: { actionId: 'plm-stock-preparation' }, body: {} }),
  // The shared mount()'s provisioning/records fakes only know the confirmation-decision LEDGER object
  // (LEDGER_SHEET), not plm_stock_preparation_main — a 'pass' actor therefore reaches a 404 downstream
  // (findObjectSheet misses -> zero rows -> PREP_LINE_EXPORT_PROJECT_NOT_FOUND), which is exactly the
  // "gate let it through, something else happened" case M-01 measures (404 is not refusedByGate).
  'confirmationQueue.export': () => ({ query: { projectNo: PROJECT_NO } }),
  // 一线看得见自己工厂的项目: the operator project directory takes no selector — it IS the selector.
  // A 'pass' actor reaches the read and gets an empty-but-successful directory (the shared mount()'s
  // provisioning only knows the LEDGER object, so the project table misses and directoryReady is
  // false), which is exactly the "gate let it through, something else happened" case M-01 measures.
  'confirmationQueue.projectDirectory': () => ({ query: {} }),
  // 通知下一步. The shared mount() configures no handoff chain and injects no handoff store, so a
  // 'pass' actor lands PAST the gate on the feature's inert behaviour: the status read answers 200
  // with `configured: false`, and the advance answers 501 STOCK_PREPARATION_HANDOFF_NOT_CONFIGURED.
  // Neither is refusedByGate, which is exactly the "the gate let it through, something else happened"
  // case M-01 measures — and it doubles as a restatement here that an unconfigured deployment refuses
  // by CONFIG rather than by permission.
  'handoff.read': () => ({ query: { projectNo: PROJECT_NO } }),
  'handoff.advance': () => ({ body: { projectNo: PROJECT_NO, fromStepKey: 'prep_entry' } }),
  // 项目备料页: the project number is a PATH param. Like the export above, a 'pass' actor reaches the
  // read and then 404s downstream (the shared mount()'s provisioning knows only the LEDGER object),
  // which is exactly the "gate let it through, something else happened" case M-01 measures.
  'confirmationQueue.projectBoard': () => ({ params: { projectNo: PROJECT_NO } }),
  // 一个项目一张备料表 (S2, R-36). The shared mount() leaves MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED
  // unset, so a 'pass' actor lands PAST the gate on 404 STOCK_PREPARATION_PROJECT_SHEETS_DISABLED —
  // a refusal by CONFIG, not by permission (the routes check the gate first, the switch second), which
  // is exactly the "gate let it through, something else happened" case M-01 measures. The routes
  // themselves, switch on, are driven tier by tier in stock-preparation-project-target-routes.test.cjs.
  'projectTarget.read': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectTarget.create': () => ({ params: { projectNo: PROJECT_NO }, body: {} }),
  'projectTarget.sharedRecreationStatus': () => ({ params: { projectNo: PROJECT_NO } }),
  'projectTarget.sharedRecreate': () => ({ params: { projectNo: PROJECT_NO }, body: { deletionId: '00000000-0000-4000-8000-000000000001' } }),
  'projectTarget.list': () => ({ query: {} }),
  // S4 (R-38): the lifecycle routes carry their typed confirmation, so a 'pass' actor lands on the
  // switch-off 404 for the same reason the three above do — not on a 400 about the body.
  'projectTarget.archive': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, expectedTargetId: `seed-${TENANT_ID}-${PROJECT_NO}` } }),
  'projectTarget.restore': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, expectedTargetId: `seed-${TENANT_ID}-${PROJECT_NO}` } }),
  // PR B (R-53 / R-54): the pilot read and the typed-confirmation enable — ADMIN; past the gate they land
  // on the same switch-off 404 (gate first, switch second). Switch on, tier by tier, in
  // stock-preparation-pilot-routes.test.cjs; the read also joins M-12 below.
  'projectTarget.pilotRead': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectTarget.pilotEnable': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO } }),
  // 人工补充行 B4 (R-68): the switch read (PULL) and the typed-confirmation set (ADMIN); past the gate they land on the
  // same switch-off 404 (gate first, switch second), and the set carries a well-formed body so a 'pass' cell never
  // meets a 400 that could mask the gate. Switch on, tier by tier, in stock-preparation-manual-rows-switch-routes.test.cjs;
  // the read also joins M-12 below.
  'projectTarget.manualRowsRead': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectTarget.manualRowsSet': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, policy: 'disabled' } }),
  'projectTarget.materialChangeRulesRead': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectTarget.materialChangeRulesUsage': () => ({ params: {}, query: {} }),
  'projectTarget.materialChangeRulesSet': () => ({ params: { projectNo: PROJECT_NO }, body: {
    expectedTargetId: `seed-${TENANT_ID}-${PROJECT_NO}`, expectedVersion: 0,
    rules: { active: { preset: 'custom', name: '非标设备', overrides: {} }, saved: [] },
  } }),
  // The shared rule plans: the list (PULL), a create and a copy into one sheet (both ADMIN).
  'projectTarget.materialRulePlansRead': () => ({ params: {}, query: {} }),
  'projectTarget.materialRulePlansSave': () => ({ params: {}, body: {
    planId: null, expectedVersion: 0, status: 'active', plan: { preset: 'custom', name: 'Synthetic shared plan', overrides: {} },
  } }),
  'projectTarget.materialRulePlanApply': () => ({ params: { projectNo: PROJECT_NO }, body: {
    expectedTargetId: `seed-${TENANT_ID}-${PROJECT_NO}`, expectedVersion: 0,
    planId: 'srp_00000000-0000-4000-8000-000000000001', expectedPlanVersion: 1, replaceExisting: false,
  } }),
  // 批次标识 BI-1b (R-65): the pull-batch status read.
  'projectTarget.pullBatchRead': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  // 批次标识 BI-7 (R-65): the pull-batch settings read and the two writes (ADMIN). Well-formed bodies, so a 'pass' cell
  // lands on the switch-off 404 SETTINGS_DISABLED (gate first, switches second) and never on a 400 that could mask the
  // gate. Switches on, tier by tier, in stock-preparation-pull-batch-settings-routes.test.cjs (SR-02).
  'defaultWarehouse.read': () => ({ query: {} }),
  'defaultWarehouse.set': () => ({ body: { expectedVersion: 0, warehouseCode: null } }),
  'pullBatch.settingsRead': () => ({ query: {} }),
  'pullBatch.settingsSet': () => ({ body: { expectedVersion: 0, firstPullBatchRule: 'material' } }),
  'projectTarget.pullBatchSettingsSet': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, expectedVersion: 0, firstPullBatchRule: 'material' } }),
  // 批次标识 BI-2 (R-65): the install's harmless mode — a dry-run (the gate is what the matrix proves).
  'projectTarget.pullBatchInstall': () => ({ params: { projectNo: PROJECT_NO }, body: { mode: 'dry_run', confirmProjectNo: PROJECT_NO } }),
  // Batch-refresh step 6d-2a (S6-6; R-91): the doubled-sheet repair — its harmless mode (a preview that lists), the fills
  // report and the run list. Well-formed shapes, so a 'pass' cell lands on the switch-off 404 (gate first, switches
  // second) and never on a 400 that could mask the gate. Switches on, tier by tier, in
  // stock-preparation-sheet-repair-routes.test.cjs (RR-01).
  'projectTarget.sheetRepair': () => ({ params: { projectNo: PROJECT_NO }, body: { mode: 'preview', recipe: 'retire_superseded_root_subtree', confirmProjectNo: PROJECT_NO } }),
  'projectTarget.sheetRepairFillsReport': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectTarget.sheetRepairRuns': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  // PR-4 (R-59): the six refresh routes. Well-formed shapes, so a 'pass' cell reaches the route's own answer
  // (an unconfigured action / no such hold on this bare mount) and never a 400 that could mask the gate.
  'refresh.holds': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'refresh.deferredSummary': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'refresh.evidence': () => ({ params: { projectNo: PROJECT_NO, holdId: 'hold_synthetic' }, query: {} }),
  'refresh.keep': () => ({ params: { projectNo: PROJECT_NO, holdId: 'hold_synthetic' }, body: { confirmProjectNo: PROJECT_NO } }),
  'refresh.confirm': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, holdId: 'hold_synthetic', holdFingerprint: 'a'.repeat(64), comparisonFingerprint: 'b'.repeat(64), evidenceFingerprint: 'c'.repeat(64), candidateId: 'd'.repeat(64), readReceipt: 'e'.repeat(32), basis: { kind: 'puller_confirmed_same_demand' }, acknowledge: { historyUnknown: true } } }),
  'refresh.continuation': () => ({ params: { projectNo: PROJECT_NO, id: 'cont_synthetic' }, query: {} }),
  'refresh.end': () => ({ params: { projectNo: PROJECT_NO, id: 'cont_synthetic' }, body: { confirmProjectNo: PROJECT_NO, revision: 1, outcome: 'escalate_special_repair' } }),
  // PR-8 (R-63): the three change-plan routes, PULL tier. Well-formed shapes (a 'pass' cell reaches the route's own
  // answer on this bare mount, never a 400 that could mask the gate).
  'refresh.changePlan': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'refresh.changePlanConfirm': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, holdIds: ['hold_synthetic'], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32) } }),
  'refresh.projectSnapshotBatches': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'refresh.snapshotChanges': () => ({ params: { snapshotBatchId: 'batch_synthetic' } }),
  'refresh.snapshotDispatchHistory': () => ({ params: { snapshotBatchId: 'batch_synthetic' } }),
  'refresh.snapshotReceivedLines': () => ({ params: { snapshotBatchId: 'batch_synthetic' } }),
  'refresh.changePlanPreflightReduction': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, holdIds: ['hold_synthetic'], decisionVersion: 1, deferredHoldIds: [], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32), disposition: { holdId: 'hold_synthetic', mode: 'reduce', treatment: 'keep', fingerprint: 'f'.repeat(64), comparisonSelection: { demandId: 'd', references: [{ recordId: 'r', recordVersion: 1 }], snapshotBatchId: 'b', snapshotLineId: 'l', snapshotVersion: 2, candidateSetFingerprint: 'a'.repeat(64) }, allocations: [{ recordId: 'r', recordVersion: 1, reduceBy: 1 }] } } }),
  'refresh.reductionHistory': () => ({ params: { projectNo: PROJECT_NO }, query: { page: '0' } }),
  'refresh.changePlanRecoverMyReductions': () => ({ params: { projectNo: PROJECT_NO }, body: { page: 0 } }),
  'refresh.changePlanRecoverReduction': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmReduction: true, operationId: '46559b80-12a0-45e2-805d-c59cf536812b', confirmProjectNo: PROJECT_NO, holdIds: ['hold_synthetic'], decisionVersion: 1, deferredHoldIds: [], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32), disposition: { holdId: 'hold_synthetic', mode: 'reduce', treatment: 'keep', fingerprint: 'f'.repeat(64), comparisonSelection: { demandId: 'd', references: [{ recordId: 'r', recordVersion: 1 }], snapshotBatchId: 'b', snapshotLineId: 'l', snapshotVersion: 2, candidateSetFingerprint: 'a'.repeat(64) }, allocations: [{ recordId: 'r', recordVersion: 1, reduceBy: 1 }] } } }),
  'refresh.changePlanApplyReduction': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmReduction: true, operationId: '46559b80-12a0-45e2-805d-c59cf536812b', confirmProjectNo: PROJECT_NO, holdIds: ['hold_synthetic'], decisionVersion: 1, deferredHoldIds: [], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32), disposition: { holdId: 'hold_synthetic', mode: 'reduce', treatment: 'keep', fingerprint: 'f'.repeat(64), comparisonSelection: { demandId: 'd', references: [{ recordId: 'r', recordVersion: 1 }], snapshotBatchId: 'b', snapshotLineId: 'l', snapshotVersion: 2, candidateSetFingerprint: 'a'.repeat(64) }, allocations: [{ recordId: 'r', recordVersion: 1, reduceBy: 1 }] } } }),
  'refresh.changePlanDispatchSelected': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, holdIds: ['hold_synthetic'], decisionVersion: 1, deferredHoldIds: [], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32), disposition: { holdId: 'hold_synthetic', mode: 'independent' } } }),
  'refresh.changePlanSelectionCheck': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, holdIds: ['hold_synthetic', 'deferred_synthetic'], decisionVersion: 1, deferredHoldIds: ['deferred_synthetic'], holdSetFingerprint: 'a'.repeat(64), planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32) } }),
  'refresh.reviewComplete': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, changePlanId: 'chp_synthetic', contentDigest: 'd'.repeat(64), conclusion: 'handled', readReceipt: 'e'.repeat(32) } }),
  // Step 6a-2 (S6-2; R-91): the recovery routes. Well-formed shapes (a 'pass' cell reaches the route's own answer on this
  // bare mount — an unconfigured action / no such execution — never a 400 that could mask the gate).
  'refresh.executions': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'refresh.executionConfirmation': () => ({ params: { projectNo: PROJECT_NO, executionId: 'exe_synthetic' }, query: { recordCursor: '0' } }),
  'refresh.recover': () => ({ params: { projectNo: PROJECT_NO, executionId: 'exec_synthetic' }, body: { confirmProjectNo: PROJECT_NO, mode: 'verify' } }),
  'refresh.closeUnverified': () => ({ params: { projectNo: PROJECT_NO, executionId: 'exec_synthetic' }, body: { confirmProjectNo: PROJECT_NO, mode: 'inspect' } }),
  // Step 6d-1b (S6-5; R-91): the census and the remnant acknowledgement (ADMIN). Well-formed shapes, so a 'pass' cell
  // reaches the route's own answer on this bare mount (the switch-off 404 / an unconfigured action), never a 400.
  'projectTarget.census': () => ({ query: {} }),
  'projectTarget.censusRead': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectTarget.remnantAcknowledge': () => ({ params: { projectNo: PROJECT_NO }, body: { confirmProjectNo: PROJECT_NO, componentHandle: 'a'.repeat(24), basis: 'head_not_ordered', runbookRef: 'R-91', acknowledge: { customerAnswered: true } } }),
  'projectTarget.remnantRevoke': () => ({ params: { projectNo: PROJECT_NO, acknowledgementId: 'cr_synthetic' }, body: { confirmProjectNo: PROJECT_NO, runbookRef: 'R-91' } }),
  // S3 (R-37): the project-fields pair and the overview refresh — OPERATE, and past the gate they land
  // on the same switch-off 404 (gate first, switch second, body third). The PUT carries one whitelisted
  // key so a switch-ON mount (M-12) is a real 200 rather than a 422 about an empty patch.
  'projectFields.read': () => ({ params: { projectNo: PROJECT_NO }, query: {} }),
  'projectFields.update': () => ({ params: { projectNo: PROJECT_NO }, body: { note: 'synthetic note', expected: { note: null }, expectedRegistrationVersion: '0'.repeat(64) } }),
  'projectOverview.refresh': () => ({ body: {} }),
  // S3 fix round 1 (R6): the PULL-tier overview ensure — an empty body, like the create.
  'projectOverview.ensure': () => ({ body: {} }),
  // S5b (R-39) 「成员与权限」. The shared mount() leaves STOCK_PREP_MEMBERS_PAGE_ENABLED unset and injects no
  // members port, so a 'pass' actor lands PAST the gate on 404 STOCK_PREP_MEMBERS_PAGE_DISABLED — a refusal
  // by CONFIG after the WORKBENCH_ADMIN gate, exactly the "gate let it through, something else happened"
  // case M-01 measures. Switch on, tier by tier, in stock-preparation-members-routes.test.cjs.
  'members.read': () => ({ query: {} }),
  'members.customRoleCreate': () => ({ body: { name: 'syn-role', permissionCodes: [STOCK_PREP_READ] } }),
  'members.customRoleUpdate': () => ({ params: { roleId: 'stock-prep_c_0a1b2c3d' }, body: { name: 'syn-role' } }),
  'members.customRoleProjectTargets': () => ({ params: { roleId: 'stock-prep_c_0a1b2c3d' }, body: { projectNos: [PROJECT_NO] } }),
})

async function callCapability(routes, capability, user, extra = {}) {
  const build = REQUEST_BY_CAPABILITY[capability.capability]
  assert.ok(build, `capability ${capability.capability} has a request shape`)
  return call(routes, capability.method, capability.path, { ...build(), user, ...extra })
}

/** The capability ids the BACK END actually answers for this user (i.e. does not refuse at the gate). */
async function answeredCapabilities(routes, user) {
  const answered = []
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
    const res = await callCapability(routes, capability, user)
    if (!refusedByGate(res)) answered.push(capability.capability)
  }
  return answered
}

// ---------------------------------------------------------------------------
// M-01 the matrix golden
// ---------------------------------------------------------------------------

// Expected outcome per actor x capability. `gate` = refused by requireAccess; `pass` = the gate let
// it through (whatever happens downstream). Written out in full rather than derived, so a change in
// the decision function has to be RESTATED here to stay green — a derived table would silently agree
// with whatever the code does.
const MATRIX = Object.freeze({
  anonymous: Object.freeze({
    'confirmationQueue.readiness': 'gate',
    'confirmationQueue.list': 'gate',
    'confirmationQueue.valueEntry': 'gate',
    'confirmationQueue.confirm': 'gate',
    'confirmationQueue.export': 'gate',
    'confirmationQueue.projectDirectory': 'gate',
    'handoff.read': 'gate',
    'handoff.advance': 'gate',
    'confirmationQueue.projectBoard': 'gate',
    'projectTarget.read': 'gate',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'gate',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'gate',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'gate',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'gate',
    'projectFields.update': 'gate',
    'projectOverview.refresh': 'gate',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  loggedIn: Object.freeze({
    'confirmationQueue.readiness': 'gate',
    'confirmationQueue.list': 'gate',
    'confirmationQueue.valueEntry': 'gate',
    'confirmationQueue.confirm': 'gate',
    'confirmationQueue.export': 'gate',
    'confirmationQueue.projectDirectory': 'gate',
    'handoff.read': 'gate',
    'handoff.advance': 'gate',
    'confirmationQueue.projectBoard': 'gate',
    'projectTarget.read': 'gate',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'gate',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'gate',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'gate',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'gate',
    'projectFields.update': 'gate',
    'projectOverview.refresh': 'gate',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  integrationWriter: Object.freeze({
    'confirmationQueue.readiness': 'gate',
    'confirmationQueue.list': 'gate',
    'confirmationQueue.valueEntry': 'gate',
    'confirmationQueue.confirm': 'gate',
    'confirmationQueue.export': 'gate',
    'confirmationQueue.projectDirectory': 'gate',
    'handoff.read': 'gate',
    'handoff.advance': 'gate',
    'confirmationQueue.projectBoard': 'gate',
    'projectTarget.read': 'gate',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'gate',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'gate',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'gate',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'gate',
    'projectFields.update': 'gate',
    'projectOverview.refresh': 'gate',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  operatorRead: Object.freeze({
    'confirmationQueue.readiness': 'pass',
    'confirmationQueue.list': 'pass',
    'confirmationQueue.valueEntry': 'gate',
    'confirmationQueue.confirm': 'gate',
    'confirmationQueue.export': 'gate',
    'confirmationQueue.projectDirectory': 'gate',
    'handoff.read': 'pass',
    'handoff.advance': 'gate',
    'confirmationQueue.projectBoard': 'gate',
    'projectTarget.read': 'gate',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'gate',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'pass',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'pass',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'gate',
    'projectFields.update': 'gate',
    'projectOverview.refresh': 'gate',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  operatorConfirm: Object.freeze({
    'confirmationQueue.readiness': 'pass',
    'confirmationQueue.list': 'pass',
    'confirmationQueue.valueEntry': 'pass',
    'confirmationQueue.confirm': 'pass',
    'confirmationQueue.export': 'pass',
    'confirmationQueue.projectDirectory': 'pass',
    'handoff.read': 'pass',
    'handoff.advance': 'pass',
    'confirmationQueue.projectBoard': 'pass',
    'projectTarget.read': 'pass',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'pass',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'pass',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'pass',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'pass',
    'projectFields.update': 'pass',
    'projectOverview.refresh': 'pass',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  orphanOperate: Object.freeze({
    'confirmationQueue.readiness': 'gate',
    'confirmationQueue.list': 'gate',
    'confirmationQueue.valueEntry': 'gate',
    'confirmationQueue.confirm': 'gate',
    'confirmationQueue.export': 'gate',
    'confirmationQueue.projectDirectory': 'gate',
    'handoff.read': 'gate',
    'handoff.advance': 'gate',
    'confirmationQueue.projectBoard': 'gate',
    'projectTarget.read': 'gate',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'gate',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'gate',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'gate',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'gate',
    'projectFields.update': 'gate',
    'projectOverview.refresh': 'gate',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  workbenchAdmin: Object.freeze({
    'confirmationQueue.readiness': 'pass',
    'confirmationQueue.list': 'pass',
    'confirmationQueue.valueEntry': 'pass',
    'confirmationQueue.confirm': 'pass',
    'confirmationQueue.export': 'pass',
    'confirmationQueue.projectDirectory': 'pass',
    'handoff.read': 'pass',
    'handoff.advance': 'pass',
    'confirmationQueue.projectBoard': 'pass',
    'projectTarget.read': 'pass',
    'projectTarget.create': 'pass',
    'projectTarget.sharedRecreationStatus': 'pass',
    'projectTarget.sharedRecreate': 'pass',
    'projectTarget.list': 'pass',
    'projectTarget.archive': 'pass',
    'projectTarget.restore': 'pass',
    'projectTarget.pilotRead': 'pass',
    'projectTarget.pilotEnable': 'pass',
    'projectTarget.manualRowsRead': 'pass',
    'projectTarget.manualRowsSet': 'pass',
    'projectTarget.materialChangeRulesRead': 'pass',
    'projectTarget.materialChangeRulesUsage': 'pass',
    'projectTarget.materialChangeRulesSet': 'pass',
    'projectTarget.materialRulePlansRead': 'pass',
    'projectTarget.materialRulePlansSave': 'pass',
    'projectTarget.materialRulePlanApply': 'pass',
    'projectTarget.pullBatchRead': 'pass',
    'defaultWarehouse.read': 'pass',
    'defaultWarehouse.set': 'pass',
    'shortage.read': 'pass',
    'pullBatch.settingsRead': 'pass',
    'pullBatch.settingsSet': 'pass',
    'projectTarget.pullBatchSettingsSet': 'pass',
    'projectTarget.pullBatchInstall': 'pass',
    'projectTarget.sheetRepair': 'pass',
    'projectTarget.sheetRepairFillsReport': 'pass',
    'projectTarget.sheetRepairRuns': 'pass',
    'refresh.holds': 'pass',
    'refresh.deferredSummary': 'pass',
    'refresh.evidence': 'pass',
    'refresh.keep': 'pass',
    'refresh.confirm': 'pass',
    'refresh.continuation': 'pass',
    'refresh.end': 'pass',
    'refresh.changePlan': 'pass',
    'refresh.changePlanConfirm': 'pass',
    'refresh.changePlanSelectionCheck': 'pass',
    'refresh.changePlanPreflightReduction': 'pass',
    'refresh.reductionHistory': 'pass',
    'refresh.changePlanRecoverMyReductions': 'pass',
    'refresh.changePlanRecoverReduction': 'pass',
    'refresh.changePlanApplyReduction': 'pass',
    'refresh.changePlanDispatchSelected': 'pass',
    'refresh.projectSnapshotBatches': 'pass',
    'refresh.snapshotChanges': 'pass',
    'refresh.snapshotDispatchHistory': 'pass',
    'refresh.snapshotReceivedLines': 'pass',
    'refresh.reviewComplete': 'pass',
    'refresh.executions': 'pass',
    'refresh.executionConfirmation': 'pass',
    'refresh.recover': 'pass',
    'refresh.closeUnverified': 'pass',
    'projectTarget.census': 'pass',
    'projectTarget.censusRead': 'pass',
    'projectTarget.remnantAcknowledge': 'pass',
    'projectTarget.remnantRevoke': 'pass',
    'projectFields.read': 'pass',
    'projectFields.update': 'pass',
    'projectOverview.refresh': 'pass',
    'projectOverview.ensure': 'pass',
    'members.read': 'pass',
    'members.customRoleCreate': 'pass',
    'members.customRoleUpdate': 'pass',
    'members.customRoleProjectTargets': 'pass',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  platformAdmin: Object.freeze({
    'confirmationQueue.readiness': 'pass',
    'confirmationQueue.list': 'pass',
    'confirmationQueue.valueEntry': 'pass',
    'confirmationQueue.confirm': 'pass',
    'confirmationQueue.export': 'pass',
    'confirmationQueue.projectDirectory': 'pass',
    'handoff.read': 'pass',
    'handoff.advance': 'pass',
    'confirmationQueue.projectBoard': 'pass',
    'projectTarget.read': 'pass',
    'projectTarget.create': 'pass',
    'projectTarget.sharedRecreationStatus': 'pass',
    'projectTarget.sharedRecreate': 'pass',
    'projectTarget.list': 'pass',
    'projectTarget.archive': 'pass',
    'projectTarget.restore': 'pass',
    'projectTarget.pilotRead': 'pass',
    'projectTarget.pilotEnable': 'pass',
    'projectTarget.manualRowsRead': 'pass',
    'projectTarget.manualRowsSet': 'pass',
    'projectTarget.materialChangeRulesRead': 'pass',
    'projectTarget.materialChangeRulesUsage': 'pass',
    'projectTarget.materialChangeRulesSet': 'pass',
    'projectTarget.materialRulePlansRead': 'pass',
    'projectTarget.materialRulePlansSave': 'pass',
    'projectTarget.materialRulePlanApply': 'pass',
    'projectTarget.pullBatchRead': 'pass',
    'defaultWarehouse.read': 'pass',
    'defaultWarehouse.set': 'pass',
    'shortage.read': 'pass',
    'pullBatch.settingsRead': 'pass',
    'pullBatch.settingsSet': 'pass',
    'projectTarget.pullBatchSettingsSet': 'pass',
    'projectTarget.pullBatchInstall': 'pass',
    'projectTarget.sheetRepair': 'pass',
    'projectTarget.sheetRepairFillsReport': 'pass',
    'projectTarget.sheetRepairRuns': 'pass',
    'refresh.holds': 'pass',
    'refresh.deferredSummary': 'pass',
    'refresh.evidence': 'pass',
    'refresh.keep': 'pass',
    'refresh.confirm': 'pass',
    'refresh.continuation': 'pass',
    'refresh.end': 'pass',
    'refresh.changePlan': 'pass',
    'refresh.changePlanConfirm': 'pass',
    'refresh.changePlanSelectionCheck': 'pass',
    'refresh.changePlanPreflightReduction': 'pass',
    'refresh.reductionHistory': 'pass',
    'refresh.changePlanRecoverMyReductions': 'pass',
    'refresh.changePlanRecoverReduction': 'pass',
    'refresh.changePlanApplyReduction': 'pass',
    'refresh.changePlanDispatchSelected': 'pass',
    'refresh.projectSnapshotBatches': 'pass',
    'refresh.snapshotChanges': 'pass',
    'refresh.snapshotDispatchHistory': 'pass',
    'refresh.snapshotReceivedLines': 'pass',
    'refresh.reviewComplete': 'pass',
    'refresh.executions': 'pass',
    'refresh.executionConfirmation': 'pass',
    'refresh.recover': 'pass',
    'refresh.closeUnverified': 'pass',
    'projectTarget.census': 'pass',
    'projectTarget.censusRead': 'pass',
    'projectTarget.remnantAcknowledge': 'pass',
    'projectTarget.remnantRevoke': 'pass',
    'projectFields.read': 'pass',
    'projectFields.update': 'pass',
    'projectOverview.refresh': 'pass',
    'projectOverview.ensure': 'pass',
    'members.read': 'pass',
    'members.customRoleCreate': 'pass',
    'members.customRoleUpdate': 'pass',
    'members.customRoleProjectTargets': 'pass',
    'inventory.status': 'pass',
    'inventory.refresh': 'pass',
    'confirmationQueue.ensure': 'pass',
    'confirmationQueue.reconcile': 'pass',
  }),
  // R-33 / R-36 / R-38: the 拉取人员 answers as the confirming operator plus the three pull-tier
  // members of this manifest — the project-sheet create (S2), archive and restore (S4). The pull-bom
  // routes stay non-members.
  puller: Object.freeze({
    'confirmationQueue.readiness': 'pass',
    'confirmationQueue.list': 'pass',
    'confirmationQueue.valueEntry': 'pass',
    'confirmationQueue.confirm': 'pass',
    'confirmationQueue.export': 'pass',
    'confirmationQueue.projectDirectory': 'pass',
    'handoff.read': 'pass',
    'handoff.advance': 'pass',
    'confirmationQueue.projectBoard': 'pass',
    'projectTarget.read': 'pass',
    'projectTarget.create': 'pass',
    'projectTarget.sharedRecreationStatus': 'pass',
    'projectTarget.sharedRecreate': 'pass',
    'projectTarget.list': 'pass',
    'projectTarget.archive': 'pass',
    'projectTarget.restore': 'pass',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    // 人工补充行 B4 fix round 1 (OQ4): the 拉取人员 READS the switch and the last pull's reminder; only the SET is ADMIN.
    'projectTarget.manualRowsRead': 'pass',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'pass',
    'projectTarget.materialChangeRulesUsage': 'pass',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'pass',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'pass',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'pass',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'pass',
    'refresh.deferredSummary': 'pass',
    'refresh.evidence': 'pass',
    'refresh.keep': 'pass',
    'refresh.confirm': 'pass',
    'refresh.continuation': 'pass',
    'refresh.end': 'pass',
    'refresh.changePlan': 'pass',
    'refresh.changePlanConfirm': 'pass',
    'refresh.changePlanSelectionCheck': 'pass',
    'refresh.changePlanPreflightReduction': 'pass',
    'refresh.reductionHistory': 'pass',
    'refresh.changePlanRecoverMyReductions': 'pass',
    'refresh.changePlanRecoverReduction': 'pass',
    'refresh.changePlanApplyReduction': 'pass',
    'refresh.changePlanDispatchSelected': 'pass',
    'refresh.projectSnapshotBatches': 'pass',
    'refresh.snapshotChanges': 'pass',
    'refresh.snapshotDispatchHistory': 'pass',
    'refresh.snapshotReceivedLines': 'pass',
    'refresh.reviewComplete': 'pass',
    'refresh.executions': 'pass',
    'refresh.executionConfirmation': 'pass',
    'refresh.recover': 'pass',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'pass',
    'projectFields.update': 'pass',
    'projectOverview.refresh': 'pass',
    'projectOverview.ensure': 'pass',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
  orphanPull: Object.freeze({
    'confirmationQueue.readiness': 'gate',
    'confirmationQueue.list': 'gate',
    'confirmationQueue.valueEntry': 'gate',
    'confirmationQueue.confirm': 'gate',
    'confirmationQueue.export': 'gate',
    'confirmationQueue.projectDirectory': 'gate',
    'handoff.read': 'gate',
    'handoff.advance': 'gate',
    'confirmationQueue.projectBoard': 'gate',
    'projectTarget.read': 'gate',
    'projectTarget.create': 'gate',
    'projectTarget.sharedRecreationStatus': 'gate',
    'projectTarget.sharedRecreate': 'gate',
    'projectTarget.list': 'gate',
    'projectTarget.archive': 'gate',
    'projectTarget.restore': 'gate',
    'projectTarget.pilotRead': 'gate',
    'projectTarget.pilotEnable': 'gate',
    'projectTarget.manualRowsRead': 'gate',
    'projectTarget.manualRowsSet': 'gate',
    'projectTarget.materialChangeRulesRead': 'gate',
    'projectTarget.materialChangeRulesUsage': 'gate',
    'projectTarget.materialChangeRulesSet': 'gate',
    'projectTarget.materialRulePlansRead': 'gate',
    'projectTarget.materialRulePlansSave': 'gate',
    'projectTarget.materialRulePlanApply': 'gate',
    'projectTarget.pullBatchRead': 'gate',
    'defaultWarehouse.read': 'gate',
    'defaultWarehouse.set': 'gate',
    'shortage.read': 'gate',
    'pullBatch.settingsRead': 'gate',
    'pullBatch.settingsSet': 'gate',
    'projectTarget.pullBatchSettingsSet': 'gate',
    'projectTarget.pullBatchInstall': 'gate',
    'projectTarget.sheetRepair': 'gate',
    'projectTarget.sheetRepairFillsReport': 'gate',
    'projectTarget.sheetRepairRuns': 'gate',
    'refresh.holds': 'gate',
    'refresh.deferredSummary': 'gate',
    'refresh.evidence': 'gate',
    'refresh.keep': 'gate',
    'refresh.confirm': 'gate',
    'refresh.continuation': 'gate',
    'refresh.end': 'gate',
    'refresh.changePlan': 'gate',
    'refresh.changePlanConfirm': 'gate',
    'refresh.changePlanSelectionCheck': 'gate',
    'refresh.changePlanPreflightReduction': 'gate',
    'refresh.reductionHistory': 'gate',
    'refresh.changePlanRecoverMyReductions': 'gate',
    'refresh.changePlanRecoverReduction': 'gate',
    'refresh.changePlanApplyReduction': 'gate',
    'refresh.changePlanDispatchSelected': 'gate',
    'refresh.projectSnapshotBatches': 'gate',
    'refresh.snapshotChanges': 'gate',
    'refresh.snapshotDispatchHistory': 'gate',
    'refresh.snapshotReceivedLines': 'gate',
    'refresh.reviewComplete': 'gate',
    'refresh.executions': 'gate',
    'refresh.executionConfirmation': 'gate',
    'refresh.recover': 'gate',
    'refresh.closeUnverified': 'gate',
    'projectTarget.census': 'gate',
    'projectTarget.censusRead': 'gate',
    'projectTarget.remnantAcknowledge': 'gate',
    'projectTarget.remnantRevoke': 'gate',
    'projectFields.read': 'gate',
    'projectFields.update': 'gate',
    'projectOverview.refresh': 'gate',
    'projectOverview.ensure': 'gate',
    'members.read': 'gate',
    'members.customRoleCreate': 'gate',
    'members.customRoleUpdate': 'gate',
    'members.customRoleProjectTargets': 'gate',
    'inventory.status': 'gate',
    'inventory.refresh': 'gate',
    'confirmationQueue.ensure': 'gate',
    'confirmationQueue.reconcile': 'gate',
  }),
})

const ACTORS = Object.freeze({
  anonymous: ANONYMOUS,
  loggedIn: LOGGED_IN,
  integrationWriter: INTEGRATION_WRITER,
  operatorRead: OPERATOR_READ,
  operatorConfirm: OPERATOR_CONFIRM,
  orphanOperate: OPERATOR_ORPHAN_OPERATE,
  workbenchAdmin: WORKBENCH_ADMIN,
  platformAdmin: PLATFORM_ADMIN,
  puller: PULLER,
  orphanPull: PULL_ORPHAN,
})

async function matrixGoldenHolds() {
  for (const [actorName, expectations] of Object.entries(MATRIX)) {
    const user = ACTORS[actorName]
    for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
      // A fresh mount per call: confirm MUTATES the seeded row, and a matrix whose later cells
      // depend on earlier ones is not a matrix.
      const { routes } = mount()
      const res = await callCapability(routes, capability, user)
      const expected = expectations[capability.capability]
      assert.ok(expected, `M-01: ${actorName} has an expectation for ${capability.capability}`)
      if (expected === 'gate') {
        assert.ok(
          refusedByGate(res),
          `M-01: ${actorName} must be REFUSED at ${capability.method} ${capability.path}, got ${res.statusCode} ${JSON.stringify(res.body && res.body.error)}`,
        )
        // Anonymous is 401 (no principal); every authenticated refusal is 403.
        assert.equal(res.statusCode, user === undefined ? 401 : 403, `M-01: ${actorName} refusal status at ${capability.capability}`)
      } else {
        assert.ok(
          !refusedByGate(res),
          `M-01: ${actorName} must PASS the gate at ${capability.method} ${capability.path}, got ${res.statusCode} ${JSON.stringify(res.body && res.body.error)}`,
        )
      }
    }
  }
}

/**
 * Positive control for the matrix: 'pass' is not merely "not a gate refusal" for the four operator
 * routes — an authorized caller gets a real 200 with the values-free queue projection. Without this
 * the whole 'pass' column could be satisfied by every route failing 500 downstream.
 */
async function authorizedOperatorGetsRealResponses() {
  {
    const { routes } = mount()
    const res = await call(routes, 'GET', '/api/integration/stock-preparation/confirmation-decisions', {
      user: OPERATOR_READ,
      query: { projectNo: PROJECT_NO },
    })
    assert.equal(res.statusCode, 200, 'M-01+: the operator READS the queue')
    assert.equal(res.body.ok, true)
    assert.equal(res.body.data.rowCount, 1)
    assert.equal(res.body.data.rows[0].decisionId, DECISION_ID)
    // Values-free: the queue carries presence booleans, never contents.
    assert.equal(res.body.data.rows[0].resolvedValuePresent, false)
    assert.ok(!Object.prototype.hasOwnProperty.call(res.body.data.rows[0], 'resolvedValue'))
  }
  {
    const { routes } = mount()
    const res = await call(routes, 'GET', '/api/integration/stock-preparation/confirmation-decisions/readiness', {
      user: OPERATOR_READ,
      query: {},
    })
    assert.equal(res.statusCode, 200, 'M-01+: the operator reads READINESS')
    assert.equal(res.body.ok, true)
  }
  {
    const { routes } = mount()
    const res = await call(routes, 'GET', '/api/integration/stock-preparation/confirmation-decisions/value-entry', {
      user: OPERATOR_CONFIRM,
      query: { decisionId: DECISION_ID },
    })
    assert.equal(res.statusCode, 200, 'M-01+: the confirming operator reads its own VALUE ENTRY')
    assert.equal(res.body.data.decisionId, DECISION_ID)
  }
  {
    const { routes, auditAppends } = mount()
    const res = await call(routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,
      body: {
        decisionId: DECISION_ID,
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(res.statusCode, 200, `M-01+: the operator CONFIRMS, got ${JSON.stringify(res.body)}`)
    // Attributable: the customer operator's own principal is stamped, exactly as an admin's was.
    assert.equal(auditAppends.length, 1)
    assert.equal(auditAppends[0].actor, OPERATOR_CONFIRM.id)
  }
}

// ---------------------------------------------------------------------------
// 对账/确认的审计行带项目号 — CONFIRM HALF
// ---------------------------------------------------------------------------
//
// The confirm request carries a decisionId and NO projectNo, so the project handle on its audit row
// can only come from the ledger row that decisionId names. That lookup was inserted ahead of the
// intent append — the one place in this handler where an added read is dangerous — so these cases
// are as much about what did NOT change as about the column that did:
//
//   (a) the happy path fills `project_id` from the LEDGER, not from anything the caller said;
//   (b) an unknown decisionId leaves it NULL and still gets its original 404, with the intent row
//       still on the trail (the "a malformed request still lands an audit row" invariant);
//   (c) a ledger read that FAILS OUTRIGHT leaves it NULL and still lands the intent row FIRST —
//       "audit row + error", never "no audit row + error".
//
// In all three the row stays values-free in every other respect: no resolvedValue, no notes, and no
// second audit row (the vocabulary and the append count are untouched by this change).
async function theConfirmAuditRowCarriesTheProjectFromTheLedger() {
  // (a) THE HAPPY PATH. Note what the request body does not contain: a projectNo.
  {
    const { routes, auditAppends, hostCallCount } = mount()
    const res = await call(routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,
      body: {
        decisionId: DECISION_ID,
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(res.statusCode, 200, `confirm projectId: the confirm still succeeds, got ${JSON.stringify(res.body)}`)
    // THE COST, PINNED. The soft lookup is a SECOND trip to the same ledger row
    // `confirmConfirmationDecision` reads a moment later: one `findObjectSheet` + one scoped
    // `queryRecords` on top of the four calls this confirm made before. 4 -> 7 measured on this
    // harness, and written down here so the number cannot drift silently — a route that fills one
    // nullable column must not quietly grow a third or fourth ledger round trip.
    //
    // A TRIPWIRE, NOT A CONTRACT: if a legitimate change moves it, move the number and say so in the
    // PR. If it moves and nobody noticed, that is exactly what this line is for.
    assert.equal(hostCallCount(), 7, 'confirm projectId: the soft lookup costs exactly one extra sheet lookup + one query')

    assert.equal(auditAppends.length, 1, 'confirm projectId: still exactly ONE audit row — no second row was added')
    const [row] = auditAppends
    assert.equal(row.projectId, PROJECT_NO, 'confirm projectId: taken from the ledger row the decisionId resolves to')
    assert.equal(row.action, 'exception_resolve', 'confirm projectId: no new audit action')
    assert.equal(row.mode, 'confirmation_decision_requested', 'confirm projectId: no new mode')
    assert.equal(row.subjectId, DECISION_ID)
    assert.deepEqual(
      row.detail,
      { operation: 'confirmation_decision_confirm', resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS },
      'confirm projectId: detail is untouched — enum + fixed token, no entered value and no notes',
    )
  }

  // (b) AN UNKNOWN decisionId. The soft lookup names no row, so the column stays NULL — and the
  // request keeps the module's own 404 rather than acquiring a new failure mode from the lookup.
  {
    const { routes, auditAppends } = mount()
    const res = await call(routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,
      body: {
        decisionId: 'decision_that_does_not_exist',
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(res.statusCode, 404, `confirm projectId: an unknown decision still 404s, got ${JSON.stringify(res.body)}`)
    assert.equal(res.body.error.code, 'CONFIRMATION_DECISION_NOT_FOUND', JSON.stringify(res.body))
    assert.equal(auditAppends.length, 1, 'confirm projectId: the intent row still lands for a request that then fails')
    assert.equal(auditAppends[0].projectId, null, 'confirm projectId: NULL when the lookup names no single row')
    assert.equal(auditAppends[0].subjectId, 'decision_that_does_not_exist')
  }

  // (c) THE LEDGER READ ITSELF FAILS. This is the case the lookup's placement makes dangerous, and
  // the reason it is wrapped: the append must still be the FIRST thing that happens.
  {
    const { routes, auditAppends } = mount({ ledgerReadFails: true })
    const res = await call(routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,
      body: {
        decisionId: DECISION_ID,
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(res.statusCode, 500, `confirm projectId: a dead records service still fails the request, got ${JSON.stringify(res.body)}`)
    // The failure the CALLER sees is the request's own untyped 500 — since the 2026-10-10 values-free
    // audit that is ONE fixed code with no echo of the downstream text (lib/http-routes.cjs
    // VALUES_FREE_ROUTE_ERROR_MAPPERS). The soft lookup still contributes no error of its own: the
    // request failed on the downstream read, and the intent row below is still on the trail.
    assert.equal(res.body.error.code, 'STOCK_PREPARATION_ROUTE_FAILED', JSON.stringify(res.body))
    assert.ok(!JSON.stringify(res.body).includes('records service unavailable'), 'the downstream text is not echoed')
    assert.equal(auditAppends.length, 1, 'confirm projectId: …and the intent row is STILL on the trail, which is the whole point')
    assert.equal(auditAppends[0].projectId, null, 'confirm projectId: a failed lookup fills nothing rather than blocking')
    assert.equal(auditAppends[0].actor, OPERATOR_CONFIRM.id, 'confirm projectId: the principal is stamped either way')
  }

  // (d) A REQUEST WITH NO decisionId AT ALL. No lookup is attempted, the intent row still lands
  // (subjectId null, projectId null), and the module's own named validation error reaches the caller.
  {
    const { routes, auditAppends } = mount()
    const res = await call(routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,
      body: { inputFingerprint: FINGERPRINT, resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS },
    })
    assert.equal(res.statusCode, 422, `confirm projectId: a decisionId-less confirm still fails, got ${JSON.stringify(res.body)}`)
    // Pinned to the MODULE's own named error, not just "some 4xx": the point of skipping the lookup
    // when there is no decisionId is that the caller keeps exactly the answer main gave it.
    assert.equal(res.body.error.code, 'CONFIRMATION_DECISION_INPUT_INVALID', JSON.stringify(res.body))
    assert.equal(res.body.error.details.field, 'decisionId', JSON.stringify(res.body))
    assert.equal(auditAppends.length, 1, 'confirm projectId: the malformed request still lands its audit row')
    assert.equal(auditAppends[0].projectId, null)
    assert.equal(auditAppends[0].subjectId, null)
  }
}

// ---------------------------------------------------------------------------
// M-02 / M-03 the negative controls (which matter more than the positives)
// ---------------------------------------------------------------------------

async function platformAdminLosesNothing() {
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
    const { routes } = mount()
    const res = await callCapability(routes, capability, PLATFORM_ADMIN)
    assert.ok(
      !refusedByGate(res),
      `M-02: platform admin must keep ${capability.method} ${capability.path}, got ${res.statusCode}`,
    )
  }
  // Both admin shapes the pre-change gate honoured still pass: role:admin alone, and
  // integration:admin alone. Neither holds any stock-prep code.
  for (const admin of [
    { id: 'u_role_admin', tenantId: TENANT_ID, roles: ['admin'] },
    { id: 'u_int_admin', tenantId: TENANT_ID, permissions: ['integration:admin'] },
  ]) {
    for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
      const { routes } = mount()
      const res = await callCapability(routes, capability, admin)
      assert.ok(!refusedByGate(res), `M-02: ${admin.id} must keep ${capability.capability}`)
    }
  }
}

async function nobodyGainsAnything() {
  // R-11's zero-automatic mapping, asserted: no pre-existing integration scope becomes a stock-prep
  // scope. These three actors could reach NOTHING here before this change and must reach nothing now.
  // A bare `stock-prep:pull` (R-33) joins them: it is a pull code, and opens nothing in this manifest.
  for (const user of [LOGGED_IN, INTEGRATION_READER, INTEGRATION_WRITER, PULL_ORPHAN]) {
    for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
      const { routes } = mount()
      const res = await callCapability(routes, capability, user)
      assert.ok(refusedByGate(res), `M-03: ${user.id} must be refused ${capability.capability}`)
      assert.equal(res.statusCode, 403)
    }
    assert.deepEqual(grantedStockPrepCapabilities(permissionsOf(user)), [], `M-03: ${user.id} is granted no capability`)
  }
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
    const { routes } = mount()
    const res = await callCapability(routes, capability, ANONYMOUS)
    assert.equal(res.statusCode, 401, `M-03: anonymous is unauthenticated at ${capability.capability}`)
    assert.equal(res.body.error.code, 'UNAUTHENTICATED')
  }
}

// ---------------------------------------------------------------------------
// M-04 THE ALIGNMENT ASSERTION — the point of the whole suite
// ---------------------------------------------------------------------------

/**
 * For every actor, in BOTH directions:
 *   nothing visible-but-403   : every capability the FE would render is answered by the BE
 *   nothing permitted-but-hidden: every capability the BE answers is rendered by the FE
 *
 * `grantedStockPrepCapabilities` is the SAME function the browser mirror is asserted byte-equal to
 * (apps/web/tests/stockPrepPermissionMatrix.spec.ts), so proving it here against the live routes
 * proves it for the rendered surface too.
 */
async function visibleEqualsActionableForEveryActor() {
  for (const [actorName, user] of Object.entries(ACTORS)) {
    const { routes } = mount()
    const answered = await answeredCapabilities(routes, user)
    const rendered = grantedStockPrepCapabilities(permissionsOf(user))

    const visibleButRefused = rendered.filter((capability) => !answered.includes(capability))
    assert.deepEqual(visibleButRefused, [], `M-04 (${actorName}): a control would render for a route that refuses it — ${visibleButRefused.join(', ')}`)

    const permittedButHidden = answered.filter((capability) => !rendered.includes(capability))
    assert.deepEqual(permittedButHidden, [], `M-04 (${actorName}): a route is permitted but no control renders for it — ${permittedButHidden.join(', ')}`)

    assert.deepEqual([...rendered].sort(), [...answered].sort(), `M-04 (${actorName}): visible set must EQUAL actionable set`)
  }
}

/**
 * The equality above is asserted over eight named actors; this widens it to EVERY subset of the
 * vocabulary plus the platform-admin bit. 2^3 x 2 = 16 principals, each checked against the live
 * routes — so the alignment claim is exhaustive over the vocabulary, not a sample of it.
 */
async function alignmentHoldsForEverySubsetOfTheVocabulary() {
  const codes = [...STOCK_PREP_PERMISSION_CODES]
  for (let mask = 0; mask < (1 << codes.length); mask += 1) {
    for (const platformAdmin of [false, true]) {
      const held = codes.filter((_, index) => (mask & (1 << index)) !== 0)
      const user = {
        id: `u_subset_${mask}_${platformAdmin ? 'admin' : 'plain'}`,
        tenantId: TENANT_ID,
        permissions: platformAdmin ? [...held, 'integration:admin'] : held,
      }
      const { routes } = mount()
      const answered = await answeredCapabilities(routes, user)
      const rendered = grantedStockPrepCapabilities(permissionsOf(user))
      assert.deepEqual(
        [...rendered].sort(),
        [...answered].sort(),
        `M-04*: alignment must hold for the subset {${held.join(', ')}}${platformAdmin ? ' + integration:admin' : ''}`,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// M-05 / M-06 / M-07 / M-08 / M-09
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// M-07 — THE MISSING DIRECTION: every stock-prep-gated route IS a manifest member
// ---------------------------------------------------------------------------
//
// The manifest header calls itself "Frozen: a new operator-facing route MUST be added here, or the
// manifest-vs-route-table assertion in the plugin matrix suite fails." That assertion existed in one
// direction only — every manifest row resolves to a registered route — which catches a typo'd path
// and nothing else. The direction the header actually promises, that no stock-prep-gated route is
// ABSENT from the manifest, was not asserted anywhere, and 项目备料页 shipped outside the manifest
// for exactly that reason: R-11's alignment principle is decided from this file, so a route missing
// from it is a capability no permission-subset assertion can see.
//
// The set is DERIVED from the route source: every handler whose body opens with a
// `requireAccess(req, STOCK_PREP_…)` gate is, by construction, an operator-facing stock-prep route.
function handlerBodyInSource(src, handler) {
  const start = src.indexOf(`    async ${handler}(req, res) {`)
  const end = src.indexOf('\n    },', start)
  const body = src.slice(start, end).replace(/\/\/[^\n]*/g, '')
  if (!body.includes('return readRegisteredSnapshot(req, res')) return body
  const sharedStart = src.indexOf('  async function readRegisteredSnapshot(')
  const sharedEnd = src.indexOf('  async function recheckDeferredAccess(', sharedStart)
  assert.ok(sharedStart >= 0 && sharedEnd > sharedStart, 'locate the shared snapshot gate')
  return body + src.slice(sharedStart, sharedEnd).replace(/\/\/[^\n]*/g, '')
}

function stockPrepGatedHandlersInSource(src) {
  const gated = []
  const pattern = /\n {4}async ([A-Za-z0-9_$]+)\(req, res\) \{/g
  let match = pattern.exec(src)
  while (match) {
    const body = handlerBodyInSource(src, match[1])
    if (/requireAccess\(req,\s*STOCK_PREP_[A-Z_]+\)/.test(body)) gated.push(match[1])
    match = pattern.exec(src)
  }
  return gated.sort()
}

/**
 * The ONE deliberate exemption, named with its reason. An entry here is a claim a reviewer can weigh;
 * the list must never become a way to keep a real capability out of the manifest.
 *
 * `stockPreparationPreflight` is the DEPLOYMENT preflight — a values-free readiness probe over the
 * deployment's own configuration (is the table provisioned, is a source bound, is the sandbox policy
 * armed). It answers about the INSTALLATION, not about anybody's data, and it has no control on the
 * confirmation-queue view that R-11's alignment is measured against: its consumer is the 安装/体检
 * page, whose own gate is `canOpenStockPrepInstallView`. Putting it in this manifest would make the
 * control-for-control alignment assertion measure a control that is not on that DOM.
 *
 * `stockPreparationManagedTableRelabel` (「把系统表的英文表头改成中文」, 客户反馈 2026-09-24 #4a) is exempt
 * for the SAME reason: its one control lives on that same 安装/体检 page, not on the confirmation
 * queue, and it renders under `canOpenStockPrepInstallView` — which is exactly
 * `satisfiesStockPrepAccess(…, STOCK_PREP_ADMIN)`, the route's own gate, so R-11's visible ==
 * actionable holds for it on its own page (pinned by the web suite
 * StockPreparationManagedTableRelabelPanel.spec.ts and by the plugin suite
 * stock-preparation-managed-table-relabel.test.cjs L1/L2).
 */
const MANIFEST_EXEMPT_STOCK_PREP_HANDLERS = Object.freeze([
  'stockPreparationPreflight',
  'stockPreparationManagedTableRelabel',
  // (S1's three project-sheet handlers were exempt here until S2 shipped their controls; S2 / R-36
  // moved them into STOCK_PREP_WORKBENCH_CAPABILITIES as projectTarget.read / .create / .list and
  // deleted the exemption, as the S1 note required.)
])

function everyStockPrepGatedRouteIsInTheManifest() {
  const gated = stockPrepGatedHandlersInSource(HTTP_ROUTES_SOURCE)
  assert.ok(
    gated.length > 0,
    'M-07: the scan found no stock-prep-gated handler — the derivation broke and this assertion is vacuous',
  )

  // The manifest's routes, resolved to the handler NAME the route table registers for them.
  const handlerByRoute = new Map(
    httpRoutes.ROUTES.map(([method, routePath, handler]) => [`${method.toUpperCase()} ${routePath}`, handler]),
  )
  const manifestHandlers = new Set(
    STOCK_PREP_WORKBENCH_CAPABILITIES
      .map((capability) => handlerByRoute.get(`${capability.method.toUpperCase()} ${capability.path}`))
      .filter(Boolean),
  )

  // The exemption list may only name handlers that really are gated — otherwise it rots into a
  // blanket excuse for whatever happens to be missing.
  for (const exempt of MANIFEST_EXEMPT_STOCK_PREP_HANDLERS) {
    assert.ok(gated.includes(exempt), `M-07: exempt handler ${exempt} is not stock-prep-gated at all — delete the exemption`)
  }

  const missing = gated.filter((handler) => (
    !manifestHandlers.has(handler) && !MANIFEST_EXEMPT_STOCK_PREP_HANDLERS.includes(handler)
  ))
  assert.deepEqual(
    missing,
    [],
    'M-07: these handlers are gated on a stock-prep permission code but are NOT in '
    + 'STOCK_PREP_WORKBENCH_CAPABILITIES. R-11 decides what a tier may render FROM that manifest, so a '
    + 'gated route outside it is a capability no permission-subset assertion can see. Add it (with a '
    + 'control id), or move the route off the stock-prep vocabulary.',
  )
}
async function orphanOperateGrantConfersNothing() {
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_OPERATE], STOCK_PREP_OPERATE), false, 'M-05: operate alone does not satisfy operate')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_OPERATE], STOCK_PREP_READ), false, 'M-05: operate alone does not satisfy read')
  assert.deepEqual(grantedStockPrepCapabilities([STOCK_PREP_OPERATE]), [], 'M-05: operate alone renders nothing')
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
    const { routes } = mount()
    const res = await callCapability(routes, capability, OPERATOR_ORPHAN_OPERATE)
    assert.ok(refusedByGate(res), `M-05: operate-without-read must be refused ${capability.capability}`)
  }
  // R-33: the PULL tier is the same shape one rung up — pull without the operate conjunction is
  // nothing, and the pull code satisfies no other code.
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_PULL], STOCK_PREP_PULL), false, 'M-05: pull alone does not satisfy pull')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_PULL, STOCK_PREP_READ], STOCK_PREP_PULL), false, 'M-05: pull without operate does not satisfy pull')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_PULL, STOCK_PREP_OPERATE], STOCK_PREP_PULL), false, 'M-05: pull without read does not satisfy pull')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_PULL, STOCK_PREP_OPERATE, STOCK_PREP_READ], STOCK_PREP_PULL), true, 'M-05: the 拉取人员 satisfies pull')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_READ, STOCK_PREP_OPERATE], STOCK_PREP_PULL), false, 'M-05: the floor operator does not satisfy pull')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_ADMIN], STOCK_PREP_PULL), true, 'M-05: stock-prep:admin satisfies pull through the ladder')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_PULL], STOCK_PREP_READ), false, 'M-05: pull alone does not satisfy read')
  assert.equal(satisfiesStockPrepAccess([STOCK_PREP_PULL], STOCK_PREP_OPERATE), false, 'M-05: pull alone does not satisfy operate')
  assert.deepEqual(grantedStockPrepCapabilities([STOCK_PREP_PULL]), [], 'M-05: pull alone renders nothing')
  // S2 (R-36) / S4 (R-38): the pull code adds EXACTLY the project-sheet create, archive and restore to
  // the operator tier on this manifest — the three PULL-gated members — and nothing else.
  assert.deepEqual(
    grantedStockPrepCapabilities([STOCK_PREP_PULL, STOCK_PREP_OPERATE, STOCK_PREP_READ]).sort(),
    [
      ...grantedStockPrepCapabilities([STOCK_PREP_OPERATE, STOCK_PREP_READ]),
      // S3 fix round 1 (R6): creating the read-only overview is provisioning — the PULL tier's.
      'projectOverview.ensure',
      'projectTarget.archive',
      'projectTarget.create',
      'projectTarget.sharedRecreationStatus',
      'projectTarget.sharedRecreate',
      'projectTarget.restore',
      // Batch-refresh step 4 PR-4 (R-59, D-14): the puller confirms — the six refresh routes are PULL members.
      'refresh.confirm',
      'refresh.continuation',
      'refresh.end',
      'refresh.evidence',
      'refresh.holds',
      'refresh.deferredSummary',
      'refresh.keep',
      // Batch-refresh step 5 PR-8 (R-63): the change plan — the puller confirms the plan and reviews the change.
      'refresh.changePlan',
      'refresh.changePlanConfirm',
      'refresh.changePlanSelectionCheck',
      'refresh.changePlanPreflightReduction',
      'refresh.reductionHistory',
      'refresh.changePlanRecoverMyReductions',
      'refresh.changePlanRecoverReduction',
      'refresh.changePlanApplyReduction',
      'refresh.changePlanDispatchSelected',
      'refresh.projectSnapshotBatches',
      'refresh.snapshotChanges',
      'refresh.snapshotDispatchHistory',
      'refresh.snapshotReceivedLines',
      'refresh.reviewComplete',
      // Batch-refresh step 6a-2 (R-91): the puller lists the executions and recovers one (close-unverified stays ADMIN).
      'refresh.executions',
      'refresh.executionConfirmation',
      'refresh.recover',
      // 人工补充行 B4 fix round 1 (OQ4): the puller reads the switch and the last pull's reminder (the SET stays ADMIN).
      'projectTarget.manualRowsRead',
      'projectTarget.materialChangeRulesRead',
      'projectTarget.materialChangeRulesUsage',
      'projectTarget.materialRulePlansRead',
    ].sort(),
    'M-05: the pull code adds exactly the listed project and refresh capabilities, including the execution confirmation read',
  )
  // …and the floor operator holds none of the six (archive / restore are the 拉取人员's, Q2; the reminder is for the
  // people who pull, OQ4).
  for (const pullOnly of ['projectOverview.ensure', 'projectTarget.archive', 'projectTarget.create', 'projectTarget.restore', 'projectTarget.manualRowsRead', 'projectTarget.materialChangeRulesRead', 'projectTarget.materialChangeRulesUsage', 'projectTarget.materialRulePlansRead']) {
    assert.ok(
      !grantedStockPrepCapabilities([STOCK_PREP_OPERATE, STOCK_PREP_READ]).includes(pullOnly),
      `M-05: the floor operator (read + operate) is not granted ${pullOnly}`,
    )
  }
  // And the conjunction is the ONLY thing standing between that grant and a misaligned actor: adding
  // read turns it into the full operator tier.
  assert.deepEqual(
    grantedStockPrepCapabilities([STOCK_PREP_OPERATE, STOCK_PREP_READ]).sort(),
    [
      'confirmationQueue.confirm',
      'confirmationQueue.export',
      'confirmationQueue.list',
      // 项目备料页: the operator's landing view, on the same tier and with the same caveat as the
      // directory below — it carries this project's number and name, so it is OPERATE, and holding
      // the tier is necessary but not sufficient to be ANSWERED (the route wants a tenant too).
      'confirmationQueue.projectBoard',
      // 一线看得见自己工厂的项目: the own-tenant project directory joins the operator tier. Note this
      // list is the RENDERABLE set; holding the tier is necessary but not sufficient to be ANSWERED
      // this one — the route additionally requires a principal with a tenant of its own, which is
      // what keeps a tenantless platform admin off the value surface (see the directory suite's G-04).
      'confirmationQueue.projectDirectory',
      'confirmationQueue.readiness',
      'confirmationQueue.valueEntry',
      'defaultWarehouse.read',
      // 通知下一步: the turn signal rides READ, the handoff itself rides the OPERATE conjunction — so
      // both appear here and neither appears for the orphan-operate grant above.
      'handoff.advance',
      'handoff.read',
      // S3 (R-37): the O2(a) project-level columns and the overview refresh are OPERATE (ADR §5) —
      // the floor sets 负责人 / 备注 / 计划完成 and rebuilds the read-only overview; none of the
      // three pulls anything or creates a project sheet.
      'projectFields.read',
      'projectFields.update',
      'projectOverview.refresh',
      // 一个项目一张备料表 (S2, R-36): the floor reads its project's sheet state and the tenant's
      // registry list (both OPERATE); creating a sheet is PULL and is NOT here.
      'projectTarget.list',
      'projectTarget.read',
      'shortage.read',
    ],
    'M-05: operate + read is the full operator tier',
  )
}

async function reconcileAndEnsureDidNotMove() {
  const ownerLevel = STOCK_PREP_WORKBENCH_CAPABILITIES.filter((capability) => capability.code === PLATFORM_ADMIN_GATE)
  assert.deepEqual(
    ownerLevel.map((capability) => capability.capability).sort(),
    ['confirmationQueue.ensure', 'confirmationQueue.reconcile', 'inventory.refresh', 'inventory.status'],
    'M-06: ensure, reconcile and inventory require platform admin',
  )
  // WHAT THE MANIFEST CODE MEANS FOR RECONCILE, now that the route is also in the operator pull
  // split: this manifest governs the CONFIRMATION-QUEUE control set, and its reconcile control
  // still renders for a platform admin alone. The split is a DUAL GATE on the ROUTE, scoped to one
  // frozen action id — which is why it lives in STOCK_PREP_OPERATOR_PULL_STEPS and not here, the
  // same reason dry-run and apply were never manifest members. The actors below still cannot reach
  // the reconcile capability through THIS manifest's request shape, and that is what this measures.
  for (const user of [OPERATOR_READ, OPERATOR_CONFIRM, WORKBENCH_ADMIN]) {
    for (const capability of ownerLevel) {
      const { routes } = mount()
      const res = await callCapability(routes, capability, user)
      assert.ok(refusedByGate(res), `M-06: ${user.id} must not reach ${capability.capability}`)
    }
  }
  // Structural: the two handlers still carry the literal platform-admin gate.
  assert.ok(
    /async stockPreparationConfirmationDecisionsEnsure\(req, res\) \{\s*requireAccess\(req, 'admin'\)/.test(HTTP_ROUTES_SOURCE),
    "M-06: ensure still calls requireAccess(req, 'admin')",
  )
  // RECONCILE is the one that MOVED (round-2 C13), and its structure says exactly how: the legacy
  // 'admin' gate is still the FIRST thing checked — `requireTableActionAccess` consults it before it
  // consults anything else, so no existing caller's outcome changed — and the operator tier is
  // admitted only afterwards, only for the frozen action id, and only with the tenant verified.
  // Asserted as SHAPE, not prose: the handler must route through that helper with the admin token.
  assert.ok(
    /async tableActionConfirmationDecisionsReconcile\(req, res\) \{[\s\S]{0,800}?requireTableActionAccess\(req, reconcileActionId, 'admin', tenantPrincipalDirectory\)/.test(HTTP_ROUTES_SOURCE),
    'M-06: reconcile keeps the platform-admin gate FIRST and adds the operator tier behind it',
  )
  assert.ok(
    !/async tableActionConfirmationDecisionsReconcile\(req, res\) \{\s*const user = requireAccess\(req, 'admin'\)/.test(HTTP_ROUTES_SOURCE),
    'M-06: …and no longer refuses the operator tier outright',
  )
}

async function refusedRequestsPerformNoHostWork() {
  for (const user of [ANONYMOUS, LOGGED_IN, INTEGRATION_WRITER, OPERATOR_ORPHAN_OPERATE]) {
    const harness = mount()
    for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
      const res = await callCapability(harness.routes, capability, user)
      assert.ok(refusedByGate(res), 'M-07: precondition — this actor is refused everywhere')
    }
    assert.equal(harness.hostCallCount(), 0, `M-07: a refused caller (${user ? user.id : 'anonymous'}) reaches no host API`)
    assert.deepEqual(harness.auditAppends, [], 'M-07: a refused caller writes no audit row')
  }
}

function vocabularyIsFrozenAndRoutesAreRegistered() {
  // The stock-prep gates are written as the imported CONSTANTS, never as hand-typed strings. That
  // matters because the decision function refuses an unknown token for EVERYONE, admins included: a
  // literal typo would be a silent outage, whereas a misspelt identifier is a load-time ReferenceError.
  const gates = requireAccessGateExpressionsInSource(HTTP_ROUTES_SOURCE)
  assert.deepEqual(
    stockPrepGateTokensInSource(HTTP_ROUTES_SOURCE),
    [],
    'M-08: no requireAccess gate hand-types a stock-prep token — they reference the frozen constants',
  )
  // STOCK_PREP_ADMIN joined the set with exactly ONE handler — the 安装/体检 page's
  // 「把系统表的英文表头改成中文」 relabel (客户反馈 2026-09-24 #4a), manifest-exempt with its reason
  // above. Any second ADMIN-gated handler must be argued the same way, which is why the exact set
  // stays pinned here rather than relaxed to "any frozen constant".
  assert.deepEqual(
    gates.identifiers,
    ['STOCK_PREP_ADMIN', 'STOCK_PREP_OPERATE', 'STOCK_PREP_PULL', 'STOCK_PREP_READ'],
    'M-08: exactly the admin, operate, pull and read constants are used as gate expressions',
  )
  // S5b (R-39) added exactly the four 「成员与权限」 handlers, each a manifest member (members.*) whose
  // plugin gate is necessary and never sufficient: the host's narrow members port re-derives the caller
  // (platform admin or the admitted stock-prep delegated admin) before anything is read or written.
  assert.deepEqual(
    stockPrepGatedHandlersInSource(HTTP_ROUTES_SOURCE).filter((handler) => (
      /requireAccess\(req,\s*STOCK_PREP_ADMIN\)/.test(handlerBodyInSource(HTTP_ROUTES_SOURCE, handler))
    )).sort(),
    [
      'stockPreparationDefaultWarehouseSet',
      'stockPreparationManagedTableRelabel',
      // SAVING a shared rule plan (create, edit, retire, restore) — manifest member projectTarget.materialRulePlansSave.
      // Its list is the PULL tier (below).
      'stockPreparationMaterialRulePlanSave',
      'stockPreparationMembersCustomRoleCreate',
      'stockPreparationMembersCustomRoleProjectTargets',
      'stockPreparationMembersCustomRoleUpdate',
      'stockPreparationMembersRead',
      // PR B (R-53 ② / R-54): the two PILOT handlers — reading a project's pilot state + readiness and
      // ENABLING the pilot (set-once, no unset). Both manifest members (projectTarget.pilotRead /
      // .pilotEnable) with controls on 项目备料页; the enable additionally refuses unless every readiness
      // check passes, bumps the plan generation and holds the sheet write lease around the host stamp.
      // 人工补充行 B4 (OQ6 / R-68): SETTING the per-sheet switch 「允许人工补充行」 (typed confirmation, one key-column
      // property through the host's provisioning port, read back) — manifest member projectTarget.manualRowsSet, its
      // control on the project sync panel. Its READ is the PULL tier (below).
      'stockPreparationProjectManualRowsSet',
      'stockPreparationProjectMaterialChangeRulesSet',
      // COPYING a shared rule plan into one sheet changes that sheet's rules, so it takes the same tier as the SET above.
      'stockPreparationProjectMaterialRulePlanApply',
      'stockPreparationProjectPilotEnable',
      'stockPreparationProjectPilotGet',
      // 批次标识 BI-1b (R-65): READING one project sheet's pull-batch status (columns, ledger, row classes) — manifest
      // member projectTarget.pullBatchRead (control: null until BI-3 / BI-7 render it).
      'stockPreparationProjectPullBatchGet',
      // 批次标识 BI-2 (R-65): the per-sheet pull-batch INSTALL (dry_run / install / abort; owner gate ② per sheet) — manifest
      // member projectTarget.pullBatchInstall (control: null — no web install control, design §7.2).
      'stockPreparationProjectPullBatchInstall',
      // 批次标识 BI-7 (R-65; ruling C6): the pull-batch SETTINGS — one captured sheet's rule / format write (typed
      // confirmation; refused once the sheet carries a batch label), the settings read (the tenant default and every
      // registered sheet's captured values) and the tenant-default write. Manifest members
      // projectTarget.pullBatchSettingsSet / pullBatch.settingsRead / pullBatch.settingsSet, their controls on the
      // settings panel of 数据来源与体检: the values decide what every future batch label of the tenant means.
      'stockPreparationProjectPullBatchSettingsSet',
      // Batch-refresh step 6d-1b (R-91, design §6.5): the remnant acknowledgement / revoke (typed project, re-proof on a
      // fresh read, runbookRef; recorded on site only on the customer's Q1 answer relayed by the owner) and the one-project
      // census (it answers the PRIVATE component handles) — manifest members projectTarget.remnantAcknowledge /
      // remnantRevoke / censusRead (control: null; no web page in S6-5).
      'stockPreparationProjectRemnantAcknowledge',
      'stockPreparationProjectRemnantAcknowledgementRevoke',
      'stockPreparationProjectSheetCensusGet',
      // Batch-refresh step 6d-2a (R-91, design §6.6): the doubled-sheet REPAIR (preview / execute — a real run is owner
      // gate ② per sheet), its values-free fills report and its run list — manifest members projectTarget.sheetRepair /
      // .sheetRepairFillsReport / .sheetRepairRuns (control: null — a repair has no web control). All three are 404
      // while the repair switch is off.
      'stockPreparationProjectSheetRepair',
      'stockPreparationProjectSheetRepairFillsReport',
      'stockPreparationProjectSheetRepairRuns',
      'stockPreparationPullBatchSettingsGet',
      'stockPreparationPullBatchSettingsSet',
      // Batch-refresh step 6a-2 (R-91, design §3.8): close-unverified — the runbook escape that closes an unfinished
      // execution with result `unknown` (inspect / close; typed project, inspect digest echo, ticket handle, the
      // resultUnknown acknowledgement) — manifest member refresh.closeUnverified (control: null until S6-3's card).
      'stockPreparationRefreshExecutionCloseUnverified',
      // Batch-refresh step 6d-1b (R-91, design §6.5): the tenant-wide doubled-sheet census — manifest member
      // projectTarget.census (control: null; no web page in S6-5). Its three project siblings are listed above.
      'stockPreparationSheetCensusList',
    ],
    'M-08: STOCK_PREP_ADMIN gates exactly the default-warehouse SET, managed-table relabel handler, the four members handlers, the manual-rows and material change rules SET handlers, the shared rule plan save and apply handlers, the two pilot handlers, the pull-batch status read, the pull-batch install, the three pull-batch settings handlers, the three sheet-repair handlers, close-unverified, the two census reads and the remnant acknowledgement / revoke',
  )
  // STOCK_PREP_PULL joined the set with the S1 project-sheet CREATE, the named R-11 exception (R-35),
  // and S4 (R-38) added exactly two more — ARCHIVE and RESTORE, which the owner gave to the 拉取人员
  // (Q2). The pull-bom split itself is NOT a `requireAccess` gate (it is the `requireTableActionAccess`
  // disjunction, pinned by the operator-pull-gate suite), so any further PULL-gated handler must be
  // argued here the way the ADMIN one is. S3 fix round 1 (R6) argues ONE: the overview ENSURE — creating
  // the read-only overview is provisioning, which R-35 gives to the PULL tier (the OPERATE refresh no
  // longer provisions anything).
  assert.deepEqual(
    stockPrepGatedHandlersInSource(HTTP_ROUTES_SOURCE).filter((handler) => (
      /requireAccess\(req,\s*STOCK_PREP_PULL\)/.test(handlerBodyInSource(HTTP_ROUTES_SOURCE, handler))
    )).sort(),
    [
      // The list of sheets and the plan each one uses: the same readers as one project's settings.
      'stockPreparationMaterialChangeRulesUsage',
      // The tenant's shared rule plans: read by the same people. Its `may.set` still needs the ADMIN tier.
      'stockPreparationMaterialRulePlansList',
      // 人工补充行 B4 fix round 1 (OQ4; R-68): READING the per-sheet switch and the last pull's reminder — the reminder is
      // on the project sync panel for the people who pull (manifest member projectTarget.manualRowsRead); its `may.set`
      // still needs the ADMIN tier the SET's gate admits.
      'stockPreparationProjectManualRowsGet',
      'stockPreparationProjectMaterialChangeRulesGet',
      'stockPreparationProjectOverviewEnsure',
      'stockPreparationProjectSnapshotBatches',
      'stockPreparationProjectTargetArchive',
      'stockPreparationProjectTargetCreate',
      'stockPreparationProjectTargetRestore',
      // Batch-refresh step 4 PR-4 (design §13 / D-14; R-59): the six refresh routes — the puller's private
      // hold page, the evidence behind a hold, a relationship's detail, and the three decisions (confirm /
      // 「暂不处理」 / end). The puller confirms (D-14); all six are manifest members (refresh.*), their tenant
      // is the host-vouched operator scope at the PULL tier, and every value read is audited before its
      // response. The gate is applied in the ONE shared context builder (stockPreparationRefreshDecisionContext),
      // which every handler body calls first.
      // Batch-refresh step 5 PR-8 (R-63): the change-plan page, its confirm and the review — the same shared context.
      'stockPreparationRefreshChangePlanApplyReduction',
      'stockPreparationRefreshChangePlanConfirm',
      'stockPreparationRefreshChangePlanCurrent',
      'stockPreparationRefreshChangePlanDispatchSelected',
      'stockPreparationRefreshChangePlanPreflightReduction',
      'stockPreparationRefreshChangePlanRecoverMyReductions',
      'stockPreparationRefreshChangePlanRecoverReduction',
      'stockPreparationRefreshChangePlanSelectionCheck',
      'stockPreparationRefreshChangeReviewComplete',
      'stockPreparationRefreshContinuationConfirm',
      'stockPreparationRefreshContinuationEnd',
      'stockPreparationRefreshContinuationGet',
      'stockPreparationRefreshDeferredSummary',
      // Execution history reads confirmed business values separately from the values-free list.
      'stockPreparationRefreshExecutionConfirmation',
      // Batch-refresh step 6a-2 (R-91, design §3.5 / §5.1): the executions list and the verify-and-close — the same
      // shared context (the puller recovers with their own account, G1); manifest members refresh.executions / .recover.
      'stockPreparationRefreshExecutionRecover',
      'stockPreparationRefreshExecutions',
      'stockPreparationRefreshHoldEvidence',
      'stockPreparationRefreshHoldKeep',
      'stockPreparationRefreshHolds',
      'stockPreparationRefreshReductionHistory',
      'stockPreparationSnapshotChanges',
      'stockPreparationSnapshotDispatchHistory',
      'stockPreparationSnapshotReceivedLines',
    ],
    'M-08: STOCK_PREP_PULL gates exactly the listed project and refresh handlers, including the execution confirmation read',
  )
  // ...and those identifiers really carry the frozen codes (the names alone prove nothing).
  for (const code of [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_ADMIN]) {
    assert.ok(STOCK_PREP_PERMISSION_CODES.includes(code), `M-08: ${code} is in the frozen vocabulary`)
  }
  // The legacy tokens are untouched: the three-tier integration vocabulary still gates everything else.
  for (const legacy of ['admin', 'read', 'write']) {
    assert.ok(gates.literals.includes(legacy), `M-08: the legacy '${legacy}' gate still exists`)
  }

  // The manifest is not decoration: every entry names a route that is really registered.
  const { routes } = mount()
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
    assert.ok(
      routes.has(`${capability.method} ${capability.path}`),
      `M-08: manifest route ${capability.method} ${capability.path} is registered`,
    )
  }

  // The seed migration's rows and the vocabulary cannot drift.
  assert.deepEqual(
    STOCK_PREP_PERMISSION_DESCRIPTORS.map((descriptor) => descriptor.code),
    [...STOCK_PREP_PERMISSION_CODES],
    'M-08: every code has a seed descriptor, in order',
  )
  for (const descriptor of STOCK_PREP_PERMISSION_DESCRIPTORS) {
    assert.equal(typeof descriptor.name, 'string')
    assert.ok(descriptor.name.length > 0, 'M-08: permissions.name is NOT NULL in the schema')
  }
  const migration = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'src', 'db', 'migrations', 'zzzz20260830100000_add_stock_prep_permissions.ts'),
    'utf8',
  )
  // The three R-11 codes come from the 0830 seed; `stock-prep:pull` (R-33, 2026-10-08) from its own
  // migration, whose single row must be the descriptor BYTE FOR BYTE (name and description), and
  // which — like the seed — binds NO role.
  for (const code of [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_ADMIN]) {
    assert.ok(migration.includes(`'${code}'`), `M-08: the migration seeds ${code}`)
  }
  assert.ok(!migration.includes(`'${STOCK_PREP_PULL}'`), 'M-08: the 0830 seed is untouched — pull has its own migration')
  const pullMigration = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'src', 'db', 'migrations', 'zzzz20261008120000_add_stock_prep_pull_permission.ts'),
    'utf8',
  )
  const pullDescriptor = STOCK_PREP_PERMISSION_DESCRIPTORS.find((descriptor) => descriptor.code === STOCK_PREP_PULL)
  assert.ok(pullDescriptor, 'M-08: the pull code has a descriptor')
  assert.ok(
    pullMigration.includes(`('${STOCK_PREP_PULL}', '${pullDescriptor.name}', '${pullDescriptor.description}')`),
    'M-08: the pull migration inserts exactly the PULL descriptor row',
  )
  assert.match(pullMigration, /INSERT INTO permissions \(code, name, description\)\s+VALUES/, 'M-08: the pull migration uses the raw INSERT … VALUES form the catalogue guard reads')
  assert.ok(!/INSERT INTO role_permissions/.test(pullMigration), 'M-08: the pull migration grants the code to NO role — roles are site data')
  for (const code of [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_ADMIN]) {
    assert.ok(!pullMigration.includes(`'${code}'`), `M-08: the pull migration touches only its own code, not ${code}`)
  }
  assert.equal(
    (pullMigration.split(/export\s+async\s+function\s+down\b/)[1].match(/DELETE FROM/g) || []).length,
    3,
    'M-08: down() removes the pull code from role_permissions, user_permissions and permissions, in FK order',
  )
  // The ADMIN description gained the relabel write scope; the seed is ON CONFLICT DO NOTHING, so a
  // compare-and-set migration carries it to existing rows. Its AFTER text must be the descriptor's,
  // byte for byte, and its BEFORE text must be exactly what the seed wrote — otherwise the CAS would
  // match nothing and the role editor would keep describing a read-only tier.
  const adminDescriptor = STOCK_PREP_PERMISSION_DESCRIPTORS.find((descriptor) => descriptor.code === STOCK_PREP_ADMIN)
  const descriptionMigration = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'src', 'db', 'migrations', 'zzzz20260927120000_update_stock_prep_admin_permission_description.ts'),
    'utf8',
  )
  // THE CHAIN, pinned link by link: seed → 0927 (relabel) → 1009 (S1 project sheets) → descriptor.
  // Each compare-and-set's BEFORE must be exactly the previous link's text or it matches nothing
  // on a real deployment and the role editor keeps describing a tier that no longer exists.
  const seededAdminDescription = (migration.match(/\('stock-prep:admin', 'Stock Prep Admin', '([^']+)'\)/) || [])[1]
  assert.ok(seededAdminDescription, 'M-08: the seed row for stock-prep:admin is readable')
  assert.ok(
    descriptionMigration.includes(`'${seededAdminDescription}'`),
    'M-08: the 0927 description migration compare-and-sets FROM exactly the seeded text',
  )
  const relabelAdminDescription = (descriptionMigration.match(/STOCK_PREP_ADMIN_DESCRIPTION_AFTER =\s*'([^']+)'/) || [])[1]
  assert.ok(relabelAdminDescription, 'M-08: the 0927 migration exports its AFTER text')
  const projectSheetsDescriptionMigration = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'src', 'db', 'migrations', 'zzzz20261009120000_update_stock_prep_admin_permission_description_project_sheets.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n')
  assert.ok(
    projectSheetsDescriptionMigration.includes(`STOCK_PREP_ADMIN_DESCRIPTION_BEFORE =\n  '${relabelAdminDescription}'`),
    'M-08: the S1 description migration compare-and-sets FROM exactly the 0927 text',
  )
  assert.ok(
    projectSheetsDescriptionMigration.includes(`STOCK_PREP_ADMIN_DESCRIPTION_AFTER =\n  '${adminDescriptor.description}'`),
    'M-08: the S1 description migration writes exactly the ADMIN descriptor text',
  )
  assert.match(adminDescriptor.description, /relabel/, 'M-08: the ADMIN description names the relabel write scope')
  // R-35: "no provisioning" is GONE from the description — the ladder short-circuits ADMIN into
  // PULL, and PULL may create one per-project sheet — and the exception is named in its place.
  assert.ok(!/no provisioning/.test(adminDescriptor.description), 'M-08: the ADMIN description no longer claims "no provisioning"')
  assert.match(adminDescriptor.description, /per-project stock-preparation sheet/, 'M-08: the ADMIN description names the R-35 provisioning exception')
  // R-11: zero holders. The migration must NOT bind any role to these codes.
  assert.ok(
    !/INSERT INTO role_permissions/.test(migration),
    'M-08: the seed grants the codes to NO role — R-11 requires zero automatic holders',
  )

  // The route the FE guards on is the READ code, stated once and shared.
  assert.equal(STOCK_PREP_ROUTE_PERMISSION, STOCK_PREP_READ, 'M-08: /stock-prep reachability is the queue read code')
}

async function valueEntryIsOperateNotRead() {
  // The deliberate split (see the route comment): the ONE content-bearing read sits one notch above
  // the queue. A read-only actor keeps the values-free queue and is refused the contents.
  const { routes } = mount()
  const queue = await call(routes, 'GET', '/api/integration/stock-preparation/confirmation-decisions', {
    user: OPERATOR_READ,
    query: { projectNo: PROJECT_NO },
  })
  assert.equal(queue.statusCode, 200, 'M-09: the read-only actor keeps the queue')

  const valueEntry = await call(routes, 'GET', '/api/integration/stock-preparation/confirmation-decisions/value-entry', {
    user: OPERATOR_READ,
    query: { decisionId: DECISION_ID },
  })
  assert.ok(refusedByGate(valueEntry), 'M-09: the read-only actor is refused the value contents')
  assert.equal(valueEntry.statusCode, 403)

  const capabilityByCode = new Map(STOCK_PREP_WORKBENCH_CAPABILITIES.map((capability) => [capability.capability, capability.code]))
  assert.equal(capabilityByCode.get('confirmationQueue.valueEntry'), STOCK_PREP_OPERATE, 'M-09: value-entry is manifested on OPERATE')
  assert.equal(capabilityByCode.get('confirmationQueue.list'), STOCK_PREP_READ, 'M-09: the queue list is manifested on READ')
}

// ---------------------------------------------------------------------------
// M-10 项目接入 — the four routes the project-sync entry drives, and the OPERATOR PULL SPLIT
// ---------------------------------------------------------------------------

/**
 * The 项目接入 panel (apps/web/src/components/integration/stockPreparation/
 * StockPreparationProjectSyncPanel.vue) turns the owner's sentence — 「点一下项目号,该项目号里的 bom
 * 就自动导入到我们的多维表中」 — into four calls.
 *
 * WHAT THE OWNER THEN CHANGED, AND WHAT THEY DID NOT. 项目备料页 carries a ruling that a floor
 * operator may SELF-SERVE the pull: without it the page opens on a project whose BOM nobody on the
 * floor can bring in, and 「找平台管理员」 is not an answer at 07:00 on a shop floor. Round-1 gave
 * dry-run and apply a SECOND admitted tier; round-2 (decision C13) additionally moved reconcile,
 * because leaving it admin-only put an operator whose plan had human-confirm rows into a closed
 * loop. mvp-persist alone did not move — the one route R-11(b) still names as owner-level. So this
 * block pins the SPLIT rather than the old uniform refusal. Same job, sharper claim:
 *
 *   M-10a the four routes keep their LEGACY gates unchanged, read out of the SOURCE. dry-run, apply
 *         and reconcile reach them through `requireTableActionAccess`, which consults the operator
 *         tier ONLY after the legacy gate has already refused — so a gate quietly relaxed the other
 *         way (a bare `requireAccess(req, STOCK_PREP_OPERATE)`, which would widen these GENERIC
 *         routes to every table action on the deployment) still reddens here.
 *   M-10b THE ONE THAT STAYED, STAYED. The operator tier is refused at the gate on mvp-persist alone,
 *         and its handler may not even mention the split helper. Everything below the operator tier
 *         is still refused on all four — including an operate-WITHOUT-read grant, because the tier is
 *         a CONJUNCTION. (Reconcile's manifest-rendered capability — the confirmation-queue admin
 *         button, a SOURCE READ that consumes a B2a claim when armed — is a separate request shape
 *         governed by STOCK_PREP_WORKBENCH_CAPABILITIES and did not move; see M-06.)
 *   M-10c THE SPLIT IS SCOPED TO ONE ACTION ID. The same operator on any other actionId is refused
 *         on all four: the widening is not a wildcard over the table-action namespace.
 *   M-10d and every refusal still costs nothing — no provisioning or records call is made on the way
 *         to it, which is what makes "hidden in the UI" a courtesy rather than the enforcement.
 *
 * The POSITIVE half — that the operator actually reaches dry-run and apply — belongs to
 * __tests__/stock-preparation-operator-pull-gate.test.cjs, which owns the split end to end.
 */
const PROJECT_SYNC_ROUTES = Object.freeze([
  Object.freeze({
    handler: 'tableActionDryRun',
    gate: 'read',
    path: '/api/integration/table-actions/:actionId/dry-run',
    operatorMayRun: true,
  }),
  Object.freeze({
    handler: 'tableActionApply',
    gate: 'write',
    path: '/api/integration/table-actions/:actionId/apply',
    operatorMayRun: true,
  }),
  Object.freeze({
    // MOVED in round 2 (C13): reconcile is what puts HELD rows into the confirmation queue, so an
    // operator refused it was pointed at a queue that could never contain their work. Its legacy
    // 'admin' tier is unchanged and still checked FIRST — the split is additive, as everywhere.
    handler: 'tableActionConfirmationDecisionsReconcile',
    gate: 'admin',
    path: '/api/integration/table-actions/:actionId/confirmation-decisions/reconcile',
    operatorMayRun: true,
  }),
  Object.freeze({
    handler: 'tableActionMvpPersist',
    gate: 'admin',
    path: '/api/integration/table-actions/:actionId/mvp-persist',
    operatorMayRun: false,
  }),
])

const PULL_ACTION_ID = 'plm.stock-preparation.pull-bom.v1'
const NON_STOCK_PREP_ACTION_ID = 'k3.material.pull.v1'

function projectSyncGatesAreUnchanged() {
  for (const route of PROJECT_SYNC_ROUTES) {
    // The gate is the FIRST gate call in the handler body. Matching on the handler name keeps the
    // assertion attached to the route rather than to a line number. The three split routes name
    // their legacy token as the third argument of `requireTableActionAccess`; the one that stayed
    // names it as the second argument of `requireAccess`. Either way the TOKEN must be the one the
    // route has always used.
    const pattern = route.operatorMayRun
      ? new RegExp(`async ${route.handler}\\(req, res\\) \\{[\\s\\S]{0,400}?await requireTableActionAccess\\(req, [A-Za-z]+, '([a-z]+)'`)
      : new RegExp(`async ${route.handler}\\(req, res\\) \\{[\\s\\S]{0,400}?requireAccess\\(req, '([a-z]+)'\\)`)
    // R-69 1b-i: a handler that delegates to a request-free governed entry opens with the delegation;
    // its gate is the FIRST gate call of that entry, so the window is laid over the entry's body
    // (governedEntrySourceFor asserts the handler really calls it). Every other handler: unchanged.
    const governed = governedEntrySourceFor(HTTP_ROUTES_SOURCE, route.handler)
    const subject = governed
      ? `async ${route.handler}(req, res) {${governed.replace(/^\n {2}async function [A-Za-z0-9_$]+\([^)]*\) \{/, '')}`
      : HTTP_ROUTES_SOURCE
    const match = pattern.exec(subject)
    assert.ok(match, `M-10a: ${route.handler} must open with its gate call`)
    assert.equal(
      match[1],
      route.gate,
      `M-10a: ${route.handler} keeps its legacy '${route.gate}' tier. The operator split is ADDITIVE — ` +
      'if this moved, a UI change relaxed a server gate.',
    )
    assert.ok(
      HTTP_ROUTES_SOURCE.includes(`'${route.path}'`),
      `M-10a: ${route.path} is registered in the route table`,
    )
  }
  // The one that stayed (mvp-persist) must not have acquired the split helper at all.
  for (const route of PROJECT_SYNC_ROUTES.filter((entry) => !entry.operatorMayRun)) {
    const body = new RegExp(`async ${route.handler}\\(req, res\\) \\{[\\s\\S]{0,400}`).exec(HTTP_ROUTES_SOURCE)
    assert.ok(body, `M-10b: ${route.handler} body is readable`)
    assert.ok(
      !body[0].includes('requireTableActionAccess'),
      `M-10b: ${route.handler} must NOT use the operator-split gate — it stayed platform-admin`,
    )
  }
}

async function projectSyncRefusesTheTiersItAlwaysRefused() {
  const { routes, hostCallCount } = mount()
  const before = hostCallCount()

  // Everything BELOW the pull tier, refused on all four routes. The orphan operate grant is in this
  // list on purpose: the tier is a conjunction, so the split confers nothing on it either. Since
  // R-33 (2026-10-08) the CONFIRMING OPERATOR (read + operate, no pull) is below the pull tier too —
  // that is the reversal — and so is a bare `stock-prep:pull`.
  for (const user of [OPERATOR_READ, OPERATOR_ORPHAN_OPERATE, OPERATOR_CONFIRM, PULL_ORPHAN, LOGGED_IN, ANONYMOUS]) {
    for (const route of PROJECT_SYNC_ROUTES) {
      const res = await call(routes, 'POST', route.path, {
        user,
        params: { actionId: PULL_ACTION_ID },
        body: { parameters: { projectNo: PROJECT_NO } },
      })
      assert.ok(
        refusedByGate(res),
        `M-10b: ${route.handler} must refuse ${(user && user.id) || 'anonymous'} at the gate ` +
        `(got ${res.statusCode} ${res.body && res.body.error && res.body.error.code})`,
      )
    }
  }

  // WHAT STAYED: mvp-persist alone. Reconcile moved with the rest of the pull (C13) because it is
  // the step that fills the queue an operator is sent to; mvp-persist writes the snapshot archive,
  // whose absence costs an operator nothing on their own run, and the page says so in words.
  for (const user of [PULLER, WORKBENCH_ADMIN]) {
    for (const route of PROJECT_SYNC_ROUTES.filter((entry) => !entry.operatorMayRun)) {
      const res = await call(routes, 'POST', route.path, {
        user,
        params: { actionId: PULL_ACTION_ID },
        body: { parameters: { projectNo: PROJECT_NO } },
      })
      assert.ok(
        refusedByGate(res),
        `M-10b: ${route.handler} stayed platform-admin and must refuse ${user.id} ` +
        `(got ${res.statusCode} ${res.body && res.body.error && res.body.error.code})`,
      )
    }
  }

  // M-10c: on any OTHER table action the operator is refused on all four, split included.
  for (const user of [PULLER, WORKBENCH_ADMIN]) {
    for (const route of PROJECT_SYNC_ROUTES) {
      const res = await call(routes, 'POST', route.path, {
        user,
        params: { actionId: NON_STOCK_PREP_ACTION_ID },
        body: { parameters: { projectNo: PROJECT_NO } },
      })
      assert.ok(
        refusedByGate(res),
        `M-10c: ${route.handler} must refuse ${user.id} on a table action that is not the stock-prep pull ` +
        `(got ${res.statusCode} ${res.body && res.body.error && res.body.error.code})`,
      )
    }
  }

  // M-10d: every refusal above reached no host service.
  assert.equal(hostCallCount(), before, 'M-10d: a refused project-sync request performs no host work')
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// M-11 — W4: THE TENANT-CLAIM HARD DOOR, ACROSS THE WHOLE MANIFEST
// ---------------------------------------------------------------------------
//
// NUMBERING: M-09 and M-10 are taken above, so this is M-11.
//
// M-11 clears `authenticatedTenantId` even for inventory, modelling a token with NO tenant claim, whose
// `user.tenantId` the host's auth middleware filled from the `x-tenant-id` REQUEST HEADER. That is
// the real 222 deployment, and it is the hole W4 closes: on such a deployment the tenant a route acts
// under is a value the caller wrote.
//
// WHAT THIS PINS, AND THE PART THAT IS NOT A SLOGAN. "Arming the flag refuses everything" is not
// true and must not be asserted, because it would be asserting something the code does not do. The
// manifest splits in two, and the SPLIT is the interesting fact:
//
//   * The capabilities whose tenancy runs through the shared helpers (`resolveTenantId`,
//     `resolveAuthUserTenantId`, `requireTableActionAccess`'s legacy branch) are refused once the
//     door is armed, with OPERATOR_SCOPE_TENANT_REQUIRED, before any host work and before any audit
//     row. These are the ones a header could steer today.
//   * The capabilities already on `resolveOperatorValueScope` are UNCHANGED by the flag, because the
//     scope already answers the question the door asks — it prefers the verified claim, refuses a
//     contradicting carrier, refuses a tenantless principal, and makes the host vouch for the
//     pairing. Inventory also requires the verified claim whether the flag is on or off.
//
// The membership of those two sets is written out, not derived, so moving a route from one to the
// other is a visible edit here. That is also what makes this block the F3 witness: before this PR
// `confirmationQueue.confirm` derived its tenant with `resolveAuthUserTenantId` and belonged in the
// FIRST set; converting it to the operator scope moved it to the second, and the move cannot happen
// silently.
const TENANT_CLAIM_FLAG = 'MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED'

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

/** The capabilities whose tenancy the shared helpers decide — the ones the door closes. */
const TENANT_CLAIM_DOOR_CLOSES = Object.freeze([
  'confirmationQueue.readiness',   // resolveTenantId
  'confirmationQueue.list',        // resolveTenantId
  'confirmationQueue.ensure',      // resolveAuthUserTenantId
  'confirmationQueue.reconcile',   // requireTableActionAccess, legacy branch
])

/** The capabilities the host-vouched operator scope already decides — the door adds nothing. */
const TENANT_CLAIM_DOOR_LEAVES_ALONE = Object.freeze([
  'shortage.read',
  'inventory.status',
  'inventory.refresh',
  'confirmationQueue.valueEntry',
  // F3, this PR. It was in the list ABOVE until now.
  'confirmationQueue.confirm',
  'confirmationQueue.export',
  'confirmationQueue.projectDirectory',
  'confirmationQueue.projectBoard',
  'handoff.read',
  'handoff.advance',
  // 一个项目一张备料表 (S2): all three derive the tenant through `resolveOperatorValueScope`.
  'projectTarget.read',
  'projectTarget.create',
  'projectTarget.sharedRecreationStatus',
  'projectTarget.sharedRecreate',
  'projectTarget.list',
  // S4 (R-38): archive / restore resolve the same host-vouched scope.
  'projectTarget.archive',
  'projectTarget.restore',
  // S3 (R-37): the project-level fields (read / update) and the overview refresh — and, fix round 1, the
  // PULL-tier overview ensure — all derive the tenant through `resolveOperatorValueScope`.
  'projectFields.read',
  'projectFields.update',
  'projectOverview.refresh',
  'projectOverview.ensure',
  // Batch-refresh step 6a-2 (R-91): the executions list, the recovery and close-unverified share the refresh routes'
  // decision context (the host-vouched operator scope at the PULL / ADMIN tier).
  'refresh.executions',
  'refresh.executionConfirmation',
  'refresh.recover',
  'refresh.closeUnverified',
  // Batch-refresh step 6d-1b (R-91): the census reads and the acknowledgement / revoke resolve the host-vouched operator
  // scope at the ADMIN tier (never a header-fillable tenant).
  'projectTarget.census',
  'projectTarget.censusRead',
  'projectTarget.remnantAcknowledge',
  'projectTarget.remnantRevoke',
  // PR-4 (R-59): the six refresh routes resolve the host-vouched operator scope at the PULL tier, before any
  // host work; a carried tenant is already refused with the door open.
  'refresh.holds',
  'refresh.deferredSummary',
  'refresh.evidence',
  'refresh.keep',
  'refresh.confirm',
  'refresh.continuation',
  'refresh.end',
  // PR-8 (R-63): the three change-plan routes share that context (the same PULL-tier host-vouched scope).
  'refresh.changePlan',
  'refresh.changePlanConfirm',
  'refresh.changePlanSelectionCheck',
  'refresh.changePlanPreflightReduction',
  'refresh.reductionHistory',
  'refresh.changePlanRecoverMyReductions',
  'refresh.changePlanRecoverReduction',
  'refresh.changePlanApplyReduction',
  'refresh.changePlanDispatchSelected',
  'refresh.projectSnapshotBatches',
  'refresh.snapshotChanges',
  'refresh.snapshotDispatchHistory',
  'refresh.snapshotReceivedLines',
  'refresh.reviewComplete',
  // PR B (R-53 / R-54): both pilot routes resolve the host-vouched operator scope (never a header-fillable
  // tenant), so the door adds nothing to them.
  'projectTarget.pilotRead',
  'projectTarget.pilotEnable',
  // 人工补充行 B4 (R-68): both switch routes resolve the host-vouched operator scope (never a header-fillable tenant),
  // so the door adds nothing to them.
  'projectTarget.manualRowsRead',
  'projectTarget.manualRowsSet',
  'projectTarget.materialChangeRulesRead',
  'projectTarget.materialChangeRulesUsage',
  'projectTarget.materialChangeRulesSet',
  'projectTarget.materialRulePlansRead',
  'projectTarget.materialRulePlansSave',
  'projectTarget.materialRulePlanApply',
  // 批次标识 BI-1b (R-65): the pull-batch status read resolves the host-vouched operator scope too.
  'projectTarget.pullBatchRead',
  // The default warehouse read and write resolve the same host-vouched operator scope.
  'defaultWarehouse.read',
  'defaultWarehouse.set',
  // 批次标识 BI-7 (R-65): the three pull-batch settings routes resolve the host-vouched operator scope too.
  'pullBatch.settingsRead',
  'pullBatch.settingsSet',
  'projectTarget.pullBatchSettingsSet',
  // 批次标识 BI-2 (R-65): the per-sheet install resolves the host-vouched operator scope too.
  'projectTarget.pullBatchInstall',
  // Batch-refresh step 6d-2a (R-91): the three doubled-sheet repair routes resolve the host-vouched operator scope too.
  'projectTarget.sheetRepair',
  'projectTarget.sheetRepairFillsReport',
  'projectTarget.sheetRepairRuns',
  // S5b (R-39): three of the four touch no tenant at all (roles and memberships are platform-global and the
  // host port scopes visibility by the delegation scope); the project-sheet add resolves the host-vouched
  // operator scope like the project-target routes above. None runs a shared tenant helper.
  'members.read',
  'members.customRoleCreate',
  'members.customRoleUpdate',
  'members.customRoleProjectTargets',
])

function outcomeOf(res) {
  return `${res.statusCode}:${(res.body && res.body.error && res.body.error.code) || 'ok'}`
}

async function theTenantClaimDoorClosesTheHelperPlaneAndOnlyThat() {
  // Anti-vacuity: the two pinned sets must together be EXACTLY the manifest. A capability added to
  // the workbench and forgotten here would otherwise be asserted about by neither half.
  assert.deepEqual(
    [...TENANT_CLAIM_DOOR_CLOSES, ...TENANT_CLAIM_DOOR_LEAVES_ALONE].sort(),
    STOCK_PREP_WORKBENCH_CAPABILITIES.map((capability) => capability.capability).sort(),
    'M-11: every workbench capability must be on exactly one side of the door',
  )

  // THE ACTOR: a platform admin whose tenant was CARRIED, not proven — which is every admin on a
  // claimless deployment, including the 222 ops runner before it learned `--tenant-id`.
  const HEADER_FILLED_ADMIN = PLATFORM_ADMIN
  const carriedOnly = { authenticatedTenantId: undefined }

  const disarmed = new Map()
  const armed = new Map()
  for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES) {
    await withTenantClaimFlag(null, async () => {
      const { routes } = mount()
      disarmed.set(capability.capability, outcomeOf(await callCapability(routes, capability, HEADER_FILLED_ADMIN, carriedOnly)))
    })
    await withTenantClaimFlag('true', async () => {
      // A fresh mount per call: confirm mutates the seeded row, and the audit assertion below must
      // be about THIS request only.
      const harness = mount()
      const res = await callCapability(harness.routes, capability, HEADER_FILLED_ADMIN, carriedOnly)
      armed.set(capability.capability, outcomeOf(res))
      if (TENANT_CLAIM_DOOR_CLOSES.includes(capability.capability)) {
        assert.equal(
          outcomeOf(res),
          '403:OPERATOR_SCOPE_TENANT_REQUIRED',
          `M-11: ${capability.capability} must refuse a tenant that was carried rather than proven`,
        )
        assert.equal(
          harness.hostCallCount(),
          0,
          `M-11: ${capability.capability} must refuse BEFORE any host work — no sheet, no record`,
        )
        assert.deepEqual(
          harness.auditAppends,
          [],
          `M-11: ${capability.capability} must write no audit row for a refused request`,
        )
      }
    })
  }

  // The DIFFERENCE between the two runs is exactly the pinned set. Asserting the difference rather
  // than each half separately is what makes "the flag changes nothing else" checkable: a route that
  // started refusing as a side effect shows up here even though nobody wrote an expectation for it.
  const changed = STOCK_PREP_WORKBENCH_CAPABILITIES
    .map((capability) => capability.capability)
    .filter((id) => disarmed.get(id) !== armed.get(id))
    .sort()
  assert.deepEqual(
    changed,
    [...TENANT_CLAIM_DOOR_CLOSES].sort(),
    'M-11: arming the flag changes exactly the helper-plane capabilities and nothing else',
  )
  for (const id of TENANT_CLAIM_DOOR_LEAVES_ALONE) {
    assert.equal(
      disarmed.get(id),
      armed.get(id),
      `M-11: ${id} already proves its tenant through the host-vouched scope, so the door must not change it`,
    )
  }
  for (const id of ['inventory.status', 'inventory.refresh']) {
    assert.equal(disarmed.get(id), '403:OPERATOR_SCOPE_TENANT_REQUIRED', `M-11: ${id} requires a verified claim even with the flag off`)
  }
  // …and the four it closes really were OPEN before, or "the door closed them" would be a claim about
  // a door that was never in front of anything.
  for (const id of TENANT_CLAIM_DOOR_CLOSES) {
    assert.notEqual(
      disarmed.get(id),
      '403:OPERATOR_SCOPE_TENANT_REQUIRED',
      `M-11: ${id} admits this principal today — that is the hole, and it is why the flag exists`,
    )
  }
}

// ── F3, dynamically ──────────────────────────────────────────────────────────────────────────────
// The confirm is the WRITE half of the value-entry read and kept `resolveAuthUserTenantId` when
// #5445 converted its two siblings. These two witnesses are FLAG-INDEPENDENT: they are true with the
// door shut, which is the point — F3 is a fix, not a staged narrowing.
async function theConfirmWriteProvesItsTenantLikeItsSiblings() {
  // (a) A header that CONTRADICTS the verified claim is refused. Before F3 this request confirmed a
  // row in the header's tenant and stamped the header's tenant on the audit trail, with a 200.
  {
    const harness = mount()
    const res = await call(harness.routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,               // user.tenantId === TENANT_ID, header-filled
      authenticatedTenantId: 'tenant-other', // …and the VERIFIED claim says otherwise
      body: {
        decisionId: DECISION_ID,
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(outcomeOf(res), '403:OPERATOR_SCOPE_TENANT_CONTRADICTED', 'F3: a contradicted tenant cannot confirm')
    assert.deepEqual(harness.auditAppends, [], 'F3: and the refusal precedes the audit append, so it leaves no trace claiming otherwise')
    assert.equal(harness.hostCallCount(), 0, 'F3: nor does it touch the ledger')
  }

  // (b) A TENANTLESS platform admin — the principal the value face has refused since #5445 — is now
  // refused the write too. It used to answer 400 TENANT_REQUIRED from `resolveAuthUserTenantId`,
  // which was the right outcome for the wrong reason: a 400 says "you forgot something", and this is
  // a 403 that says "there is no tenant whose queue is yours".
  {
    const harness = mount()
    const res = await call(harness.routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: { id: 'u_tenantless_admin', roles: ['admin'], permissions: ['integration:admin'] },
      body: {
        decisionId: DECISION_ID,
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(outcomeOf(res), '403:OPERATOR_SCOPE_TENANT_REQUIRED', 'F3: a tenantless principal has no queue to confirm')
    assert.deepEqual(harness.auditAppends, [], 'F3: and writes no audit row')
  }

  // (c) The host must vouch: no membership seam is a fail-CLOSED 501, exactly as on the sibling read.
  {
    const harness = mount({ tenantPrincipalDirectory: null })
    const res = await call(harness.routes, 'POST', '/api/integration/stock-preparation/confirmation-decisions/confirm', {
      user: OPERATOR_CONFIRM,
      body: {
        decisionId: DECISION_ID,
        inputFingerprint: FINGERPRINT,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      },
    })
    assert.equal(outcomeOf(res), '501:OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', 'F3: no seam, no write')
    assert.deepEqual(harness.auditAppends, [], 'F3: and no audit row')
  }
}

// ---------------------------------------------------------------------------
// P1-1 — THE RAIL MANIFEST AND THE D2 LANDING (mirror half)
// ---------------------------------------------------------------------------
//
// `/stock-prep`'s tab strip became a grouped rail, and the landing became a rule. Both live in this
// module as data + one pure function so the browser half can be asserted byte-equal to them
// (apps/web/tests/stockPrepPermissionMatrix.spec.ts F-09). This function is the server-side half of
// that pair: it pins the vocabulary as frozen, the gate resolver as REFUSING an unknown token, and
// the landing rule's three postures — including the one that matters, 「读不到」.
function theRailVocabularyAndTheLandingRuleHold() {
  // The manifest is frozen, values-free structure: group ids, view keys, gate tokens. No labels, no
  // copy, no route paths — a rail item is not a capability and must not look like one.
  assert.ok(Object.isFrozen(STOCK_PREP_RAIL_GROUPS), 'rail: the manifest is frozen')
  const seenKeys = new Set()
  for (const group of STOCK_PREP_RAIL_GROUPS) {
    assert.ok(Object.isFrozen(group), `rail: group ${group.group} is frozen`)
    assert.equal(typeof group.group, 'string')
    for (const item of group.items) {
      assert.equal(typeof item.key, 'string', 'rail: every item has a key')
      assert.ok(!seenKeys.has(item.key), `rail: ${item.key} appears once`)
      seenKeys.add(item.key)
      assert.ok(STOCK_PREP_RAIL_GATES.includes(item.gate), `rail: ${item.key} names a known gate`)
      assert.deepEqual(Object.keys(item).sort(), ['gate', 'key'], `rail: ${item.key} carries nothing else`)
    }
    for (const key of group.advanced || []) {
      assert.ok(!seenKeys.has(key), `rail: ${key} appears once`)
      seenKeys.add(key)
    }
    if (group.advanced && group.advanced.length > 0) {
      assert.ok(STOCK_PREP_RAIL_GATES.includes(group.advancedGate), 'rail: 深度工具 names a known gate')
    }
  }
  // 【工作】 — its composition and ORDER, item by item: the rail renders the manifest's order verbatim, so
  // the order is a contract. 项目查询 was the third item until 2026-12-25, when it was merged into 项目列表
  // (`home`), which rides the same OPERATOR gate — so nobody lost their entry and nobody gained one.
  const work = STOCK_PREP_RAIL_GROUPS.find((group) => group.group === 'work')
  // 备料分批拉取第一期 step 4 PR-7 (register R-62 ①): 物料变更确认 is appended LAST, on the PULL gate — exactly the
  // six refresh routes' own `requireAccess(req, STOCK_PREP_PULL)`.
  assert.deepEqual(
    work.items.map((item) => item.key),
    ['home', 'project-board', 'confirmation-queue', 'shortage', 'refresh-queue'],
    'rail: 【工作】 lists 项目列表, 项目备料, 数据冲突确认, 物料缺口, and 物料变更确认 last',
  )
  assert.deepEqual(
    work.items.map((item) => item.gate),
    [
      STOCK_PREP_RAIL_GATE_OPERATOR_BOARD,
      STOCK_PREP_RAIL_GATE_OPERATOR_BOARD,
      STOCK_PREP_RAIL_GATE_ROUTE,
      STOCK_PREP_RAIL_GATE_ROUTE,
      STOCK_PREP_RAIL_GATE_PULL,
    ],
    'rail: 项目列表 and 项目备料 ride the operator tier; 物料缺口 rides READ; 物料变更确认 rides PULL',
  )
  assert.equal(STOCK_PREP_RAIL_GATE_PULL, 'pull', 'rail: the PULL gate token')

  // The remaining legacy MVP keys are FOLDED into 深度工具 and still on the platform-admin gate they
  // were always on. 旧「仪表盘」(dashboard), 旧「备料行」(prep-line) and 旧「异常队列」(exception-queue) were
  // retired on 2026-10-27 (owner: 「不用就去掉」), 「物料映射确认」(material-mapping) and 「单位换算确认」
  // (unit-conversion) on 2026-12-24; their backend routes and tables stay.
  const deploy = STOCK_PREP_RAIL_GROUPS.find((group) => group.group === 'deploy')
  assert.deepEqual(deploy.items.find(item => item.key === 'material-rules'),
    { key: 'material-rules', gate: STOCK_PREP_RAIL_GATE_PULL }, 'rail: 物料变更规则 stays on the PULL tier')
  assert.equal(deploy.advancedGate, 'platform-admin', 'rail: 深度工具 stays platform-admin')
  assert.deepEqual([...deploy.advanced].sort(), [
    'bom-snapshot-diff',
    'project-workspace',
  ], 'rail: the two remaining legacy MVP tabs are folded; dashboard, prep-line, exception-queue, material-mapping and unit-conversion are retired')

  // THE GATE RESOLVER. Per actor, per token, plus the refusal an unknown token must produce for
  // EVERYONE — a mistyped gate must hide a group, never open one.
  const cases = [
    { name: 'anonymous', permissions: [], expected: { route: false, 'operator-board': false, 'workbench-admin': false, 'platform-admin': false, pull: false } },
    { name: 'read', permissions: [STOCK_PREP_READ], expected: { route: true, 'operator-board': false, 'workbench-admin': false, 'platform-admin': false, pull: false } },
    { name: 'orphan operate', permissions: [STOCK_PREP_OPERATE], expected: { route: false, 'operator-board': false, 'workbench-admin': false, 'platform-admin': false, pull: false } },
    { name: 'confirm', permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE], expected: { route: true, 'operator-board': true, 'workbench-admin': false, 'platform-admin': false, pull: false } },
    // The puller additionally opens 物料变更确认 and 物料变更规则.
    { name: 'puller', permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL], expected: { route: true, 'operator-board': true, 'workbench-admin': false, 'platform-admin': false, pull: true } },
    { name: 'orphan pull', permissions: [STOCK_PREP_PULL], expected: { route: false, 'operator-board': false, 'workbench-admin': false, 'platform-admin': false, pull: false } },
    // The legacy write tier is NOT the pull tier (design §13's "or legacy integration:write" corrected, R-62 ①).
    { name: 'integration:write only', permissions: ['integration:write'], expected: { route: false, 'operator-board': false, 'workbench-admin': false, 'platform-admin': false, pull: false } },
    { name: 'workbench admin', permissions: [STOCK_PREP_ADMIN], expected: { route: true, 'operator-board': true, 'workbench-admin': true, 'platform-admin': false, pull: true } },
    { name: 'platform admin', permissions: ['role:admin', 'integration:admin'], expected: { route: true, 'operator-board': true, 'workbench-admin': true, 'platform-admin': true, pull: true } },
  ]
  for (const testCase of cases) {
    for (const gate of STOCK_PREP_RAIL_GATES) {
      assert.equal(
        satisfiesStockPrepRailGate(testCase.permissions, gate),
        testCase.expected[gate],
        `rail gate: ${testCase.name} @ ${gate}`,
      )
    }
    assert.equal(
      satisfiesStockPrepRailGate(testCase.permissions, 'not-a-gate'),
      false,
      `rail gate: ${testCase.name} is refused an unknown token`,
    )
  }

  // D2=A — THE LANDING RULE, all three postures.
  assert.deepEqual([...STOCK_PREP_LANDING_KEYS], ['getting-started', 'ops', 'home', 'confirmation-queue'])
  const admin = [STOCK_PREP_ADMIN]
  assert.equal(stockPrepWorkbenchLandingKey(admin, true), 'ops', 'D2: 装完落总览')
  assert.equal(stockPrepWorkbenchLandingKey(admin, false), 'getting-started', 'D2: 未装完落开始使用')
  // THE ONE THAT MATTERS. An unreadable preflight is not a finished install, so it must never land
  // on the health page — that would be the page telling an admin a deployment story nobody has.
  assert.equal(stockPrepWorkbenchLandingKey(admin, null), 'getting-started', 'D2: 读不到也落开始使用')
  assert.equal(stockPrepWorkbenchLandingKey(admin, undefined), 'getting-started', 'D2: absent is unreadable too')

  // The operator tier lands on 今天要处理 and does not consult the deployment posture at all.
  for (const posture of [true, false, null]) {
    assert.equal(
      stockPrepWorkbenchLandingKey([STOCK_PREP_READ, STOCK_PREP_OPERATE], posture),
      'home',
      `D2: 一线落 home @ ${String(posture)}`,
    )
    assert.equal(
      stockPrepWorkbenchLandingKey([STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL], posture),
      'home',
      `D2: 拉取人员也落 home @ ${String(posture)} (R-33 re-tiers no landing)`,
    )
    assert.equal(
      stockPrepWorkbenchLandingKey([STOCK_PREP_READ], posture),
      'confirmation-queue',
      `D2: 只读档保持数据冲突确认 @ ${String(posture)}`,
    )
    assert.equal(
      stockPrepWorkbenchLandingKey([], posture),
      'confirmation-queue',
      `D2: no codes, no landing change @ ${String(posture)}`,
    )
  }

  // A platform admin is caught by the workbench ceiling FIRST, which is what keeps this rule
  // equivalent to the browser's (whose operator-landing fold excludes a platform admin explicitly).
  assert.equal(stockPrepWorkbenchLandingKey(['role:admin'], true), 'ops')
  assert.equal(stockPrepWorkbenchLandingKey(['role:admin'], null), 'getting-started')

  // AND IT GRANTS NOTHING. The rail vocabulary is a layout contract; no route may consult it.
  //
  // THE SCAN IS THE WHOLE PLUGIN, not `http-routes.cjs` alone. Pinning one file made the guard's
  // claim ("no route consults it") narrower than its wording: a helper, a middleware or a second
  // route table importing `satisfiesStockPrepRailGate` would turn a LAYOUT decision into an
  // AUTHORIZATION one — the thing this asserts cannot happen — with the pin still green. Two
  // exclusions, both of them the point rather than holes in it: the module that DEFINES the
  // vocabulary, and the tests (this file names all three tokens on nearly every line).
  const RAIL_VOCABULARY_TOKENS = ['STOCK_PREP_RAIL_GROUPS', 'stockPrepWorkbenchLandingKey', 'satisfiesStockPrepRailGate']
  const PLUGIN_ROOT = path.join(__dirname, '..')
  const VOCABULARY_MODULE = path.join(PLUGIN_ROOT, 'lib', 'stock-preparation-workbench-access.cjs')
  const scanned = []
  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        // `__tests__` states the vocabulary by name on purpose; `node_modules` is not ours.
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.cjs')) continue
      if (path.resolve(full) === path.resolve(VOCABULARY_MODULE)) continue
      scanned.push(full)
      const source = fs.readFileSync(full, 'utf8')
      for (const token of RAIL_VOCABULARY_TOKENS) {
        if (source.includes(token)) offenders.push(`${path.relative(PLUGIN_ROOT, full)} :: ${token}`)
      }
    }
  }
  walk(PLUGIN_ROOT)
  // The scan has to have LOOKED at something — an empty sweep would pass this vacuously, and
  // http-routes.cjs is the file the guard has always been about.
  assert.ok(scanned.length > 20, `rail: the vocabulary scan covered only ${scanned.length} files`)
  assert.ok(
    scanned.some((file) => path.basename(file) === 'http-routes.cjs'),
    'rail: the vocabulary scan must still cover http-routes.cjs',
  )
  assert.deepEqual(
    offenders,
    [],
    'rail: nothing in the plugin consults the rail vocabulary — it decides layout, never access',
  )
}

// ---------------------------------------------------------------------------
// M-12 — 一个项目一张备料表 (S2 fix round 1): THE THREE PROJECT-TARGET ROUTES WITH THE SWITCH ON
// ---------------------------------------------------------------------------
//
// The golden matrix above runs with MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED unset, so a 'pass'
// cell for projectTarget.* means "past the gate, then 404 DISABLED" — true, but it says nothing about
// whether a permitted actor is actually SERVED. This pass mounts the real routes over the shared
// project-sheet substrate (a host that can provision, a real registry store) with the switch ON and
// asks the same matrix question: every 'gate' cell is a 401/403 from the gate, and every 'pass' cell
// is a real 2xx — the create a 201 for a fresh project, the read and the list a 200.
const projectSheetHarness = require(path.join(__dirname, 'support', 'stock-preparation-project-sheet-harness.cjs'))

async function projectTargetRoutesServeEveryPermittedActorWithTheSwitchOn() {
  const shapes = {
    'projectTarget.read': { method: 'GET', path: '/api/integration/stock-preparation/projects/:projectNo/target', params: { projectNo: PROJECT_NO }, okStatuses: [200] },
    'projectTarget.create': { method: 'POST', path: '/api/integration/stock-preparation/projects/:projectNo/target', params: { projectNo: PROJECT_NO }, okStatuses: [201] },
    'projectTarget.list': { method: 'GET', path: '/api/integration/stock-preparation/project-targets', params: {}, okStatuses: [200] },
    // S4 (R-38): each lifecycle route against the one state it may start from — a registered ACTIVE
    // row for archive, an ARCHIVED one for restore — with its typed confirmation. 200 = the
    // transition happened, which is the only honest meaning of "served" for these two.
    'projectTarget.archive': { method: 'POST', path: '/api/integration/stock-preparation/projects/:projectNo/target/archive', ...REQUEST_BY_CAPABILITY['projectTarget.archive'](), seed: 'active', flips: true, okStatuses: [200] },
    'projectTarget.restore': { method: 'POST', path: '/api/integration/stock-preparation/projects/:projectNo/target/restore', ...REQUEST_BY_CAPABILITY['projectTarget.restore'](), seed: 'archived', flips: true, okStatuses: [200] },
    // S3 (R-37): the project-fields read (absent project → 200 absent), the update against a seeded
    // ACTIVE row (200, the row stays active — a fields update is not a lifecycle transition), and the
    // overview refresh over an empty registry (200: the sheet is created, zero rows projected).
    'projectFields.read': { method: 'GET', path: '/api/integration/stock-preparation/projects/:projectNo/target/project-fields', params: { projectNo: PROJECT_NO }, okStatuses: [200] },
    'projectFields.update': { method: 'PATCH', path: '/api/integration/stock-preparation/projects/:projectNo/target/project-fields', ...REQUEST_BY_CAPABILITY['projectFields.update'](), seed: 'active', flips: false, okStatuses: [200] },
    // Fix round 1 (R6): the refresh projects into an EXISTING overview (ensured first, on a host that
    // declares the stamp) — 200 over an empty registry; the ensure creates it (PULL), 200.
    'projectOverview.refresh': { method: 'POST', path: '/api/integration/stock-preparation/project-overview/refresh', params: {}, body: {}, stampingHost: true, overviewFirst: true, okStatuses: [200] },
    'projectOverview.ensure': { method: 'POST', path: '/api/integration/stock-preparation/project-overview/ensure', params: {}, body: {}, stampingHost: true, okStatuses: [200] },
    // PR B (R-53 / R-54): the pilot READ over an empty registry — 200 `status: 'absent'` (ADMIN only). The
    // ENABLE is deliberately NOT a shape here: on a plain mount its readiness refuses by construction (the
    // step-4 stores and the continuation marker are later PRs), so its "served" leg is proven in
    // stock-preparation-pilot-routes.test.cjs over a mount whose every readiness input is satisfied.
    'projectTarget.pilotRead': { method: 'GET', path: '/api/integration/stock-preparation/projects/:projectNo/target/pilot', params: { projectNo: PROJECT_NO }, okStatuses: [200] },
    // 人工补充行 B4 (R-68): the switch READ over an empty registry — 200 `status: 'absent'` (PULL tier: the puller and
    // both admins). The SET (ADMIN) is deliberately not a shape here: it needs a registered sheet whose key column the
    // host can read and write, so its "served" leg is proven in stock-preparation-manual-rows-switch-routes.test.cjs.
    'projectTarget.manualRowsRead': { method: 'GET', path: '/api/integration/stock-preparation/projects/:projectNo/target/manual-rows', params: { projectNo: PROJECT_NO }, okStatuses: [200] },
    'projectTarget.materialChangeRulesRead': { method: 'GET', path: '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules', params: { projectNo: PROJECT_NO }, seed: 'active', okStatuses: [200] },
    'projectTarget.materialChangeRulesUsage': { method: 'GET', path: '/api/integration/stock-preparation/material-change-rules/usage', params: {}, seed: 'active', okStatuses: [200] },
    'projectTarget.materialChangeRulesSet': { method: 'POST', path: '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules', params: { projectNo: PROJECT_NO }, seed: 'active', okStatuses: [200],
      body: REQUEST_BY_CAPABILITY['projectTarget.materialChangeRulesSet']().body },
    // The shared rule plans: the list over an empty library and a create. The APPLY needs a saved plan first, so its
    // "served" leg is proven in stock-preparation-material-rule-plans-routes.test.cjs.
    'projectTarget.materialRulePlansRead': { method: 'GET', path: '/api/integration/stock-preparation/material-change-rules/plans', params: {}, seed: 'active', okStatuses: [200] },
    'projectTarget.materialRulePlansSave': { method: 'POST', path: '/api/integration/stock-preparation/material-change-rules/plans', params: {}, seed: 'active', okStatuses: [200],
      body: REQUEST_BY_CAPABILITY['projectTarget.materialRulePlansSave']().body },
  }
  let served = 0
  for (const [actorName, expectations] of Object.entries(MATRIX)) {
    const user = ACTORS[actorName]
    for (const [capabilityId, shape] of Object.entries(shapes)) {
      const capability = STOCK_PREP_WORKBENCH_CAPABILITIES.find((entry) => entry.capability === capabilityId)
      assert.ok(capability, `M-12: ${capabilityId} is a manifest member`)
      assert.equal(capability.path, shape.path, `M-12: ${capabilityId} path`)
      const harness = projectSheetHarness.mountProjectSheetRoutes({ tenantId: TENANT_ID, projectNo: PROJECT_NO, switchOn: true, stampsSystemKind: shape.stampingHost === true })
      try {
        if (shape.seed) harness.seedRegistryRow(PROJECT_NO, { archived: shape.seed === 'archived' })
        if (capabilityId === 'projectFields.update') {
          const snapshot = await harness.projectTargetStore.getProjectFields({ tenantId: TENANT_ID, projectNo: PROJECT_NO })
          shape.body.expectedRegistrationVersion = snapshot.registrationVersion
        }
        if (capabilityId.startsWith('projectTarget.materialChangeRules')) {
          Object.assign(harness.registryRows()[0], { material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [] })
        }
        if (shape.overviewFirst) {
          const ensured = await projectSheetHarness.call(harness.routes, 'POST', '/api/integration/stock-preparation/project-overview/ensure', { user: ACTORS.platformAdmin || PLATFORM_ADMIN, body: {} })
          assert.equal(ensured.statusCode, 200, `M-12: the overview is ensured before ${capabilityId} (${JSON.stringify(ensured.body && ensured.body.error)})`)
          harness.provisioning.calls.length = 0
        }
        const res = await projectSheetHarness.call(harness.routes, shape.method, shape.path, { user, params: shape.params, body: shape.body || {} })
        if (expectations[capabilityId] === 'gate') {
          assert.ok(refusedByGate(res), `M-12: ${actorName} must be REFUSED at ${capabilityId} with the switch on, got ${res.statusCode} ${JSON.stringify(res.body && res.body.error)}`)
          assert.deepEqual(harness.provisioning.calls, [], `M-12: a refused ${actorName} costs no host call at ${capabilityId}`)
          if (shape.seed) {
            assert.equal(harness.registryRows()[0].status, shape.seed, `M-12: a refused ${actorName} leaves the registry row ${shape.seed} at ${capabilityId}`)
          }
        } else {
          assert.ok(
            shape.okStatuses.includes(res.statusCode),
            `M-12: ${actorName} must be SERVED at ${capabilityId} with the switch on (expected ${shape.okStatuses.join('/')}), got ${res.statusCode} ${JSON.stringify(res.body && res.body.error)}`,
          )
          if (shape.seed) {
            const expectedStatus = shape.flips ? (shape.seed === 'active' ? 'archived' : 'active') : shape.seed
            assert.equal(harness.registryRows()[0].status, expectedStatus, `M-12: ${actorName} left the registry row ${expectedStatus} at ${capabilityId}`)
            assert.deepEqual(harness.provisioning.calls, [], `M-12: ${capabilityId} makes no host call — the sheet and its grants are not touched`)
          }
          served += 1
        }
      } finally {
        harness.restore()
      }
    }
  }
  // Puller gets thirteen routes, both admins also get pilot read, settings write and shared plan save, and the operator
  // gets five.
  assert.equal(served, 13 + 16 + 16 + 5, 'M-12: every pass cell is served with the project switch on')
}

async function main() {
  await matrixGoldenHolds()
  await projectTargetRoutesServeEveryPermittedActorWithTheSwitchOn()
  await authorizedOperatorGetsRealResponses()
  await theConfirmAuditRowCarriesTheProjectFromTheLedger()
  await platformAdminLosesNothing()
  await nobodyGainsAnything()
  await visibleEqualsActionableForEveryActor()
  await alignmentHoldsForEverySubsetOfTheVocabulary()
  everyStockPrepGatedRouteIsInTheManifest()
  await orphanOperateGrantConfersNothing()
  await reconcileAndEnsureDidNotMove()
  await refusedRequestsPerformNoHostWork()
  vocabularyIsFrozenAndRoutesAreRegistered()
  await valueEntryIsOperateNotRead()
  await theTenantClaimDoorClosesTheHelperPlaneAndOnlyThat()
  await theConfirmWriteProvesItsTenantLikeItsSiblings()
  // The RUNTIME refusal first: it is the claim that matters, and the source check below only
  // corroborates it. Running the source check first would let it short-circuit a real relaxation.
  await projectSyncRefusesTheTiersItAlwaysRefused()
  projectSyncGatesAreUnchanged()
  theRailVocabularyAndTheLandingRuleHold()
  console.log('stock-preparation permission matrix (O2/R-11): all assertions passed')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-permission-matrix.test.cjs', main)

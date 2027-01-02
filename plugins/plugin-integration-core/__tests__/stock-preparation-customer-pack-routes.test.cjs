'use strict'

// CUSTOMER-PACK HTTP SURFACE — the entry point that makes the pack line executable.
//
// Before this, installCustomerPack was reachable only from `node __tests__/…`. The four routes here
// are the whole executable surface, and they share ONE authorization posture, which is what this
// suite is mostly about:
//
//   1. ADMIN GATE on every route (requireAccess 'admin'), mirroring plugin-after-sales'
//      hasInstallAdminAccess. A write-tier user is not enough.
//   2. SERVER-HELD PACK ALLOWLIST, mirroring after-sales' ALLOWED_TEMPLATE_IDS. The request carries
//      a packId, never a pack: a request-supplied pack would turn an admin session into schema
//      authoring on the canonical sheet (arbitrary `ext_` columns with arbitrary ownership bands).
//      An unlisted id is refused BEFORE any host call.
//   3. AUTH-DERIVED TENANT/PROJECT. No request field can steer the install at another sheet.
//   4. DRY RUN = ZERO WRITES, asserted against a fake that records EVERY provisioning call, not
//      merely the ones we remembered to look for.
//   5. VALUES-FREE responses.
//   6. THE HOST FIELD-PERMISSION PORT IS ACTUALLY WIRED. A pack that declares fieldWritePolicies
//      must reach `services.stockPreparationFieldPermissions` THROUGH the route, with the physical
//      (fieldId, roleId) rows and nothing else; and a declared policy with NO port must be a coded
//      503 that leaves the sheet untouched.
//
// Hermetic: no DB, no network. The service stubs below are inert on purpose — any route that
// touched one would fail loudly rather than pass silently.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')

const httpRoutes = require(path.join(LIB, 'http-routes.cjs'))
const { createStockPreparationPackInstallStore } = require(path.join(LIB, 'stock-preparation-pack-install-store.cjs'))
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require(path.join(LIB, 'stock-preparation-templates.cjs'))
const { createCustomerPackCatalog } = require(path.join(LIB, 'stock-preparation-customer-pack-catalog.cjs'))
const { createCustomerPackOrgs } = require(path.join(LIB, 'stock-preparation-customer-pack-orgs.cjs'))
const { planningInputsOrRefuse } = require(path.join(LIB, 'stock-preparation-refresh-lanes.cjs'))

const TENANT_ID = 'tenant-a'
const PROJECT_ID = `${TENANT_ID}:integration-core`
const OBJECT_ID = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId

const PACK_ID = 'routes-pack'
const EXT_PLM = 'ext_legacyRowId'
const EXT_HUMAN = 'ext_blankLength'

const SUITE_PACK = Object.freeze({
  packId: PACK_ID,
  packVersion: 1,
  label: 'routes suite pack',
  extensionFields: [
    { id: EXT_PLM, label: '旧系统ID', type: 'string', ownership: 'plm_system' },
    { id: EXT_HUMAN, label: '毛胚长度', type: 'number', ownership: 'human_preserved' },
  ],
  optionSets: [],
  roleViews: [
    { viewId: 'production', label: '生产备料视图', hideOwnerships: ['human_preserved'], hideFieldIds: ['path'] },
  ],
})

// Tenant-BOUND admin: the write routes derive the project from the authenticated tenant, so a
// tenantless platform admin has no sheet to install onto and is refused before anything else.
const ADMIN = Object.freeze({ id: 'u_admin', roles: ['admin'], tenantId: TENANT_ID })
const WRITER = Object.freeze({ id: 'u_writer', permissions: ['integration:write'], tenantId: TENANT_ID })
const READER = Object.freeze({ id: 'u_reader', permissions: ['integration:read'], tenantId: TENANT_ID })

// ---------------------------------------------------------------------------
// fakes
// ---------------------------------------------------------------------------

// The provisioning surface, recording EVERY call by name. The zero-writes assertion is stated as
// "no call outside the read set" rather than "these specific writes did not happen", so a future
// write primitive is caught by default instead of needing to be remembered.
const WRITE_METHODS = Object.freeze(['ensureMissingObjectFields', 'patchObjectFieldProperty', 'ensureView', 'ensureObject'])

function physicalFieldId(projectId, objectId, fieldId) {
  return `fld_${projectId}_${objectId}_${fieldId}`
}

function createFakeProvisioning({ sheetMissing = false, seedConflict = false, seedUnstamped = false } = {}) {
  const calls = []
  const fields = new Map()
  if (seedUnstamped) {
    // The TAKEOVER shape: the column was hand-built in the UI and carries no ownership stanza, so a
    // real install would PATCH it. A dry-run over the same sheet must still write nothing — this is
    // the case that actually exercises the stamp path, which an all-fresh sheet never reaches.
    fields.set(EXT_HUMAN, { name: EXT_HUMAN, type: 'number', property: {}, order: 5 })
  }
  if (seedConflict) {
    // A hand-built column that disagrees with the pack: the dry-run must REPORT it, not throw.
    fields.set(EXT_HUMAN, {
      name: EXT_HUMAN,
      type: 'number',
      property: { stockPreparation: { ownership: 'plm_system', preserveOnRefresh: false } },
      order: 5,
    })
  }
  return {
    calls,
    fields,
    async findObjectSheet({ objectId }) {
      calls.push('findObjectSheet')
      if (sheetMissing) return null
      return { id: `sheet_${objectId}`, baseId: null, name: objectId, description: null }
    },
    getFieldId(projectId, objectId, fieldId) {
      calls.push('getFieldId')
      return physicalFieldId(projectId, objectId, fieldId)
    },
    async readObjectFieldsContent({ fieldIds }) {
      calls.push('readObjectFieldsContent')
      const out = {}
      for (const fieldId of fieldIds) {
        if (fields.has(fieldId)) out[fieldId] = fields.get(fieldId)
      }
      return out
    },
    async resolveFieldIds() {
      calls.push('resolveFieldIds')
      return {}
    },
    async ensureMissingObjectFields({ projectId, objectId, fields: descriptors }) {
      calls.push('ensureMissingObjectFields')
      const addedFieldIds = []
      const skippedExistingFieldIds = []
      for (const descriptor of descriptors) {
        const physical = physicalFieldId(projectId, objectId, descriptor.id)
        if (fields.has(descriptor.id)) skippedExistingFieldIds.push(physical)
        else {
          fields.set(descriptor.id, {
            name: descriptor.name,
            type: descriptor.type,
            property: descriptor.property,
            order: descriptor.order,
          })
          addedFieldIds.push(physical)
        }
      }
      return { addedFieldIds, skippedExistingFieldIds }
    },
    async patchObjectFieldProperty({ fieldId, propertyPatch }) {
      calls.push('patchObjectFieldProperty')
      const current = fields.get(fieldId) || { name: fieldId, type: 'string', property: {}, order: 0 }
      fields.set(fieldId, {
        ...current,
        property: {
          ...current.property,
          stockPreparation: { ...(current.property.stockPreparation || {}), ...propertyPatch.stockPreparation },
        },
      })
      return { ok: true }
    },
    async ensureView({ descriptor }) {
      calls.push('ensureView')
      return { id: `view_${descriptor.id}` }
    },
  }
}

function createFakeDb() {
  const rows = new Map()
  return {
    rows,
    async upsertOne(table, row, { conflictColumns, updateColumns } = {}) {
      const key = conflictColumns.map((column) => String(row[column])).join(' ')
      const existing = rows.get(key)
      if (!existing) {
        const created = { ...row, last_install_at: 't1', created_at: 't1' }
        rows.set(key, created)
        return [created]
      }
      const updated = { ...existing }
      for (const column of updateColumns || Object.keys(row)) {
        if (conflictColumns.includes(column)) continue
        updated[column] = Object.prototype.hasOwnProperty.call(row, column) ? row[column] : 't2'
      }
      rows.set(key, updated)
      return [updated]
    },
    async select(table, { where } = {}) {
      return [...rows.values()].filter((row) =>
        Object.entries(where || {}).every(([column, value]) => row[column] === value))
    },
  }
}

// Every service createHandlers requires, stubbed to throw. None of the pack routes may touch one.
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

function mount({ packs, provisioning, packInstallStore, fieldPermissions } = {}) {
  const routes = new Map()
  const context = {
    api: {
      http: {
        addRoute(method, routePath, handler) {
          routes.set(`${method.toUpperCase()} ${routePath}`, handler)
        },
      },
      multitable: {
        provisioning: provisioning || createFakeProvisioning(),
        records: { async queryRecords() { return [] } },
      },
    },
    storage: new Map(),
    // SERVER config is the only place a pack can come from.
    config: packs === undefined ? {} : { stockPreparationCustomerPacks: packs },
  }
  const services = baseServices()
  if (packInstallStore) services.stockPreparationPackInstallStore = packInstallStore
  // The host capability, injected exactly the way core-backend injects it (index.ts gives it only
  // to plugin-integration-core). Absent by default, so every existing case here is unchanged.
  if (fieldPermissions) services.stockPreparationFieldPermissions = fieldPermissions
  httpRoutes.registerIntegrationRoutes({
    context,
    services,
    logger: { info() {}, warn() {}, error() {} },
  })
  return { routes, context }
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
  // `authenticatedTenantId` is what auth/jwt-middleware.ts sets from the VERIFIED TOKEN CLAIM, and
  // only from there — unlike `user.tenantId`, which the same middleware back-fills from the
  // `x-tenant-id` REQUEST HEADER when the token carries no claim. Modelling both separately is what
  // lets this suite tell "the token said so" from "the request said so"; a caller that passes
  // `authenticatedTenantId: null` is a claimless principal whose `user.tenantId` came from a header.
  const authenticatedTenantId = Object.prototype.hasOwnProperty.call(req, 'authenticatedTenantId')
    ? req.authenticatedTenantId
    : (req.user && req.user.tenantId)
  await handler({
    user: req.user,
    authenticatedTenantId,
    body: req.body || {},
    query: req.query || {},
    params: req.params || {},
  }, res)
  assert.notEqual(res.body, undefined, `${method} ${routePath} produced a body`)
  return res
}

const PACK_ROUTES = Object.freeze([
  ['GET', '/api/integration/stock-preparation/customer-packs', {}],
  ['GET', '/api/integration/stock-preparation/customer-packs/installs', {}],
  ['POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', { params: { packId: PACK_ID } }],
  ['POST', '/api/integration/stock-preparation/customer-packs/:packId/install', { params: { packId: PACK_ID } }],
])

// ---------------------------------------------------------------------------
// 1. the gate
// ---------------------------------------------------------------------------

async function everyRouteIsAdminGated() {
  const provisioning = createFakeProvisioning()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  for (const [method, routePath, extra] of PACK_ROUTES) {
    for (const user of [undefined, READER, WRITER]) {
      const res = await call(routes, method, routePath, { ...extra, user })
      assert.equal(res.body.ok, false, `${method} ${routePath} rejects ${user ? user.id : 'anonymous'}`)
      assert.ok([401, 403].includes(res.statusCode), `${method} ${routePath} -> ${res.statusCode}`)
    }
  }
  // The gate is BEFORE any host work: a rejected caller never reaches the provisioning API.
  assert.deepEqual(provisioning.calls, [], 'an unauthorized request performs no host call at all')
}

async function unlistedPackIdIsRefusedBeforeAnyHostCall() {
  const provisioning = createFakeProvisioning()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  for (const routePath of [
    '/api/integration/stock-preparation/customer-packs/:packId/dry-run',
    '/api/integration/stock-preparation/customer-packs/:packId/install',
  ]) {
    for (const packId of ['some-other-pack', '', 'ROUTES-PACK']) {
      const res = await call(routes, 'POST', routePath, { user: ADMIN, params: { packId } })
      assert.equal(res.statusCode, 403)
      assert.equal(res.body.error.code, 'CUSTOMER_PACK_NOT_ALLOWED')
    }
  }
  assert.deepEqual(provisioning.calls, [], 'the allowlist is checked before the first host call')

  // Dormant by default: no server config → empty catalog → even a real packId is refused.
  const dormant = mount({ provisioning: createFakeProvisioning(), packInstallStore: store })
  const res = await call(dormant.routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.error.code, 'CUSTOMER_PACK_NOT_ALLOWED')
  const listed = await call(dormant.routes, 'GET', '/api/integration/stock-preparation/customer-packs', { user: ADMIN })
  assert.equal(listed.body.data.packCount, 0)
}

// The body allowlist is the second half of "the pack is never request-supplied".
async function requestCannotSupplyAPackOrSteerTheTarget() {
  const provisioning = createFakeProvisioning()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  const forbiddenBodies = [
    { pack: { packId: PACK_ID, packVersion: 1, extensionFields: [] } },
    { extensionFields: [{ id: 'ext_evil', label: 'x', type: 'string', ownership: 'plm_system' }] },
    { tenantId: 'tenant-b' },
    { projectId: 'tenant-b:integration-core' },
    { objectId: 'plm_stock_preparation_other' },
  ]
  for (const body of forbiddenBodies) {
    const res = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
      user: ADMIN,
      params: { packId: PACK_ID },
      body,
    })
    assert.equal(res.statusCode, 400, `body ${JSON.stringify(body)} is refused`)
    assert.equal(res.body.error.code, 'CUSTOMER_PACK_REQUEST_INVALID')
  }
  assert.deepEqual(provisioning.calls, [], 'a rejected body never reaches the host')

  // The one accepted key.
  const ok = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PACK_ID },
    body: { mode: 'reinstall' },
  })
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.data.ledger.mode, 'reinstall')
  assert.equal(ok.body.data.projectId, PROJECT_ID, 'the project is auth-derived, not request-derived')
}

// ---------------------------------------------------------------------------
// THE HEADER MAY NOT CHOOSE WHOSE PERMISSIONS GET RETIRED.
//
// `auth/jwt-middleware.ts` copies the `x-tenant-id` REQUEST HEADER onto `user.tenantId` whenever the
// verified token carries no tenant claim. Every route that derived its tenant from `user.tenantId`
// was therefore steerable by a header for a claimless platform admin. That was survivable while this
// install was purely additive; it is not survivable now that it issues a bounded DELETE against
// `field_permissions`, because the sheet that delete is aimed at is a pure function of the tenant.
//
// Both write routes now resolve from `req.authenticatedTenantId` — set ONLY from the verified token
// — and refuse a claimless principal outright rather than falling back to the header's value.
// ---------------------------------------------------------------------------
async function aTenantlessAdminCannotSteerTheInstallWithAHeader() {
  const provisioning = createFakeProvisioning()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  // A platform admin whose token carries NO tenant claim. The middleware has already copied
  // `x-tenant-id: tenant-victim` onto user.tenantId — which is exactly the shape of the hole.
  const CLAIMLESS_ADMIN = Object.freeze({ id: 'u_platform', roles: ['admin'], tenantId: 'tenant-victim' })

  for (const routePath of [
    '/api/integration/stock-preparation/customer-packs/:packId/dry-run',
    '/api/integration/stock-preparation/customer-packs/:packId/install',
  ]) {
    const res = await call(routes, 'POST', routePath, {
      user: CLAIMLESS_ADMIN,
      authenticatedTenantId: null, // the verified token said nothing
      params: { packId: PACK_ID },
      body: {},
    })
    assert.equal(res.statusCode, 403, `${routePath} refuses a header-derived tenant`)
    assert.equal(res.body.error.code, 'TENANT_CLAIM_REQUIRED')
  }
  // Fail-closed all the way down: the host was never touched and no ledger row exists.
  assert.deepEqual(provisioning.calls, [], 'zero host calls — refused before any work')

  // A CONTRADICTING header is refused too: the claim wins, it does not merely take precedence.
  const contradicted = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: Object.freeze({ id: 'u_admin', roles: ['admin'], tenantId: 'tenant-victim' }),
    authenticatedTenantId: TENANT_ID,
    params: { packId: PACK_ID },
    body: {},
  })
  assert.equal(contradicted.statusCode, 403)
  assert.equal(contradicted.body.error.code, 'TENANT_MISMATCH')

  // POSITIVE CONTROL — the assertions above are not vacuous: a tenant-BOUND admin still installs.
  const okRes = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PACK_ID },
    body: {},
  })
  assert.equal(okRes.body.ok, true)
  assert.equal(okRes.body.data.projectId, PROJECT_ID)
}

// ---------------------------------------------------------------------------
// 2. dry run: zero writes
// ---------------------------------------------------------------------------

async function dryRunPerformsZeroWrites() {
  const provisioning = createFakeProvisioning()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const db = createFakeDb()
  const recordingStore = createStockPreparationPackInstallStore({ db, idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: recordingStore })

  const res = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(res.statusCode, 200)
  const plan = res.body.data

  // THE assertion: no call outside the read set — stated as a set difference so a future write
  // primitive is caught without anyone remembering to add it here.
  for (const method of provisioning.calls) {
    assert.equal(WRITE_METHODS.includes(method), false, `dry-run must not call ${method}`)
  }
  assert.deepEqual([...new Set(provisioning.calls)].sort(), ['findObjectSheet', 'readObjectFieldsContent'])
  assert.equal(provisioning.fields.size, 0, 'the sheet is untouched')
  assert.equal(db.rows.size, 0, 'a dry-run writes no ledger row either')

  // The SAME zero-writes claim over a sheet that would actually be PATCHED by an install. Without
  // this case the assertion above is vacuous for the stamp path: on an all-fresh sheet there is
  // nothing to stamp, so a dry-run that stamped anyway would still call nothing.
  const takeover = createFakeProvisioning({ seedUnstamped: true })
  const takeoverDb = createFakeDb()
  const takeoverMount = mount({
    packs: { [PACK_ID]: SUITE_PACK },
    provisioning: takeover,
    packInstallStore: createStockPreparationPackInstallStore({ db: takeoverDb, idGenerator: () => 'ledger_1' }),
  })
  const takeoverRes = await call(takeoverMount.routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(takeoverRes.statusCode, 200)
  assert.deepEqual(takeoverRes.body.data.willStampFieldIds, [EXT_HUMAN], 'the dry-run sees the stamp work')
  assert.deepEqual(takeoverRes.body.data.willCreateFieldIds, [EXT_PLM])
  for (const method of takeover.calls) {
    assert.equal(WRITE_METHODS.includes(method), false, `dry-run over a takeover sheet must not call ${method}`)
  }
  assert.deepEqual([...new Set(takeover.calls)].sort(), ['findObjectSheet', 'readObjectFieldsContent'])
  assert.deepEqual(takeover.fields.get(EXT_HUMAN).property, {}, 'the hand-built column is left unstamped')
  assert.equal(takeoverDb.rows.size, 0)

  assert.equal(plan.mode, 'dry_run')
  assert.equal(plan.canInstall, true)
  assert.deepEqual(plan.willCreateFieldIds, [EXT_HUMAN, EXT_PLM].sort())
  assert.deepEqual(plan.willStampFieldIds, [])
  assert.deepEqual(plan.conflictingFieldIds, [])
  assert.deepEqual(plan.counts, {
    extensionFields: 2, willCreate: 2, willStamp: 0, alreadyStamped: 0, conflicting: 0, optionSets: 0, roleViews: 1,
    // This pack declares no fieldWritePolicies, so the write-scope preview is empty on every axis:
    // nothing to deny, nothing found stale, and — since a pack that governs no region can request
    // no reconcile — nothing this install would retire and nothing left for an operator either.
    fieldWriteDenials: 0,
    willRemoveWriteScopes: 0, operatorMustClearWriteScopes: 0,
    // Nobody else holds anything here either, because nothing was classified at all.
    operatorHeldInRegion: 0, governedByOtherPacks: 0,
    // No governed rectangle either — which is the same fact that makes the delete unrequestable,
    // and therefore also the fact that makes both invariant refusals impossible here.
    writeScopeRegionFields: 0, writeScopeRegionRoles: 0,
    packConflictWriteScopes: 0, legacyUnattributedWriteScopes: 0,
  })
  // NULL, not an empty rectangle: "this pack governs nothing" is a different statement from "this
  // pack governs an empty region", and only the first one makes a delete structurally impossible.
  assert.equal(plan.writeScopeRegion, null)
  // The derived hidden ids the role view would ship, in the pack's own logical vocabulary.
  assert.equal(plan.roleViews.length, 1)
  assert.equal(plan.roleViews[0].roleViewId, 'production')
  assert.ok(plan.roleViews[0].hiddenFieldIds.includes(EXT_HUMAN), 'the human band is banded out by ownership')
  assert.ok(plan.roleViews[0].hiddenFieldIds.includes('path'), 'and the named id-noise column by name')
  // Per-field ownership, so a deployer reviews bands rather than a bare id list.
  for (const entry of plan.fields) {
    assert.deepEqual(Object.keys(entry).sort(), ['action', 'extension', 'fieldId', 'ownership', 'preserveOnRefresh'])
    assert.equal(entry.action, 'create')
  }
  assert.ok(store)
}

// A dry-run REPORTS a conflict; only the install refuses on one.
async function dryRunReportsConflictsInsteadOfThrowing() {
  const provisioning = createFakeProvisioning({ seedConflict: true })
  const db = createFakeDb()
  const store = createStockPreparationPackInstallStore({ db, idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  const res = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(res.statusCode, 200, 'a conflict is a REPORT, not a route failure')
  assert.equal(res.body.data.canInstall, false)
  assert.deepEqual(res.body.data.conflictingFieldIds, [EXT_HUMAN])
  assert.equal(res.body.data.conflicts[0].property, 'ownership')

  // The install over the same sheet refuses, and writes nothing.
  const install = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(install.statusCode, 409)
  assert.equal(install.body.error.code, 'CUSTOMER_PACK_OWNERSHIP_CONFLICT')
  assert.equal(db.rows.size, 0, 'a refused install leaves no ledger row')
}

// The canonical target is a PRECONDITION — the two-step flow the rehearsal report names (F5).
async function absentCanonicalTargetIsATwoStepSignal() {
  const provisioning = createFakeProvisioning({ sheetMissing: true })
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  for (const routePath of [
    '/api/integration/stock-preparation/customer-packs/:packId/dry-run',
    '/api/integration/stock-preparation/customer-packs/:packId/install',
  ]) {
    const res = await call(routes, 'POST', routePath, { user: ADMIN, params: { packId: PACK_ID } })
    assert.equal(res.statusCode, 409)
    assert.equal(res.body.error.code, 'CUSTOMER_PACK_TARGET_ABSENT')
    // The dry-run and the install give the SAME answer, so a deployer learns about step 1 without
    // having to attempt a write to find out.
  }
}

// ---------------------------------------------------------------------------
// 3. install + ledger read
// ---------------------------------------------------------------------------

async function installWritesTheLedgerAndTheReadRouteShowsIt() {
  const provisioning = createFakeProvisioning()
  const db = createFakeDb()
  const store = createStockPreparationPackInstallStore({ db, idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  const before = await call(routes, 'GET', '/api/integration/stock-preparation/customer-packs/installs', { user: ADMIN })
  assert.equal(before.body.data.rowCount, 0)

  const res = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(res.statusCode, 201, 'columns created -> 201')
  assert.equal(res.body.data.ledger.status, 'installed')
  assert.equal(res.body.data.objectId, OBJECT_ID)

  const after = await call(routes, 'GET', '/api/integration/stock-preparation/customer-packs/installs', { user: ADMIN })
  assert.equal(after.body.data.rowCount, 1)
  const row = after.body.data.installs[0]
  assert.deepEqual(Object.keys(row).sort(), [
    'fieldCount', 'installedFields', 'lastInstallAt', 'mode', 'packId', 'packVersion', 'status', 'summary', 'warnings',
  ])
  assert.equal(row.packId, PACK_ID)
  assert.equal(row.status, 'installed')
  assert.deepEqual(row.installedFields, [
    { fieldId: EXT_HUMAN, ownership: 'human_preserved', preserveOnRefresh: true, extension: true },
    { fieldId: EXT_PLM, ownership: 'plm_system', preserveOnRefresh: false, extension: true },
  ])

  // Idempotence through the route: a second install adds nothing and still leaves one row.
  const again = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(again.statusCode, 200, 'nothing created -> 200')
  assert.equal(db.rows.size, 1)

  // No ledger configured → the INSTALL route fails closed. An install nobody can enumerate
  // afterwards is exactly the gap this line exists to close, so it is refused, not done quietly.
  const ledgerless = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning: createFakeProvisioning() })
  const refused = await call(ledgerless.routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(refused.statusCode, 501)
  assert.equal(refused.body.error.code, 'CUSTOMER_PACK_LEDGER_UNAVAILABLE')
  // …while the DRY RUN still works without one: it persists nothing, so it needs nothing.
  const dryRun = await call(ledgerless.routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PACK_ID },
  })
  assert.equal(dryRun.statusCode, 200)
}

// ---------------------------------------------------------------------------
// 4. values-free
// ---------------------------------------------------------------------------

async function everyResponseIsValuesFree() {
  const provisioning = createFakeProvisioning()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({ packs: { [PACK_ID]: SUITE_PACK }, provisioning, packInstallStore: store })

  const responses = []
  responses.push(await call(routes, 'GET', '/api/integration/stock-preparation/customer-packs', { user: ADMIN }))
  responses.push(await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', { user: ADMIN, params: { packId: PACK_ID } }))
  responses.push(await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', { user: ADMIN, params: { packId: PACK_ID } }))
  responses.push(await call(routes, 'GET', '/api/integration/stock-preparation/customer-packs/installs', { user: ADMIN }))

  const serialized = JSON.stringify(responses.map((res) => res.body))
  // The pack's own labels are the customer's data. Ids and frozen ownership tokens leave; labels do not.
  for (const leak of ['旧系统ID', '毛胚长度', '生产备料视图', 'routes suite pack']) {
    assert.equal(serialized.includes(leak), false, `no route response may echo ${leak}`)
  }
  // The tokens that DO travel are the frozen vocabulary and nothing else.
  assert.ok(serialized.includes('plm_system') && serialized.includes('human_preserved'))
  assert.ok(serialized.includes(EXT_PLM) && serialized.includes(EXT_HUMAN))
}


// ---------------------------------------------------------------------------
// 5. the field-permission port, END TO END THROUGH THE ROUTE
// ---------------------------------------------------------------------------
//
// F5(a) of the adversarial review: every earlier witness for the write-scoping wiring calls
// `installCustomerPack` directly. That leaves the ONE line that actually connects the two —
// `fieldPermissions: stockPreparationFieldPermissions` inside the route handler — proven by nothing
// but a source read. These two cases exercise the real registerIntegrationRoutes -> handler ->
// installer -> port path, so deleting that line turns them RED.

const PORT_PACK_ID = 'routes-pack-scoped'
const PORT_PACK = Object.freeze({
  ...SUITE_PACK,
  packId: PORT_PACK_ID,
  // Both columns are on the frozen main template, so the declaration needs no extra ext_ column.
  fieldWritePolicies: [
    { roleId: 'routes:purchasing', ownsFieldIds: ['procurementReply', 'procurementDone'] },
    { roleId: 'routes:warehouse', ownsFieldIds: ['warehouseConfirmation', 'warehouseDone'] },
  ],
})

function createRecordingFieldPermissionsPort() {
  const applyCalls = []
  const listCalls = []
  const classifyCalls = []
  const roleCalls = []
  const fieldCalls = []
  const emptyClassification = {
    willRetire: [],
    packConflicts: [],
    legacyUnattributed: [],
    operatorHeldInRegion: [],
    governedByOtherPacks: [],
    operatorMustClear: [],
  }
  return {
    applyCalls,
    listCalls,
    classifyCalls,
    roleCalls,
    fieldCalls,
    // The host declares that it HONOURS a reconcile region. Without this the install refuses with a
    // coded 501 rather than writing rows a later revision could never retire — so the flag is part
    // of the wiring this route test is about, not decoration.
    supportsWriteScopeReconcile: true,
    async applyRoleWriteScopes(input) {
      applyCalls.push(input)
      return {
        applied: input.entries.length,
        entries: input.entries,
        removed: [],
        operatorHeld: [],
        governedByOtherPacks: [],
      }
    },
    // THE CLASSIFIER the route must reach. An empty sheet classifies to empty everything — which is
    // a different answer from "this host cannot classify", and the route test's job is to prove the
    // capability is WIRED, so the method's presence is what matters here.
    async classifyRoleWriteScopeRegion(input) {
      classifyCalls.push(input)
      return {
        sheetId: input.sheetId,
        packId: input.packId,
        legacyAdoptable: input.legacyAdoptable === true,
        ...emptyClassification,
      }
    },
    async listRoleWriteScopes(input) {
      listCalls.push(input)
      return { sheetId: input.sheetId, entries: [], foreignEntries: [] }
    },
    async findMissingRoleIds(input) {
      roleCalls.push(input)
      return { missing: [] }
    },
    async findMissingFieldIds(input) {
      fieldCalls.push(input)
      return { missing: [] }
    },
  }
}

async function theInstallRouteHandsThePackToTheHostPort() {
  const port = createRecordingFieldPermissionsPort()
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  const { routes } = mount({
    packs: { [PORT_PACK_ID]: PORT_PACK },
    provisioning: createFakeProvisioning(),
    packInstallStore: store,
    fieldPermissions: port,
  })

  const res = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PORT_PACK_ID },
  })
  assert.ok([200, 201].includes(res.statusCode), `install succeeded (${res.statusCode})`)

  // THE ASSERTION THAT MATTERS: the port was reached, once, through the route.
  assert.equal(port.applyCalls.length, 1, 'the route wired the host port into the install')
  const applied = port.applyCalls[0]
  assert.equal(applied.sheetId, `sheet_${OBJECT_ID}`, 'addressed by the sheet the route resolved')
  assert.equal(applied.entries.length, 4, 'each of the 4 claimed columns denies the one role that does not own it')
  for (const entry of applied.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['fieldId', 'roleId'], 'nothing but the port shape reaches the port')
    assert.equal(entry.fieldId, physicalFieldId(PROJECT_ID, OBJECT_ID, entry.fieldId.split(`${OBJECT_ID}_`)[1]))
  }
  const deniedFor = (roleId) => applied.entries
    .filter((entry) => entry.roleId === roleId)
    .map((entry) => entry.fieldId.replace(`fld_${PROJECT_ID}_${OBJECT_ID}_`, ''))
    .sort()
  assert.deepEqual(deniedFor('routes:warehouse'), ['procurementDone', 'procurementReply'])
  assert.deepEqual(deniedFor('routes:purchasing'), ['warehouseConfirmation', 'warehouseDone'])

  // The pre-flight went through the route too. ONE classification read per install, taken BEFORE the
  // first schema write so the two invariant refusals land over an untouched sheet — and the write
  // path re-runs the SAME classification inside its own transaction under the row lock, which is
  // what makes two concurrent installs unable to both pass and then merge.
  assert.equal(port.classifyCalls.length, 1, 'one classification read per install, in the pre-flight')
  assert.equal(port.fieldCalls.length, 1, 'and the field-existence pre-flight ran too')
  assert.deepEqual(port.roleCalls, [{ roleIds: ['routes:purchasing', 'routes:warehouse'] }])
  assert.equal(res.body.data.writeScopeCheck, 'checked')
  assert.deepEqual(res.body.data.operatorMustClearWriteScopes, [])
  assert.equal(res.body.data.appliedWriteScopes, 4)

  // And the DRY RUN previews the same plan without touching the port's write half.
  const dry = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PORT_PACK_ID },
  })
  assert.equal(dry.statusCode, 200)
  assert.equal(dry.body.data.fieldPermissionsPortAvailable, true)
  assert.equal(dry.body.data.counts.fieldWriteDenials, 4)
  assert.equal(port.applyCalls.length, 1, 'the dry-run wrote no permission row')
}

async function aDeclaredPolicyWithNoHostPortIsACoded503() {
  // The inverse. Mounting WITHOUT the capability must refuse the install rather than report it
  // complete while the declared scoping would silently not be enforced.
  const store = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_2' })
  const provisioning = createFakeProvisioning()
  const { routes } = mount({
    packs: { [PORT_PACK_ID]: PORT_PACK },
    provisioning,
    packInstallStore: store,
    // no fieldPermissions
  })

  const res = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/install', {
    user: ADMIN,
    params: { packId: PORT_PACK_ID },
  })
  assert.equal(res.body.ok, false)
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.error.code, 'CUSTOMER_PACK_FIELD_PERMISSIONS_UNAVAILABLE')
  // FAIL-CLOSED BEFORE THE FIRST SCHEMA WRITE: the refusal must leave the sheet untouched.
  for (const method of WRITE_METHODS) {
    assert.equal(provisioning.calls.includes(method), false, `${method} was never reached`)
  }
  // The dry-run says the same thing without throwing — that is its whole posture.
  const dry = await call(routes, 'POST', '/api/integration/stock-preparation/customer-packs/:packId/dry-run', {
    user: ADMIN,
    params: { packId: PORT_PACK_ID },
  })
  assert.equal(dry.statusCode, 200)
  assert.equal(dry.body.data.fieldPermissionsPortAvailable, false)
  assert.equal(dry.body.data.writeScopeCheck, 'port_absent')
  assert.equal(dry.body.data.canInstall, false)
}

// ---------------------------------------------------------------------------
// 7. whose pack it is, where the host requires an organization
// ---------------------------------------------------------------------------

const ORG_PACK_ID = 'bravo-pack'
const ORG_B = 'org-b'
const ORG_PACKS = Object.freeze({ [PACK_ID]: SUITE_PACK, [ORG_PACK_ID]: { ...SUITE_PACK, packId: ORG_PACK_ID } })
const ORG_BINDINGS = Object.freeze({ bindings: [{ packId: ORG_PACK_ID, orgId: ORG_B }] })
const DEFAULT_ADMIN = Object.freeze({ id: 'u_default', roles: ['admin'], tenantId: 'default' })
const B_ADMIN = Object.freeze({ id: 'u_b', roles: ['admin'], tenantId: ORG_B })
const LIST = '/api/integration/stock-preparation/customer-packs'
const DRY_RUN = '/api/integration/stock-preparation/customer-packs/:packId/dry-run'
const INSTALL = '/api/integration/stock-preparation/customer-packs/:packId/install'

function mountOrgs({ packs = ORG_PACKS, bindings = ORG_BINDINGS, orgs = ['default', ORG_B], required = true, provisioning = createFakeProvisioning() } = {}) {
  const routes = new Map()
  const context = {
    api: {
      http: { addRoute(method, routePath, handler) { routes.set(`${method.toUpperCase()} ${routePath}`, handler) } },
      multitable: { provisioning, records: { async queryRecords() { return [] } } },
    },
    storage: new Map(),
    config: { stockPreparationCustomerPacks: packs, ...(bindings === undefined ? {} : { stockPreparationCustomerPackOrgs: bindings }) },
    services: {
      multitableSheetOrgAuthority: {
        requiresOrganization: required,
        async missingOrganizations(ids) { return ids.filter((id) => !orgs.includes(id)) },
      },
    },
  }
  const services = baseServices()
  services.stockPreparationPackInstallStore = createStockPreparationPackInstallStore({ db: createFakeDb(), idGenerator: () => 'ledger_1' })
  httpRoutes.registerIntegrationRoutes({ context, services, logger: { info() {}, warn() {}, error() {} } })
  return { routes, provisioning }
}

const listedIds = async (routes, user) => {
  const res = await call(routes, 'GET', LIST, { user })
  assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  assert.equal(res.body.data.packCount, res.body.data.packs.length)
  return res.body.data.packs.map((pack) => pack.packId)
}

async function anotherOrganizationsPackIsAnsweredAsOneNobodyConfigured() {
  const { routes, provisioning } = mountOrgs()
  assert.deepEqual(await listedIds(routes, DEFAULT_ADMIN), [PACK_ID], 'an unbound pack is the default organization\'s')
  assert.deepEqual(await listedIds(routes, B_ADMIN), [ORG_PACK_ID])

  for (const [user, theirs] of [[B_ADMIN, PACK_ID], [DEFAULT_ADMIN, ORG_PACK_ID]]) {
    for (const routePath of [DRY_RUN, INSTALL]) {
      const foreign = await call(routes, 'POST', routePath, { user, params: { packId: theirs } })
      const nobody = await call(routes, 'POST', routePath, { user, params: { packId: 'nobody-pack' } })
      assert.equal(foreign.statusCode, 403)
      assert.equal(foreign.body.error.code, 'CUSTOMER_PACK_NOT_ALLOWED')
      assert.equal(nobody.statusCode, 403)
      assert.equal(JSON.stringify(foreign.body).split(theirs).join('nobody-pack'), JSON.stringify(nobody.body))
    }
  }
  assert.deepEqual(provisioning.calls, [], 'a refused pack reaches no host call')

  const own = await call(routes, 'POST', INSTALL, { user: B_ADMIN, params: { packId: ORG_PACK_ID } })
  assert.equal(own.statusCode, 201, JSON.stringify(own.body))
}

async function compatibilityModeNarrowsNothing() {
  const { routes } = mountOrgs({ required: false, orgs: [] })
  assert.deepEqual(await listedIds(routes, B_ADMIN), [ORG_PACK_ID, PACK_ID])
  // A platform administrator without a tenant lists as before: no tenant is asked for where none narrows.
  assert.deepEqual(await listedIds(routes, { id: 'u_platform', roles: ['admin'] }), [ORG_PACK_ID, PACK_ID])
  const dry = await call(routes, 'POST', DRY_RUN, { user: B_ADMIN, params: { packId: PACK_ID } })
  assert.equal(dry.statusCode, 200, JSON.stringify(dry.body))
}

async function aWrongBindingNeverReadsAsUnbound() {
  const bound = (...bindings) => ({ bindings })
  const entry = { packId: ORG_PACK_ID, orgId: ORG_B }
  for (const [bindings, reason] of [
    [[entry], 'shape'],
    ['on', 'shape'],
    [{ [ORG_PACK_ID]: ORG_B }, 'shape'],
    [{ bindings: [entry], extra: 1 }, 'shape'],
    [bound({ packId: ORG_PACK_ID }), 'entry'],
    [bound({ packId: ORG_PACK_ID, orgId: ' org-b' }), 'entry'],
    [bound({ ...entry, extra: 1 }), 'entry'],
    [bound(entry, { packId: ORG_PACK_ID, orgId: 'default' }), 'duplicate_pack'],
    [bound({ packId: 'nobody-pack', orgId: ORG_B }), 'unknown_pack'],
  ]) {
    for (const required of [true, false]) {
      assert.throws(() => mountOrgs({ bindings, required }), (error) => (
        error.code === 'CUSTOMER_PACK_ORG_BINDING_INVALID' && error.details.reason === reason
      ), `${JSON.stringify(bindings)} is refused at registration as ${reason}`)
    }
  }

  // An organization nobody has: refused on the request, for every organization, naming neither it nor the pack.
  const { routes, provisioning } = mountOrgs({ orgs: ['default'] })
  for (const user of [DEFAULT_ADMIN, B_ADMIN]) {
    for (const [method, routePath, extra] of [['GET', LIST, {}], ['POST', INSTALL, { params: { packId: PACK_ID } }]]) {
      const res = await call(routes, method, routePath, { ...extra, user })
      assert.equal(res.statusCode, 500, JSON.stringify(res.body))
      assert.equal(res.body.error.code, 'CUSTOMER_PACK_ORG_BINDING_INVALID')
      assert.equal(JSON.stringify(res.body).includes(ORG_PACK_ID) || JSON.stringify(res.body).includes(ORG_B), false)
    }
  }
  assert.deepEqual(provisioning.calls, [])
}

// A governed computation reads its mapping off the refresh handle, not off its route.
async function theRefreshHandleKeepsTheMappingWithItsPack() {
  const mapping = Object.freeze({ mappingId: 'only-one' })
  const handle = Object.freeze({
    consult: async () => 'consulted',
    planningInputs: async () => Object.freeze({ pack: { state: 'no_pack' }, extFieldMapping: mapping }),
  })
  const orgs = createCustomerPackOrgs({
    config: {},
    packCatalog: createCustomerPackCatalog({ packs: ORG_PACKS }),
    sheetAuthority: { requiresOrganization: true, missingOrganizations: async () => [] },
    extFieldMapping: mapping,
    extFieldMappingPackId: PACK_ID,
  })
  const own = await orgs.guardRefreshHandle('default', handle).planningInputs({})
  assert.equal(own.extFieldMapping, mapping)
  const guarded = orgs.guardRefreshHandle(ORG_B, handle)
  assert.equal(await guarded.consult(), 'consulted')
  const other = await guarded.planningInputs({})
  assert.deepEqual(other.pack, { state: 'no_pack' }, 'the sheet\'s own pack facts still read')
  assert.throws(() => other.extFieldMapping, (error) => error.status === 403 && error.code === 'CUSTOMER_PACK_NOT_ALLOWED')
  // A governed computation is refused where it reads the mapping; a lane that takes the band alone is not.
  const planned = planningInputsOrRefuse(other)
  assert.equal(planned.installedFieldProperties, undefined)
  assert.throws(() => planned.extFieldMapping, { code: 'CUSTOMER_PACK_NOT_ALLOWED' })
  assert.equal(await orgs.extFieldMappingFor('default'), mapping)
  await assert.rejects(orgs.extFieldMappingFor(ORG_B), { code: 'CUSTOMER_PACK_NOT_ALLOWED' })
}

async function main() {
  await anotherOrganizationsPackIsAnsweredAsOneNobodyConfigured()
  await compatibilityModeNarrowsNothing()
  await aWrongBindingNeverReadsAsUnbound()
  await theRefreshHandleKeepsTheMappingWithItsPack()
  await everyRouteIsAdminGated()
  await unlistedPackIdIsRefusedBeforeAnyHostCall()
  await requestCannotSupplyAPackOrSteerTheTarget()
  await aTenantlessAdminCannotSteerTheInstallWithAHeader()
  await dryRunPerformsZeroWrites()
  await dryRunReportsConflictsInsteadOfThrowing()
  await absentCanonicalTargetIsATwoStepSignal()
  await installWritesTheLedgerAndTheReadRouteShowsIt()
  await everyResponseIsValuesFree()
  await theInstallRouteHandsThePackToTheHostPort()
  await aDeclaredPolicyWithNoHostPortIsACoded503()
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-customer-pack-routes.test.cjs', main, { passLine: 'stock-preparation-customer-pack-routes.test.cjs OK' })

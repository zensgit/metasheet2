'use strict'

const assert = require('node:assert/strict')
const { registerIntegrationRoutes } = require('../lib/http-routes.cjs')
const { createB2aOperationClaim } = require('../lib/b2a-trial-registry.cjs')
const { createExternalSystemRegistry } = require('../lib/external-systems.cjs')
const { createStockPreparationAuditStore } = require('../lib/stock-preparation-audit-store.cjs')
const { baseServices, call } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { createFakeLockDb, createInMemoryProjectWriteLock, deferred } = require('./support/stock-preparation-project-write-lock-kit.cjs')

const tenant = 'test-org'
const ledger = 'test-book'
const kind = 'erp:k3-wise-sqlserver'
const admin = { id: 'admin-a', tenantId: tenant, permissions: ['integration:admin'] }
const view = 'TestStockView'
const snapshotTable = 'integration_stock_prep_inventory_snapshot'
const auditTable = 'integration_stock_prep_audit'
const day = 86400000

function registration(i) {
  return {
    registrationId: 'read-' + i, tenantScope: tenant, sourceSystemType: kind, sourceBindingRef: 'source-a',
    projectDataScope: { dataScopeRefs: [ledger] }, objectScope: { sourceObjects: ['inventory'] },
    purpose: 'stock-preparation.inventory-refresh', ownerPrincipalRef: 'owner', authorizationRef: 'grant-' + i,
    operationRef: 'operation-' + i, effectiveAt: new Date(Date.now() - day).toISOString(),
    expiresAt: new Date(Date.now() + day).toISOString(), forbidReuse: true, sourceReadOperationLimit: 1,
    artifactReplayLimit: 0, consumptionState: 'unconsumed', b2bMigrationCondition: 'test', expiryHandling: 'deny_replay',
    status: 'active', registrationVersion: 1,
  }
}

function setup(grants = [registration(0)]) {
  const source = {
    id: 'source-a', tenant_id: tenant, workspace_id: 'test-workspace', role: 'source', kind, status: 'active',
    config: { server: 'private-endpoint', database: 'private-db', readTables: [view], objects: { inventory: { ledger, table: view } } },
    credentials_encrypted: 'private-cipher', created_at: new Date('2026-11-01T00:00:00Z'),
  }
  const start = new Date('2026-12-01T00:00:00Z')
  const state = { sources: [source], rows: [], logs: [], clock: start, decrypts: 0, reads: 0, member: true }
  const now = () => state.clock
  const { lock, db: lockDb } = createInMemoryProjectWriteLock({ clock: { now } })
  const claims = createFakeLockDb({ primaryKey: 'claim_key' })
  const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value)
  const db = {
    async selectInventorySources(tenantId) {
      return state.sources.filter(s => matches(s, { tenant_id: tenantId, status: 'active', kind, role: 'source' })
        && s.config.objects.inventory).map(s => ({
        id: s.id, kind, role: s.role, status: s.status, tenantId, workspaceId: s.workspace_id,
        createdAt: s.created_at, config: structuredClone(s.config),
      }))
    },
    async inventorySnapshotHead(tenantId, book) {
      const row = state.rows.find(r => r.table === snapshotTable && r.tenant_id === tenantId && r.ledger === book)
      return row && { ...row, inventory: undefined, first_material_code: row.inventory?.[0]?.erpMaterialCode }
    },
    async select(table, { where }) { return state.rows.filter(r => r.table === table && matches(r, where)) },
    async selectOne(table, where) {
      assert.equal(table, 'integration_external_systems')
      state.beforeLoad?.()
      return state.sources.find(r => matches(r, where))
    },
    async insertOne(table, row) {
      if (state.failSuccessAudit && table === auditTable && row.mode === 'inventory_refresh_succeeded') throw new Error('private-audit')
      state.rows.unshift({ table, created_at: now(), ...row, row_count: row.inventory?.length })
      return [row]
    },
    async transaction(fn) {
      const saved = state.rows.slice()
      state.inTransaction = true
      try {
        return await fn({
          ...db,
          async setTransactionIsolationLevel(level) {
            assert.equal(level, 'repeatable read')
            state.consistent = true
          },
          setLocalLockTimeout: async () => {}, selectOneForUpdate: lockDb.selectOne,
          async pruneInventorySnapshots(tenantId, book) {
            let seen = 0
            state.rows = state.rows.filter(r => r.table !== snapshotTable || r.tenant_id !== tenantId || r.ledger !== book || ++seen <= 3)
          },
        })
      } catch (error) { state.rows = saved; throw error }
      finally { state.inTransaction = false }
    },
    updateRow() {}, deleteRows() {}, countRows() {},
  }
  const externalSystems = createExternalSystemRegistry({ db, credentialStore: {
    encrypt() {}, fingerprint() {},
    async decrypt() {
      state.decrypts++
      assert.equal(claims.rows('integration_b2a_operation_claim').length > 0, Boolean(grants))
      if (state.failDecrypt) throw new Error('private-password private-endpoint')
      return { password: 'private-password' }
    },
  } })
  const queryExecutor = { async select({ system, filters }) {
    assert.equal(system.credentials.password, 'private-password')
    assert.deepEqual(filters, { TenantKey: tenant, LedgerKey: ledger })
    assert.ok(!state.inTransaction)
    state.reads++
    await state.beforeRead?.()
    return { records: [{
      ...filters, DataAsOf: start.toISOString(), FItemID: 71, MaterialCode: 'MAT-71',
      Warehouse: 'private-bin', InventoryUnit: 'kg', RowNo: 1, TotalRows: state.incomplete ? 2 : 1,
      RecordKey: 'private-key', OnHand: '456.78',
      Reserved: '0', ReservedStatus: 'ok', InTransit: '0', InTransitStatus: 'ok',
    }] }
  } }
  const routes = new Map()
  const services = baseServices(null, lock)
  const audit = createStockPreparationAuditStore({ db })
  const { createStockPreparationInventoryRefresh } = require('../lib/stock-preparation-inventory-refresh.cjs')
  services.externalSystemRegistry = externalSystems
  services.stockPreparationAuditStore = audit
  services.stockPreparationInventory = createStockPreparationInventoryRefresh({ db, lock, audit, externalSystems, queryExecutor, now })
  services.b2aOperationClaim = createB2aOperationClaim({ db: claims })
  services.tenantPrincipalDirectory = { async verifyTenantMembership() { return { member: state.member } } }
  const context = {
    storage: new Map(),
    config: grants ? { b2aTrialRegistry: { registryId: 'fixture', registryVersion: 1, registrations: grants } } : {},
    api: { http: { addRoute(method, path, handler) { routes.set(method.toUpperCase() + ' ' + path, handler) } } },
  }
  registerIntegrationRoutes({ context, services, logger: { warn: (...args) => state.logs.push(args) } })
  const audits = () => state.rows.filter(r => r.table === auditTable)
  async function invoke(method, req) {
    const suffix = method === 'GET' ? 'status' : 'refresh'
    const res = await call(routes, method, '/api/integration/stock-preparation/inventory/' + suffix,
      { user: admin, authenticatedTenantId: tenant, ...req })
    assert.doesNotMatch(JSON.stringify([res.body, state.logs, audits()]), /private-|TestStockView|456\.78|test-book/)
    return res
  }
  return { state, source, audits, snapshots: () => state.rows.filter(r => r.table === snapshotTable),
    status: req => invoke('GET', req), refresh: req => invoke('POST', req) }
}

async function main() {
  const h = setup()
  for (const route of [h.status, h.refresh]) {
    assert.equal((await route({ user: undefined })).statusCode, 401)
    for (const req of [
      { user: { ...admin, permissions: ['stock-prep:admin', 'integration:write'] } },
      { authenticatedTenantId: undefined }, { authenticatedTenantId: 'other' },
      { query: { tenantId: 'other' } }, { body: { tenantId: 'other' } },
    ]) assert.equal((await route(req)).statusCode, 403)
    h.state.member = false
    assert.equal((await route()).statusCode, 403)
    h.state.member = true
  }
  assert.equal((await h.refresh({ body: { runId: 'reused' } })).statusCode, 400)
  assert.equal(h.state.decrypts, 0)
  const other = { ...h.source, tenant_id: 'other', id: 'other-source' }
  h.state.sources = [other, { ...h.source, status: 'inactive' }, { ...h.source, role: 'target' },
    { ...h.source, kind: 'other' }, { ...h.source, config: { objects: {} } }]
  assert.equal((await h.status()).body.data.configured, false)
  assert.equal((await h.refresh()).body.data.reason, 'not_configured')
  h.state.sources = [h.source, other, { ...h.source, id: 'source-b', workspace_id: null }]
  assert.equal((await h.status()).body.data.reason, 'multiple_sources')
  assert.equal((await h.refresh()).body.error.details.reason, 'multiple_sources')
  assert.equal(h.state.decrypts, 0)

  for (const grants of [[{ ...registration(0), purpose: 'pipeline-runner.source-read' }],
    [{ ...registration(0), objectScope: { sourceObjects: ['materials'] } }],
    [{ ...registration(0), sourceBindingRef: 'different-source' }],
    [{ ...registration(0), projectDataScope: { dataScopeRefs: ['other'] } }]]) {
    const denied = setup(grants)
    assert.equal((await denied.refresh()).statusCode, 403)
    assert.equal(denied.state.decrypts, 0)
    assert.equal(denied.audits()[0].mode, 'inventory_refresh_failed')
  }

  // Without a registry this read is gated like every other source read: by role and membership only.
  const dormant = setup(null)
  assert.equal((await dormant.refresh({ user: { ...admin, permissions: ['stock-prep:admin'] } })).statusCode, 403)
  assert.equal(dormant.state.decrypts, 0)
  for (let i = 0; i < 2; i++) assert.equal((await dormant.refresh()).statusCode, 200)
  assert.equal(dormant.snapshots().length, 2)
  assert.equal(dormant.snapshots()[0].inventory[0].erpMaterialCode, 'MAT-71')

  const legacy = setup(null)
  assert.equal((await legacy.refresh()).statusCode, 200)
  legacy.snapshots()[0].inventory = legacy.snapshots()[0].inventory.map(({ erpMaterialCode: _erpMaterialCode, ...group }) => group)
  assert.equal((await legacy.status()).body.data.hasSnapshot, false)
  assert.equal((await legacy.refresh()).statusCode, 200)
  assert.equal((await legacy.status()).body.data.hasSnapshot, true)
  assert.equal(legacy.snapshots()[0].inventory[0].erpMaterialCode, 'MAT-71')

  const unavailable = setup()
  unavailable.state.failDecrypt = true
  assert.equal((await unavailable.refresh()).body.error.details.reason, 'source_read_failed')
  assert.equal(unavailable.state.reads, 0)
  assert.equal(unavailable.audits()[0].mode, 'inventory_refresh_failed')

  h.state.sources = [h.source, other]
  const entered = deferred()
  const finish = deferred()
  h.state.beforeRead = () => { entered.resolve(); return finish.promise }
  const first = h.refresh()
  await Promise.race([entered.promise, first.then(res => assert.fail(JSON.stringify(res.body)))])
  const busy = await h.refresh()
  assert.equal(busy.statusCode, 409)
  assert.equal(busy.body.error.details.reason, 'updating')
  assert.equal(h.state.decrypts, 1)
  finish.resolve()
  assert.equal((await first).statusCode, 200)
  assert.equal(h.state.reads, 2)
  assert.equal(h.audits()[0].mode, 'inventory_refresh_succeeded')
  assert.equal(h.snapshots().length, 1)
  assert.equal((await h.refresh()).body.error.code, 'B2A_AUTHORIZATION_INVALID')
  assert.equal(h.state.decrypts, 1)
  const current = (await h.status()).body.data
  assert.deepEqual([current.configured, current.hasSnapshot, current.expired, current.count], [true, true, false, 1])
  assert.equal(current.dataAsOf, h.state.clock.toISOString())
  assert.equal(current.finishedAt, h.state.clock.toISOString())
  const otherAdmin = { user: { ...admin, id: 'admin-b', tenantId: 'other' }, authenticatedTenantId: 'other' }
  const isolated = (await h.status(otherAdmin)).body.data
  assert.deepEqual([isolated.configured, isolated.hasSnapshot, isolated.lastFailureReason], [true, false, null])
  assert.equal((await h.refresh(otherAdmin)).statusCode, 403)
  assert.equal(h.state.decrypts, 1)
  h.state.clock = new Date(+h.state.clock + day)
  assert.equal((await h.status()).body.data.expired, true)
  assert.equal(h.state.consistent, true)
  // Old views remain compatible. A different grain must never serve a prior snapshot.
  h.source.config.objects.inventory.detailMode = 'batch_location'
  assert.equal((await h.status()).body.data.hasSnapshot, false)
  h.source.config.objects.inventory.detailMode = 'invalid'
  assert.equal((await h.status()).body.data.reason, 'source_config_invalid')
  delete h.source.config.objects.inventory.detailMode
  assert.equal((await h.status()).body.data.hasSnapshot, true)
  const changedMode = setup(null)
  changedMode.state.beforeLoad = () => { changedMode.source.config.objects.inventory.detailMode = 'batch_location' }
  assert.equal((await changedMode.refresh()).body.error.details.reason, 'source_changed')
  assert.equal(changedMode.state.reads, 0)
  const oldSource = h.source.id
  h.source.id = 'source-b'
  assert.equal((await h.status()).body.data.hasSnapshot, false)
  h.source.id = oldSource
  h.source.config.objects.inventory.ledger = 'other-book'
  assert.equal((await h.status()).body.data.hasSnapshot, false)
  h.source.config.objects.inventory.ledger = ledger
  h.source.config.database = 'other-db'
  assert.equal((await h.status()).body.data.hasSnapshot, false)

  // The source is repointed between the lookup and the load of its credentials: nothing is read from the new one.
  const repointed = setup(null)
  repointed.state.beforeLoad = () => { repointed.source.config.database = 'other-db' }
  assert.equal((await repointed.refresh()).body.error.details.reason, 'source_changed')
  assert.equal(repointed.state.reads, 0)
  assert.equal(repointed.snapshots().length, 0)

  const revoked = setup()
  revoked.state.beforeRead = () => { revoked.state.member = false }
  assert.equal((await revoked.refresh()).statusCode, 403)
  assert.equal(revoked.snapshots().length, 0)
  assert.equal(revoked.audits()[0].mode, 'inventory_refresh_failed')

  // Simulate a stalled worker missing every heartbeat until another request takes over.
  const stalled = setup([registration(0), registration(1)])
  const paused = deferred()
  const resume = deferred()
  stalled.state.beforeRead = () => {
    if (stalled.state.reads === 2) { paused.resolve(); return resume.promise }
  }
  const abandoned = stalled.refresh()
  await Promise.race([paused.promise, abandoned.then(res => assert.fail(JSON.stringify(res.body)))])
  stalled.state.clock = new Date(+stalled.state.clock + 241000)
  assert.equal((await stalled.refresh()).statusCode, 200)
  resume.resolve()
  assert.notEqual((await abandoned).statusCode, 200)
  assert.equal(stalled.snapshots().length, 1)

  const r = setup(Array.from({ length: 9 }, (_, i) => registration(i)))
  await r.refresh()
  const prior = r.snapshots()[0]
  r.state.incomplete = true
  assert.equal((await r.refresh()).body.error.details.reason, 'source_incomplete')
  const failed = (await r.status()).body.data
  assert.deepEqual([failed.hasSnapshot, failed.lastFailureReason, failed.lastFailureAt], [true, 'source_incomplete', r.state.clock.toISOString()])
  r.state.incomplete = false
  r.state.beforeRead = () => { throw Object.assign(new Error('private-password private-endpoint'), { status: 403, code: 'PRIVATE' }) }
  assert.equal((await r.refresh()).body.error.details.reason, 'source_read_failed')
  r.state.beforeRead = null
  r.state.failSuccessAudit = true
  assert.equal((await r.refresh()).statusCode, 503)
  assert.deepEqual(r.snapshots(), [prior])
  r.state.failSuccessAudit = false
  r.state.rows.push({ ...prior, tenant_id: 'other' }, { ...prior, ledger: 'other' })
  for (let i = 0; i < 4; i++) assert.equal((await r.refresh()).statusCode, 200)
  assert.equal(r.snapshots().length, 5)
  assert.ok(!r.snapshots().includes(prior))
  assert.equal(r.audits().filter(a => a.mode === 'inventory_refresh_succeeded').length, 5)
  assert.equal(r.audits().filter(a => a.mode === 'inventory_refresh_failed').length, 3)
  r.state.beforeRead = () => { r.source.id = 'changed' }
  const switched = await r.refresh()
  assert.equal(switched.statusCode, 409)
  assert.equal(switched.body.error.details.reason, 'source_changed')
  assert.equal(r.snapshots().length, 5)
}

require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-inventory-refresh.test.cjs', main)

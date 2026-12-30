'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const projectSheet = require(path.join(__dirname, 'support', 'stock-preparation-project-sheet-harness.cjs'))
const kit = require(path.join(__dirname, 'support', 'stock-preparation-pull-batch-kit.cjs'))
const {
  STOCK_PREP_ADMIN,
  STOCK_PREP_OPERATE,
  STOCK_PREP_READ,
} = require(path.join(LIB, 'stock-preparation-workbench-access.cjs'))
const { PROJECT_SHEETS_ENABLED_ENV } = require(path.join(LIB, 'stock-preparation-project-targets.cjs'))
const { STOCK_PREP_PULL_BATCH_ENABLED_ENV } = require(path.join(LIB, 'stock-preparation-pull-batch-lanes.cjs'))
const STORE = require(path.join(LIB, 'stock-preparation-default-warehouse.cjs'))
const AUDIT = require(path.join(LIB, 'stock-preparation-audit-store.cjs'))

const TENANT = 'tenant-dw-syn'
const OTHER_TENANT = 'tenant-dw-syn-other'
const ROUTE = '/api/integration/stock-preparation/default-warehouse'
const READER = Object.freeze({ id: 'u_dw_read', tenantId: TENANT, permissions: [STOCK_PREP_READ] })
const OPERATOR = Object.freeze({ id: 'u_dw_operate', tenantId: TENANT, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] })
const ADMIN = Object.freeze({ id: 'u_dw_admin', tenantId: TENANT, permissions: [STOCK_PREP_ADMIN] })
const PLATFORM_ADMIN = Object.freeze({ id: 'u_dw_platform', tenantId: TENANT, roles: ['admin'], permissions: ['integration:admin'] })
const LOGGED_IN = Object.freeze({ id: 'u_dw_plain', tenantId: TENANT, permissions: [] })

function addTable(db, name, columns, enums = []) {
  db.schema[name] = {
    columns: Object.fromEntries(Object.entries(columns).map(([column, meta]) => [column, {
      type: meta.type || 'TEXT',
      notNull: meta.notNull === true || meta.primaryKey === true,
      primaryKey: meta.primaryKey === true,
      default: meta.default,
    }])),
    enums,
  }
  db.tables.set(name, new Map())
}

function addAuditTable(db) {
  addTable(db, AUDIT.AUDIT_TABLE, {
    id: { primaryKey: true }, tenant_id: { notNull: true }, workspace_id: {}, project_id: {}, action: { notNull: true },
    subject_id: {}, mode: {}, actor: {}, detail: { type: 'JSONB', notNull: true },
    created_at: { type: 'TIMESTAMPTZ', notNull: true, default: { kind: 'now' } },
  }, [{ name: 'integration_stock_prep_audit_action_check', column: 'action', values: [...AUDIT.STOCK_PREP_AUDIT_ACTIONS], nullable: false }])
}

function mount(options = {}) {
  delete process.env[PROJECT_SHEETS_ENABLED_ENV]
  delete process.env[STOCK_PREP_PULL_BATCH_ENABLED_ENV]
  const clock = kit.createClock('2026-12-30T01:00:00.000Z')
  const db = kit.createFakePullBatchDb({ clock })
  addAuditTable(db)
  addTable(db, STORE.DEFAULT_WAREHOUSE_TABLE, {
    tenant_id: { primaryKey: true }, warehouse_code: {}, version: { type: 'INTEGER', notNull: true, default: { kind: 'literal', value: 0 } },
    created_at: { type: 'TIMESTAMPTZ', notNull: true, default: { kind: 'now' } },
    updated_at: { type: 'TIMESTAMPTZ', notNull: true, default: { kind: 'now' } },
  })
  const store = STORE.createStockPreparationDefaultWarehouseStore({ db, now: clock.now })
  const h = projectSheet.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: 'PRJ-DW-SYN',
    switchOn: false,
    serviceExtras: options.store === false ? {} : { stockPreparationDefaultWarehouseStore: options.store || store },
  })
  let auditId = 0
  const audit = AUDIT.createStockPreparationAuditStore({ db, idGenerator: () => `aud_dw_${(auditId += 1)}` })
  Object.assign(h.services.stockPreparationAuditStore, audit)
  return Object.assign(h, { ledgerDb: db, store, clock })
}

function call(h, method, user, options = {}) {
  return projectSheet.call(h.routes, method, ROUTE, {
    user,
    query: options.query === undefined ? { tenantId: TENANT } : options.query,
    body: options.body,
    authenticatedTenantId: options.authenticatedTenantId,
  })
}

const get = (h, user = READER, options = {}) => call(h, 'GET', user, options)
const put = (h, user = ADMIN, body = { expectedVersion: 0, warehouseCode: 'Code-A' }, options = {}) => call(h, 'PUT', user, { ...options, body })
const rows = h => h.ledgerDb.rows(STORE.DEFAULT_WAREHOUSE_TABLE)
const audits = h => h.ledgerDb.rows(AUDIT.AUDIT_TABLE).filter(row => row.mode !== 'vocabulary_probe')
function seed(h, tenantId, warehouseCode, version = 1) {
  return h.ledgerDb.seed(STORE.DEFAULT_WAREHOUSE_TABLE, {
    tenant_id: tenantId, warehouse_code: warehouseCode, version,
    created_at: '2026-12-30T00:00:00.000Z', updated_at: '2026-12-30T00:00:00.000Z',
  })
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('read requires stock-prep:read, write requires stock-prep:admin, and neither batch switch gates the routes', async () => {
  const h = mount()
  try {
    for (const [user, status] of [[null, 401], [LOGGED_IN, 403], [READER, 200], [OPERATOR, 200], [ADMIN, 200], [PLATFORM_ADMIN, 200]]) {
      const res = await get(h, user)
      assert.equal(res.statusCode, status, JSON.stringify(res.body))
    }
    for (const user of [READER, OPERATOR, LOGGED_IN]) {
      const res = await put(h, user)
      assert.equal(res.statusCode, 403, JSON.stringify(res.body))
    }
    assert.deepEqual(rows(h), [])
    assert.deepEqual(audits(h), [])
  } finally { h.restore() }
})

test('the operator scope refuses a foreign organization in query, body and authenticated claim without reading or writing it', async () => {
  const h = mount()
  try {
    seed(h, OTHER_TENANT, 'Other-Code', 4)
    const cases = [
      await get(h, ADMIN, { query: { tenantId: OTHER_TENANT } }),
      await put(h, ADMIN, { expectedVersion: 4, warehouseCode: 'Changed', tenantId: OTHER_TENANT }, { query: {} }),
      await put(h, ADMIN, { expectedVersion: 4, warehouseCode: 'Changed' }, { query: { tenantId: OTHER_TENANT } }),
      await get(h, ADMIN, { authenticatedTenantId: OTHER_TENANT }),
    ]
    for (const res of cases) {
      assert.equal(res.statusCode, 403, JSON.stringify(res.body))
      assert.match(res.body.error.code, /^OPERATOR_SCOPE_/)
    }
    assert.equal(rows(h).filter(row => row.tenant_id === TENANT).length, 0)
    assert.equal(rows(h).find(row => row.tenant_id === OTHER_TENANT).warehouse_code, 'Other-Code')
    assert.deepEqual(audits(h), [])
    const own = await get(h)
    assert.equal(own.statusCode, 200)
    assert.deepEqual(own.body.data, { warehouseCode: null, version: 0, updatedAt: null })
  } finally { h.restore() }
})

test('save trims only the ends, preserves case, reads back, and audits only the change in the same transaction', async () => {
  const h = mount()
  try {
    const res = await put(h, ADMIN, { expectedVersion: 0, warehouseCode: '  MiXeD-仓库  ' })
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.equal(res.body.data.written, true)
    assert.deepEqual(res.body.data.setting, { warehouseCode: 'MiXeD-仓库', version: 1, updatedAt: h.clock.iso() })
    assert.equal(rows(h)[0].warehouse_code, 'MiXeD-仓库')
    assert.equal(audits(h).length, 1)
    assert.equal(audits(h)[0].action, 'project_fields_update')
    assert.equal(audits(h)[0].mode, 'default_warehouse_updated')
    assert.equal(audits(h)[0].project_id, null)
    assert.deepEqual(audits(h)[0].detail, { changed: true })
    const got = await get(h)
    assert.deepEqual(got.body.data, res.body.data.setting)
  } finally { h.restore() }
})

test('a version conflict writes nothing and a same-value or initially-empty save writes nothing and bumps no version', async () => {
  const h = mount()
  try {
    seed(h, TENANT, 'Code-A', 3)
    const stale = await put(h, ADMIN, { expectedVersion: 2, warehouseCode: 'Code-B' })
    assert.equal(stale.statusCode, 409, JSON.stringify(stale.body))
    assert.equal(stale.body.error.code, 'STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT')
    assert.equal(rows(h)[0].warehouse_code, 'Code-A')
    assert.equal(rows(h)[0].version, 3)
    assert.deepEqual(audits(h), [])
    const noop = await put(h, ADMIN, { expectedVersion: 3, warehouseCode: '  Code-A  ' })
    assert.equal(noop.statusCode, 200, JSON.stringify(noop.body))
    assert.equal(noop.body.data.written, false)
    assert.equal(rows(h)[0].version, 3)
    assert.deepEqual(audits(h), [])
    const empty = mount()
    try {
      const res = await put(empty, ADMIN, { expectedVersion: 0, warehouseCode: '   ' })
      assert.equal(res.statusCode, 200)
      assert.equal(res.body.data.written, false)
      assert.deepEqual(rows(empty), [])
      assert.deepEqual(audits(empty), [])
    } finally { empty.restore() }
  } finally { h.restore() }
})

test('clearing stores NULL, increments the version once, and clearing again is a no-op', async () => {
  const h = mount()
  try {
    seed(h, TENANT, 'Code-A', 2)
    const cleared = await put(h, ADMIN, { expectedVersion: 2, warehouseCode: '  ' })
    assert.equal(cleared.statusCode, 200, JSON.stringify(cleared.body))
    assert.equal(cleared.body.data.written, true)
    assert.equal(cleared.body.data.setting.warehouseCode, null)
    assert.equal(cleared.body.data.setting.version, 3)
    assert.equal(rows(h)[0].warehouse_code, null)
    assert.equal(audits(h).length, 1)
    const again = await put(h, ADMIN, { expectedVersion: 3, warehouseCode: null })
    assert.equal(again.body.data.written, false)
    assert.equal(rows(h)[0].version, 3)
    assert.equal(audits(h).length, 1)
  } finally { h.restore() }
})

test('an audit failure rolls the setting write back', async () => {
  const h = mount()
  try {
    seed(h, TENANT, 'Code-A', 1)
    h.ledgerDb.faults.insertOne = args => (args.table === AUDIT.AUDIT_TABLE && args.row.mode !== 'vocabulary_probe'
      ? kit.sqlError('XX000', 'synthetic audit failure') : null)
    const res = await put(h, ADMIN, { expectedVersion: 1, warehouseCode: 'Code-B' })
    assert.ok(res.statusCode >= 500, JSON.stringify(res.body))
    assert.equal(rows(h)[0].warehouse_code, 'Code-A')
    assert.equal(rows(h)[0].version, 1)
    assert.deepEqual(audits(h), [])
  } finally { h.restore() }
})

test('membership lost while the save waits for the row refuses it, a same-value save included', async () => {
  for (const warehouseCode of ['Code-B', 'Code-A']) {
    let member = true
    const h = mount()
    h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member })
    try {
      seed(h, TENANT, 'Code-A', 1)
      h.ledgerDb.faults.selectOneForUpdate = () => { member = false; return null }
      const res = await put(h, ADMIN, { expectedVersion: 1, warehouseCode })
      assert.equal(res.statusCode, 403, JSON.stringify(res.body))
      assert.equal(member, false)
      assert.equal(rows(h)[0].warehouse_code, 'Code-A')
      assert.equal(rows(h)[0].version, 1)
      assert.deepEqual(audits(h), [])
    } finally { h.restore() }
  }
})

test('invalid values and bodies are refused without IO or echoing the rejected value', async () => {
  const h = mount()
  try {
    const cases = [
      [{ expectedVersion: 0, warehouseCode: 1 }, 'warehouseCode'],
      [{ expectedVersion: 0, warehouseCode: 'A\nB' }, 'warehouseCode'],
      [{ expectedVersion: 0, warehouseCode: 'A\u007fB' }, 'warehouseCode'],
      [{ expectedVersion: 0, warehouseCode: 'x'.repeat(65) }, 'warehouseCode'],
      [{ expectedVersion: -1, warehouseCode: 'Code-A' }, 'expectedVersion'],
      [{ expectedVersion: '0', warehouseCode: 'Code-A' }, 'expectedVersion'],
      [{ expectedVersion: 0 }, 'warehouseCode'],
      [{ expectedVersion: 0, warehouseCode: 'Code-A', extra: true }, 'extra'],
    ]
    for (const [body, field] of cases) {
      h.ledgerDb.log.length = 0
      const res = await put(h, ADMIN, body)
      assert.equal(res.statusCode, 400, JSON.stringify(res.body))
      assert.equal(res.body.error.code, 'STOCK_PREP_DEFAULT_WAREHOUSE_INVALID')
      assert.equal(res.body.error.details.field, field)
      assert.deepEqual(rows(h), [])
      assert.deepEqual(audits(h), [])
      assert.ok(!h.ledgerDb.log.some(([method]) => /selectOne|insertOne|updateRow/.test(method)), 'no setting or audit statement')
    }
    const unknownQuery = await put(h, ADMIN, { expectedVersion: 0, warehouseCode: 'Code-A' }, { query: { orgId: OTHER_TENANT } })
    assert.equal(unknownQuery.statusCode, 400, JSON.stringify(unknownQuery.body))
    assert.equal(unknownQuery.body.error.code, 'STOCK_PREP_DEFAULT_WAREHOUSE_INVALID')
    assert.equal(unknownQuery.body.error.details.field, 'orgId')
    assert.deepEqual(rows(h), [], 'an unknown PUT query key writes nothing')
    assert.deepEqual(audits(h), [])
    const valid64 = await put(h, ADMIN, { expectedVersion: 0, warehouseCode: '仓'.repeat(64) })
    assert.equal(valid64.statusCode, 200, JSON.stringify(valid64.body))
  } finally { h.restore() }
})

test('migration has a guarded down and the organization registration names tenant_id', () => {
  const fs = require('node:fs')
  const migration = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'src', 'db', 'migrations', 'zzzz20261230120000_stock_prep_default_warehouse.ts'), 'utf8')
  assert.match(migration, /export async function down/)
  assert.match(migration, /STOCK_PREP_DEFAULT_WAREHOUSE_PRESENT/)
  assert.match(migration, /IF EXISTS \(SELECT 1 FROM public\.integration_stock_prep_default_warehouse\)/)
  const classes = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'tests', 'org-isolation', 'manifests', 'table-classes.ts'), 'utf8')
  assert.match(classes, /"integration_stock_prep_default_warehouse": \{"class":"O-direct","owner":"MO-H10","orgColumn":"tenant_id"/)
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-default-warehouse-routes.test.cjs', tests, { passLine: '✓ stock-preparation-default-warehouse-routes' })

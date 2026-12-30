'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mountProjectSheetRoutes, call, seedObject } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { sheetReadPort } = require('./support/sheet-read-authority-kit.cjs')
const { createStockPreparationInventoryRefresh } = require('../lib/stock-preparation-inventory-refresh.cjs')
const { sheetWriteScopeKey } = require('../lib/stock-preparation-project-write-lock.cjs')

const tenantId = 'org-a'
const ledger = 'book'
const user = { id: 'reader', tenantId, permissions: ['stock-prep:read'] }
const route = '/api/integration/stock-preparation/shortage'
const asOf = '2026-01-01T00:00:00.000Z'
const stock = (erpMaterialCode, netAvailable = '3', extra = {}) => ({
  erpMaterialCode, erpMaterialInternalId: 'internal-' + erpMaterialCode, issueUnit: 'kg',
  warehouse: 'W', netAvailable, inTransit: '20', ...extra,
})

function mount() {
  const source = {
    id: 'inventory', tenantId, kind: 'erp:k3-wise-sqlserver', role: 'source', status: 'active',
    config: { objects: { inventory: { ledger, table: 'Stock' } } },
  }
  const key = createHash('sha256').update(JSON.stringify([tenantId, ledger, source.id, null, null, null, null, null, 'Stock'])).digest('hex')
  const snapshot = {
    id: 'i1:0000000001:' + key + ':sample', tenant_id: tenantId, ledger, complete: true, source: source.kind,
    data_as_of: asOf, started_at: asOf, finished_at: asOf, inventory: [stock('A')],
  }
  const state = { snapshot, now: asOf, warehouseCode: 'W', reads: [], source }
  const db = {
    async transaction(fn) { return fn(this) },
    async setTransactionIsolationLevel(level) { assert.equal(level, 'repeatable read') },
    async selectInventorySources(id) { return id === tenantId ? [source] : [] },
    async inventorySnapshotHead(id, book) {
      if (id !== tenantId || book !== ledger || !state.snapshot) return null
      state.duringHead?.()
      return { ...snapshot, row_count: snapshot.inventory.length, first_material_code: snapshot.inventory[0].erpMaterialCode }
    },
    async selectOne(table, where) {
      assert.equal(table, 'integration_stock_prep_inventory_snapshot')
      assert.deepEqual(where, { tenant_id: tenantId, ledger, id: snapshot.id })
      return state.snapshot
    },
  }
  const h = mountProjectSheetRoutes({ tenantId, projectNo: 'P1', serviceExtras: {
    stockPreparationDefaultWarehouseStore: {
      async read(input) { assert.deepEqual(input, { tenantId }); return { warehouseCode: state.warehouseCode, version: 1 } },
      write() { assert.fail('read only') },
    },
    stockPreparationInventory: createStockPreparationInventoryRefresh({ db, now: () => new Date(state.now) }),
  } })
  const sheets = new Map()
  function project(projectNo, options) {
    let { sheetId, objectId } = h.seedRegistryRow(projectNo, options)
    const registry = h.registryRows().at(-1)
    if (options?.adopted) {
      objectId = 'plm_stock_preparation_sandbox_legacy'
      seedObject(h.provisioning, h.staging, objectId)
      sheetId = h.provisioning.sheetIdOf(h.staging, objectId)
      Object.assign(registry, { sheet_id: sheetId, object_id: objectId })
    }
    Object.assign(registry, { last_pull_outcome: 'applied', last_pull_at: new Date(asOf) })
    const field = id => h.provisioning.getFieldId(h.staging, objectId, id)
    const fields = h.provisioning.objects.get(registry.tenant_id + ':integration-core/' + objectId).fields
    const rows = []
    const add = (componentCode, totalQuantity, changes = {}, manual = false) => {
      const id = 'r' + rows.length
      const cells = { projectNo, active: true, componentCode, totalQuantity, designUnit: 'kg',
        idempotencyKey: manual ? 'manual:v1:' + id : id, ...changes }
      rows.push({ id, version: 1, sheetId, createdBy: manual ? 'person' : null,
        data: Object.fromEntries(Object.entries(cells).map(([k, v]) => [field(k), v])) })
    }
    const sheet = { sheetId, registry, field, fields, rows, add }
    sheets.set(sheetId, sheet)
    return sheet
  }
  const port = sheetReadPort(({ sheetId }, n) => {
    state.duringAccess?.(n)
    const sheet = sheets.get(sheetId)
    if (sheet.denied) return null
    return { readableFieldIds: [...sheet.fields.keys()].map(sheet.field), hiddenFieldIds: sheet.hidden || [] }
  })
  h.context.services.multitableSheetReadAuthority = port
  h.records.readSheetChangeTimes = async ({ projectId, sheetIds, includeRowStats }) => {
    assert.equal(projectId, h.staging)
    assert.equal(includeRowStats, true)
    return sheetIds.map(sheetId => {
      const { rows, count } = sheets.get(sheetId)
      return { sheetId, changedAt: asOf, rowCount: count ?? rows.length,
        versionSum: String(rows.reduce((n, row) => n + row.version, 0)) }
    })
  }
  h.records.queryRecords = async ({ sheetId, filters, offset, limit }) => {
    const sheet = sheets.get(sheetId)
    state.reads.push(sheetId)
    await state.duringRead?.(sheet)
    if (sheet.unreadable) throw new Error('private detail ' + sheetId)
    assert.deepEqual(filters, { [sheet.field('projectNo')]: sheet.registry.project_no })
    return sheet.rows.slice(offset, offset + limit)
  }
  const get = (query = {}, req = {}) => call(h.routes, 'GET', route, { query, user, authenticatedTenantId: tenantId, ...req })
  return { ...h, state, snapshot, project, port, get }
}

const tests = []
const test = (name, fn) => tests.push([name, async () => {
  const h = mount()
  try { await fn(h) } finally { h.restore() }
}])

function ok(res) {
  assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  assert.equal(res.headers['Cache-Control'], 'private, no-store')
  return res.body.data
}

function conflict(res, reason, count) {
  assert.equal(res.statusCode, 409, JSON.stringify(res.body))
  assert.equal(res.body.data, undefined)
  assert.equal(res.body.error.details.reason, reason)
  if (count !== undefined) assert.equal(res.body.error.details.affectedProjectCount, count)
  assert.doesNotMatch(JSON.stringify(res.body), /private detail|sheet_org|P1|P2/)
}

test('two projects share stock once, with exact decimals, independent assemblies and manual additions', async h => {
  const first = h.project('P1')
  first.add(' A ', '4.1', { lossRate: 1, warehouseDone: true, issueConfirmDate: '2026-01-01' })
  first.add('A', 0.2, {}, true)
  first.add('A', 100, { active: false })
  first.add('A', 200, { active: false }, true)
  first.add('B', 2, { parentComponentCode: 'A' })
  h.project('P2').add('A', 5)
  h.project('retired', { archived: true }).add('A', 100)
  h.project('foreign', { tenant: 'org-b' }).add('A', 100)
  h.snapshot.inventory.push(stock('A', '100', { warehouse: 'W2' }), stock('B', '1'))
  const data = ok(await h.get())
  assert.equal(data.inventorySnapshot, h.snapshot.id)
  assert.equal(data.dataAsOf, asOf)
  assert.equal(data.warehouseCode, 'W')
  assert.equal(data.excludedIssuedRowCount, 0)
  assert.equal(data.projectCount, 2)
  assert.equal(data.total, 2)
  assert.equal(data.reviewCount, 0)
  const [a, b] = data.items
  assert.equal(a.componentCode, 'A')
  assert.equal(a.demand, '9.3')
  assert.equal(a.netAvailable, '3')
  assert.equal(a.inTransit, '20')
  assert.equal(a.shortage, '6.3')
  assert.deepEqual(a.projects, [{ projectNo: 'P1', quantity: '4.3' }, { projectNo: 'P2', quantity: '5' }])
  assert.equal(b.componentCode, 'B')
  assert.equal(b.shortage, '1')
  assert.equal(h.port.calls.length, 4)
  assert.equal(h.tenantDirectoryCalls.length, 2)
  assert.deepEqual(h.auditAppends, [])
  assert.equal(h.db.calls.some(c => /insert|update|delete/i.test(c)), false)
})

test('one review per material, with no partial result for mixed units or invalid quantities', async h => {
  const p = h.project('P1')
  p.add('A', 5)
  p.add('B', 5)
  p.add('C', 5)
  p.add('C', 'bad', {}, true)
  p.add('D', 5, { designUnit: null }, true)
  p.add('E', 5, { designUnit: 'KG' })
  p.add('F', 5)
  p.add('a', 10)
  p.add(' ', 3, {}, true)
  h.project('P2').add('B', 3, { designUnit: 'g' })
  h.snapshot.inventory.push(...['B', 'C', 'D', 'E', 'F'].map(code => stock(code)), stock('F', '3', { issueUnit: 'g' }))
  const data = ok(await h.get())
  assert.equal(data.reviewCount, 7)
  assert.equal(data.items[0].status, 'ready')
  assert.equal(data.items[0].shortage, '2')
  assert.deepEqual(data.items.slice(1).map(item => [item.componentCode, item.reason]), [
    ['B', 'unit_mismatch'], ['C', 'invalid_quantity'], ['D', 'missing_unit'], ['E', 'unit_mismatch'],
    ['F', 'unit_mismatch'], ['a', 'missing_stock'], [null, 'missing_component_code'],
  ])
  for (const item of data.items.slice(1)) {
    assert.equal(item.status, 'review')
    assert.equal(item.shortage, null)
    assert.ok(item.projects.length)
  }
})

test('a material code with multiple IDs in one warehouse never uses just the first balance', async h => {
  h.project('P1').add('A', 8)
  h.snapshot.inventory.push(stock('A', '9', { erpMaterialInternalId: 'other' }))
  const [item] = ok(await h.get()).items
  assert.equal(item.reason, 'conflicting_stock')
  assert.equal(item.shortage, null)
})

test('a legacy project without the unit column cannot use a leftover unit cell', async h => {
  const p = h.project('P1')
  p.fields.delete('designUnit')
  p.add('A', 8)
  p.add('B', 9, {}, true)
  const data = ok(await h.get())
  assert.equal(data.reviewCount, 2)
  assert.deepEqual(data.items.map(i => i.reason), ['missing_unit', 'missing_unit'])
})

test('an adopted legacy sheet still contributes its rows for review', async h => {
  const p = h.project('P1', { adopted: true })
  p.fields.delete('designUnit')
  p.add('A', 5)
  assert.equal(ok(await h.get()).items[0].reason, 'missing_unit')
})

test('paginate after exact descending sort, with review counts across pages', async h => {
  const p = h.project('P1')
  p.add('A', '10.00000000000000001')
  p.add('B', '10.00000000000000002')
  p.add('C', 20)
  h.snapshot.inventory.push(stock('B'))
  for (const [page, expected] of [[1, 'B'], [2, 'A'], [3, 'C']]) {
    const data = ok(await h.get({ page: String(page), pageSize: '1' }))
    assert.equal(data.total, 3)
    assert.equal(data.reviewCount, 1)
    assert.deepEqual(data.items.map(item => item.componentCode), [expected])
  }
  for (const query of [{ page: '0' }, { pageSize: '201' }, { projectNo: 'P1' }, { page: ['2'] }]) {
    assert.equal((await h.get(query)).statusCode, 400)
  }
})

test('every project must be readable, including on recheck, without revealing any counts', async h => {
  const p = h.project('P1')
  p.add('A', 4)
  const other = h.project('P2')
  other.denied = true
  const forbidden = res => {
    assert.equal(res.statusCode, 403, JSON.stringify(res.body))
    assert.doesNotMatch(JSON.stringify(res.body), /P1|P2|sheet_org|count|total/i)
  }
  forbidden(await h.get())
  assert.deepEqual(h.state.reads, [])
  other.denied = false
  p.hidden = [p.field('totalQuantity')]
  forbidden(await h.get())
  p.hidden = []
  h.state.duringRead = () => { other.denied = true }
  forbidden(await h.get())
  other.denied = false
  h.state.duringRead = () => { h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false }) }
  forbidden(await h.get())
})

test('deny missing tier and foreign scope before any main table read', async h => {
  const p = h.project('P1')
  assert.equal((await h.get({}, { user: null })).statusCode, 401)
  for (const req of [{ user: { ...user, permissions: [] } }, { authenticatedTenantId: 'org-b' },
    { query: { tenantId: 'org-b' } }, { body: { tenantId: 'org-b' } }]) {
    assert.equal((await h.get({}, req)).statusCode, 403)
  }
  p.registry.sheet_id = h.project('P2', { tenant: 'org-b' }).sheetId
  assert.equal((await h.get()).statusCode, 403)
  assert.deepEqual(h.port.calls, [])
  assert.deepEqual(h.state.reads, [])
})

test('an unreadable, incomplete or never pulled project blocks the whole answer', async h => {
  h.project('P1').add('A', 6)
  const p = h.project('P2')
  p.unreadable = true
  conflict(await h.get(), 'project_read_failed', 1)
  p.unreadable = false
  p.count = 1
  conflict(await h.get(), 'project_incomplete', 1)
  delete p.count
  p.registry.last_pull_outcome = null
  conflict(await h.get(), 'pull_required', 1)
  p.registry.last_pull_outcome = 'failed'
  conflict(await h.get(), 'pull_incomplete', 1)
})

test('a preview is not a pull, but does not erase evidence of an earlier completed write', async h => {
  const p = h.project('P1')
  p.registry.last_pull_outcome = 'previewed'
  p.add('A', 4, {}, true)
  conflict(await h.get(), 'pull_required', 1)
  p.add('A', 2, { lastPlmRefreshRunId: 'run', lastPlmRefreshAt: asOf })
  assert.equal(ok(await h.get()).items[0].demand, '6')
  p.registry.last_pull_code = 'STOCK_PREP_PULL_HELD'
  conflict(await h.get(), 'pull_incomplete', 1)
})

test('a change on the current sheet takes priority over an apparent incomplete read', async h => {
  const p = h.project('P1')
  p.add('A', 2)
  h.state.duringRead = () => { p.rows[0].version++ }
  const res = await h.get()
  conflict(res, 'project_changed', 1)
  assert.equal(res.body.error.details.retryable, true)
})

test('recheck every input column and count only the registrations which changed', async h => {
  h.project('P1').add('A', 3)
  const p = h.project('P2')
  p.add('A', 5)
  h.state.duringRead = () => { p.fields.delete('totalQuantity') }
  conflict(await h.get(), 'project_changed', 1)
  p.fields.set('totalQuantity', {})
  h.state.duringRead = () => { h.registryRows()[0].status = 'archived' }
  conflict(await h.get(), 'project_changed', 1)
})

test('a zero count must not hide an unexpected row', async h => {
  const p = h.project('P1')
  p.add('A', 1)
  p.count = 0
  conflict(await h.get(), 'project_incomplete', 1)
})

test('reject duplicate record ids and truncated registry reads', async h => {
  const p = h.project('P1')
  p.add('A', 2)
  p.add('A', 2)
  p.rows[1].id = p.rows[0].id
  conflict(await h.get(), 'project_incomplete', 1)
  h.projectTargetStore.count = async () => 2
  conflict(await h.get(), 'registry_incomplete')
})

test('do not return the old page when the sheet changes during the last access check', async h => {
  const p = h.project('P1')
  p.add('A', 9)
  h.state.duringAccess = n => { if (n === 2) p.rows[0].version++ }
  conflict(await h.get(), 'project_changed', 1)
})

test('an active writer or a writer that already finished on a different project invalidates the read', async h => {
  const p = h.project('P1')
  p.add('A', 2)
  const q = h.project('P2')
  q.add('A', 4)
  const key = sheetWriteScopeKey(p.sheetId)
  const options = { tenantId, purpose: 'small_apply', runId: 'run' }
  await h.projectWriteLock.withProjectWriteLease(key, options, async () => conflict(await h.get(), 'project_writing', 1))
  h.state.duringRead = async sheet => {
    if (sheet === q) await h.projectWriteLock.withProjectWriteLease(key, options, async () => {})
  }
  conflict(await h.get(), 'project_changed', 1)
  h.state.duringRead = sheet => { if (sheet === q) p.rows[0].version++ }
  conflict(await h.get(), 'project_changed', 1)
})

test('50000 is an organization limit, including inactive and manual records', async h => {
  const p = h.project('P1')
  p.add('A', 2, { active: false })
  p.add('A', 2, {}, true)
  h.project('P2').count = 49999
  conflict(await h.get(), 'row_limit_exceeded', 2)
  assert.deepEqual(h.state.reads, [])
})

test('a full final page at exactly 50000 rows includes late manual and PLM rows', async h => {
  const p = h.project('P1')
  for (let i = 0; i < 49998; i++) p.add('X', 1, { active: false })
  p.add('A', 5, {}, true)
  p.add('A', 7)
  const data = ok(await h.get())
  assert.equal(data.items[0].shortage, '9')
  assert.equal(data.projectDetailLimit, 200)
  assert.equal(h.state.reads.length, 51)
})

test('inventory must still be fresh after the final sheet permission check', async h => {
  h.project('P1').add('A', 8)
  h.state.duringAccess = n => { if (n === 2) h.state.now = '2026-01-02T00:00:00.000Z' }
  conflict(await h.get(), 'inventory_expired')
})

test('membership lost during the last inventory check withholds the answer', async h => {
  h.project('P1').add('A', 8)
  h.state.duringHead = () => {
    if (h.state.reads.length) h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
  }
  assert.equal((await h.get()).statusCode, 403)
})

test('inventory replacement, changed warehouse and foreign snapshot entries fail closed', async h => {
  h.project('P1').add('A', 8)
  h.state.duringRead = () => { h.snapshot.id += '-new' }
  conflict(await h.get(), 'inventory_changed')
  h.state.duringRead = () => { h.state.warehouseCode = 'W2' }
  conflict(await h.get(), 'warehouse_changed')
  h.state.duringRead = null
  h.snapshot.inventory.push(stock('B', '1', { tenant: 'org-b' }))
  conflict(await h.get(), 'inventory_missing')
})

test('require a warehouse and the most recent, fresh inventory for this source', async h => {
  h.project('P1').add('A', 10)
  h.state.warehouseCode = null
  conflict(await h.get(), 'default_warehouse_missing')
  h.state.warehouseCode = 'W'
  h.state.snapshot = null
  conflict(await h.get(), 'inventory_missing')
  h.state.snapshot = h.snapshot
  h.state.now = '2026-01-02T00:00:00.000Z'
  conflict(await h.get(), 'inventory_expired')
  h.state.now = asOf
  h.state.source.config.objects.inventory.table = 'OtherStock'
  conflict(await h.get(), 'inventory_missing')
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-org-shortage.test.cjs', tests, { passLine: '✓ stock-preparation-org-shortage' })

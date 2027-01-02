'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { mountProjectSheetRoutes, call, seedObject } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { sheetReadPort, withElapsedTime } = require('./support/sheet-read-authority-kit.cjs')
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
  const state = { snapshot, now: asOf, warehouseCode: 'W', version: 1, reads: [], loads: 0, source }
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
      state.loads++
      return state.snapshot
    },
  }
  const h = mountProjectSheetRoutes({ tenantId, projectNo: 'P1', serviceExtras: {
    stockPreparationDefaultWarehouseStore: {
      async read(input) { assert.deepEqual(input, { tenantId }); return { warehouseCode: state.warehouseCode, version: state.version } },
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
  const port = sheetReadPort(({ sheetId, userId }, n) => {
    state.duringAccess?.(n, userId)
    const sheet = sheets.get(sheetId)
    if (sheet.denied || sheet.deniedUser === userId) return null
    return { readableFieldIds: [...sheet.fields.keys()].map(sheet.field).filter(id => id !== sheet.omit?.[userId]), hiddenFieldIds: sheet.hidden || [] }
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
    const entries = Object.entries(filters)
    const rows = entries.length ? sheet.rows.filter(row => entries.every(([key, value]) => row.data[key] === value)) : sheet.rows
    return rows.slice(offset, offset + limit)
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
  assert.doesNotMatch(JSON.stringify(res.body), /private detail|sheet_org|codeMatch|distinctCodes|matchedCodes|missingCodeRows/)
  assert.ok(res.body.error.details.projects.length <= 20)
  return res.body.error.details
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
  assert.equal(data.complete, true)
  assert.equal(data.incompleteProjectCount, 0)
  assert.deepEqual(data.incompleteProjects, [])
  assert.equal(data.total, 2)
  assert.equal(data.reviewCount, 0)
  assert.deepEqual(data.codeMatch, { distinctCodes: 2, matchedCodes: 2, missingCodeRows: 0 })
  const [a, b] = data.items
  assert.equal(a.componentCode, 'A')
  assert.equal(a.demand, '9.3')
  assert.equal(a.netAvailable, '3')
  assert.equal(a.inTransit, '20')
  assert.equal(a.shortage, '6.3')
  assert.deepEqual(a.projects, [{ projectNo: 'P1', quantity: '4.3' }, { projectNo: 'P2', quantity: '5' }])
  assert.equal(b.componentCode, 'B')
  assert.equal(b.shortage, '1')
  // Initial, read stability and final delivery checks on both sheets.
  assert.equal(h.port.calls.length, 6)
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
  // A and a are distinct. B–F match even though their units or quantities need review.
  assert.deepEqual(data.codeMatch, { distinctCodes: 7, matchedCodes: 6, missingCodeRows: 1 })
  assert.equal(data.items[0].status, 'ready')
  assert.equal(data.items[0].shortage, '2')
  assert.deepEqual(data.items.slice(1).map(item => [item.componentCode, item.reason, item.demand]), [
    ['E', 'unit_mismatch', '5'], ['F', 'unit_mismatch', '5'], ['a', 'code_not_in_stock', '10'],
    ['B', 'unit_mismatch', null], ['C', 'invalid_quantity', null], ['D', 'missing_unit', null], [null, 'missing_component_code', null],
  ])
  for (const item of data.items.slice(1)) {
    assert.equal(item.status, 'review')
    assert.equal(item.shortage, null)
    assert.ok(item.projects.length)
  }
})

test('a human row without a manual key puts all demand for that code in review', async h => {
  const p = h.project('P1')
  p.add('A', 10)
  p.add('A', 500, { idempotencyKey: '' }, true)
  p.add('B', 500, { idempotencyKey: 'copied', active: false }, true)
  const data = ok(await h.get())
  assert.equal(data.total, 1)
  const [a] = data.items
  assert.equal(a.reason, 'unverified_row')
  assert.equal(a.demand, null)
  assert.equal(a.projects[0].quantity, null)
  assert.equal(a.shortage, null)
})

test('active true, string true and numeric one all contribute, unknown flags require review', async h => {
  const p = h.project('P1')
  p.add('A', 10)
  p.add('A', 500, { active: 'true' })
  p.add('A', 500, { active: 1 })
  for (const active of [false, 'false', 0, '0', ' N ', 'no']) p.add('A', 20, { active })
  for (const active of [null, '', 'unknown', {}, 2]) p.add('B' + p.rows.length, 20, { active })
  const data = ok(await h.get())
  assert.equal(data.items[0].demand, '1010')
  assert.equal(data.reviewCount, 5)
  assert.ok(data.items.slice(1).every(i => i.reason === 'unverified_row' && i.demand === null))
})

test('foreign, empty, copied manual and ambiguous rows affect only their materials', async h => {
  const p = h.project('P1')
  p.add('A', 10)
  p.add('B', 7, { projectNo: '' })
  p.add('C', 6, { projectNo: 'elsewhere' })
  p.add('D', 5, { idempotencyKey: 'manual:v1:other' }, true)
  p.add('E', 4)
  p.rows.at(-1).data.totalQuantity = 5
  p.add('F', 4)
  Object.assign(p.rows.at(-1).data, { active: false, componentCode: 'G' })
  p.add('', 1, { projectNo: '' })
  const data = ok(await h.get())
  assert.equal(data.items[0].shortage, '7')
  assert.deepEqual(data.items.slice(1, -1).map(i => i.componentCode), ['B', 'C', 'D', 'E', 'F', 'G'])
  assert.ok(data.items.slice(1, -1).every(i => i.reason === 'unverified_row' && i.demand === null))
  assert.equal(data.items.at(-1).reason, 'missing_component_code')
})

test('other warehouses establish identity and unit only, and reliable review demand is exact', async h => {
  const p = h.project('P1')
  for (const code of ['B', 'C', 'D', 'E', 'F']) p.add(code, '1.1')
  h.project('P2').add('E', '2.00000000000000001')
  const elsewhere = (code, extra) => stock(code, '100', { warehouse: 'other', ...extra })
  h.snapshot.inventory.push(elsewhere('B'), elsewhere('C', { issueUnit: 'g' }), elsewhere('D'),
    elsewhere('D', { erpMaterialInternalId: 'other-id' }), elsewhere('F'), elsewhere('F', { issueUnit: 'g' }))
  const data = ok(await h.get())
  // All matches are outside the default warehouse. Conflicting stock IDs still match by code.
  assert.deepEqual(data.codeMatch, { distinctCodes: 5, matchedCodes: 4, missingCodeRows: 0 })
  const [b, ...review] = data.items
  assert.deepEqual(b.stockBasis, { onHand: '0', reserved: '0', detailCount: 0, batchCount: 0, batches: [] })
  assert.deepEqual([b.componentCode, b.netAvailable, b.shortage, b.inTransit], ['B', '0', '1.1', '0'])
  assert.deepEqual(review.map(i => [i.componentCode, i.reason, i.demand]), [
    ['C', 'unit_mismatch', '1.1'], ['D', 'conflicting_stock', '1.1'],
    ['E', 'code_not_in_stock', '3.10000000000000001'], ['F', 'unit_mismatch', '1.1'],
  ])
})

test('a verified warehouse exposes only its reconciled balances and complete batch counts', async h => {
  h.project('P').add('A', '10.25')
  const local = stock('A', '5', {
    onHand: '6.25', reservedAlreadyDeducted: '1.25', detailCount: 3, batchCount: 2,
    batches: [
      { batchNo: '001', detailCount: 2, onHand: '5.5', reserved: '1', netAvailable: '4.5', extra: 'hidden' },
      { batchNo: '002', detailCount: 1, onHand: '0.75', reserved: '0.25', netAvailable: '0.5' },
    ],
  })
  h.snapshot.inventory = [local, stock('A', '100', { warehouse: 'other', batches: [{ batchNo: 'hidden' }] })]
  const item = async () => { h.state.version++; return ok(await h.get()).items[0] }
  const result = await item()
  assert.equal(result.shortage, '5.25')
  assert.doesNotMatch(JSON.stringify(result), /hidden/)
  assert.deepEqual(result.stockBasis, {
    onHand: '6.25', reserved: '1.25', detailCount: 3, batchCount: 2,
    batches: [
      { batchNo: '001', detailCount: 2, onHand: '5.5', reserved: '1', netAvailable: '4.5' },
      { batchNo: '002', detailCount: 1, onHand: '0.75', reserved: '0.25', netAvailable: '0.5' },
    ],
  })
  for (const change of [
    { detailCount: 4 }, { batchCount: 0 }, { batches: null }, { onHand: '7' },
    { batches: [local.batches[0], { ...local.batches[1], batchNo: '001' }] },
    { batches: [local.batches[0], { ...local.batches[1], netAvailable: '0.51' }] },
    { batches: [local.batches[0], { ...local.batches[1], onHand: '1.75', reserved: '1.25' }] },
  ]) {
    h.snapshot.inventory[0] = { ...local, ...change }
    const pending = await item()
    assert.equal(pending.reason, 'conflicting_stock')
    assert.equal(pending.stockBasis, undefined)
    assert.equal(pending.shortage, null)
  }
  h.snapshot.inventory[0] = stock('A', '5', { onHand: '6', reservedAlreadyDeducted: '1' })
  assert.deepEqual((await item()).stockBasis, { onHand: '6', reserved: '1', detailCount: null, batchCount: null, batches: null })
  h.snapshot.inventory[0] = { ...local, detailCount: 33, batchCount: 21, batches: null }
  assert.equal((await item()).stockBasis.batchCount, 21)
  h.snapshot.inventory[0] = { ...local, batchCount: 0, batches: [] }
  assert.deepEqual((await item()).stockBasis.batches, [])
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
  assert.deepEqual(data.codeMatch, { distinctCodes: 2, matchedCodes: 1, missingCodeRows: 0 })
})

test('empty demand and rows with no code have no denominator for the match rate', async h => {
  const p = h.project('P1')
  p.add('A', 2, { active: false })
  h.project('old', { archived: true }).add('A', 3)
  assert.deepEqual(ok(await h.get()).codeMatch, { distinctCodes: 0, matchedCodes: 0, missingCodeRows: 0 })
  p.add('  ', 4)
  p.add(null, 5, {}, true)
  h.snapshot.id += '-next'
  const data = ok(await h.get())
  assert.equal(data.total, 2)
  assert.deepEqual(data.codeMatch, { distinctCodes: 0, matchedCodes: 0, missingCodeRows: 2 })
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
    assert.deepEqual(data.codeMatch, { distinctCodes: 3, matchedCodes: 2, missingCodeRows: 0 })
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
    assert.doesNotMatch(JSON.stringify(res.body), /P1|P2|sheet_org|count|total|codeMatch|distinctCodes|matchedCodes|missingCodeRows/i)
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

test('concurrent readers share a full computation and a denied user gets no data or error detail', async h => {
  const p = h.project('P1')
  p.add('A', 8)
  p.add('B', 4)
  p.deniedUser = 'denied'
  const denied = { user: { ...user, id: 'denied' } }
  let release
  const gate = new Promise(resolve => { release = resolve })
  let started
  const reading = new Promise(resolve => { started = resolve })
  h.state.duringRead = () => { started(); return gate }
  const first = h.get({ pageSize: '1' })
  await reading
  const second = h.get({ page: '2', pageSize: '1' }, { user: { ...user, id: 'reader2' } })
  const refused = await h.get({}, denied)
  release()
  const [a, b] = (await Promise.all([first, second])).map(ok)
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.body.error.details, undefined)
  assert.doesNotMatch(JSON.stringify(refused.body), /P1|sheet_org|count|total/i)
  assert.equal(a.items[0].componentCode, 'A')
  assert.equal(b.items[0].componentCode, 'B')
  assert.equal(a.computedAt, b.computedAt)
  assert.equal(h.state.reads.length, 1)
  assert.equal(h.state.loads, 1)
  assert.equal(h.port.calls.filter(c => c.userId === 'reader2').length, 2)
  p.deniedUser = null
  p.omit = { denied: p.field('totalQuantity') }
  assert.equal((await h.get({}, denied)).statusCode, 403)
  p.omit = null
  h.state.duringAccess = (n, id) => { if (id === 'denied' && h.port.calls.filter(c => c.userId === id).length === 4) p.deniedUser = id }
  assert.equal((await h.get({}, denied)).statusCode, 403)
  assert.equal(h.state.reads.length, 1)
})

test('a missing readable column on the first check stays forbidden if a later check would grant access', async h => {
  const p = h.project('P1')
  p.add('A', 8)
  p.omit = { reader: p.field('componentCode') }
  h.state.duringAccess = n => { if (n === 2) p.omit = null }
  const res = await h.get()
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.error.details, undefined)
  assert.equal(h.state.loads, 0)
})

test('a temporary failure reading project fields is a read error for only the affected project', async h => {
  const p = h.project('P1')
  p.add('A', 8)
  h.project('P2')
  const resolve = h.provisioning.resolveExistingObjectFieldIds
  h.provisioning.resolveExistingObjectFieldIds = async () => {
    h.provisioning.resolveExistingObjectFieldIds = resolve
    throw new Error('private detail')
  }
  assert.deepEqual(conflict(await h.get(), 'project_read_failed', 1).projects, ['P1'])
})

test('a records permission refusal during the count cannot become a named conflict', async h => {
  h.project('P1').add('A', 1)
  h.records.readSheetChangeTimes = async () => { throw Object.assign(new Error('private detail'), { status: 403 }) }
  const res = await h.get()
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.error.details, undefined)
  assert.doesNotMatch(JSON.stringify(res.body), /P1|private detail/)
})

test('a shared read error is withheld when the waiting user loses access, and is not cached', async h => {
  const p = h.project('P1')
  p.add('A', 8)
  p.unreadable = true
  h.state.duringRead = async () => {
    await new Promise(resolve => setImmediate(resolve))
    p.deniedUser = 'waiting'
  }
  const [one, two] = await Promise.all([h.get(), h.get({}, { user: { ...user, id: 'waiting' } })])
  assert.deepEqual(conflict(one, 'project_read_failed', 1).projects, ['P1'])
  assert.equal(two.statusCode, 403)
  assert.equal(two.body.error.details, undefined)
  assert.equal(h.state.reads.length, 1)
  p.unreadable = false
  assert.equal(ok(await h.get()).items[0].demand, '8')
  assert.equal(h.state.reads.length, 2)
})

test('revocation on a failed retry masks all project details', async h => {
  const p = h.project('P1')
  p.add('A', 3)
  h.state.duringRead = () => {
    if (h.state.reads.length === 1) p.rows[0].version++
    else Object.assign(p, { denied: true, unreadable: true })
  }
  const res = await h.get()
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.error.details, undefined)
})

test('a revoked initiating user cannot withhold the result from another authorised reader', async h => {
  const p = h.project('P1')
  p.add('A', 3)
  h.state.duringRead = async () => {
    await new Promise(resolve => setImmediate(resolve))
    p.deniedUser = user.id
  }
  const [first, other] = await Promise.all([h.get(), h.get({}, { user: { ...user, id: 'other' } })])
  assert.equal(first.statusCode, 403)
  assert.equal(first.body.error.details, undefined)
  assert.equal(ok(other).items[0].demand, '3')
})

test('revocation during the final inventory check masks results and does not populate the cache', async h => {
  const p = h.project('P1')
  p.add('A', 8)
  h.state.duringHead = () => { if (h.state.reads.length) p.denied = true }
  const res = await h.get()
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.error.details, undefined)
  h.state.duringHead = null
  p.denied = false
  p.add('A', 3)
  assert.equal(ok(await h.get()).items[0].demand, '11')
  assert.equal(h.state.loads, 2)
})

test('cache expires after 60 seconds, with fresh checks of snapshot, warehouse version and registry', async h => {
  const p = h.project('P1')
  p.add('A', 5)
  await withElapsedTime(async advance => {
    const first = ok(await h.get())
    assert.equal(first.computedAt, new Date(Date.now()).toISOString())
    const checks = h.port.calls.length
    advance(59999)
    const cached = ok(await h.get())
    assert.equal(cached.computedAt, first.computedAt)
    assert.equal(h.port.calls.length, checks + 2)
    assert.equal(h.state.reads.length, 1)
    assert.equal(h.state.loads, 1)
    advance(1)
    const recomputed = ok(await h.get())
    assert.notEqual(recomputed.computedAt, first.computedAt)
    assert.match(first.resultVersion, /^[0-9a-f]{64}$/)
    assert.equal(recomputed.resultVersion, first.resultVersion)
    assert.equal(h.state.loads, 2)
    h.state.version++
    ok(await h.get())
    assert.equal(h.state.loads, 3)
    h.snapshot.id += '-next'
    assert.equal(ok(await h.get()).inventorySnapshot, h.snapshot.id)
    assert.equal(h.state.loads, 4)
    const q = h.project('P2')
    q.add('A', 7)
    assert.equal(ok(await h.get()).items[0].demand, '12')
    q.registry.last_pull_outcome = 'failed'
    assert.equal(ok(await h.get()).complete, false)
    q.registry.status = 'archived'
    assert.equal(ok(await h.get()).items[0].demand, '5')
    h.registryRows().splice(0, 1)
    assert.equal(ok(await h.get()).total, 0)
    assert.equal(h.state.loads, 8)
  })
})

test('page identity includes off-page detail changes even with identical totals and computation time', async h => {
  const p = h.project('P1')
  const q = h.project('P2')
  p.add('A', 8)
  p.add('B', 2)
  q.add('B', 3)
  await withElapsedTime(async () => {
    const first = ok(await h.get({ pageSize: '1' }))
    const second = ok(await h.get({ pageSize: '1', page: '2' }))
    assert.equal(first.resultVersion, second.resultVersion)
    assert.equal(second.items[0].componentCode, 'B')
    changeQuantity(p, 3, 1)
    changeQuantity(q, 2)
    h.state.version++ // invalidate the cache without advancing the clock
    const refreshed = ok(await h.get({ pageSize: '1' }))
    assert.deepEqual(refreshed.items, first.items)
    assert.equal(refreshed.computedAt, first.computedAt)
    assert.notEqual(refreshed.resultVersion, first.resultVersion)
    h.snapshot.id += '-replacement'
    assert.notEqual(ok(await h.get()).resultVersion, refreshed.resultVersion)
  })
})

test('in-process entries stay tenant bound, and evict the oldest of 16 completed organisations', async h => {
  const { readOrgShortage } = require('../lib/stock-preparation-org-shortage.cjs')
  const loads = []
  const read = id => readOrgShortage({
    context: h.context, scope: { tenantId: id }, registry: { async list() { return [] }, async count() { return 0 } },
    async refreshFacts() { return { ready: true, byProjectNo: new Map() } },
    async recheckAccess() {},
    warehouse: { async read() { return { warehouseCode: 'W', version: 1 } } },
    inventory: { remainingMs: () => 1000, async latest({ tenantId, headOnly }) {
      if (!headOnly) loads.push(tenantId)
      return { tenant: tenantId, ledger, inventorySnapshot: 'shared-id', dataAsOf: asOf, inventory: [] }
    } },
    records: { async readSheetChangeTimes() { return [] } },
  }, { page: 1, pageSize: 1 })
  for (let i = 0; i < 17; i++) await read('org-' + i)
  assert.equal(loads.length, 17)
  await read('org-16')
  assert.equal(loads.length, 17)
  await read('org-0')
  assert.equal(loads.length, 18)
})

test('a newer warehouse version waits for the previous scan but does not share its refusal', async h => {
  const p = h.project('P1')
  p.add('A', 2)
  let second
  h.state.duringRead = async () => {
    if (h.state.reads.length > 1) return
    h.state.version++
    second = h.get()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(h.state.reads.length, 1)
  }
  conflict(await h.get(), 'warehouse_changed')
  assert.equal(ok(await second).items[0].demand, '2')
  assert.equal(h.state.reads.length, 2)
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

test('unreadable and truncated reads block the answer and name the authorised projects', async h => {
  h.project('P1').add('A', 6)
  const p = h.project('P2')
  p.unreadable = true
  assert.deepEqual(conflict(await h.get(), 'project_read_failed', 1).projects, ['P2'])
  p.unreadable = false
  p.count = 1
  conflict(await h.get(), 'project_incomplete', 1)
  delete p.count
  assert.equal(ok(await h.get()).items[0].demand, '6')
})

test('new and failed projects contribute existing demand and report incomplete pulls', async h => {
  const p = h.project('P1')
  p.add('A', 5)
  const q = h.project('P2')
  q.add('A', 7)
  Object.assign(p.registry, { last_pull_outcome: null, last_pull_at: null })
  q.registry.last_pull_outcome = 'failed'
  const data = ok(await h.get())
  assert.equal(data.items[0].demand, '12')
  assert.equal(data.complete, false)
  assert.equal(data.incompleteProjectCount, 2)
  assert.deepEqual(data.incompleteProjects, [
    { projectNo: 'P1', reason: 'pull_required' }, { projectNo: 'P2', reason: 'pull_incomplete' },
  ])
})

test('a pending refresh hold invalidates cached completion without hiding demand', async h => {
  const p = h.project('P1')
  p.add('A', 5)
  assert.equal(ok(await h.get()).complete, true)
  const { hold } = await require('./support/stock-preparation-refresh-store-kit.cjs').candidateHoldFixture()
  await h.refresh.seedHolds({ tenantId, sheetId: p.sheetId, projectNo: 'P1' }, [hold])
  const data = ok(await h.get())
  assert.deepEqual(data.incompleteProjects, [{ projectNo: 'P1', reason: 'pull_incomplete' }])
  assert.equal(data.items[0].demand, '5')
})

test('pages of an incomplete answer come from one computation until the pull state changes', async h => {
  const p = h.project('P1')
  p.registry.last_pull_outcome = 'failed'
  p.add('A', 5)
  p.add('B', 2)
  const first = ok(await h.get({ pageSize: '1' }))
  assert.equal(first.complete, false)
  const reads = h.state.reads.length
  const second = ok(await h.get({ page: '2', pageSize: '1' }))
  assert.equal(second.computedAt, first.computedAt)
  assert.equal(h.state.reads.length, reads)
  p.registry.last_pull_outcome = 'applied'
  assert.equal(ok(await h.get()).complete, true)
  assert.ok(h.state.reads.length > reads)
})

test('say when the default warehouse is nowhere in the stock snapshot', async h => {
  h.project('P1').add('A', 5)
  assert.equal(ok(await h.get()).warehouseInStock, true)
  h.state.warehouseCode = 'w'
  h.state.version++
  const data = ok(await h.get())
  assert.equal(data.warehouseInStock, false)
  assert.equal(data.reviewCount, 1)
  assert.equal(data.items[0].reason, 'warehouse_not_in_stock')
  assert.equal(data.items[0].demand, '5')
  assert.equal(data.items[0].shortage, null)
  assert.equal(data.items[0].netAvailable, undefined)
  assert.equal(data.items[0].stockBasis, undefined)
})

test('incomplete list is capped at 200 and project errors at 20, with totals', async h => {
  const sheets = Array.from({ length: 201 }, (_, i) => h.project('Q' + String(i).padStart(3, '0')))
  for (const sheet of sheets) sheet.registry.last_pull_outcome = null
  const data = ok(await h.get())
  assert.equal(data.incompleteProjects.length, 200)
  assert.equal(data.incompleteProjectCount, 201)
  for (const sheet of sheets) sheet.unreadable = true
  h.state.version++ // leave the 60 second cache
  const details = conflict(await h.get(), 'project_read_failed', 201)
  assert.deepEqual(details.projects, sheets.slice(0, 20).map(s => s.registry.project_no))
})

test('a preview is not a pull, but does not erase evidence of an earlier completed write', async h => {
  const p = h.project('P1')
  p.registry.last_pull_outcome = 'previewed'
  p.add('A', 4, {}, true)
  assert.equal(ok(await h.get()).incompleteProjects[0].reason, 'pull_required')
  p.add('A', 2, { lastPlmRefreshRunId: 'run', lastPlmRefreshAt: asOf })
  h.state.version++ // leave the 60 second cache
  assert.equal(ok(await h.get()).items[0].demand, '6')
  p.registry.last_pull_code = 'STOCK_PREP_PULL_HELD'
  assert.equal(ok(await h.get()).incompleteProjects[0].reason, 'pull_incomplete')
})

function changeQuantity(project, quantity, index = 0) {
  const row = project.rows[index]
  row.data[project.field('totalQuantity')] = quantity
  row.version++
}

test('a retry cannot mix newer demand with a previously settled project or cache that combination', async h => {
  const p = h.project('P1')
  const q = h.project('P2')
  const stable = h.project('P3')
  p.add('A', 3)
  q.add('A', 5)
  stable.add('B', 1)
  h.state.duringRead = sheet => {
    if (h.state.reads.length === 2) changeQuantity(p, 6)
    if (sheet === p && h.state.reads.length === 4) {
      changeQuantity(q, 8)
      changeQuantity(p, 7)
    }
  }
  // A's only possible totals were 8, 11, 14 and 15. A mixed read used to return 12.
  for (let i = 0; i < 2; i++) {
    const { items } = ok(await h.get())
    assert.equal(items[0].demand, '15')
    assert.equal(items[0].shortage, '12')
    assert.deepEqual(items[0].projects, [{ projectNo: 'P1', quantity: '7' }, { projectNo: 'P2', quantity: '8' }])
  }
  assert.equal(h.state.loads, 1)
  assert.equal(h.state.reads.filter(id => id === stable.sheetId).length, 1)
})

test('a completed write on a settled sheet during a retry cannot be lost with the previous observations', async h => {
  const p = h.project('P1')
  const q = h.project('P2')
  p.add('A', 3)
  q.add('A', 5)
  h.state.duringRead = async () => {
    if (h.state.reads.length === 2) changeQuantity(p, 6)
    if (h.state.reads.length === 3) {
      await h.projectWriteLock.withProjectWriteLease(sheetWriteScopeKey(q.sheetId),
        { tenantId, purpose: 'small_apply', runId: 'second' }, async () => {})
    }
  }
  assert.equal(ok(await h.get()).items[0].demand, '11')
  assert.deepEqual(h.state.reads, [p.sheetId, q.sheetId, p.sheetId, q.sheetId])
})

test('a newly enlarged settled project counts towards the organization limit during a retry', async h => {
  const p = h.project('P1')
  const q = h.project('P2')
  p.add('A', 3)
  q.add('A', 5)
  h.state.duringRead = () => {
    if (h.state.reads.length === 2) changeQuantity(p, 6)
    if (h.state.reads.length === 3) q.count = 50000
  }
  conflict(await h.get(), 'row_limit_exceeded', 2)
})

test('only continuous demand changes exhaust three reads', async h => {
  const p = h.project('P1')
  p.add('A', 2)
  h.state.duringRead = () => { p.rows[0].data[p.field('totalQuantity')] = ++p.rows[0].version }
  const res = await h.get()
  assert.equal(h.state.reads.length, 3)
  conflict(res, 'project_changed', 1)
  assert.equal(res.body.error.details.retryable, true)
  assert.deepEqual(res.body.error.details.projects, ['P1'])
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
  assert.equal(conflict(await h.get(), 'registry_incomplete').retryable, true)
})

test('do not return the old page when the sheet changes during the last access check', async h => {
  const p = h.project('P1')
  p.add('A', 9)
  h.state.duringAccess = n => {
    if (n === 2) {
      p.rows[0].version++
      p.rows[0].data[p.field('totalQuantity')] = 11
    }
  }
  assert.equal(ok(await h.get()).items[0].demand, '11')
  assert.equal(h.state.reads.length, 2)
})

test('a live writer blocks, a completed lease triggers only a local reread', async h => {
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
  assert.equal(ok(await h.get()).items[0].demand, '6')
  assert.deepEqual(h.state.reads, [p.sheetId, q.sheetId, p.sheetId])
  await h.projectWriteLock.withProjectWriteLease(key, options, async () => conflict(await h.get(), 'project_writing', 1))
})

test('ongoing procurement, warehouse or writeback edits leave demand stable', async h => {
  const p = h.project('P1')
  p.add('A', 7)
  h.state.duringRead = () => {
    const row = p.rows[0]
    row.version++
    row.data[p.field('procurementDone')] = row.version % 2 === 0
    row.data[p.field('warehouseDone')] = row.version % 2 === 0
    row.data[p.field('issueConfirmDate')] = '2026-01-0' + row.version
  }
  assert.equal(ok(await h.get()).items[0].demand, '7')
  assert.equal(h.state.reads.length, 2)
})

test('alternating warehouse edits do not restart reads of stable projects', async h => {
  const p = h.project('P1')
  const q = h.project('P2')
  p.add('A', 2)
  q.add('A', 4)
  h.state.duringRead = sheet => {
    if (h.state.reads.length === 1) return
    const other = sheet === p ? q : p
    other.rows[0].data[other.field('warehouseDone')] = ++other.rows[0].version % 2 === 0
  }
  assert.equal(ok(await h.get()).items[0].demand, '6')
  assert.deepEqual(h.state.reads, [p.sheetId, q.sheetId, p.sheetId])
})

test('50000 is an organization limit, including inactive and manual records', async h => {
  const p = h.project('P1')
  p.add('A', 2, { active: false })
  p.add('A', 2, {}, true)
  h.project('P2').count = 49999
  const stats = h.records.readSheetChangeTimes
  h.records.readSheetChangeTimes = async input => (await stats(input)).map(({ sheetId, rowCount }) => ({ sheetId, rowCount }))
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

const lastFresh = '2026-01-01T23:59:59.999Z'
const expired = '2026-01-02T00:00:00.000Z'

test('a cold scan crossing expiry during the last project check cannot publish or cache the numbers', async h => {
  h.project('P1').add('A', 8)
  h.state.now = lastFresh
  h.state.duringAccess = n => { if (n === 3) h.state.now = expired }
  conflict(await h.get(), 'inventory_expired')
  h.state.now = lastFresh
  assert.equal(ok(await h.get()).inventoryRemainingMs, 1)
  assert.equal(h.state.loads, 2)
})

test('a cache hit uses the earlier of capture start and source time and rechecks after membership', async h => {
  h.project('P1').add('A', 8)
  h.snapshot.data_as_of = h.snapshot.finished_at = '2026-01-01T00:05:00.000Z'
  h.state.now = '2026-01-01T23:59:59.000Z'
  const first = ok(await h.get())
  assert.equal(first.inventoryRemainingMs, 1000)
  h.state.now = lastFresh
  const cached = ok(await h.get())
  assert.equal(cached.inventoryRemainingMs, 1)
  assert.equal(cached.resultVersion, first.resultVersion)
  assert.equal(cached.computedAt, first.computedAt)
  let calls = 0
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => {
    if (++calls === 2) h.state.now = expired
    return { member: true }
  }
  conflict(await h.get(), 'inventory_expired')
  assert.equal(h.state.loads, 1)
})

test('a waiting reader can cross expiry independently of the successful scan', async h => {
  h.project('P1').add('A', 8)
  h.snapshot.started_at = h.snapshot.finished_at = '2026-01-01T01:00:00.000Z'
  h.state.now = lastFresh
  h.state.duringRead = () => new Promise(resolve => setImmediate(resolve))
  let checks = 0
  h.state.duringAccess = (_n, id) => { if (id === 'waiting' && ++checks === 2) h.state.now = expired }
  const [first, waiting] = await Promise.all([h.get(), h.get({}, { user: { ...user, id: 'waiting' } })])
  assert.equal(ok(first).inventoryRemainingMs, 1)
  conflict(waiting, 'inventory_expired')
  assert.equal(h.state.loads, 1)
})

test('access loss takes precedence over concurrent inventory expiry', async h => {
  const project = h.project('P1')
  project.add('A', 8)
  h.state.duringAccess = n => {
    if (n === 3) {
      h.state.now = expired
      project.denied = true
    }
  }
  const res = await h.get()
  assert.equal(res.statusCode, 403)
  assert.equal(res.body.data, undefined)
  assert.equal(res.body.error.details, undefined)
})

test('membership lost during the last inventory check withholds the answer', async h => {
  h.project('P1').add('A', 8)
  h.state.duringHead = () => {
    if (h.state.reads.length) h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
  }
  const membership = h.services.tenantPrincipalDirectory.verifyTenantMembership
  assert.equal((await h.get()).statusCode, 403)
  h.services.tenantPrincipalDirectory.verifyTenantMembership = membership
  h.state.duringHead = null
  ok(await h.get())
  assert.equal(h.state.loads, 2)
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

'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createDb } = require('../lib/db.cjs')
const { calculateStockPreparationShortage } = require('../lib/stock-preparation-shortage.cjs')
const {
  readStockPreparationInventory: read, isInventorySnapshotFresh: fresh, inventorySnapshotAt,
} = require('../lib/stock-preparation-inventory-snapshot.cjs')
const { createStockPreparationInventoryStore } = require('../lib/stock-preparation-inventory-store.cjs')

const tenant = 'tenant-a'
const ledger = 'ledger-a'
const table = 'InventoryView'
const start = new Date('2026-01-01T00:00:00Z')
const end = new Date('2026-01-01T00:01:00Z')
const expiry = new Date('2026-01-02T00:00:00Z')
const base = {
  TenantKey: tenant, LedgerKey: ledger, DataAsOf: start.toISOString(), FItemID: 11, MaterialCode: ' MAT-11 ',
  Warehouse: 'W1', InventoryUnit: 'kg', OnHand: '4', Reserved: '1', ReservedStatus: 'ok', InTransit: '7', InTransitStatus: 'ok',
}

// Match the built-in executor. Only the watermark advances, even on a full page.
function fixture(changes = [{}], alter = reply => reply) {
  const rows = changes.map((change, i) => ({
    ...base, RowNo: i + 1, TotalRows: changes.length, RecordKey: 'R' + i, ...change,
  }))
  const calls = []
  const writes = []
  const queryExecutor = {
    async select(request) {
      calls.push(request)
      const offset = request.watermark.RowNo
      const records = rows.slice(offset, offset + request.limit)
      return alter({ records, done: true, nextCursor: null }, calls.length)
    },
    async insertMany(request) { writes.push(request) },
  }
  const system = {
    kind: 'erp:k3-wise-sqlserver', tenantId: tenant,
    config: { readTables: [table], objects: { inventory: { table, ledger, operations: ['read'] } } },
  }
  let tick = 0
  const input = { tenant, ledger, system, queryExecutor, pageSize: 2, now: () => tick++ ? end : start }
  return { input, calls, writes }
}

function calculate(snapshot, ...changes) {
  const lines = changes.map((change, i) => ({
    tenant, ledger, projectInstance: 'P' + i, snapshotBatchId: 'B', stockPrepLineId: 'L' + i,
    erpMaterialInternalId: '11', warehouse: 'W1', issueUnit: 'kg', issueQtyFinal: '10', ...change,
  }))
  return calculateStockPreparationShortage({ ...snapshot, lines, completeScope: true, upstream: 'ready' })
}

function incomplete(snapshot, reason) {
  if (reason) assert.equal(snapshot.reason, reason)
  assert.equal(snapshot.complete, false)
  assert.equal(snapshot.fresh, false)
  assert.equal(snapshot.inventorySnapshot, null)
  assert.deepEqual(snapshot.inventory, [])
  assert.equal(calculate(snapshot, {}).status, 'review')
}

// Resolve the workspace source directly in checkouts without the plugin's pnpm links.
function loadExecutor() {
  const Module = require('node:module')
  const resolve = Module._resolveFilename
  Module._resolveFilename = function (id, ...rest) {
    return id === '@metasheet/mssql-readonly-utils' ? require.resolve('../../../packages/mssql-readonly-utils')
      : resolve.call(this, id, ...rest)
  }
  try { return require('../lib/adapters/k3-wise-sqlserver-executor.cjs').createK3WiseSqlServerReadOnlyExecutor }
  finally { Module._resolveFilename = resolve }
}
const createExecutor = loadExecutor()

async function scanLots(first, later, detailMode) {
  const { input } = fixture()
  if (detailMode) input.system.config.objects.inventory.detailMode = detailMode
  const queries = []
  class ConnectionPool {
    async connect() { return this }
    request() {
      const params = {}
      return {
        input(name, value) { params[name] = value },
        async query(sql) {
          queries.push({ sql, params })
          const lots = queries.length === 1 ? first : later
          const rows = lots.map(([RecordKey, OnHand, detail], i) => ({
            ...base, RowNo: i + 1, TotalRows: lots.length, RecordKey, OnHand, Reserved: '0', ...detail,
          }))
          return { recordset: rows.filter(r => r.RowNo > params.watermark_0).slice(0, 2) }
        },
      }
    }
  }
  Object.assign(input.system.config, { server: 'unused', database: 'unused' })
  input.system.credentials = { username: 'unused', password: 'unused' }
  input.queryExecutor = createExecutor({ driver: { ConnectionPool } })
  const snapshot = await read(input)
  for (const { sql, params } of queries) {
    assert.match(sql, /^SELECT TOP 2 .* FROM \[InventoryView\] WHERE \[TenantKey\] = @filter_0 AND \[LedgerKey\] = @filter_1 AND \[RowNo\] > @watermark_0 ORDER BY \[RowNo\]$/)
    assert.deepEqual([params.filter_0, params.filter_1], [tenant, ledger])
  }
  return {
    snapshot, offsets: queries.map(q => q.params.watermark_0),
    projections: queries.map(q => q.sql.split(' FROM ')[0].slice('SELECT TOP 2 '.length)),
  }
}

test('the built-in read-only executor selects the agreed columns on both passes, including lots only on opt-in', async () => {
  const common = 'TenantKey LedgerKey DataAsOf RowNo TotalRows RecordKey FItemID MaterialCode Warehouse InventoryUnit'
    + ' OnHand Reserved ReservedStatus InTransit InTransitStatus'
  const extra = 'BatchManaged BatchNo LocationCode AuxiliaryKey ReservedScope ReservationKey'
  const projection = columns => columns.split(' ').map(column => '[' + column + ']').join(', ')
  const plain = [['R1', '4']]
  const legacy = await scanLots(plain, plain)
  assert.deepEqual(legacy.projections, [projection(common), projection(common)])
  assert.equal(legacy.snapshot.inventory[0].batchCount, undefined)
  const lots = [['R1', '4', {
    MaterialCode: '0007', BatchManaged: 'yes', BatchNo: '001', LocationCode: 'L1', AuxiliaryKey: null,
    ReservedScope: 'detail', ReservationKey: 'A1', Reserved: '1.25',
  }]]
  const detailed = await scanLots(lots, lots, 'batch_location')
  const columns = projection(common + ' ' + extra)
  assert.deepEqual(detailed.projections, [columns, columns])
  assert.equal(detailed.snapshot.inventory[0].batches[0].netAvailable, '2.75')
})

test('page reordering repeats B and hides negative lot D', async () => {
  const lots = [['A', '5'], ['B', '5'], ['C', '5'], ['D', '-3']]
  const { snapshot, offsets } = await scanLots(lots, [lots[0], lots[3], lots[1], lots[2]])
  incomplete(snapshot, 'source_incomplete')
  assert.deepEqual(offsets, [0, 2])
  assert.equal(calculate((await scanLots(lots, lots)).snapshot, {}).reason, 'negative_stock')
})

test('moving nine units behind the watermark must not erase a shortage of eight', async () => {
  const before = [['R0', '9'], ['R1', '1'], ['R2', '1'], ['R3', '1']]
  const after = [...before.slice(1), ['R9', '9']]
  incomplete((await scanLots(before, after)).snapshot, 'source_incomplete')
  const { snapshot, offsets } = await scanLots(after, after)
  assert.deepEqual(offsets, [0, 2, 0, 2])
  assert.equal(calculate(snapshot, {}, {}).groups[0].shortage, '8')
})

test('a scoped, read-only scan includes the last full page and deducts reservations once across projects', async () => {
  const { input, calls, writes } = fixture([{}, { Warehouse: 'W2' }, { FItemID: 22, MaterialCode: 'MAT-22' }, { OnHand: '3.25' }])
  input.system.config.objects.inventory.columns = ['FItemID']
  const snapshot = await read(input)
  assert.equal(snapshot.complete, true)
  assert.ok(snapshot.inventorySnapshot)
  assert.equal(snapshot.source, input.system.kind)
  assert.equal(snapshot.dataAsOf, start.toISOString())
  assert.equal(snapshot.startedAt, start.toISOString())
  assert.equal(snapshot.finishedAt, end.toISOString())
  assert.deepEqual(calls.map(r => r.watermark.RowNo), [0, 2, 0, 2])
  assert.deepEqual(writes, [])
  for (const request of calls) {
    assert.equal(request.table, table)
    assert.equal(request.orderBy, 'RowNo')
    assert.equal(request.limit, 2)
    assert.deepEqual(request.filters, { TenantKey: tenant, LedgerKey: ledger })
    assert.deepEqual(request.columns.sort(), [...Object.keys(base), 'RowNo', 'TotalRows', 'RecordKey'].sort())
  }
  assert.equal(snapshot.inventory.length, 3)
  assert.deepEqual(snapshot.inventory[0], {
    tenant, ledger, inventorySnapshot: snapshot.inventorySnapshot, fresh: true,
    erpMaterialInternalId: '11', erpMaterialCode: 'MAT-11', warehouse: 'W1', issueUnit: 'kg',
    detailCount: 2, onHand: '7.25', reservedAlreadyDeducted: '2', netAvailable: '5.25', inTransit: '14',
  })
  assert.deepEqual(calculate(snapshot, {}, {}), {
    status: 'ready', lineCount: 2, groups: [{
      erpMaterialInternalId: '11', warehouse: 'W1', issueUnit: 'kg',
      demand: '20', netAvailable: '5.25', shortage: '14.75', inTransit: '14',
    }],
  })
})

function byBatch(changes = [{}], alter) {
  const result = fixture(changes.map((change, i) => ({
    MaterialCode: '0007', BatchManaged: 'yes', BatchNo: '001', LocationCode: 'L' + i, AuxiliaryKey: null,
    ReservedScope: 'detail', ReservationKey: 'allocation-' + i, ...change,
  })), alter)
  result.input.system.config.objects.inventory.detailMode = 'batch_location'
  return result
}

test('batch mode counts locations separately, rolls up each lot once and preserves leading zeros', async () => {
  const { input, calls, writes } = byBatch([
    { BatchNo: '01', OnHand: '0.75', Reserved: '0.25', InTransit: '0' },
    { OnHand: '4.50', Reserved: '0.75', InTransit: '12' },
    { OnHand: '1', Reserved: '0.25', InTransit: '0' },
    { OnHand: '100', Reserved: '0', ReservationKey: null, Warehouse: 'W2', LocationCode: 'L1' },
  ])
  const snapshot = await read(input)
  assert.equal(snapshot.complete, true)
  assert.deepEqual(writes, [])
  assert.deepEqual(calls.map(r => r.watermark.RowNo), [0, 2, 0, 2])
  for (const call of calls) assert.deepEqual(call.columns.slice(-6),
    ['BatchManaged', 'BatchNo', 'LocationCode', 'AuxiliaryKey', 'ReservedScope', 'ReservationKey'])
  const [stock, other] = snapshot.inventory
  assert.equal(stock.erpMaterialCode, '0007')
  assert.equal(stock.batchCount, 2)
  assert.equal(stock.detailCount, 3)
  assert.equal(stock.onHand, '6.25')
  assert.equal(stock.reservedAlreadyDeducted, '1.25')
  assert.equal(stock.netAvailable, '5')
  assert.equal(stock.inTransit, '12')
  assert.deepEqual(stock.batches, [
    { batchNo: '001', detailCount: 2, onHand: '5.5', reserved: '1', netAvailable: '4.5' },
    { batchNo: '01', detailCount: 1, onHand: '0.75', reserved: '0.25', netAvailable: '0.5' },
  ])
  assert.equal(other.netAvailable, '100')
  assert.doesNotMatch(JSON.stringify(stock), /allocation-|LocationCode|AuxiliaryKey|RecordKey/)
  assert.equal(calculate(snapshot, { issueQtyFinal: '6.25' }, { issueQtyFinal: '4' }).groups[0].shortage, '5.25')
})

test('two different row keys cannot duplicate a stock position or a reservation, even in another warehouse', async () => {
  for (const change of [
    { LocationCode: 'L0' }, { ReservationKey: 'allocation-0' }, { Warehouse: 'W2', ReservationKey: 'allocation-0' },
    { FItemID: 22, MaterialCode: '0008', ReservationKey: 'allocation-0' },
    { BatchManaged: 'no', BatchNo: null },
  ]) incomplete(await read(byBatch([{}, change]).input), 'source_contract_invalid')
  const aux = await read(byBatch([{ LocationCode: null }, { LocationCode: null, AuxiliaryKey: 'A' }]).input)
  assert.equal(aux.inventory[0].batches[0].detailCount, 2)
  const ordinary = await read(byBatch([{ BatchManaged: 'no', BatchNo: null }, { BatchManaged: 'no', BatchNo: null }]).input)
  assert.equal(ordinary.inventory[0].detailCount, 2)
  assert.equal(ordinary.inventory[0].batchCount, 0)
  assert.deepEqual(ordinary.inventory[0].batches, [])
  const legacy = await read(fixture([{}, {}]).input)
  assert.equal(legacy.inventory[0].detailCount, 2)
  assert.equal(legacy.inventory[0].batchCount, undefined)
})

test('detailed inventory refuses ambiguous lots, missing allocations and unallocated warehouse totals', async () => {
  for (const change of [
    { BatchManaged: 'unknown' }, { BatchNo: null }, { BatchNo: '' }, { BatchNo: ' X' }, { BatchNo: 1 },
    { BatchManaged: 'no' }, { LocationCode: 'L1 ' }, { AuxiliaryKey: '' }, { MaterialCode: ' 0007' },
    { ReservationKey: null }, { ReservedScope: 'warehouse' }, { ReservedScope: null }, { ReservationKey: 'A ' },
    { Reserved: '0' }, { Reserved: null }, { ReservedStatus: 'read_failed' }, { InTransitStatus: 'not_configured' },
  ]) incomplete(await read(byBatch([change]).input), 'source_contract_invalid')
  const missing = byBatch([{}], reply => { delete reply.records[0].AuxiliaryKey; return reply })
  incomplete(await read(missing.input), 'source_contract_invalid')
  const { input, calls } = byBatch()
  input.system.config.objects.inventory.detailMode = 'batch'
  incomplete(await read(input), 'source_config_invalid')
  assert.equal(calls.length, 0)
  const unknown = await read(byBatch([{}, {
    ReservedStatus: 'permission_denied', Reserved: null, ReservedScope: null, ReservationKey: null,
  }]).input)
  assert.equal(unknown.inventory[0].reason, 'reserved_permission_denied')
  assert.equal(unknown.inventory[0].batches, undefined)
  const negative = await read(byBatch([{}, { OnHand: '0', Reserved: '0.00000000001' }]).input)
  assert.equal(negative.inventory[0].reason, 'negative_stock')
  assert.equal(negative.inventory[0].netAvailable, undefined)
})

test('all batch fields participate in both the SQL metadata check and the second read', async () => {
  const fields = { BatchManaged: 'no', BatchNo: '9', LocationCode: 'other', AuxiliaryKey: 'A',
    ReservedScope: 'warehouse', ReservationKey: 'other' }
  for (const [name, value] of Object.entries(fields)) {
    incomplete(await read(byBatch([{}], (r, n) => {
      if (n === 2) r.records[0][name] = value
      return r
    }).input), 'source_incomplete')
    incomplete(await read(byBatch([{}], r => {
      r.records.columns = Object.fromEntries(Object.entries(r.records[0]).map(([k, v]) =>
        [k, { type: { declaration: k === name ? 'nchar' : typeof v === 'number' ? 'int' : 'nvarchar' } }]))
      return r
    }).input), 'source_contract_invalid')
  }
})

test('batch summaries use exact decimal math and never display a partial list', async () => {
  const amount = '9007199254740993123456789.99999999999999999999'
  const { inventory: [group] } = await read(byBatch([
    { OnHand: amount, Reserved: '0.00000000000000000001' },
    { OnHand: '0.00000000000000000002', Reserved: '0.0', ReservationKey: null },
  ]).input)
  assert.equal(group.batches[0].netAvailable, '9007199254740993123456790')
  for (const n of [20, 21]) {
    const stock = await read(byBatch(Array.from({ length: n }, (_, i) => ({ BatchNo: String(i) }))).input)
    const [row] = stock.inventory
    assert.equal(row.netAvailable, String(n * 3))
    assert.equal(row.batchCount, n)
    if (n === 20) assert.equal(row.batches.length, n)
    else assert.equal(row.batches, null)
  }
})

test('short final page, multiple lots and exact decimal carry', async () => {
  const big = '9007199254740993123456789.99999999999999999999'
  const lot = { OnHand: big, Reserved: '1.00', InTransit: '0.00000000000000000002' }
  const snapshot = await read(fixture([
    { ...lot, MaterialCode: ' Mat-Mixed ' },
    { MaterialCode: 'Mat-Mixed', Warehouse: ' W1 ', OnHand: '0.00000000000000000003', Reserved: '0', InTransit: '0.1' },
    { MaterialCode: 'Mat-Mixed', FItemID: ' 11 ', OnHand: '0', Reserved: '0', InTransit: '0' },
  ]).input)
  const [stock] = snapshot.inventory
  assert.equal(stock.erpMaterialCode, 'Mat-Mixed')
  assert.equal(stock.onHand, '9007199254740993123456790.00000000000000000002')
  assert.equal(stock.reservedAlreadyDeducted, '1')
  assert.equal(stock.netAvailable, '9007199254740993123456789.00000000000000000002')
  assert.equal(stock.inTransit, '0.10000000000000000002')
  assert.equal(calculate(snapshot, { issueQtyFinal: big }).groups[0].shortage, '0.99999999999999999997')
})

test('unproven, missing, repeated, oversized, inconsistent or changing pages never release partial stock', async () => {
  for (const alter of [
    () => ({}), () => ({ records: [] }),
    r => ({ ...r, records: r.records.slice(1) }),
    r => ({ ...r, records: [...r.records, r.records[0]] }),
    r => ({ ...r, records: r.records.reverse() }),
    r => ({ ...r, metadata: { hasMore: false } }),
    r => ({ ...r, metadata: { recordsMissing: true } }),
    r => ({ ...r, done: false }),
    r => ({ ...r, nextCursor: 'again' }),
    r => ({ ...r, done: false, nextCursor: '   ' }),
    r => ({ ...r, metadata: { totalCount: 4 } }),
    r => ({ ...r, metadata: { dataRowCount: 6 } }),
    r => ({ ...r, metadata: { returnedRecordCount: 1 } }),
    ...[0, 1, 1.5, 3, '2'].map(limit => r => ({ ...r, metadata: { limit } })),
    ...[{ RowNo: 1 }, { RowNo: 5 }, { TotalRows: 6 }].map(
      change => r => ({ ...r, records: r.records.map(row => ({ ...row, ...change })) }),
    ),
  ]) {
    const { input } = fixture([{}, {}, {}, {}, {}], (reply, page) => page === 2 ? alter(reply) : reply)
    incomplete(await read(input))
  }
  for (const rows of [[], [{ TotalRows: null }], [{ TotalRows: 2 }], [{ FItemID: '' }]]) {
    incomplete(await read(fixture(rows).input))
  }
})

test('a repeated continuation is refused even when ordinals advance and whitespace changes', async () => {
  const { input, calls } = fixture([{}, {}, {}, {}, {}], (reply, page) => page === 3
    ? reply : { ...reply, nextCursor: page === 1 ? 'same' : ' same ', done: false })
  incomplete(await read(input))
  assert.equal(calls.length, 2)
})

test('the second pass must match every detail by key, including unavailable sources and row count', async () => {
  for (const change of [
    { RecordKey: 'new' }, { RecordKey: ' R1' }, { RecordKey: 'R0' }, { FItemID: 22, MaterialCode: 'MAT-22' },
    { MaterialCode: 'MAT-22' }, { Warehouse: 'W2' }, { InventoryUnit: 'g' },
    { OnHand: '4.00000000000000001' }, { Reserved: '2' }, { InTransit: '8' },
    { ReservedStatus: 'read_failed' }, { InTransitStatus: 'not_configured' },
  ]) {
    const { input } = fixture([{}, {}], (reply, page) => {
      if (page === 2) Object.assign(reply.records[1], change)
      return reply
    })
    incomplete(await read(input), 'source_incomplete')
  }
  for (const [from, to] of [[1, 2], [2, 1]]) {
    const { input } = fixture([{}, {}], (reply, page) => {
      const TotalRows = page === 1 ? from : to
      return { records: reply.records.slice(0, TotalRows).map(row => ({ ...row, TotalRows })) }
    })
    incomplete(await read(input), 'source_incomplete')
  }
})

test('invalid SQL types and representations are distinct from incomplete and oversized reads', async () => {
  for (const change of [
    { RowNo: '1' }, { TotalRows: '1' }, { OnHand: 4 }, { Reserved: 1 }, { InTransit: 7 }, { Reserved: '1e2' },
    { Warehouse: 1 }, { RecordKey: 1 }, { MaterialCode: 1 }, { MaterialCode: '' }, { MaterialCode: '  ' },
    { MaterialCode: null }, { MaterialCode: undefined }, { InventoryUnit: 1 }, { ReservedStatus: 1 }, { LedgerKey: 1 },
    { DataAsOf: start }, { DataAsOf: 'private-detail' }, { TenantKey: tenant + ' ' }, { ReservedStatus: 'ok  ' },
  ]) {
    const snapshot = await read(fixture([change]).input)
    incomplete(snapshot, 'source_contract_invalid')
    assert.doesNotMatch(JSON.stringify(snapshot), /private-detail/)
  }
  const { input, calls } = fixture([{ TotalRows: 100001 }])
  incomplete(await read(input), 'source_too_large')
  assert.equal(calls.length, 1)
  incomplete(await read(fixture([{}], reply => {
    delete reply.records[0].MaterialCode
    return reply
  }).input), 'source_contract_invalid')
})

test('material codes map one-to-one to internal ids across the whole snapshot', async () => {
  for (const rows of [
    [{}, { MaterialCode: 'MAT-OTHER' }],
    [{}, { FItemID: 22 }],
    [{ MaterialCode: 'mat-11' }, {}],
  ]) incomplete(await read(fixture(rows).input), 'source_contract_invalid')
  const snapshot = await read(fixture([{}, { FItemID: 22, MaterialCode: 'mat-11' }]).input)
  assert.equal(snapshot.complete, true)
  assert.deepEqual(snapshot.inventory.map(row => row.erpMaterialCode), ['MAT-11', 'mat-11'])
})

test('driver declarations distinguish fixed-width strings even when a value has no padding', async () => {
  const scan = (textType, field) => read(fixture([{}], reply => {
    const types = { RowNo: 'int', TotalRows: 'int', FItemID: 'int', [field]: textType }
    reply.records.columns = Object.fromEntries(Object.keys(reply.records[0]).map(name =>
      [name, { type: { declaration: types[name] || 'varchar' } }]))
    return reply
  }).input)
  for (const field of ['ReservedStatus', 'MaterialCode']) {
    assert.equal((await scan('nvarchar', field)).complete, true)
    incomplete(await scan('nchar', field), 'source_contract_invalid')
  }
})

test('an executor that ignores the watermark cannot satisfy the total by replaying page one', async () => {
  let first
  const { input, calls } = fixture([{}, {}, {}, {}], reply => {
    first ??= reply
    return first
  })
  incomplete(await read(input))
  assert.equal(calls.length, 2)
})

test('scope is checked before reading and on every page, including unused stock', async () => {
  for (const change of [{ tenant: 'other' }, { ledger: 'other' }, { pageSize: 0 }, { pageSize: 10001 }]) {
    const { input, calls } = fixture()
    incomplete(await read({ ...input, ...change }))
    assert.equal(calls.length, 0)
  }
  for (const change of [{ TenantKey: 'other' }, { LedgerKey: 'other' }]) {
    const snapshot = await read(fixture([{}, {}, { FItemID: 22, ...change }]).input)
    incomplete(snapshot)
    assert.equal(snapshot.reason, 'scope_mismatch')
  }
  const snapshot = await read(fixture().input)
  for (const change of [{ tenant: 'other' }, { ledger: 'other' }, { inventorySnapshot: 'other' }]) {
    const changed = inventorySnapshotAt({ ...snapshot, ...change }, { now: end })
    assert.equal(calculate(changed, change).reason, 'scope_mismatch')
  }
})

test('the channel enforces read permissions and the table allowlist, and errors disclose no source values', async () => {
  for (const config of [{ readTables: [], writeTables: [table] }, { objects: { inventory: { table, ledger, operations: [] } } }]) {
    const { input, calls, writes } = fixture()
    Object.assign(input.system.config, config)
    incomplete(await read(input))
    assert.deepEqual([calls, writes], [[], []])
  }
  const failed = await read(fixture([{}, {}, {}], (r, page) => {
    if (page === 2) throw new Error('private-detail')
    return r
  }).input)
  incomplete(failed)
  assert.equal(failed.reason, 'source_read_failed')
  assert.doesNotMatch(JSON.stringify(failed), /private-detail/)
})

test('a doubtful quantity holds its entire group and preserves a specific reason through A3', async () => {
  for (const [change, reason] of [
    [{ ReservedStatus: 'not_configured', Reserved: null }, 'reserved_not_configured'],
    [{ ReservedStatus: 'permission_denied' }, 'reserved_permission_denied'],
    [{ ReservedStatus: 'read_failed', Reserved: null, InTransitStatus: 'read_failed' }, 'reserved_read_failed'],
    [{ ReservedStatus: 'private-detail' }, 'reserved_read_failed'],
    [{ OnHand: '-0.1' }, 'negative_stock'], [{ Reserved: '-1' }, 'negative_stock'],
    [{ InTransit: '-1' }, 'negative_stock'], [{ Reserved: '4.001' }, 'negative_stock'],
    [{ Reserved: null }, 'invalid_quantity'], [{ InTransit: '' }, 'invalid_quantity'],
    [{ InventoryUnit: null }, 'missing_unit'],
  ]) {
    const snapshot = await read(fixture([{}, change, { FItemID: 22, MaterialCode: 'MAT-22' }]).input)
    const result = calculate(snapshot, {}, { erpMaterialInternalId: '22' })
    assert.equal(result.status, 'partial')
    assert.deepEqual(result.groups[0], {
      erpMaterialInternalId: '11', warehouse: 'W1', issueUnit: 'kg', status: 'review', reason,
    })
    assert.equal(result.groups[1].shortage, '7')
    assert.doesNotMatch(JSON.stringify(snapshot), /private-detail/)
  }
})

test('any repeated key fails the entire pass, even for identical or unrelated stock', async () => {
  for (const change of [{}, { FItemID: 22, MaterialCode: 'MAT-22' }, { OnHand: '4.001' }]) {
    incomplete(await read(fixture([{}, { RecordKey: 'R0', ...change }]).input), 'source_incomplete')
  }
})

test('unknown transit on one lot suppresses the whole transit total but never reduces shortage', async () => {
  for (const status of ['not_configured', 'permission_denied', 'read_failed']) {
    const snapshot = await read(fixture([{}, { InTransitStatus: status, InTransit: null }]).input)
    const result = calculate(snapshot, {})
    assert.equal(result.status, 'ready')
    assert.equal(result.groups[0].shortage, '4')
    for (const row of [snapshot.inventory[0], result.groups[0]]) {
      assert.equal(row.inTransit, null)
      assert.equal(row.inTransitReason, 'in_transit_' + status)
    }
  }
})

test('no guessing of material, warehouse or unit, and an explicit zero differs from absent stock', async () => {
  const snapshot = await read(fixture([{ OnHand: '0', Reserved: '0' }, { InventoryUnit: 'box' }]).input)
  assert.equal(calculate(snapshot, {}).groups[0].shortage, '10')
  assert.equal(calculate(snapshot, { issueUnit: 'box' }).groups[0].shortage, '7')
  assert.equal(calculate(snapshot, { issueUnit: 'KG' }).reason, 'unit_mismatch')
  assert.equal(calculate(snapshot, { warehouse: 'W2' }).reason, 'missing_stock')
  assert.equal(calculate(snapshot, { erpMaterialInternalId: 'M2', childDrawingNo: '11' }).reason, 'missing_stock')
})

test('both passes contribute to data age, even when only the last row is stale or future-dated', async () => {
  const old = new Date(+end - 86400000).toISOString()
  for (const page of [2, 4]) {
    const scan = DataAsOf => read(fixture([{}, {}, {}], (reply, n) => {
      if (n === page) {
        reply.records[0] = { ...reply.records[0], DataAsOf }
        if (DataAsOf === undefined) delete reply.records[0].DataAsOf
      }
      return reply
    }).input)
    const stale = await scan(old)
    assert.equal(stale.complete, true)
    assert.equal(stale.dataAsOf, old)
    assert.equal(calculate(stale, {}).reason, 'stale_stock')
    for (const invalid of [null, undefined, '', '2026-02-30T00:00:00Z', '2026-01-01T00:00:00', new Date(+end + 300001).toISOString()]) {
      incomplete(await scan(invalid), 'source_contract_invalid')
    }
  }
})

test('a database clock up to five minutes ahead is accepted and never extends freshness', async () => {
  const ahead = new Date(+end + 300000).toISOString()
  const snapshot = await read(fixture([{ DataAsOf: ahead }]).input)
  assert.equal(snapshot.complete, true)
  assert.equal(snapshot.dataAsOf, end.toISOString())
  assert.equal(fresh(snapshot, { now: new Date(+expiry - 1) }), true)
  assert.equal(fresh(snapshot, { now: expiry }), false)
})

test('expiry is exclusive from the earlier of data time and read start', async () => {
  const snapshot = await read(fixture([{ DataAsOf: end.toISOString() }]).input)
  assert.equal(snapshot.dataAsOf, end.toISOString())
  assert.equal(fresh(snapshot, { now: new Date(+expiry - 1) }), true)
  assert.equal(fresh(snapshot, { now: expiry }), false)
  assert.equal(fresh(snapshot, { now: start }), false)
  assert.equal(fresh(snapshot, { now: new Date(+start - 1) }), false)
  assert.equal(fresh(snapshot, { now: end, ttlMs: 60000 }), false)
  assert.equal(fresh(snapshot, { now: end, ttlMs: 60001 }), true)
  for (const field of ['startedAt', 'finishedAt', 'dataAsOf']) {
    for (const value of [null, undefined, '', 'tomorrow', '2026-02-30T00:00:00Z', expiry.toISOString()]) {
      assert.equal(fresh({ ...snapshot, [field]: value }, { now: end }), false)
    }
  }
  assert.equal(fresh({ ...snapshot, complete: false }, { now: end }), false)
  assert.equal(fresh({ ...snapshot, finishedAt: new Date(+start - 1) }, { now: end }), false)
  const slow = await read({ ...fixture().input, ttlMs: 60000 })
  assert.equal(slow.inventory[0].fresh, false)
  assert.equal(calculate(slow, {}).reason, 'stale_stock')
  for (const value of [undefined, new Date(NaN), 'invalid']) {
    incomplete(await read({ ...fixture().input, now: () => value }))
  }
})

test('the stored JSON contains lot balances, never the source row, location or reservation keys', async () => {
  let persisted
  const store = createStockPreparationInventoryStore({
    now: () => end,
    db: { transaction: fn => fn({ async insertOne(_table, row) {
      persisted = row.inventory
      return [row]
    } }) },
  })
  const { input } = byBatch([{ AuxiliaryKey: 'size-S' }, { AuxiliaryKey: 'size-M' }])
  const snapshot = await store.capture(input)
  assert.equal(snapshot.complete, true)
  assert.deepEqual(persisted, [{
    erpMaterialInternalId: '11', erpMaterialCode: '0007', warehouse: 'W1', issueUnit: 'kg',
    onHand: '8', reservedAlreadyDeducted: '2', netAvailable: '6', inTransit: '14', detailCount: 2,
    batchCount: 1, batches: [{ batchNo: '001', detailCount: 2, onHand: '8', reserved: '2', netAvailable: '6' }],
  }])
})

// Exercise the real structured db helper, including JSONB serialization and the transaction handle.
test('only complete scans append, rollback preserves the last snapshot, and reads recheck scope and time', async () => {
  const rows = []
  let transactions = 0
  let fail = false
  let clock = start
  const db = createDb({ database: {
    async transaction(fn) {
      transactions++
      const staged = []
      await fn({ async query(sql, values) {
        assert.match(sql, /^INSERT INTO "integration_stock_prep_inventory_snapshot"/)
        const columns = sql.split('(')[1].split(')')[0].split(', ').map(c => c.slice(1, -1))
        const row = Object.fromEntries(columns.map((c, i) => [c, values[i]]))
        row.inventory = JSON.parse(row.inventory)
        staged.push(row)
        return { rows: fail ? [] : staged }
      } })
      rows.push(...staged)
    },
    async query(sql, values) {
      assert.match(sql, /^SELECT .* WHERE "tenant_id" = \$1 AND "ledger" = \$2 AND "id" = \$3 /)
      return rows.filter(row => row.tenant_id === values[0] && row.ledger === values[1] && row.id === values[2])
    },
  } })
  const store = createStockPreparationInventoryStore({ db, now: () => clock })
  const dataAsOf = new Date(+start - 1000)
  const first = await store.capture(fixture([
    { DataAsOf: dataAsOf.toISOString(), InTransit: null, InTransitStatus: 'read_failed' },
    { FItemID: 22, MaterialCode: 'MAT-22', ReservedStatus: 'read_failed' },
  ]).input)
  const key = { tenant, ledger, inventorySnapshot: first.inventorySnapshot }
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].data_as_of, dataAsOf)
  assert.equal(Object.hasOwn(rows[0].inventory[0], 'fresh'), false)
  assert.ok(rows[0].inventory.every(group => !Object.hasOwn(group, 'inventoryRemainingMs')))
  assert.equal(rows[0].inventory[0].erpMaterialCode, 'MAT-11')
  assert.deepEqual(await store.load(key), first)
  const codedInventory = rows[0].inventory
  rows[0].inventory = codedInventory.map(({ erpMaterialCode: _erpMaterialCode, ...group }) => group)
  assert.equal(await store.load(key), null)
  rows[0].inventory = codedInventory
  assert.deepEqual(await store.load(key), first)
  incomplete(await store.capture(fixture([{ TotalRows: 2 }]).input))
  assert.equal(transactions, 1)
  fail = true
  await assert.rejects(store.capture(fixture().input), /^Error: inventory_snapshot_write_failed$/)
  assert.equal(transactions, 2)
  assert.equal(rows.length, 1)
  assert.deepEqual(await store.load(key), first)
  for (const change of [{ tenant: 'other' }, { ledger: 'other' }, { inventorySnapshot: 'other' }]) {
    assert.equal(await store.load({ ...key, ...change }), null)
  }
  clock = new Date(+expiry - 1000)
  const stale = await store.load(key)
  assert.equal(stale.fresh, false)
  assert.equal(calculate(stale, {}).reason, 'stale_stock')
  assert.equal(first.inventory[0].fresh, true)
  fail = false
  const second = await store.capture(fixture().input)
  assert.equal(rows.length, 2)
  assert.notEqual(second.inventorySnapshot, first.inventorySnapshot)
  assert.deepEqual(await store.load(key), stale)
})

test('storage failures never disclose driver details', async () => {
  const failure = async () => { throw new Error('private-detail') }
  const store = createStockPreparationInventoryStore({ db: { transaction: failure, selectOne: failure }, now: () => end })
  await assert.rejects(store.capture(fixture().input), /^Error: inventory_snapshot_write_failed$/)
  await assert.rejects(store.load({ tenant, ledger, inventorySnapshot: 's' }), /^Error: inventory_snapshot_read_failed$/)
})

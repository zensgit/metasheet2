'use strict'

// Offline only. Replay two frozen stock reads through the same validation, aggregation
// and shortage rules as the application. No live adapter, persisted snapshot or write.
const { isPlainObject, isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { MAX_PROJECT_TARGETS_PER_TENANT } = require('./stock-preparation-project-targets.cjs')
const { inventoryKey } = require('./stock-preparation-inventory-basis.cjs')
const { readStockPreparationInventory, inventoryTimestamp } = require('./stock-preparation-inventory-snapshot.cjs')
const { mapBomPositions } = require('./stock-preparation-position-map.cjs')
const { proveReservations } = require('./stock-preparation-reservation-reconciliation.cjs')
const { matchBomPositions } = require('./stock-preparation-org-shortage.cjs')

const time = value => typeof value === 'string' ? inventoryTimestamp(value) : null
const blocked = issue => ({ status: 'blocked', ...issue })
const invalid = { reason: 'invalid_scope' }
const wrongScope = { reason: 'scope_mismatch' }
const missingStock = { reason: 'inventory_changed' }
const unknownWarehouse = { reason: 'warehouse_unverified' }

function checkScope({ scope, plm, register, inventoryReads, controls, allocations, warehouseSetting }) {
  if (!isPlainObject(scope)) return invalid
  const { tenant, ledger, warehouse, projects } = scope
  const cutoff = time(scope.cutoff)
  if (![tenant, ledger, warehouse].every(inventoryKey) || !cutoff || !Array.isArray(projects)
    || !projects.length || projects.length > MAX_PROJECT_TARGETS_PER_TENANT
    || new Set(projects).size !== projects.length || !Array.from(projects).every(isValidStockPrepProjectNo)) return invalid
  if (!Array.isArray(plm) || plm.length !== projects.length || !isPlainObject(register)
    || !Array.isArray(register.rows) || !register.rows.length) return { reason: 'incomplete_plm' }
  const expected = new Set(projects)
  for (const capture of plm) {
    if (!isPlainObject(capture) || !expected.delete(capture.projectNo) || capture.tenant !== tenant) return wrongScope
    if (time(capture.dataAsOf) !== cutoff) return mismatch('plm', capture.dataAsOf)
  }
  if (register.tenant !== tenant) return wrongScope
  if (time(register.dataAsOf) !== cutoff) return mismatch('register', register.dataAsOf)
  if (!isPlainObject(warehouseSetting) || warehouseSetting.Warehouse !== warehouse) return unknownWarehouse
  if (!Array.isArray(inventoryReads) || inventoryReads.length !== 2 || !Array.isArray(inventoryReads[0])
    || !Array.isArray(inventoryReads[1]) || !inventoryReads[0].length
    || inventoryReads[0].length !== inventoryReads[1].length) return missingStock
  if (!Array.isArray(controls) || !Array.isArray(allocations)) return { reason: 'invalid_control' }
  for (const [source, rows] of [
    ['warehouse', [warehouseSetting]], ['controls', controls], ['allocations', allocations],
    ['inventory_1', inventoryReads[0]], ['inventory_2', inventoryReads[1]],
  ]) {
    const inventory = source.startsWith('inventory_')
    for (const row of rows) {
      if (!isPlainObject(row) || row.TenantKey !== tenant || row.LedgerKey !== ledger
        || (!inventory && row.Warehouse !== warehouse)) return wrongScope
      if (time(row.DataAsOf) !== cutoff) return mismatch(source, row.DataAsOf)
      if (inventory && row.TotalRows !== rows.length) return missingStock
      if (inventory && row.InventoryUnit !== null && !inventoryKey(row.InventoryUnit)) return { reason: 'invalid_inventory' }
    }
  }
  return null

  function mismatch(source, observed) {
    return { reason: 'cutoff_mismatch', difference: { source, cutoff, observed: time(observed) } }
  }
}

function replayInventory({ scope: { tenant, ledger, cutoff }, inventoryReads }) {
  const table = 'FrozenInventory'
  const system = {
    tenantId: tenant, kind: 'erp:k3-wise-sqlserver',
    config: { readTables: [table], objects: { inventory: { ledger, table, detailMode: 'batch_location' } } },
  }
  let pass = -1
  const queryExecutor = {
    async select({ watermark: { RowNo: offset }, limit }) {
      if (!offset) pass++
      const records = inventoryReads[pass].slice(offset, offset + limit)
      return { records, done: true, nextCursor: null }
    },
  }
  return readStockPreparationInventory({ tenant, ledger, system, queryExecutor, now: () => new Date(cutoff) })
}

async function reconcileStockPreparationAtCutoff(input) {
  // Pin all books before the first asynchronous page read. Never combine a verified
  // stock snapshot with reservations or a warehouse changed by the caller mid-read.
  let data
  try { data = structuredClone(input) } catch { return blocked(invalid) }
  if (!isPlainObject(data)) return blocked(invalid)
  const issue = checkScope(data)
  if (issue) return blocked(issue)

  const { scope, register, plm } = data
  const mapping = mapBomPositions(scope, plm, register)
  if (mapping.reason) return blocked(mapping)
  const { positions } = mapping
  const snapshot = await replayInventory(data)
  if (!snapshot.complete || !snapshot.fresh) {
    return blocked(snapshot.reason === 'source_incomplete' ? missingStock : { reason: 'invalid_inventory' })
  }
  if (!snapshot.inventory.some(row => row.warehouse === scope.warehouse)) return blocked(unknownWarehouse)
  const verification = proveReservations(data, snapshot, positions)
  if (verification.reason) return blocked(verification)
  const { items, reviewCount, codeMatch } = matchBomPositions(positions, snapshot, scope.warehouse)
  const units = new Map()
  for (const { componentCode, designUnit } of positions) {
    if (!units.has(componentCode)) units.set(componentCode, new Set())
    units.get(componentCode).add(designUnit)
  }
  return {
    status: reviewCount ? 'review' : 'matched',
    cutoff: snapshot.dataAsOf, warehouse: scope.warehouse, ledger: scope.ledger,
    projects: scope.projects.slice().sort(), inventoryRowCount: data.inventoryReads[0].length,
    codeMatch, reviewCount, positions, controls: verification.proofs,
    inventoryOnly: [...verification.byCode.keys()].filter(code => !units.has(code)).sort(),
    items: items.map(item => ({
      ...item, designUnits: item.componentCode ? [...units.get(item.componentCode)].sort() : [item.designUnit],
      inventoryUnits: [...(verification.byCode.get(item.componentCode)?.units || [])].sort(),
    })),
  }
}

module.exports = { reconcileStockPreparationAtCutoff }

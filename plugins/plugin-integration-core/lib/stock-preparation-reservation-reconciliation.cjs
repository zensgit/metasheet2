'use strict'

const { inventoryKey } = require('./stock-preparation-inventory-basis.cjs')
const { shortageQuantity } = require('./stock-preparation-shortage.cjs')
const { formatDecimal } = require('./stock-preparation-quantity.cjs')

const amount = value => typeof value === 'string' ? shortageQuantity(value) : null
const itemId = value => Number.isSafeInteger(value) || inventoryKey(value) ? String(value) : null
const coordinates = ['BatchNo', 'LocationCode', 'AuxiliaryKey']
const location = row => JSON.stringify([row.batchNo, row.locationCode, row.auxiliaryKey])

function combine(left, right, sign) {
  const places = Math.max(left.places, right.places)
  const scale = a => a.units * 10n ** BigInt(places - a.places)
  return { units: scale(left) + sign * scale(right), places }
}

// The stock view has already grouped reservations to one row per position. Each nonzero
// position must consume exactly one independent, pre-aggregated allocation for that position.
// Never prorate a control total, or subtract the allocations from net stock a second time.
function proveControl(book, lots, pending) {
  const { MaterialCode: componentCode, InventoryUnit: issueUnit, ReservedTotal, DetailCount } = book
  const control = amount(ReservedTotal)
  const identity = { componentCode, issueUnit }
  if (!control || DetailCount !== lots.rows.length) return { reason: 'invalid_control', difference: identity }
  const details = []
  let sum = amount('0')
  for (const row of lots.rows) {
    const held = amount(row.Reserved)
    const gross = amount(row.OnHand)
    if (row.ReservedStatus !== 'ok' || !held || !gross) return { reason: 'invalid_stock', difference: identity }
    const net = combine(gross, held, -1n)
    if (net.units < 0n) return { reason: 'invalid_stock', difference: identity }
    let allocated = amount('0')
    if (held.units > 0n) {
      const allocation = pending.get(row.ReservationKey)
      allocated = amount(allocation?.Allocated)
      if (!allocated || allocated.text !== held.text || itemId(allocation.FItemID) !== itemId(row.FItemID)
        || allocation.MaterialCode !== componentCode || allocation.InventoryUnit !== issueUnit
        || coordinates.some(key => allocation[key] !== row[key])) {
        return {
          reason: 'allocation_mismatch',
          difference: { ...identity, batchNo: row.BatchNo, locationCode: row.LocationCode,
            reserved: held.text, allocated: allocated?.text ?? null },
        }
      }
      pending.delete(row.ReservationKey)
      sum = combine(sum, allocated, 1n)
    }
    details.push({
      batchNo: row.BatchNo, locationCode: row.LocationCode, auxiliaryKey: row.AuxiliaryKey,
      onHand: gross.text, allocated: allocated.text, reserved: held.text, netAvailable: formatDecimal(net.units, net.places),
    })
  }
  const totals = {
    ...identity, reservedTotal: control.text, allocatedTotal: formatDecimal(sum.units, sum.places),
    inventoryReserved: lots.local?.reservedAlreadyDeducted ?? '0',
  }
  if (totals.allocatedTotal !== totals.reservedTotal || totals.inventoryReserved !== totals.reservedTotal) {
    return { reason: 'reservation_total_mismatch', difference: totals }
  }
  details.sort((a, b) => location(a) < location(b) ? -1 : location(a) > location(b) ? 1 : 0)
  return { ...totals, detailCount: details.length, details }
}

// The scope and timestamps of all three books have already been checked. Inventory enforces
// the material ID/code bijection across warehouses. Only the default warehouse supplies stock.
function proveReservations({ scope, inventoryReads, allocations, controls }, snapshot, positions) {
  const demanded = new Set(positions.map(p => p.componentCode))
  const byCode = new Map()
  for (const row of snapshot.inventory) {
    const code = row.erpMaterialCode
    if (!byCode.has(code)) byCode.set(code, { id: row.erpMaterialInternalId, units: new Set(), rows: [] })
    const lots = byCode.get(code)
    lots.units.add(row.issueUnit)
    if (row.warehouse !== scope.warehouse) continue
    if (lots.local || row.status === 'review') return { reason: 'invalid_stock', difference: { componentCode: code } }
    lots.local = row
  }
  for (const row of inventoryReads[1]) {
    if (row.Warehouse === scope.warehouse) byCode.get(row.MaterialCode).rows.push(row)
  }

  const pending = new Map()
  for (const row of allocations) {
    if (!inventoryKey(row.ReservationKey) || pending.has(row.ReservationKey)) return { reason: 'invalid_allocation' }
    pending.set(row.ReservationKey, row)
  }
  const books = new Map()
  for (const book of controls) {
    const lots = byCode.get(book.MaterialCode)
    if (!lots || books.has(book.MaterialCode) || itemId(book.FItemID) !== lots.id || !inventoryKey(book.InventoryUnit)
      || (lots.local ? lots.local.issueUnit !== book.InventoryUnit : !lots.units.has(book.InventoryUnit))) {
      return { reason: 'invalid_control' }
    }
    books.set(book.MaterialCode, book)
  }
  const proofs = []
  for (const code of [...byCode.keys()].sort()) {
    const lots = byCode.get(code)
    // Even zero stock inferred from another warehouse needs an explicit zero control.
    if (!books.has(code)) {
      if (lots.local || demanded.has(code)) return { reason: 'missing_control', difference: { componentCode: code } }
      continue
    }
    const proof = proveControl(books.get(code), lots, pending)
    if (proof.reason) return proof
    proofs.push(proof)
  }
  if (pending.size) return { reason: 'orphan_allocation' }
  return { proofs, byCode }
}

module.exports = { proveReservations }

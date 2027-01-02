'use strict'

const { inventoryKey } = require('./stock-preparation-inventory-basis.cjs')
const { shortageQuantity } = require('./stock-preparation-shortage.cjs')
const { formatDecimal } = require('./stock-preparation-quantity.cjs')

const amount = value => typeof value === 'string' ? shortageQuantity(value) : null
const itemId = value => Number.isSafeInteger(value) || inventoryKey(value) ? String(value) : null
const groupKey = (id, code, unit) => JSON.stringify([code, unit, String(id)])
const coordinates = ['BatchNo', 'LocationCode', 'AuxiliaryKey']
const location = row => JSON.stringify([row.batchNo, row.locationCode, row.auxiliaryKey])

// Keep both sides of a discrepancy. Do not echo record, reservation or ERP internal keys.
function position(row) {
  if (!row) return null
  const field = value => value === null || inventoryKey(value) ? value : undefined
  return {
    warehouse: field(row.Warehouse), componentCode: field(row.MaterialCode), issueUnit: field(row.InventoryUnit),
    batchNo: field(row.BatchNo), locationCode: field(row.LocationCode), auxiliaryKey: field(row.AuxiliaryKey),
  }
}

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
          difference: {
            ...identity, inventoryPosition: position(row), allocationPosition: position(allocation),
            reserved: held.text, allocated: allocated?.text ?? null,
          },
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
  const groups = new Map()
  for (const row of snapshot.inventory) {
    const { erpMaterialCode: code, erpMaterialInternalId: id, issueUnit } = row
    if (!byCode.has(code)) byCode.set(code, { units: new Set(), hasLocal: false })
    const material = byCode.get(code)
    material.units.add(issueUnit)
    const key = groupKey(id, code, issueUnit)
    if (!groups.has(key)) groups.set(key, { code, issueUnit, rows: [] })
    if (row.warehouse !== scope.warehouse) continue
    const lots = groups.get(key)
    if (lots.local || row.status === 'review') return { reason: 'invalid_stock', difference: { componentCode: code, issueUnit } }
    material.hasLocal = true
    lots.local = row
  }
  for (const row of inventoryReads[1]) {
    if (row.Warehouse !== scope.warehouse) continue
    const lots = groups.get(groupKey(row.FItemID, row.MaterialCode, row.InventoryUnit))
    if (!lots?.local) return { reason: 'invalid_stock' }
    lots.rows.push(row)
  }

  const pending = new Map()
  for (const row of allocations) {
    if (!inventoryKey(row.ReservationKey) || pending.has(row.ReservationKey)) return { reason: 'invalid_allocation' }
    pending.set(row.ReservationKey, row)
  }
  for (const book of controls) {
    const id = itemId(book.FItemID)
    if (!id || !inventoryKey(book.MaterialCode) || !inventoryKey(book.InventoryUnit)) return { reason: 'invalid_control' }
    const lots = groups.get(groupKey(id, book.MaterialCode, book.InventoryUnit))
    if (!lots || lots.book) return { reason: 'invalid_control' }
    lots.book = book
  }

  // Prove every local unit independently. Match the PLM unit only afterwards. An extra
  // unit in another warehouse cannot contribute any local balance. Where the entire
  // demanded code exists only elsewhere, require explicit zero controls for it.
  const proofs = []
  for (const key of [...groups.keys()].sort()) {
    const lots = groups.get(key)
    const { code, issueUnit } = lots
    if (!lots.book) {
      if (lots.local || (!byCode.get(code).hasLocal && demanded.has(code))) {
        return { reason: 'missing_control', difference: { componentCode: code, issueUnit } }
      }
      continue
    }
    const proof = proveControl(lots.book, lots, pending)
    if (proof.reason) return proof
    proofs.push(proof)
  }
  if (pending.size) return { reason: 'orphan_allocation' }
  return { proofs, byCode }
}

module.exports = { proveReservations }

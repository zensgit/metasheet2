'use strict'

const { shortageQuantity } = require('./stock-preparation-shortage.cjs')

const BATCH_LIMIT = 20
const BATCH_COLUMNS = ['BatchManaged', 'BatchNo', 'LocationCode', 'AuxiliaryKey', 'ReservedScope', 'ReservationKey']
const key = value => typeof value === 'string' && value.length > 0 && value.length <= 128
  && value.trim() === value && !/\p{Cc}/u.test(value)
const nullableKey = value => value === null || key(value)

function inventoryMode(view) {
  if (view?.detailMode == null) return 'legacy'
  return view.detailMode === 'batch_location' ? 'batch_location' : null
}

// One stock position per material, warehouse, batch, location and auxiliary attribute.
// RecordKey identifies the source record. It cannot prove that a position or an allocated
// reservation was not copied under a different key. Never split a warehouse total here.
function createDetailIndex() {
  const positions = new Set()
  const allocations = new Set()
  const managed = new Map()
  return row => {
    const id = String(row.FItemID)
    if (![id, row.RecordKey, row.Warehouse, row.MaterialCode].every(key)
      || !nullableKey(row.LocationCode) || !nullableKey(row.AuxiliaryKey)
      || !['yes', 'no'].includes(row.BatchManaged)
      || (row.BatchManaged === 'yes' ? !key(row.BatchNo) : row.BatchNo !== null)
      || (managed.has(id) && managed.get(id) !== row.BatchManaged)) return false
    managed.set(id, row.BatchManaged)
    const position = JSON.stringify([id, row.Warehouse, row.BatchNo, row.LocationCode, row.AuxiliaryKey])
    if (positions.has(position)) return false
    positions.add(position)

    if (row.InTransitStatus !== 'ok' && row.InTransit !== null) return false
    if (row.ReservedStatus !== 'ok') {
      return row.Reserved === null && row.ReservedScope === null && row.ReservationKey === null
    }
    if (row.ReservedScope !== 'detail' || !row.Reserved) return false
    if (!/[1-9]/.test(row.Reserved)) return row.ReservationKey === null
    if (!key(row.ReservationKey) || allocations.has(row.ReservationKey)) return false
    allocations.add(row.ReservationKey)
    return true
  }
}

// Recheck the persisted breakdown against the actual net used in the shortage. Return
// only display fields. An older snapshot can lack counts, but never guess a batch count.
function balances(raw) {
  const { onHand, reserved, netAvailable } = raw
  const amounts = [onHand, reserved, netAvailable].map(shortageQuantity)
  if (amounts.some((a, i) => !a || a.text !== [onHand, reserved, netAvailable][i])) return null
  const places = Math.max(...amounts.map(a => a.places))
  const [gross, held, net] = amounts.map(a => a.units * 10n ** BigInt(places - a.places))
  return gross === held + net ? { onHand, reserved, netAvailable } : null
}

function sumMatches(rows, field, expected) {
  const total = shortageQuantity(expected)
  const parts = rows.map(row => shortageQuantity(row[field]))
  const places = Math.max(total.places, ...parts.map(a => a.places))
  const scale = a => a.units * 10n ** BigInt(places - a.places)
  return parts.reduce((sum, part) => sum + scale(part), 0n) === scale(total)
}

const count = n => Number.isSafeInteger(n) && n > 0 && n <= 100_000

function inventoryBasis(row, netAvailable) {
  if (row.onHand === undefined && row.reservedAlreadyDeducted === undefined && row.detailCount === undefined
    && row.batchCount === undefined && row.batches === undefined) return undefined
  const { onHand, reservedAlreadyDeducted: reserved, detailCount = null, batchCount = null, batches = null } = row
  if (!balances({ onHand, reserved, netAvailable }) || (detailCount !== null && !count(detailCount))) return null
  const basis = { onHand, reserved, detailCount, batchCount, batches: null }
  if (batchCount === null) return batches === null ? basis : null
  if (!Number.isSafeInteger(batchCount) || batchCount < 0 || !detailCount || batchCount > detailCount) return null
  if (batchCount > BATCH_LIMIT) return batches === null ? basis : null
  if (!Array.isArray(batches) || batches.length !== batchCount) return null
  const seen = new Set()
  basis.batches = []
  let details = 0
  for (const batch of batches) {
    if (!key(batch?.batchNo) || seen.has(batch.batchNo) || !count(batch.detailCount)) return null
    seen.add(batch.batchNo)
    const amounts = balances(batch)
    if (!amounts) return null
    basis.batches.push({ batchNo: batch.batchNo, detailCount: batch.detailCount, ...amounts })
    details += batch.detailCount
  }
  if (batchCount && (details !== detailCount || !sumMatches(batches, 'onHand', onHand)
    || !sumMatches(batches, 'reserved', reserved))) return null
  return basis
}

module.exports = { BATCH_LIMIT, BATCH_COLUMNS, inventoryMode, createDetailIndex, inventoryBasis, inventoryKey: key }

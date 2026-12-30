'use strict'

const { toDecimal } = require('./stock-preparation-quantity.cjs')
const { issueUnitOf } = require('./stock-preparation-unit-context.cjs')

const SCOPE = ['tenant', 'ledger', 'inventorySnapshot']
const LINE_ID = ['projectInstance', 'snapshotBatchId', 'stockPrepLineId']
const DECIMAL = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/

function review(reason) {
  return { status: 'review', reason, groups: null }
}

function own(row, field) {
  return Object.hasOwn(row, field) ? row[field] : undefined
}

function hasText(row, field) {
  const value = own(row, field)
  return typeof value === 'string' && value.trim() !== ''
}

// Check the whole scope before inspecting quantities. Each check applies to all
// rows so that shuffling a mixture of bad rows cannot change the reason.
function validateInput(input) {
  if (!input || own(input, 'completeScope') !== true
    || !SCOPE.every(field => hasText(input, field))) return 'scope_incomplete'
  if (own(input, 'upstream') !== 'ready') return 'partial_input'
  const lines = own(input, 'lines')
  const inventory = own(input, 'inventory')
  if (!Array.isArray(lines) || !lines.length || !Array.isArray(inventory)) return 'partial_input'

  const rows = [...lines, ...inventory]
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return 'partial_input'
  if (rows.some(row => SCOPE.some(field => Object.hasOwn(row, field) && row[field] !== input[field]))) {
    return 'scope_mismatch'
  }
  if (lines.some(row => !LINE_ID.every(field => hasText(row, field)))
    || rows.some(row => !hasText(row, 'erpMaterialInternalId') || !hasText(row, 'warehouse'))) return 'partial_input'
  if (rows.some(row => !hasText(row, 'issueUnit'))) return 'missing_unit'
  if (inventory.some(row => own(row, 'fresh') !== true)) return 'stale_stock'
  return null
}

function format(units, places) {
  if (places === 0) return String(units)
  const digits = String(units).padStart(places + 1, '0')
  const point = digits.length - places
  let end = digits.length
  while (end > point && digits[end - 1] === '0') end--
  const whole = digits.slice(0, point)
  return end === point ? whole : whole + '.' + digits.slice(point, end)
}

function quantity(value) {
  // Generated issueQtyFinal can be numeric. Decimal text never crosses a
  // Number boundary, and an already lossy integer cannot be recovered here.
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return null
  } else if (typeof value !== 'string' || !DECIMAL.test(value)) return null
  const { units, places } = toDecimal(value)
  if (units < 0n) return null
  return { units, places, text: format(units, places) }
}

function groupOf({ erpMaterialInternalId, warehouse, issueUnit }) {
  return { erpMaterialInternalId, warehouse, issueUnit: issueUnitOf({ issueUnit }) }
}

function groupKey({ erpMaterialInternalId, warehouse, issueUnit }) {
  return JSON.stringify([erpMaterialInternalId, warehouse, issueUnit])
}

function summarize({ group, amounts }, { netAvailable, inTransit }) {
  // Align once per group, then subtract the source's net stock just once.
  const places = amounts.reduce((max, amount) => Math.max(max, amount.places), netAvailable.places)
  const scaled = amount => amount.units * 10n ** BigInt(places - amount.places)
  const demand = amounts.reduce((sum, amount) => sum + scaled(amount), 0n)
  const available = scaled(netAvailable)
  return {
    ...group,
    demand: format(demand, places),
    netAvailable: netAvailable.text,
    shortage: format(demand > available ? demand - available : 0n, places),
    inTransit: inTransit.text,
  }
}

// The caller supplies the current lines and trusted scope/freshness evidence.
// No project allocation, unit conversion or approval state is inferred here.
function calculateStockPreparationShortage(input) {
  const reason = validateInput(input)
  if (reason) return review(reason)

  const lines = input.lines.map(row => ({
    id: JSON.stringify(LINE_ID.map(field => row[field])),
    group: groupOf(row),
    amount: quantity(own(row, 'issueQtyFinal')),
  }))
  const inventory = input.inventory.map(row => ({
    group: groupOf(row),
    netAvailable: quantity(own(row, 'netAvailable')),
    inTransit: quantity(own(row, 'inTransit')),
    reserved: Object.hasOwn(row, 'reservedAlreadyDeducted') ? quantity(row.reservedAlreadyDeducted) : undefined,
  }))
  if (lines.some(line => !line.amount)
    || inventory.some(stock => !stock.netAvailable || !stock.inTransit || stock.reserved === null)) {
    return review('invalid_quantity')
  }

  const seen = new Map()
  const demand = new Map()
  for (const { id, group, amount } of lines) {
    const key = groupKey(group)
    const previous = seen.get(id)
    if (previous) {
      if (previous.key !== key || previous.amount !== amount.text) return review('conflicting_line')
      continue
    }
    seen.set(id, { key, amount: amount.text })
    if (!demand.has(key)) demand.set(key, { group, amounts: [] })
    demand.get(key).amounts.push(amount)
  }

  const stocks = new Map()
  for (const stock of inventory) {
    const key = groupKey(stock.group)
    const previous = stocks.get(key)
    if (previous) {
      if (previous.netAvailable.text !== stock.netAvailable.text || previous.inTransit.text !== stock.inTransit.text
        || (previous.reserved && stock.reserved && previous.reserved.text !== stock.reserved.text)) {
        return review('conflicting_stock')
      }
      // Keep any explicit reservation for comparison with later retransmissions.
      if (!stock.reserved) continue
    }
    stocks.set(key, stock)
  }

  const groups = []
  for (const key of [...demand.keys()].sort()) {
    const entry = demand.get(key)
    const stock = stocks.get(key)
    if (!stock) {
      const { erpMaterialInternalId, warehouse } = entry.group
      const otherUnit = inventory.some(({ group }) =>
        group.erpMaterialInternalId === erpMaterialInternalId && group.warehouse === warehouse)
      return review(otherUnit ? 'unit_mismatch' : 'missing_stock')
    }
    groups.push(summarize(entry, stock))
  }
  return { status: 'ready', lineCount: seen.size, groups }
}

module.exports = { calculateStockPreparationShortage }

'use strict'

const { toDecimal, formatDecimal: format } = require('./stock-preparation-quantity.cjs')
const { issueUnitOf } = require('./stock-preparation-unit-context.cjs')

const SCOPE = ['tenant', 'ledger', 'inventorySnapshot']
const LINE_ID = ['projectInstance', 'snapshotBatchId', 'stockPrepLineId']
const DECIMAL = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/
const TRANSIT_REASONS = ['in_transit_not_configured', 'in_transit_permission_denied', 'in_transit_read_failed']
const REVIEW_PRIORITY = [
  'missing_unit', 'stale_stock',
  'reserved_not_configured', 'reserved_permission_denied', 'reserved_read_failed',
  ...TRANSIT_REASONS, 'negative_stock', 'invalid_quantity', 'conflicting_line',
  'conflicting_stock', 'unit_mismatch', 'missing_stock',
]

function firstReason(...reasons) {
  return REVIEW_PRIORITY.find(reason => reasons.includes(reason))
}

function markForReview(target, reason) {
  target.reason = firstReason(target.reason, reason)
}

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
  if (typeof input !== 'object' || Array.isArray(input) || own(input, 'upstream') !== 'ready') return 'partial_input'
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
  return null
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

function groupOf(row) {
  // ERP exports can pad fixed-width codes. Padding never names another material or warehouse.
  const erpMaterialInternalId = row.erpMaterialInternalId.trim()
  const warehouse = row.warehouse.trim()
  const issueUnit = issueUnitOf({ issueUnit: own(row, 'issueUnit') }) || ''
  return { erpMaterialInternalId, warehouse, issueUnit }
}

function pairKey({ erpMaterialInternalId, warehouse }) {
  return JSON.stringify([erpMaterialInternalId, warehouse])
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
    ...(inTransit.reason && { inTransitReason: inTransit.reason }),
  }
}

function indexDemand(lines) {
  const seen = new Map()
  const pairs = new Map()
  const demand = new Map()
  for (const row of lines) {
    // Register every claimed group, even a malformed or conflicting version.
    const group = groupOf(row)
    const pairId = pairKey(group)
    if (!pairs.has(pairId)) pairs.set(pairId, { hasStock: false })
    const pair = pairs.get(pairId)
    const key = groupKey(group)
    if (!demand.has(key)) demand.set(key, { group, pair, amounts: [] })
    const entry = demand.get(key)

    const amount = quantity(own(row, 'issueQtyFinal'))
    if (!group.issueUnit) markForReview(pair, 'missing_unit')
    if (!amount) markForReview(pair, 'invalid_quantity')

    const id = JSON.stringify(LINE_ID.map(field => row[field].trim()))
    const previous = seen.get(id)
    if (previous) {
      if (previous.key !== key || previous.amount !== amount?.text) {
        markForReview(previous.pair, 'conflicting_line')
        markForReview(pair, 'conflicting_line')
      }
      continue
    }
    seen.set(id, { key, pair, amount: amount?.text })
    if (amount) entry.amounts.push(amount)
  }
  return { pairs, demand }
}

function addStock(entry, row) {
  if (own(row, 'fresh') !== true) return markForReview(entry, 'stale_stock')
  if (own(row, 'status') === 'review') {
    return markForReview(entry, firstReason(own(row, 'reason')) || 'invalid_quantity')
  }
  const netAvailable = quantity(own(row, 'netAvailable'))
  const transit = own(row, 'inTransit')
  const reason = own(row, 'inTransitReason')
  const inTransit = transit === null && TRANSIT_REASONS.includes(reason) ? { text: null, reason } : quantity(transit)
  const reserved = Object.hasOwn(row, 'reservedAlreadyDeducted') ? quantity(row.reservedAlreadyDeducted) : undefined
  if (!netAvailable || !inTransit || reserved === null) return markForReview(entry, 'invalid_quantity')
  const previous = entry.stock
  if (previous) {
    if (previous.netAvailable.text !== netAvailable.text || previous.inTransit.text !== inTransit.text
      || previous.inTransit.reason !== inTransit.reason
      || (previous.reserved && reserved && previous.reserved.text !== reserved.text)) {
      markForReview(entry, 'conflicting_stock')
    }
    // Keep any explicit reservation for comparison with later retransmissions.
    if (!reserved) return
  }
  entry.stock = { netAvailable, inTransit, reserved }
}

// The caller supplies the current lines and trusted scope/freshness evidence.
// No project allocation, unit conversion or approval state is inferred here.
function calculateStockPreparationShortage(input) {
  const reason = validateInput(input)
  if (reason) return review(reason)

  const { pairs, demand } = indexDemand(input.lines)
  for (const row of input.inventory) {
    const group = groupOf(row)
    const pair = pairs.get(pairKey(group))
    if (!pair) continue
    if (!group.issueUnit) {
      markForReview(pair, 'missing_unit')
      continue
    }
    pair.hasStock = true
    const entry = demand.get(groupKey(group))
    if (entry) addStock(entry, row)
  }

  const groups = []
  let reviewReason
  let lineCount = 0
  for (const key of [...demand.keys()].sort()) {
    const entry = demand.get(key)
    let issue = firstReason(entry.pair.reason, entry.reason)
    if (!issue && !entry.stock) issue = entry.pair.hasStock ? 'unit_mismatch' : 'missing_stock'
    if (issue) {
      reviewReason = firstReason(reviewReason, issue)
      groups.push({ ...entry.group, status: 'review', reason: issue })
    } else {
      // Count only distinct lines that contributed to a calculated group.
      lineCount += entry.amounts.length
      groups.push(summarize(entry, entry.stock))
    }
  }
  if (!reviewReason) return { status: 'ready', lineCount, groups }
  if (!lineCount) return review(reviewReason)
  for (const group of groups) group.status ??= 'ready'
  return { status: 'partial', lineCount, groups }
}

module.exports = { calculateStockPreparationShortage, shortageReviewReason: firstReason, shortageQuantity: quantity }

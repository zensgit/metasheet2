'use strict'

const { toDecimal, multiplyDecimals, decimalText, storableQuantity, isRounding, quantityProduct } = require('./stock-preparation-quantity.cjs')

const ROUNDING_RULES = Object.freeze(['none', 'ceil', 'floor', 'nearest', 'pack_size'])

// Unit symbols are case-sensitive (mg and Mg are different units). Blank aliases
// carry no evidence, and contradictory aliases must not be resolved by field order.
function unitSymbol(row, fields) {
  let unit = null
  for (const field of fields) {
    const value = row && row[field]
    if (value == null) continue
    if (typeof value !== 'string') return null
    const text = value.trim()
    if (!text) continue
    if (unit && unit !== text) return null
    unit = text
  }
  return unit
}

function designUnitOf(line) {
  return unitSymbol(line, ['designUnit', 'plmUnit', 'unit'])
}

function issueUnitOf(material) {
  return unitSymbol(material, ['issueUnit', 'FIssueUnit', 'unitName'])
}

function ruleMatchesUnits(rule, designUnit, issueUnit) {
  if (!designUnit || !issueUnit) return false
  return unitSymbol(rule, ['plmUnit']) === designUnit && unitSymbol(rule, ['erpIssueUnit']) === issueUnit
}

function ruleIsConfirmed(rule) {
  const design = unitSymbol(rule, ['plmUnit'])
  const issue = unitSymbol(rule, ['erpIssueUnit'])
  if (!design || !issue) return false
  const stamped = [rule.confirmedBy, rule.confirmedAt].some((value) => typeof value === 'string' && value.trim())
  if (rule.requiresConfirmation === true && !stamped) return false
  const source = typeof rule.source === 'string' ? rule.source.trim() : null
  // Older versions could persist a 1:1 system proposal across different symbols.
  // Stamping such a proposal did not establish a user-entered conversion factor.
  if (source === 'system_candidate') return design === issue && stamped
  if (design !== issue && design.toLowerCase() === issue.toLowerCase()) {
    return source === 'manual' && stamped
  }
  return true
}

function numberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function blankCell(value) {
  return value == null || (typeof value === 'string' && !value.trim())
}

// A stored factor such as 1/3 is slightly off, so 3 x 1/3 lands just beside 1.
// Treat a value within that rounding of a whole count as the whole count.
function roundIssueQuantity(value, rounding, minimum) {
  const whole = (count) => isRounding(count, Math.round(count)) ? Math.round(count) : count
  if (rounding === 'ceil') return Math.ceil(whole(value))
  if (rounding === 'floor') return Math.floor(whole(value))
  if (rounding === 'nearest') return Math.round(whole(value * 2) / 2)
  if (rounding !== 'pack_size' || !minimum) return value
  const packs = Math.ceil(whole(value / minimum))
  // An overflowing pack count holds the line.
  if (!Number.isFinite(packs)) return null
  const total = quantityProduct(packs, minimum)
  return total === null ? null : whole(total)
}

// Stored rules can predate the confirmation form. Only missing optional cells
// use its defaults. Validate a winning rule before applying it to any BOM line.
function unitConverter(rule) {
  const conversionFactor = numberOrNull(rule.conversionFactor)
  const lossRate = blankCell(rule.lossRate) ? 0 : numberOrNull(rule.lossRate)
  const minimum = blankCell(rule.minimumIssueQty) ? 0 : numberOrNull(rule.minimumIssueQty)
  const roundingCell = rule.roundingRule
  if (roundingCell != null && typeof roundingCell !== 'string') return null
  const rounding = roundingCell?.trim() || 'none'
  if (conversionFactor === null || conversionFactor <= 0 || lossRate === null || lossRate < 0
    || minimum === null || minimum < 0 || storableQuantity(minimum) === null || !ROUNDING_RULES.includes(rounding)) return null

  const loss = toDecimal(lossRate)
  const places = Math.max(0, loss.places)
  const withLoss = { units: 10n ** BigInt(places) + loss.units * 10n ** BigInt(places - loss.places), places }
  const factor = multiplyDecimals(toDecimal(conversionFactor), withLoss)
  return (value) => {
    const quantity = numberOrNull(value)
    if (!(quantity > 0) || storableQuantity(quantity) === null) return null
    const raw = multiplyDecimals(toDecimal(quantity), factor)
    const issueQtyRaw = storableQuantity(decimalText(raw))
    if (issueQtyRaw === null) return null
    const issueQtyFinal = roundIssueQuantity(issueQtyRaw, rounding, minimum)
    if (issueQtyFinal === null) return null
    return { conversionFactor, lossRate, issueQtyRaw, issueQtyFinal: Math.max(issueQtyFinal, minimum) }
  }
}

// Keep the material matcher's case-insensitive key semantics separate from units.
function identityKey(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return typeof value === 'string' ? value.trim().toLowerCase() || null : null
}

function identityAliases(values) {
  // Blank fields may fall back to an alias. A malformed field leaves a null
  // claim so a well-formed alias cannot silently replace conflicting evidence.
  return new Set(values.filter((value) => !blankCell(value)).map(identityKey))
}

function indexKeys(index, keys, entry) {
  for (const key of keys) {
    if (!key) continue
    // A second claim (including a malformed row) makes this key ambiguous in either order.
    index.set(key, index.has(key) ? null : entry)
  }
}

function createMaterialLookup(materials, { allowSingleKey = false } = {}) {
  const byInternalId = new Map()
  const byCode = new Map()
  const scopeOwners = new Map()
  for (const row of materials) {
    if (!row || row.isActive === false) continue
    const status = identityKey(row.materialStatus)
    if (status === 'inactive' || status === 'disabled') continue
    // erpMaterialId is the cache row's key, not the K3 internal ID.
    const ids = identityAliases([row.erpMaterialInternalId, row.FItemID, row.materialInternalId, row.itemId])
    const codes = identityAliases([row.erpMaterialCode, row.FNumber, row.materialCode, row.code])
    const [id] = ids
    const [code] = codes
    const active = (row.isActive == null || row.isActive === true) &&
      (blankCell(row.materialStatus) || status === 'active' || status === 'imported')
    const usable = active && id && code && ids.size === 1 && codes.size === 1
    const entry = usable ? { row, id, code } : null
    indexKeys(byInternalId, ids, entry)
    indexKeys(byCode, codes, entry)

    // Stored material scopes are untyped. A code, internal ID or cache key may
    // name the same row, but a key claimed by two rows cannot select a rule.
    for (const key of [...ids, ...codes, identityKey(row.erpMaterialId)]) {
      if (!key) continue
      if (!scopeOwners.has(key)) scopeOwners.set(key, new Set())
      scopeOwners.get(key).add(row)
    }
  }

  function findMaterial(mapping) {
    if (!mapping) return null
    const id = identityKey(mapping.erpMaterialInternalId)
    const code = identityKey(mapping.erpMaterialCode)
    if ((!id && !blankCell(mapping.erpMaterialInternalId)) || (!code && !blankCell(mapping.erpMaterialCode))) return null
    if (!allowSingleKey && (!id || !code)) return null
    const entry = id ? byInternalId.get(id) : byCode.get(code)
    if (!entry || (code && entry.code !== code)) return null
    if (byInternalId.get(entry.id) !== entry || byCode.get(entry.code) !== entry) return null
    return entry.row
  }

  return {
    findMaterial,
    matchesScope: (material, key) => Boolean(scopeOwners.get(identityKey(key))?.has(material)),
    ambiguousScope: (key) => scopeOwners.get(identityKey(key))?.size > 1,
  }
}

module.exports = {
  ROUNDING_RULES,
  blankCell,
  createMaterialLookup,
  designUnitOf,
  identityKey,
  issueUnitOf,
  numberOrNull,
  ruleIsConfirmed,
  ruleMatchesUnits,
  unitConverter,
}

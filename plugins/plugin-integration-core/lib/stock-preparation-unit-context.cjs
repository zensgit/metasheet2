'use strict'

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
    || minimum === null || minimum < 0 || !ROUNDING_RULES.includes(rounding)) return null

  return (value) => {
    const designQty = numberOrNull(value)
    if (designQty === null || designQty <= 0) return null
    const issueQtyRaw = designQty * conversionFactor * (1 + lossRate)
    if (!Number.isFinite(issueQtyRaw) || issueQtyRaw <= 0) return null
    let rounded = issueQtyRaw
    if (rounding === 'ceil') rounded = Math.ceil(issueQtyRaw)
    if (rounding === 'floor') rounded = Math.floor(issueQtyRaw)
    if (rounding === 'nearest') rounded = Math.round(issueQtyRaw)
    if (rounding === 'pack_size' && minimum > 0) rounded = Math.ceil(issueQtyRaw / minimum) * minimum
    // A valid floor can produce zero. A pack calculation can overflow even
    // when the unrounded value and the pack size are both finite.
    if (!Number.isFinite(rounded) || rounded < 0) return null
    return { designQty, conversionFactor, lossRate, issueQtyRaw, issueQtyFinal: Math.max(rounded, minimum) }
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

'use strict'

const crypto = require('node:crypto')

const {
  firstValue,
  isPlainObject,
  optionalString,
  sameText,
} = require('./stock-preparation-common.cjs')
const { VERSION_POLICIES } = require('./stock-preparation-material-match.cjs')
const {
  blankCell,
  createMaterialLookup,
  designUnitOf,
  identityKey,
  issueUnitOf,
  ruleIsConfirmed,
  ruleMatchesUnits,
  unitConverter,
} = require('./stock-preparation-unit-context.cjs')

const RULE_OUTCOMES = Object.freeze({
  REUSED: 'reused',
  CANDIDATE: 'candidate',
  HELD: 'held',
})

const HELD_REASONS = Object.freeze({
  MISSING_MAPPING: 'missing_mapping',
  MISSING_MATERIAL: 'missing_material',
  MISSING_DESIGN_UNIT: 'missing_design_unit',
  MISSING_ISSUE_UNIT: 'missing_issue_unit',
  RULE_MISSING: 'rule_missing',
  RULE_CONFLICT: 'rule_conflict',
})

const MATCH_STATUSES = Object.freeze({
  MATCHED: 'matched',
})

const UNIT_SCOPE_PRIORITIES = Object.freeze({
  material: 1,
  category: 2,
  generic: 3,
})

// The two SELECT values this module stamps on a generated candidate rule. Named constants rather than
// inline literals so the option-catalog sweep can prove they are seeded in
// stock_preparation_unit_rule_source_v1 / stock_preparation_rounding_rule_v1 — an unseeded select
// value is refused by the record validator at write time, on the customer's deployment.
const CANDIDATE_RULE_SOURCE = 'system_candidate'
const DEFAULT_ROUNDING_RULE = 'none'

class StockPreparationUnitRuleMatchError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StockPreparationUnitRuleMatchError'
    this.details = details
  }
}

function asArray(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new StockPreparationUnitRuleMatchError(`${field} must be an array`, { field })
  }
  return value
}

function normalizeRows(rows, field) {
  return asArray(rows, field).map((row, index) => {
    if (!isPlainObject(row)) {
      throw new StockPreparationUnitRuleMatchError(`${field}[${index}] must be an object`, { field: `${field}[${index}]` })
    }
    return { ...row }
  })
}

function stableHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
}

function conversionRuleIdFor(plmUnit, issueUnit, scopeType, scopeKey) {
  return `stockprep_unit_rule_${stableHash(`${plmUnit}|${issueUnit}|${scopeType}|${scopeKey || ''}`)}`
}

function drawingNoOf(line) {
  return firstValue(line, ['childDrawingNo', 'plmDrawingNo', 'componentCode'])
}

function drawingVersionOf(line) {
  return firstValue(line, ['childVersion', 'plmVersion', 'sourceVersion'])
}

function materialCategoryKeys(material) {
  return [
    material && material.materialCategory,
    material && material.erpMaterialCategory,
    material && material.materialCategoryId,
  ].map(optionalString).filter(Boolean)
}

function activeRows(rows) {
  return rows.filter((row) => row && row.isActive !== false)
}

function mappingMatchesLine(mapping, line) {
  if (!sameText(mapping.plmDrawingNo, drawingNoOf(line))) return false
  const policy = optionalString(mapping.versionPolicy) || VERSION_POLICIES.MANUAL
  if (policy === VERSION_POLICIES.DRAWING_ONLY) return true
  const mappingVersion = optionalString(mapping.plmVersion)
  const lineVersion = drawingVersionOf(line)
  if (policy === VERSION_POLICIES.DRAWING_AND_VERSION) {
    return Boolean(mappingVersion && lineVersion && sameText(mappingVersion, lineVersion))
  }
  if (policy !== VERSION_POLICIES.MANUAL) return false
  if (mappingVersion && lineVersion) return sameText(mappingVersion, lineVersion)
  return true
}

function findMapping(line, mappings) {
  const matches = activeRows(mappings).filter((mapping) => (
    mapping.matchStatus === MATCH_STATUSES.MATCHED &&
    mappingMatchesLine(mapping, line)
  ))
  if (matches.length !== 1) return null
  const [mapping] = matches
  return identityKey(mapping.erpMaterialCode) && identityKey(mapping.erpMaterialInternalId) ? mapping : null
}

function ruleMatches(rule, plmUnit, issueUnit, material, lookup) {
  if (!rule || rule.isActive === false) return false
  if (!ruleMatchesUnits(rule, plmUnit, issueUnit)) return false
  const scopeType = optionalString(rule.scopeType) || 'generic'
  const scopeKey = optionalString(rule.scopeKey)
  if (scopeType === 'generic') return true
  if (scopeType === 'material') {
    return lookup.matchesScope(material, rule.scopeKey)
  }
  if (scopeType === 'category') {
    return materialCategoryKeys(material).some((key) => scopeKey && sameText(key, scopeKey))
  }
  return false
}

function selectConfirmedRule(plmUnit, issueUnit, material, mapping, rules, lookup = createMaterialLookup([material]), lines = []) {
  const matches = activeRows(rules).filter((rule) => ruleMatches(rule, plmUnit, issueUnit, material, lookup))
  if (!matches.length) {
    // The proposed 1:1 rule would itself use the mapping's internal ID as its scope.
    const conflict = plmUnit === issueUnit && lookup.ambiguousScope(mapping.erpMaterialInternalId)
    return { rule: null, conflict }
  }
  const sorted = matches
    .map((rule) => ({ rule, priority: UNIT_SCOPE_PRIORITIES[optionalString(rule.scopeType) || 'generic'] || 99 }))
    .sort((left, right) => left.priority - right.priority)
  const bestPriority = sorted[0].priority
  const best = sorted.filter((entry) => entry.priority === bestPriority)
  if (best.length !== 1) return { rule: null, conflict: true }
  // Resolve specificity before checking approval, just as the generation engine does.
  const { rule } = best[0]
  if (optionalString(rule.scopeType) === 'material' && lookup.ambiguousScope(rule.scopeKey)) {
    return { rule: null, conflict: true }
  }
  const convert = unitConverter(rule)
  // Older previews may supply just a sample or unit metadata. Generation checks BOM depth.
  if (!ruleIsConfirmed(rule) || !convert || lines.some(line => {
    const sample = blankCell(line.totalQuantity) ? line.designQty : line.totalQuantity
    return !blankCell(sample) && !convert(sample)
  })) {
    return { rule: null, conflict: false, pending: true }
  }
  return { rule, conflict: false }
}

function contextKey(line, mapping, material) {
  return [
    drawingNoOf(line),
    drawingVersionOf(line) || '',
    designUnitOf(line) || '',
    mapping && mapping.erpMaterialInternalId,
    mapping && mapping.erpMaterialCode,
    issueUnitOf(material) || '',
  ].join('|')
}

function makeOutcome({ line, mapping, material, outcome, reason, rule }) {
  const plmUnit = designUnitOf(line)
  const issueUnit = issueUnitOf(material)
  const scopeKey = mapping && (optionalString(mapping.erpMaterialInternalId) || optionalString(mapping.erpMaterialCode))
  const candidateRule = outcome === RULE_OUTCOMES.CANDIDATE ? {
    conversionRuleId: conversionRuleIdFor(plmUnit, issueUnit, 'material', scopeKey),
    plmUnit,
    erpIssueUnit: issueUnit,
    conversionFactor: 1,
    scopeType: 'material',
    scopeKey,
    lossRate: 0,
    roundingRule: DEFAULT_ROUNDING_RULE,
    minimumIssueQty: 0,
    source: CANDIDATE_RULE_SOURCE,
    requiresConfirmation: true,
    isActive: true,
  } : undefined
  return {
    outcome,
    reason,
    contextFingerprint: `sha16:${stableHash(contextKey(line, mapping, material))}`,
    conversionRuleId: rule && rule.conversionRuleId,
    candidateRule,
  }
}

function groupUnitLines(lines) {
  const groups = new Map()
  for (const line of lines) {
    const drawing = drawingNoOf(line)
    if (!drawing) continue
    const key = `${drawing}|${drawingVersionOf(line) || ''}|${designUnitOf(line) || ''}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(line)
  }
  return groups.values()
}

function uniqueLines(lines) {
  return Array.from(groupUnitLines(lines), group => group[0])
}

function summarizeBy(rows, field) {
  const out = {}
  for (const row of rows) {
    const key = optionalString(row && row[field]) || 'unknown'
    out[key] = (out[key] || 0) + 1
  }
  return out
}

function buildValuesFreeEvidence(input, outcomes) {
  return {
    input: {
      bomSnapshotLines: input.bomSnapshotLines.length,
      materialMappings: input.materialMappings.length,
      erpMaterials: input.erpMaterials.length,
      unitConversionRules: input.unitConversionRules.length,
      uniqueUnitContexts: outcomes.length,
    },
    result: {
      outcomes: outcomes.length,
      candidateRules: outcomes.filter((row) => row.outcome === RULE_OUTCOMES.CANDIDATE).length,
      reusedRules: outcomes.filter((row) => row.outcome === RULE_OUTCOMES.REUSED).length,
      held: outcomes.filter((row) => row.outcome === RULE_OUTCOMES.HELD).length,
      byOutcome: summarizeBy(outcomes, 'outcome'),
      byReason: summarizeBy(outcomes, 'reason'),
    },
    valuesFree: true,
  }
}

function normalizeInput(input = {}) {
  return {
    bomSnapshotLines: normalizeRows(input.bomSnapshotLines, 'bomSnapshotLines'),
    materialMappings: normalizeRows(input.materialMappings, 'materialMappings'),
    erpMaterials: normalizeRows(input.erpMaterials, 'erpMaterials'),
    unitConversionRules: normalizeRows(input.unitConversionRules, 'unitConversionRules'),
  }
}

function generateUnitConversionRuleCandidates(input = {}) {
  const normalized = normalizeInput(input)
  const lookup = createMaterialLookup(normalized.erpMaterials)
  const outcomes = []
  for (const group of groupUnitLines(normalized.bomSnapshotLines)) {
    const [line] = group
    const mapping = findMapping(line, normalized.materialMappings)
    if (!mapping) {
      outcomes.push(makeOutcome({ line, outcome: RULE_OUTCOMES.HELD, reason: HELD_REASONS.MISSING_MAPPING }))
      continue
    }
    const material = lookup.findMaterial(mapping)
    if (!material) {
      outcomes.push(makeOutcome({ line, mapping, outcome: RULE_OUTCOMES.HELD, reason: HELD_REASONS.MISSING_MATERIAL }))
      continue
    }
    const plmUnit = designUnitOf(line)
    if (!plmUnit) {
      outcomes.push(makeOutcome({ line, mapping, material, outcome: RULE_OUTCOMES.HELD, reason: HELD_REASONS.MISSING_DESIGN_UNIT }))
      continue
    }
    const issueUnit = issueUnitOf(material)
    if (!issueUnit) {
      outcomes.push(makeOutcome({ line, mapping, material, outcome: RULE_OUTCOMES.HELD, reason: HELD_REASONS.MISSING_ISSUE_UNIT }))
      continue
    }
    const selected = selectConfirmedRule(plmUnit, issueUnit, material, mapping, normalized.unitConversionRules, lookup, group)
    if (selected.conflict) {
      outcomes.push(makeOutcome({ line, mapping, material, outcome: RULE_OUTCOMES.HELD, reason: HELD_REASONS.RULE_CONFLICT }))
      continue
    }
    if (selected.rule) {
      outcomes.push(makeOutcome({ line, mapping, material, outcome: RULE_OUTCOMES.REUSED, reason: 'confirmed_rule', rule: selected.rule }))
      continue
    }
    if (!selected.pending && plmUnit === issueUnit) {
      outcomes.push(makeOutcome({ line, mapping, material, outcome: RULE_OUTCOMES.CANDIDATE, reason: 'one_to_one_candidate' }))
      continue
    }
    outcomes.push(makeOutcome({ line, mapping, material, outcome: RULE_OUTCOMES.HELD, reason: HELD_REASONS.RULE_MISSING }))
  }
  return {
    status: outcomes.some((row) => row.outcome === RULE_OUTCOMES.HELD) ? 'held' : (outcomes.some((row) => row.outcome === RULE_OUTCOMES.CANDIDATE) ? 'pending_confirmation' : 'ready'),
    outcomes,
    candidateRules: outcomes.map((row) => row.candidateRule).filter(Boolean),
    evidence: buildValuesFreeEvidence(normalized, outcomes),
  }
}

module.exports = {
  HELD_REASONS,
  RULE_OUTCOMES,
  CANDIDATE_RULE_SOURCE,
  DEFAULT_ROUNDING_RULE,
  StockPreparationUnitRuleMatchError,
  generateUnitConversionRuleCandidates,
  __internals: {
    conversionRuleIdFor,
    findMapping,
    findMaterial: (mapping, materials) => createMaterialLookup(materials).findMaterial(mapping),
    selectConfirmedRule,
    stableHash,
    uniqueLines,
  },
}

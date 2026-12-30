'use strict'

// Slice #3767: pure unit-conversion rule candidate planning. Proposed rules
// require confirmation and no external write/read is performed.

const assert = require('node:assert/strict')
const path = require('node:path')

const {
  HELD_REASONS,
  RULE_OUTCOMES,
  StockPreparationUnitRuleMatchError,
  generateUnitConversionRuleCandidates,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-unit-rule-match.cjs'))

function line(overrides = {}) {
  return {
    snapshotLineId: 'line_alpha',
    childDrawingNo: 'DRAW-001',
    childVersion: 'A',
    designUnit: 'piece',
    ...overrides,
  }
}

function mapping(overrides = {}) {
  return {
    mappingId: 'mapping_alpha',
    plmDrawingNo: 'DRAW-001',
    plmVersion: 'A',
    erpMaterialCode: 'ERP-CODE-001',
    erpMaterialInternalId: 'ERP-INTERNAL-001',
    matchStatus: 'matched',
    isActive: true,
    ...overrides,
  }
}

function material(overrides = {}) {
  return {
    erpMaterialId: 'ERP-INTERNAL-001',
    erpMaterialCode: 'ERP-CODE-001',
    erpMaterialInternalId: 'ERP-INTERNAL-001',
    erpMaterialCategory: 'category_alpha',
    issueUnit: 'kg',
    isActive: true,
    ...overrides,
  }
}

function rule(overrides = {}) {
  return {
    conversionRuleId: 'rule_generic_alpha',
    plmUnit: 'piece',
    erpIssueUnit: 'kg',
    conversionFactor: 2,
    scopeType: 'generic',
    isActive: true,
    requiresConfirmation: false,
    ...overrides,
  }
}

function result(overrides = {}) {
  return generateUnitConversionRuleCandidates({
    bomSnapshotLines: [line()],
    materialMappings: [mapping()],
    erpMaterials: [material()],
    unitConversionRules: [rule()],
    ...overrides,
  })
}

function assertHeld(plan, reason) {
  assert.equal(plan.status, 'held')
  assert.equal(plan.outcomes[0].outcome, RULE_OUTCOMES.HELD)
  assert.equal(plan.outcomes[0].reason, reason)
  assert.equal(plan.outcomes[0].conversionRuleId, undefined)
  assert.deepEqual(plan.candidateRules, [])
}

function testUnitSymbols() {
  const input = {
    bomSnapshotLines: [line({ designUnit: 'mg' })],
    erpMaterials: [material({ issueUnit: 'Mg' })],
  }
  const exact = rule({ plmUnit: 'mg', erpIssueUnit: 'Mg', conversionFactor: 1e-9 })
  for (const unitConversionRules of [
    [],
    [{ ...exact, plmUnit: 'Mg' }],
    [{ ...exact, erpIssueUnit: 'mg' }],
    [{ ...exact, source: 'system_candidate', conversionFactor: 1, confirmedBy: 'operator' }],
    [{ ...exact, conversionFactor: 1 }],
  ]) {
    assertHeld(result({ ...input, unitConversionRules }), HELD_REASONS.RULE_MISSING)
  }
  // An explicit conversion is different from inferring equivalence from spelling.
  const manual = { ...exact, source: 'manual', requiresConfirmation: true, confirmedBy: 'operator' }
  assert.equal(result({ ...input, unitConversionRules: [manual] }).status, 'ready')
  const trimmed = result({
    bomSnapshotLines: [line({ designUnit: ' mg ' })],
    erpMaterials: [material({ issueUnit: 'mg' })],
    unitConversionRules: [],
  })
  assert.equal(trimmed.status, 'pending_confirmation')
  assert.equal(trimmed.candidateRules[0].plmUnit, 'mg')
  assert.equal(trimmed.candidateRules[0].erpIssueUnit, 'mg')
}

function testConfirmationContext() {
  const strict = mapping({ versionPolicy: 'drawing_and_version' })
  for (const materialMappings of [
    [mapping({ versionPolicy: 'category_rule' })],
    [mapping({ versionPolicy: 'unknown' })],
    [{ ...strict, plmVersion: undefined }],
    [mapping({ erpMaterialCode: undefined })],
    [mapping({ erpMaterialInternalId: undefined })],
    [mapping({ erpMaterialInternalId: false })],
    [mapping(), mapping({ mappingId: 'duplicate' })],
  ]) {
    assertHeld(result({ materialMappings }), HELD_REASONS.MISSING_MAPPING)
  }
  assertHeld(result({
    materialMappings: [strict],
    bomSnapshotLines: [line({ childVersion: null })],
  }), HELD_REASONS.MISSING_MAPPING)
  assert.equal(result({
    materialMappings: [mapping({ versionPolicy: 'drawing_only', plmVersion: 'old' })],
  }).status, 'ready')

  // A more specific rule pending confirmation also blocks a generic fallback at generation time.
  const pending = rule({ scopeType: 'material', scopeKey: 'ERP-CODE-001', requiresConfirmation: true })
  for (const unitConversionRules of [[pending, rule()], [rule(), pending]]) {
    assertHeld(result({ unitConversionRules }), HELD_REASONS.RULE_MISSING)
  }
  assert.equal(result({ unitConversionRules: [rule(), { ...pending, confirmedBy: 'operator' }] }).status, 'ready')

  const specific = rule({ scopeType: 'material', scopeKey: 'ERP-CODE-001' })
  for (const conversionFactor of [undefined, null, '', '   ', 'bad', false, 0, -1, NaN, Infinity, '1e999']) {
    const invalid = { ...specific, conversionFactor }
    for (const unitConversionRules of [[invalid, rule()], [rule(), invalid]]) {
      assertHeld(result({ unitConversionRules }), HELD_REASONS.RULE_MISSING)
    }
    // A broken same-unit rule must not trigger a fresh 1:1 proposal either.
    assertHeld(result({
      erpMaterials: [material({ issueUnit: 'piece' })],
      unitConversionRules: [{ ...invalid, erpIssueUnit: 'piece' }],
    }), HELD_REASONS.RULE_MISSING)
  }
  assert.equal(result({ unitConversionRules: [{ ...specific, conversionFactor: ' 2.5 ' }] }).status, 'ready')
  for (const change of [{ plmUnit: null }, { erpIssueUnit: false }]) {
    assertHeld(result({ unitConversionRules: [rule(change)] }), HELD_REASONS.RULE_MISSING)
  }
}

function testStoredConversionQuantities() {
  const specific = rule({ scopeType: 'material', scopeKey: 'ERP-CODE-001' })
  for (const change of [
    { lossRate: -1.5 }, { lossRate: 'bad' }, { lossRate: false }, { lossRate: Infinity },
    { minimumIssueQty: '-1' }, { minimumIssueQty: true }, { minimumIssueQty: '1e999' },
    { roundingRule: 'unknown' }, { roundingRule: 1 },
  ]) {
    const invalid = { ...specific, ...change }
    // No fallback to a generic rule or to a fresh 1:1 proposal for a broken stored rule.
    for (const unitConversionRules of [[invalid, rule()], [rule(), invalid]]) {
      assertHeld(result({ unitConversionRules }), HELD_REASONS.RULE_MISSING)
    }
    assertHeld(result({
      erpMaterials: [material({ issueUnit: 'piece' })],
      unitConversionRules: [{ ...invalid, erpIssueUnit: 'piece' }],
    }), HELD_REASONS.RULE_MISSING)
    assert.equal(result({ unitConversionRules: [rule(change), specific] }).status, 'ready')
  }
  const small = line({ designQty: '1' })
  const large = line({ snapshotLineId: 'large', designQty: 4 })
  assertHeld(result({ bomSnapshotLines: [{ ...small, totalQuantity: Number.MAX_SAFE_INTEGER }] }), HELD_REASONS.RULE_MISSING)
  assertHeld(result({ bomSnapshotLines: [line({ designQty: Number.MAX_SAFE_INTEGER, totalQuantity: ' ' })] }), HELD_REASONS.RULE_MISSING)
  assert.equal(result({ bomSnapshotLines: [line({ designQty: Number.MAX_SAFE_INTEGER, totalQuantity: 1 })] }).status, 'ready')
  for (const bomSnapshotLines of [[small, large], [large, small]]) {
    const plan = result({ bomSnapshotLines, unitConversionRules: [rule({ conversionFactor: 1e308 })] })
    assertHeld(plan, HELD_REASONS.RULE_MISSING)
    assert.equal(plan.outcomes.length, 1)
  }
  assertHeld(result({ bomSnapshotLines: [small],
    unitConversionRules: [rule({ roundingRule: 'pack_size', minimumIssueQty: 1e-310 })],
  }), HELD_REASONS.RULE_MISSING)
  for (const change of [
    { lossRate: null, minimumIssueQty: ' ', roundingRule: '' },
    { conversionFactor: '0.25', lossRate: '0.0', minimumIssueQty: '0', roundingRule: ' floor ' },
  ]) {
    assert.equal(result({ bomSnapshotLines: [small], unitConversionRules: [rule(change)] }).status, 'ready')
  }
}

function testMaterialIdentity() {
  const target = material({ erpMaterialId: 'cache-key' })
  const unrelated = material({
    erpMaterialId: 'other-cache-key',
    erpMaterialInternalId: 'OTHER-ID',
    erpMaterialCode: 'OTHER-CODE',
    issueUnit: 'piece',
  })
  const expected = result({ erpMaterials: [target, unrelated] })
  assert.equal(expected.status, 'ready')
  assert.deepEqual(result({ erpMaterials: [unrelated, target] }), expected)
  assertHeld(result({ erpMaterials: [unrelated] }), HELD_REASONS.MISSING_MATERIAL)
  for (const erpMaterials of [[target, unrelated], [unrelated, target]]) {
    assertHeld(result({ erpMaterials, unitConversionRules: [] }), HELD_REASONS.RULE_MISSING)
  }

  const idOnly = { ...target, erpMaterialCode: 'OTHER-CODE' }
  const codeOnly = { ...target, erpMaterialInternalId: 'OTHER-ID' }
  const duplicate = { ...target, erpMaterialId: 'duplicate-cache-key', issueUnit: 'piece' }
  for (const rows of [
    [idOnly], [codeOnly], [idOnly, codeOnly], [target, idOnly], [target, codeOnly],
    [target, duplicate], [target, { ...target }],
    [material({ erpMaterialInternalId: null })], // cache key is not the K3 internal ID
    [material({ erpMaterialCode: null })],
    [material({ FNumber: 'OTHER-CODE' })],
    [material({ FItemID: 'OTHER-ID' })],
    [material({ erpMaterialInternalId: false, FItemID: target.erpMaterialInternalId })],
    [material({ erpMaterialCode: [], FNumber: target.erpMaterialCode })],
    [material({ isActive: false })],
    [material({ isActive: 'false' })],
    [material({ materialStatus: 'disabled' })],
    [material({ materialStatus: 'inactive' })],
    [material({ materialStatus: false })],
  ]) {
    for (const erpMaterials of [rows, [...rows].reverse()]) {
      assertHeld(result({ erpMaterials }), HELD_REASONS.MISSING_MATERIAL)
    }
  }

  // Use the active master, even when the retired one shares the same keys.
  const retired = { ...duplicate, isActive: false }
  assert.equal(result({ erpMaterials: [retired, target] }).status, 'ready')
  const alias = { FItemID: ' ERP-INTERNAL-001 ', FNumber: 'ERP-CODE-001', FIssueUnit: ' kg ' }
  assert.equal(result({ erpMaterials: [alias] }).status, 'ready')
  assert.equal(result({
    erpMaterials: [target],
    unitConversionRules: [rule({ scopeType: 'material', scopeKey: 'cache-key' })],
  }).status, 'ready', 'a cache key is still a supported rule scope on the resolved material')
  assertHeld(result({ erpMaterials: [material({ FIssueUnit: 'Kg' })] }), HELD_REASONS.MISSING_ISSUE_UNIT)
  assertHeld(result({ bomSnapshotLines: [line({ unit: 'Piece' })] }), HELD_REASONS.MISSING_DESIGN_UNIT)
}

function testMaterialScopes() {
  const target = material({ erpMaterialId: 'cache-key' })
  const other = { erpMaterialId: 'row-2', erpMaterialCode: 'other-code', erpMaterialInternalId: 'other-id', issueUnit: 'kg' }
  // The persisted material scope is untyped: it may name any of these three keys.
  for (const [scopeKey, collision] of [
    [target.erpMaterialCode, { ...other, erpMaterialInternalId: target.erpMaterialCode }],
    [target.erpMaterialInternalId, { ...other, erpMaterialId: target.erpMaterialInternalId }],
    [target.erpMaterialId, { ...other, erpMaterialCode: target.erpMaterialId }],
  ]) {
    const scoped = rule({ scopeType: 'material', scopeKey })
    for (const erpMaterials of [[target, collision], [collision, target]]) {
      assertHeld(result({ erpMaterials, unitConversionRules: [rule(), scoped] }), HELD_REASONS.RULE_CONFLICT)
      assert.equal(result({ erpMaterials }).status, 'ready', 'unrelated generic scopes still work')
    }
    assert.equal(result({ erpMaterials: [target, { ...collision, isActive: false }], unitConversionRules: [scoped] }).status, 'ready')
  }
  assertHeld(result({
    erpMaterials: [{ ...target, issueUnit: 'piece' }, { ...other, erpMaterialCode: target.erpMaterialInternalId }],
    unitConversionRules: [],
  }), HELD_REASONS.RULE_CONFLICT)
}

function main() {
  testUnitSymbols()
  testMaterialIdentity()
  testConfirmationContext()
  testStoredConversionQuantities()
  testMaterialScopes()
  const reused = result({
    unitConversionRules: [
      rule({ conversionRuleId: 'rule_generic', conversionFactor: 2, scopeType: 'generic' }),
      rule({ conversionRuleId: 'rule_category', conversionFactor: 3, scopeType: 'category', scopeKey: 'category_alpha' }),
      rule({ conversionRuleId: 'rule_material', conversionFactor: 4, scopeType: 'material', scopeKey: 'ERP-INTERNAL-001' }),
    ],
  })
  assert.equal(reused.status, 'ready')
  assert.equal(reused.outcomes.length, 1)
  assert.equal(reused.outcomes[0].outcome, RULE_OUTCOMES.REUSED)
  assert.equal(reused.outcomes[0].conversionRuleId, 'rule_material', 'material rule has highest priority')
  assert.equal(reused.candidateRules.length, 0)

  const oneToOne = result({
    erpMaterials: [material({ issueUnit: 'piece' })],
    unitConversionRules: [],
  })
  assert.equal(oneToOne.status, 'pending_confirmation')
  assert.equal(oneToOne.outcomes[0].outcome, RULE_OUTCOMES.CANDIDATE)
  assert.equal(oneToOne.outcomes[0].reason, 'one_to_one_candidate')
  assert.equal(oneToOne.candidateRules.length, 1)
  assert.equal(oneToOne.candidateRules[0].conversionFactor, 1)
  assert.equal(oneToOne.candidateRules[0].requiresConfirmation, true)
  assert.equal(oneToOne.candidateRules[0].scopeType, 'material')

  const conflict = result({
    unitConversionRules: [
      rule({ conversionRuleId: 'rule_material_a', scopeType: 'material', scopeKey: 'ERP-INTERNAL-001' }),
      rule({ conversionRuleId: 'rule_material_b', scopeType: 'material', scopeKey: 'ERP-INTERNAL-001' }),
    ],
  })
  assert.equal(conflict.status, 'held')
  assert.equal(conflict.outcomes[0].outcome, RULE_OUTCOMES.HELD)
  assert.equal(conflict.outcomes[0].reason, HELD_REASONS.RULE_CONFLICT)

  assert.equal(result({ materialMappings: [] }).outcomes[0].reason, HELD_REASONS.MISSING_MAPPING)
  assert.equal(result({ erpMaterials: [] }).outcomes[0].reason, HELD_REASONS.MISSING_MATERIAL)
  assert.equal(result({ bomSnapshotLines: [line({ designUnit: '' })] }).outcomes[0].reason, HELD_REASONS.MISSING_DESIGN_UNIT)
  assert.equal(result({ erpMaterials: [material({ issueUnit: '' })] }).outcomes[0].reason, HELD_REASONS.MISSING_ISSUE_UNIT)
  assert.equal(result({ unitConversionRules: [] }).outcomes[0].reason, HELD_REASONS.RULE_MISSING)

  const duplicateContexts = result({
    bomSnapshotLines: [line(), line({ snapshotLineId: 'line_beta' })],
  })
  assert.equal(duplicateContexts.outcomes.length, 1, 'same drawing/version/unit context is planned once')

  const evidenceText = JSON.stringify(reused.evidence)
  for (const rawValue of ['DRAW-001', 'ERP-CODE-001', 'ERP-INTERNAL-001', 'category_alpha', 'rule_material']) {
    assert.equal(evidenceText.includes(rawValue), false, `evidence omits row value ${rawValue}`)
  }
  assert.deepEqual(reused.evidence.result.byOutcome, { reused: 1 })
  assert.deepEqual(reused.evidence.result.byReason, { confirmed_rule: 1 })

  assert.throws(
    () => generateUnitConversionRuleCandidates({ bomSnapshotLines: {}, materialMappings: [] }),
    StockPreparationUnitRuleMatchError,
    'array contract is enforced',
  )

  console.log('stock-preparation-unit-rule-match.test.cjs OK')
}

main()

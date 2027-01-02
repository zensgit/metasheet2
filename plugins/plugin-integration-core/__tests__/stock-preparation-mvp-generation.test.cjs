'use strict'

// Slice #3754: manual/imported stock-preparation MVP generation.
// Pure service test only: no PLM live sync, no K3/ERP write, no raw SQL.

const assert = require('node:assert/strict')
const path = require('node:path')
const { normalizeStockPreparationReadonlyIntake } = require('../lib/stock-preparation-readonly-intake.cjs')

const {
  EXCEPTION_TYPES,
  MATERIAL_MATCH_STATUSES,
  PREP_STATUSES,
  UNIT_STATUSES,
  VERSION_POLICIES,
  StockPreparationMvpGenerationError,
  generateStockPreparationMvp,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-mvp-generation.cjs'))

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function baseInput(overrides = {}) {
  const input = {
    projectId: 'project_alpha',
    snapshotBatchId: 'batch_alpha',
    runId: 'run_alpha',
    bomSnapshotLines: [
      {
        snapshotLineId: 'snapshot_line_1',
        childDrawingNo: 'child_drawing_alpha',
        childVersion: 'A',
        pathKey: '["root"]',
        designQty: 2,
        designUnit: 'piece',
      },
    ],
    erpMaterials: [
      {
        erpMaterialId: 'erp_internal_alpha',
        erpMaterialCode: 'erp_code_alpha',
        erpMaterialInternalId: 'erp_internal_alpha',
        erpMaterialCategory: 'category_alpha',
        issueUnit: 'kg',
      },
    ],
    materialMappings: [
      {
        mappingId: 'mapping_alpha',
        plmDrawingNo: 'child_drawing_alpha',
        plmVersion: 'A',
        erpMaterialCode: 'erp_code_alpha',
        erpMaterialInternalId: 'erp_internal_alpha',
        versionPolicy: VERSION_POLICIES.DRAWING_AND_VERSION,
        matchStatus: MATERIAL_MATCH_STATUSES.MATCHED,
        isActive: true,
      },
    ],
    unitConversionRules: [
      {
        conversionRuleId: 'rule_alpha',
        plmUnit: 'piece',
        erpIssueUnit: 'kg',
        conversionFactor: 1.5,
        lossRate: 0.1,
        roundingRule: 'ceil',
        minimumIssueQty: 1,
        scopeType: 'material',
        scopeKey: 'erp_internal_alpha',
        isActive: true,
      },
    ],
  }
  return {
    ...input,
    ...overrides,
  }
}

function generate(overrides = {}) {
  return generateStockPreparationMvp(baseInput(overrides))
}

function exceptionTypes(result) {
  return result.exceptions.map((entry) => entry.exceptionType)
}

function assertSingleException(result, type) {
  assert.equal(result.lines.length, 0, 'no stock-preparation line is generated')
  assert.equal(result.exceptions.length, 1, 'one blocking exception is generated')
  assert.deepEqual(exceptionTypes(result), [type])
  assert.equal(result.exceptions[0].status, 'open')
  assert.equal(result.exceptions[0].severity, 'blocking')
  assert.match(result.exceptions[0].exceptionId, /^stockprep_exception_/)
}

function testUnitEvidence() {
  const fixture = baseInput()
  const line = { ...fixture.bomSnapshotLines[0], designUnit: 'mg' }
  const material = { ...fixture.erpMaterials[0], issueUnit: 'Mg' }
  const rule = {
    ...fixture.unitConversionRules[0],
    plmUnit: 'mg', erpIssueUnit: 'Mg', conversionFactor: 1e-9,
    requiresConfirmation: true, confirmedBy: 'operator', source: 'manual',
  }
  const input = { bomSnapshotLines: [line], erpMaterials: [material], unitConversionRules: [rule] }
  for (const change of [
    { plmUnit: 'Mg' },
    { erpIssueUnit: 'mg' },
    { plmUnit: undefined },
    { erpIssueUnit: null },
    { erpIssueUnit: false },
    { source: 'system_candidate', conversionFactor: 1 },
    { source: undefined, confirmedBy: undefined, requiresConfirmation: false },
  ]) {
    assertSingleException(generate({ ...input, unitConversionRules: [{ ...rule, ...change }] }), EXCEPTION_TYPES.UNIT_MISSING)
  }
  const converted = generate(input)
  assert.equal(converted.status, 'ready', 'an explicitly confirmed conversion for this exact pair still works')
  assert.equal(converted.lines[0].conversionFactor, 1e-9)

  for (const issueUnit of [null, '', '  ', false]) {
    assertSingleException(generate({ ...input, erpMaterials: [{ ...material, issueUnit }] }), EXCEPTION_TYPES.UNIT_MISSING)
  }
  assertSingleException(generate({ ...input, erpMaterials: [{ ...material, FIssueUnit: 'mg' }] }), EXCEPTION_TYPES.UNIT_MISSING)
  assertSingleException(generate({ ...input, bomSnapshotLines: [{ ...line, designUnit: null }] }), EXCEPTION_TYPES.UNIT_MISSING)

  const generic = { ...rule, scopeType: 'generic', scopeKey: undefined }
  for (const conversionFactor of [null, 'bad', false, 0, -1, NaN, Infinity, '1e999']) {
    assertSingleException(generate({
      ...input, unitConversionRules: [generic, { ...rule, conversionFactor }],
    }), EXCEPTION_TYPES.INVALID_QTY)
  }
  assert.equal(generate({ ...input, unitConversionRules: [{ ...rule, conversionFactor: ' 2.5 ' }] }).lines[0].conversionFactor, 2.5)
}

function testStoredConversionQuantities() {
  const [specific] = baseInput().unitConversionRules
  const generic = { ...specific, scopeType: 'generic', scopeKey: undefined }
  for (const change of [
    { lossRate: -1.5 }, { lossRate: '-0.1' }, { lossRate: 'bad' }, { lossRate: false }, { lossRate: Infinity },
    { minimumIssueQty: '-1' }, { minimumIssueQty: true }, { minimumIssueQty: NaN }, { minimumIssueQty: '1e999' },
    { roundingRule: 'unknown' }, { roundingRule: false }, { roundingRule: ['ceil'] },
    { conversionFactor: '1e308' }, { lossRate: 1e308 }, { roundingRule: 'pack_size', minimumIssueQty: 1e-310 },
  ]) {
    assertSingleException(generate({ unitConversionRules: [generic, { ...specific, ...change }] }), EXCEPTION_TYPES.INVALID_QTY)
    assert.equal(generate({ unitConversionRules: [{ ...generic, ...change }, specific] }).status, 'ready')
  }
  for (const blank of [undefined, null, '', '  ']) {
    const [line] = generate({ unitConversionRules: [{ ...specific, lossRate: blank, minimumIssueQty: blank, roundingRule: blank }] }).lines
    assert.deepEqual([line.lossRate, line.issueQtyRaw, line.issueQtyFinal], [0, 3, 3])
  }
  for (const [roundingRule, minimumIssueQty, expected] of [
    ['none', '0', 0.5], [' floor ', 0, 0], ['ceil', 0, 1], ['nearest', 0, 1], ['pack_size', '0.4', 0.8],
    ['pack_size', 0, 0.5], ['floor', '0.1', 0.1],
  ]) {
    const [line] = generate({ unitConversionRules: [{ ...specific, conversionFactor: ' 0.2 ', lossRate: '0.25', minimumIssueQty, roundingRule }] }).lines
    assert.deepEqual([line.issueQtyRaw, line.issueQtyFinal], [0.5, expected])
  }
}

function testErpMaterialResolution() {
  const fixture = baseInput()
  const [mapping] = fixture.materialMappings
  const [rule] = fixture.unitConversionRules
  const target = { ...fixture.erpMaterials[0], erpMaterialId: 'cache-key' }
  const other = { erpMaterialId: 'other-cache', erpMaterialCode: 'other-code', erpMaterialInternalId: 'other-id', issueUnit: 'piece' }
  const idOnly = { ...other, erpMaterialInternalId: target.erpMaterialInternalId }
  const codeOnly = { ...other, erpMaterialCode: target.erpMaterialCode }
  const duplicate = { ...target, erpMaterialId: 'duplicate', issueUnit: 'piece' }
  for (const rows of [
    [idOnly], [codeOnly], [idOnly, codeOnly], [target, idOnly], [target, codeOnly], [target, duplicate],
    [{ ...target, erpMaterialInternalId: null }],
    [{ ...other, erpMaterialId: target.erpMaterialInternalId }],
    [{ ...target, erpMaterialCode: null }],
    [{ ...target, isActive: false }], [{ ...target, materialStatus: 'disabled' }],
  ]) {
    for (const erpMaterials of [rows, [...rows].reverse()]) {
      assertSingleException(generate({ erpMaterials }), EXCEPTION_TYPES.MISSING_MATERIAL_MASTER)
    }
  }
  const expected = generate({ erpMaterials: [target, other] })
  assert.equal(expected.status, 'ready')
  assert.deepEqual(generate({ erpMaterials: [other, target] }), expected)

  // A legacy code-only mapping can still refresh its line, but a duplicated code cannot.
  const legacy = {
    materialMappings: [{ ...mapping, erpMaterialInternalId: null }],
    unitConversionRules: [{ ...rule, scopeType: 'generic', scopeKey: undefined }],
  }
  assert.equal(generate({ ...legacy, erpMaterials: [target] }).status, 'ready')
  assertSingleException(generate({ ...legacy, erpMaterials: [target, codeOnly] }), EXCEPTION_TYPES.MISSING_MATERIAL_MASTER)
  for (const badKey of [false, true, {}, [], NaN, Infinity]) {
    for (const field of ['erpMaterialCode', 'erpMaterialInternalId']) {
      assertSingleException(generate({
        ...legacy, materialMappings: [{ ...mapping, [field]: badKey }],
      }), EXCEPTION_TYPES.MISSING_MATERIAL_MASTER)
    }
  }
  const pendingById = { ...rule, requiresConfirmation: true }
  assertSingleException(generate({
    ...legacy, unitConversionRules: [...legacy.unitConversionRules, pendingById],
  }), EXCEPTION_TYPES.UNIT_MISSING)
  for (const [scopeKey, collision] of [
    [target.erpMaterialCode, { ...other, erpMaterialInternalId: target.erpMaterialCode }],
    [target.erpMaterialInternalId, { ...other, erpMaterialId: target.erpMaterialInternalId }],
    [target.erpMaterialId, { ...other, erpMaterialCode: target.erpMaterialId }],
  ]) {
    const scoped = { ...rule, scopeKey }
    for (const erpMaterials of [[target, collision], [collision, target]]) {
      assertSingleException(generate({
        erpMaterials, unitConversionRules: [scoped, ...legacy.unitConversionRules],
      }), EXCEPTION_TYPES.UNIT_CONFLICT)
    }
  }
}

function testIssueTotals() {
  const fixture = baseInput()
  const [base] = fixture.bomSnapshotLines
  const issue = (...bomSnapshotLines) => generate({ bomSnapshotLines })
  const [imported] = normalizeStockPreparationReadonlyIntake({
    snapshotBatchId: fixture.snapshotBatchId,
    plmBomLines: [{ ...base, projectId: fixture.projectId, pathKey: 'import', designQty: undefined, quantity: '2' }],
  }).bomSnapshotLines
  const top = { ...base, snapshotLineId: 'top', bomLevel: '1' }
  for (const line of [imported, top, { ...base, pathKey: undefined }, { ...base, totalQuantity: '  ' },
    { ...top, pathKey: '{"path":["a"]}', totalQuantity: null }]) {
    assert.deepEqual(issue(line).lines.map(row => [row.designQty, row.issueQtyRaw, row.issueQtyFinal]), [[2, 3.3, 4]])
  }
  for (const child of [
    { parentDrawingNo: 'A' }, { bomLevel: 2 }, { pathKey: '["a","b"]' },
    { pathKey: '{"path":["a","b"]}' }, { pathKey: ['a', 'b'] },
  ]) {
    const result = issue({ ...base, ...child }, top)
    assert.deepEqual(result.lines.map(row => row.snapshotLineId), ['top'])
    assert.deepEqual(exceptionTypes(result), [EXCEPTION_TYPES.INVALID_QTY])
    assert.match(result.exceptions[0].message, /来源.*下级.*总用量.*展开 BOM.*source.*child.*expand/i)
  }
  for (const totalQuantity of [false, 0, '0', -1, Infinity, 'bad', 2 ** 53]) {
    const result = issue({ ...base, totalQuantity })
    assertSingleException(result, EXCEPTION_TYPES.INVALID_QTY)
    assert.match(result.exceptions[0].message, /核对数量和.*换算规则.*check.*quantity.*conversion rule/i)
  }
  const child = { ...base, parentDrawingNo: 'A', totalQuantity: '6' }
  const [converted] = issue(child).lines
  assert.deepEqual([converted.designQty, converted.issueQtyRaw, converted.issueQtyFinal], [2, 9.9, 10])
  assert.equal(issue({ ...child, designQty: null }).status, 'ready')
  const parent = { ...top, bomLevel: 0, pathKey: '["A"]', designQty: 3, totalQuantity: 3 }
  const stored = { ...base, parentDrawingNo: parent.childDrawingNo, pathKey: '["A","B"]', designQty: 0.1, totalQuantity: 3 * 0.1 }
  const result = generate({
    bomSnapshotLines: [parent, stored],
    unitConversionRules: [{ ...fixture.unitConversionRules[0], conversionFactor: 1, lossRate: 0, roundingRule: 'pack_size', minimumIssueQty: 0.1 }],
  })
  assert.equal(result.lines[1].issueQtyRaw, stored.totalQuantity, 'use the stored total without replaying the path')
  assert.equal(result.lines[1].issueQtyFinal, 0.3, 'the stored value equals three packs at binary precision')
}

function testSlashPathsWithoutLevels() {
  const { bomSnapshotLines: [line] } = baseInput()
  const row = (pathKey) => ({ ...line, snapshotLineId: pathKey, pathKey, parentDrawingNo: undefined, bomLevel: undefined, totalQuantity: undefined })
  // '11' is not below '1', and 'X/9' has no parent row here.
  const result = generate({ bomSnapshotLines: ['1', '11', '1/2', 'X/9'].map(row) })
  assert.deepEqual(result.lines.map((entry) => entry.snapshotLineId), ['1', '11', 'X/9'])
  assert.deepEqual(result.exceptions.map((entry) => [entry.snapshotLineId, entry.exceptionType]), [['1/2', 'invalid_qty']])
}

function testRoundingBoundaries() {
  const { bomSnapshotLines: [line], unitConversionRules: [rule] } = baseInput()
  for (const [totalQuantity, conversionFactor, lossRate, roundingRule, minimumIssueQty, expected] of [
    [3, 1 / 3, 0, 'floor', 0, 1], [3, 1 / 6, 0, 'nearest', 0, 1], [1, 1, 0, 'pack_size', 1 / 3, 1],
    [30, 1 / 3, 0.1, 'floor', 0, 11], [30, 0.333333333333, 0.1, 'floor', 0, 10],
    [9, 1 / 3, 0, 'pack_size', 1 / 6, 3], [15, 1 / 3, 0, 'pack_size', 1 / 14, 5],
    [49, 1 / 49, 0, 'floor', 0, 1], [3, 0.333333333333, 0, 'floor', 0, 0],
    [0.999999999999, 1, 0, 'floor', 0, 0], [0.499999999999, 1, 0, 'nearest', 0, 0],
    [0.300000000001, 1, 0, 'pack_size', 0.1, 0.4], [0.07, 1, 0, 'pack_size', 0.01, 0.07],
    [0.29, 100, 0, 'floor', 0, 29], [100, 1, 0.1, 'ceil', 0, 110], [0.1, 0.2, 0, 'none', 0, 0.02],
    [0.6, 1.5, 0.1, 'pack_size', 0.3, 1.2],
  ]) {
    const result = generate({
      bomSnapshotLines: [{ ...line, totalQuantity }],
      unitConversionRules: [{ ...rule, conversionFactor, lossRate, roundingRule, minimumIssueQty }],
    })
    assert.equal(result.lines[0].issueQtyFinal, expected, [totalQuantity, conversionFactor, roundingRule].join(' '))
  }
}

function main() {
  testSlashPathsWithoutLevels()
  testRoundingBoundaries()
  testIssueTotals()
  testUnitEvidence()
  testStoredConversionQuantities()
  testErpMaterialResolution()
  const happy = generate()
  assert.equal(happy.status, 'ready')
  assert.equal(happy.lines.length, 1)
  assert.equal(happy.exceptions.length, 0)
  const line = happy.lines[0]
  assert.match(line.stockPrepLineId, /^stockprep_line_/)
  assert.equal(line.prepStatus, PREP_STATUSES.DRAFT)
  assert.equal(line.mappingStatus, MATERIAL_MATCH_STATUSES.MATCHED)
  assert.equal(line.unitStatus, UNIT_STATUSES.CONVERTED)
  assert.equal(line.designQty, 2)
  assert.equal(line.designUnit, 'piece')
  assert.equal(line.conversionFactor, 1.5)
  assert.equal(line.lossRate, 0.1)
  assert.ok(Math.abs(line.issueQtyRaw - 3.3) < 0.000001)
  assert.equal(line.issueQtyFinal, 4)
  assert.equal(line.issueUnit, 'kg')
  assert.equal(happy.evidence.valuesFree, true)
  assert.deepEqual(happy.evidence.input, {
    bomSnapshotLines: 1,
    erpMaterials: 1,
    materialMappings: 1,
    unitConversionRules: 1,
    existingStockPreparationLines: 0,
  })
  assert.deepEqual(happy.evidence.result.byPrepStatus, { draft: 1 })
  assert.deepEqual(happy.evidence.result.byMappingStatus, { matched: 1 })
  assert.deepEqual(happy.evidence.result.byUnitStatus, { converted: 1 })
  const evidenceText = JSON.stringify(happy.evidence)
  for (const rawValue of ['project_alpha', 'child_drawing_alpha', 'erp_code_alpha', 'snapshot_line_1']) {
    assert.equal(evidenceText.includes(rawValue), false, `evidence omits row value ${rawValue}`)
  }

  assertSingleException(generate({ materialMappings: [] }), EXCEPTION_TYPES.MISSING_MAPPING)

  assertSingleException(generate({
    materialMappings: [
      ...clone(baseInput().materialMappings),
      {
        mappingId: 'mapping_beta',
        plmDrawingNo: 'child_drawing_alpha',
        plmVersion: 'A',
        erpMaterialCode: 'erp_code_beta',
        erpMaterialInternalId: 'erp_internal_beta',
        versionPolicy: VERSION_POLICIES.DRAWING_AND_VERSION,
        matchStatus: MATERIAL_MATCH_STATUSES.MATCHED,
        isActive: true,
      },
    ],
  }), EXCEPTION_TYPES.MULTI_CANDIDATE)

  assertSingleException(generate({
    materialMappings: [
      {
        ...clone(baseInput().materialMappings[0]),
        plmVersion: 'B',
      },
    ],
  }), EXCEPTION_TYPES.VERSION_CONFLICT)

  // OD2 round-1 fail-closed (#4391 doctrine: stored approved rows are not trusted): a stored
  // mapping row carrying an UNIMPLEMENTED versionPolicy — the reserved CATEGORY_RULE and junk
  // alike, the guard is allowlist-shaped — NEVER auto-matches. The OLD tail heuristic matched it
  // on drawing alone whenever a version was absent (silently generating a draft line); now the
  // line degrades to the visible missing_mapping (HELD) exception, and a version mismatch under
  // such a policy is missing_mapping too — never version_conflict.
  for (const unimplementedPolicy of [VERSION_POLICIES.CATEGORY_RULE, 'totally_bogus']) {
    assertSingleException(generate({
      materialMappings: [
        {
          ...clone(baseInput().materialMappings[0]),
          plmVersion: undefined,
          versionPolicy: unimplementedPolicy,
        },
      ],
    }), EXCEPTION_TYPES.MISSING_MAPPING)
    assertSingleException(generate({
      materialMappings: [
        {
          ...clone(baseInput().materialMappings[0]),
          plmVersion: 'B',
          versionPolicy: unimplementedPolicy,
        },
      ],
    }), EXCEPTION_TYPES.MISSING_MAPPING)
    // Round 2 (guard ordering): a stored matchStatus='version_conflict' must not FORCE the
    // version_conflict exception either — the policy guard runs BEFORE the stored-status
    // short-circuit, so the row never participates and the line degrades to missing_mapping.
    assertSingleException(generate({
      materialMappings: [
        {
          ...clone(baseInput().materialMappings[0]),
          versionPolicy: unimplementedPolicy,
          matchStatus: MATERIAL_MATCH_STATUSES.VERSION_CONFLICT,
        },
      ],
    }), EXCEPTION_TYPES.MISSING_MAPPING)
  }

  assertSingleException(generate({ erpMaterials: [] }), EXCEPTION_TYPES.MISSING_MATERIAL_MASTER)

  assertSingleException(generate({ unitConversionRules: [] }), EXCEPTION_TYPES.UNIT_MISSING)

  // Review P2 (series review 2026-07-07): the requiresConfirmation guard was untested — an
  // UNCONFIRMED unit rule (requiresConfirmation=true, no confirmedBy/confirmedAt) must surface as a
  // UNIT_MISSING exception, never silently generate a draft line (design line 38).
  assertSingleException(generate({
    unitConversionRules: [
      {
        ...clone(baseInput().unitConversionRules[0]),
        conversionRuleId: 'rule_unconfirmed',
        requiresConfirmation: true,
        confirmedBy: undefined,
        confirmedAt: undefined,
      },
    ],
  }), EXCEPTION_TYPES.UNIT_MISSING)

  // And the confirmed counterpart passes through (guard is about confirmation state, not the flag).
  {
    const confirmed = generate({
      unitConversionRules: [
        {
          ...clone(baseInput().unitConversionRules[0]),
          conversionRuleId: 'rule_confirmed',
          requiresConfirmation: true,
          confirmedBy: 'operator_a',
          confirmedAt: '2026-07-07T00:00:00.000Z',
        },
      ],
    })
    assert.equal(confirmed.exceptions.length, 0)
    assert.equal(confirmed.lines.length, 1)
  }

  assertSingleException(generate({
    unitConversionRules: [
      {
        ...clone(baseInput().unitConversionRules[0]),
        conversionRuleId: 'rule_conflict_1',
        scopeType: 'generic',
        scopeKey: undefined,
      },
      {
        ...clone(baseInput().unitConversionRules[0]),
        conversionRuleId: 'rule_conflict_2',
        scopeType: 'generic',
        scopeKey: undefined,
      },
    ],
  }), EXCEPTION_TYPES.UNIT_CONFLICT)

  assertSingleException(generate({
    bomSnapshotLines: [
      {
        ...clone(baseInput().bomSnapshotLines[0]),
        designQty: 0,
      },
    ],
  }), EXCEPTION_TYPES.INVALID_QTY)

  assertSingleException(generate({
    bomSnapshotLines: [
      {
        ...clone(baseInput().bomSnapshotLines[0]),
        missingChildBom: true,
      },
    ],
  }), EXCEPTION_TYPES.MISSING_CHILD_BOM)

  const first = generate()
  const second = generate({
    runId: 'run_beta',
    existingStockPreparationLines: [
      {
        stockPrepLineId: first.lines[0].stockPrepLineId,
        plannerNote: 'preserve me',
        manualApproval: 'approved',
        issueQtyFinal: 999,
        createdFromRunId: 'old_run',
      },
    ],
    humanFieldIds: ['manualApproval'],
  })
  assert.equal(second.status, 'ready')
  assert.equal(second.lines[0].stockPrepLineId, first.lines[0].stockPrepLineId, 'line id is deterministic')
  assert.equal(second.lines[0].plannerNote, 'preserve me', 'extra human field is preserved')
  assert.equal(second.lines[0].manualApproval, 'approved', 'explicit human field is preserved')
  assert.equal(second.lines[0].issueQtyFinal, 4, 'system quantity is regenerated')
  assert.equal(second.lines[0].createdFromRunId, 'run_beta', 'system run id is regenerated')

  assert.throws(
    () => generateStockPreparationMvp({ projectId: 'project_alpha', snapshotBatchId: 'batch_alpha', bomSnapshotLines: {} }),
    StockPreparationMvpGenerationError,
    'array contract is enforced',
  )

  console.log('stock-preparation-mvp-generation.test.cjs OK')
}

main()

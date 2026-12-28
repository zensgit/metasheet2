'use strict'

// #2253 C3 tests: conflict planner. Pure node test; no PLM read, no MetaSheet
// write, no route/UI, no K3. Locks add/update/skip/inactive/manual_confirm,
// human-field preservation, no pick-first, and C2 rowErrors -> manual_confirm
// without aborting good expanded rows.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  CONFIRMED_IDENTITY_UPDATE_TYPE,
  DECISIONS,
  DENORMALIZED_PLM_FIELD_IDS,
  EXISTING_ROW_RECORD_REF,
  IDENTITY_FIELD_IDS,
  StockPreparationConflictPlannerError,
  __internals,
  planStockPreparationConflicts,
  saysYesToIdentityUpdates,
  summarizeConflictPlanForEvidence,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-planner.cjs'))

const {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-templates.cjs'))

function row(overrides = {}) {
  const componentSourceId = overrides.componentSourceId || 'PART-A'
  const parentSourceId = overrides.parentSourceId === undefined ? null : overrides.parentSourceId
  const pathTokens = overrides.pathTokens || [componentSourceId]
  return {
    projectNo: 'P-001',
    idempotencyKey: JSON.stringify({
      projectNo: 'P-001',
      componentSourceId,
      parentSourceId,
      path: pathTokens,
    }),
    componentSourceId,
    parentSourceId,
    path: JSON.stringify(pathTokens),
    depth: pathTokens.length - 1,
    componentCode: `${componentSourceId}-CODE`,
    componentName: `${componentSourceId} Name`,
    material: 'Steel',
    sourceVersion: 'V1',
    rawQuantity: 2,
    totalQuantity: 2,
    active: true,
    ...overrides,
  }
}

function byDecision(plan, decision) {
  return plan.decisions.filter((entry) => entry.decision === decision)
}

function assertNoHumanFields(payload, message) {
  for (const field of ['materialType', 'blankType', 'stockPreparationStatus', 'demandDate', 'leadTimeDays', 'notes', 'procurementReply', 'warehouseConfirmation']) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, field), false, `${message}: ${field} must not be present`)
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function testAddUpdateSkipInactive() {
  const addRow = row({ componentSourceId: 'PART-ADD', pathTokens: ['PART-ADD'] })
  const updateRow = row({ componentSourceId: 'PART-UPD', pathTokens: ['PART-UPD'], rawQuantity: 5, totalQuantity: 5 })
  const skipRow = row({ componentSourceId: 'PART-SKIP', pathTokens: ['PART-SKIP'] })
  const inactiveExisting = row({ componentSourceId: 'PART-GONE', pathTokens: ['PART-GONE'] })
  const alreadyInactive = row({ componentSourceId: 'PART-OFF', pathTokens: ['PART-OFF'], active: false })
  const existingUpdate = { ...updateRow, rawQuantity: 4, totalQuantity: 4, notes: 'operator note', materialType: 'human material' }
  const existingSkip = { ...skipRow, notes: 'keep me' }

  const plan = planStockPreparationConflicts({
    expandedRows: [addRow, updateRow, skipRow],
    existingRows: [existingUpdate, existingSkip, inactiveExisting, alreadyInactive],
    runId: 'run-1',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(plan.valid, true)
  assert.deepEqual(plan.counts, {
    add: 1,
    update: 1,
    skip: 2,
    inactive: 1,
    manual_confirm: 0,
  })

  const add = byDecision(plan, DECISIONS.ADD)[0]
  assert.equal(add.idempotencyKey, addRow.idempotencyKey)
  assert.equal(add.record.lastPlmRefreshRunId, 'run-1')
  assert.equal(add.record.lastPlmRefreshDecision, DECISIONS.ADD)
  assertNoHumanFields(add.record, 'add record')

  const update = byDecision(plan, DECISIONS.UPDATE)[0]
  assert.equal(update.idempotencyKey, updateRow.idempotencyKey)
  assert.ok(update.changedFields.includes('rawQuantity'))
  assert.ok(update.changedFields.includes('totalQuantity'))
  assert.equal(update.patch.rawQuantity, 5)
  assert.equal(update.patch.lastPlmRefreshDecision, DECISIONS.UPDATE)
  assertNoHumanFields(update.patch, 'update patch')

  const inactive = byDecision(plan, DECISIONS.INACTIVE)[0]
  assert.equal(inactive.idempotencyKey, inactiveExisting.idempotencyKey)
  assert.deepEqual(inactive.patch.active, false)
  assert.equal(inactive.patch.lastPlmRefreshDecision, DECISIONS.INACTIVE)
  assertNoHumanFields(inactive.patch, 'inactive patch')

  const skipReasons = byDecision(plan, DECISIONS.SKIP).map((entry) => entry.conflictSummary.type).sort()
  assert.deepEqual(skipReasons, ['already_inactive', 'unchanged'])
}

function testRowErrorsDoNotAbortGoodRows() {
  const goodAdd = row({ componentSourceId: 'PART-GOOD', pathTokens: ['PART-GOOD'] })
  const plan = planStockPreparationConflicts({
    expandedRows: [goodAdd],
    existingRows: [],
    rowErrors: [
      { type: 'invalid_quantity', field: 'quantity', depth: 1, relation: 'child' },
    ],
    runId: 'run-2',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(plan.valid, false, 'manual_confirm makes the plan not directly applyable')
  assert.equal(plan.counts.add, 1, 'good rows still plan as add')
  assert.equal(plan.counts.manual_confirm, 1, 'C2 row error plans as manual_confirm')
  const manual = byDecision(plan, DECISIONS.MANUAL_CONFIRM)[0]
  assert.equal(manual.source, 'c2_row_error')
  assert.equal(manual.conflictSummary.type, 'invalid_quantity')
  assert.equal(manual.conflictSummary.field, 'quantity')
}

function testDuplicatesAndConflictsFailClosed() {
  const duplicate = row({ componentSourceId: 'PART-DUP', pathTokens: ['PART-DUP'] })
  const existingDuplicate = row({ componentSourceId: 'PART-EXDUP', pathTokens: ['PART-EXDUP'] })
  const lineageNext = row({ componentSourceId: 'PART-LINE', pathTokens: ['PART-LINE'] })
  const identityNext = row({ componentSourceId: 'PART-ID', pathTokens: ['PART-ID'] })

  const plan = planStockPreparationConflicts({
    expandedRows: [duplicate, { ...duplicate }, lineageNext, identityNext],
    existingRows: [
      existingDuplicate,
      { ...existingDuplicate },
      { ...lineageNext, parentSourceId: 'OTHER-PARENT' },
      { ...identityNext, componentName: 'Different Name' },
    ],
    runId: 'run-3',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(plan.valid, false)
  const types = byDecision(plan, DECISIONS.MANUAL_CONFIRM).map((entry) => entry.conflictSummary.type).sort()
  assert.deepEqual(types, [
    'component_identity_conflict',
    'duplicate_existing_key',
    'duplicate_expanded_key',
    'lineage_mismatch',
  ])
  assert.equal(plan.counts.add, 0, 'duplicates/conflicts do not fall through to add')
  assert.equal(plan.counts.update, 0, 'duplicates/conflicts do not fall through to update')
}

// A part that keeps its place and PLM id while its name, code, material or version changes: held, counted for the
// question, and an update only under the explicit yes.
function testConfirmedIdentityUpdates() {
  const renamed = row({ componentSourceId: 'PART-REN', pathTokens: ['PART-REN'], componentName: 'New name', sourceVersion: 'V2', rawQuantity: 7, totalQuantity: 7 })
  const recoded = row({ componentSourceId: 'PART-COD', pathTokens: ['PART-COD'], componentName: 'New name 2' })
  const moreOfIt = row({ componentSourceId: 'PART-QTY', pathTokens: ['PART-QTY'], totalQuantity: 9 })
  const gone = row({ componentSourceId: 'PART-GONE', pathTokens: ['PART-GONE'] })
  const existingRows = [
    { ...renamed, componentName: 'Old name', sourceVersion: 'V1', rawQuantity: 2, totalQuantity: 2, notes: 'typed by a person', demandDate: '2026-12-31' },
    { ...recoded, componentName: 'Old name 2' },
    { ...moreOfIt, totalQuantity: 2 },
    gone,
  ]
  const input = { expandedRows: [renamed, recoded, moreOfIt], existingRows, runId: 'run-id', plannedAt: '2026-06-04T09:00:00.000Z' }

  const held = planStockPreparationConflicts(input)
  assert.equal(held.valid, false)
  assert.deepEqual(held.counts, { add: 0, update: 1, skip: 0, inactive: 1, manual_confirm: 2 })
  assert.deepEqual(planStockPreparationConflicts({ ...input, acceptIdentityUpdates: false }), held)
  for (const notYes of ['true', 1, null]) {
    assert.deepEqual(planStockPreparationConflicts({ ...input, acceptIdentityUpdates: notYes }), held, `${notYes} is not a yes`)
  }
  const evidence = summarizeConflictPlanForEvidence(held)
  assert.deepEqual(evidence.identityChanges, { rowCount: 2, changedFieldCounts: { componentName: 2, sourceVersion: 1 }, onlyHolds: true })
  assert.equal('acceptedIdentityUpdates' in evidence, false)
  assert.equal(/Old name|New name|PART-/.test(JSON.stringify(evidence.identityChanges)), false, 'counts and field ids only')

  // The strategy that leaves PLM changes of a row alone does not turn a yes into half a row.
  for (const conflictStrategy of [undefined, { ...STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.conflictStrategy, refreshPlmSystemFields: false }]) {
    const accepted = planStockPreparationConflicts({ ...input, conflictStrategy, acceptIdentityUpdates: true })
    const refreshes = !conflictStrategy
    assert.equal(accepted.valid, true)
    assert.deepEqual(accepted.counts, { add: 0, update: refreshes ? 3 : 2, skip: refreshes ? 0 : 1, inactive: 1, manual_confirm: 0 })
    const update = byDecision(accepted, DECISIONS.UPDATE).find((entry) => entry.idempotencyKey === renamed.idempotencyKey)
    assert.deepEqual(update.changedFields.slice().sort(), ['componentName', 'rawQuantity', 'sourceVersion', 'totalQuantity'])
    assert.deepEqual([update.patch.componentName, update.patch.sourceVersion, update.patch.totalQuantity], ['New name', 'V2', 7])
    assertNoHumanFields(update.patch, 'confirmed identity update')
    assert.deepEqual(update.conflictSummary, { type: CONFIRMED_IDENTITY_UPDATE_TYPE, changedFieldCount: 4 })
    assert.deepEqual(JSON.parse(update.patch.lastPlmConflictSummary), { type: 'confirmed_identity_update', changedFields: update.changedFields })
    const acceptedEvidence = summarizeConflictPlanForEvidence(accepted)
    assert.equal(acceptedEvidence.acceptedIdentityUpdates, 2)
    assert.equal('identityChanges' in acceptedEvidence, false)
    if (!refreshes) continue
    // Apart from what the row says about itself, it is the patch an ordinary refresh of a changed row writes.
    const ordinary = byDecision(planStockPreparationConflicts({
      ...input, existingRows: [{ ...renamed, rawQuantity: 2, totalQuantity: 2 }, recoded, existingRows[2], gone],
    }), DECISIONS.UPDATE).find((entry) => entry.idempotencyKey === renamed.idempotencyKey)
    const stampless = ({ lastPlmConflictSummary, ...patch }) => patch
    assert.deepEqual(stampless(update.patch), stampless(ordinary.patch))
    const written = existingRows.slice(0, 3).map((existing) => ({ ...existing, ...byDecision(accepted, DECISIONS.UPDATE).find((entry) => entry.idempotencyKey === existing.idempotencyKey).patch }))
    assert.equal(written[0].notes, 'typed by a person')
    const next = planStockPreparationConflicts({ ...input, existingRows: written })
    assert.deepEqual([next.valid, next.counts.skip, next.counts.update], [true, 3, 0], 'the next pull has nothing left to do')
  }

  // Each of the four fields is counted under its own id.
  for (const field of IDENTITY_FIELD_IDS) {
    const next = row({ [field]: 'changed' })
    const plan = planStockPreparationConflicts({ expandedRows: [next], existingRows: [row()], runId: 'run-one', plannedAt: '2026-06-04T09:00:00.000Z' })
    assert.deepEqual(summarizeConflictPlanForEvidence(plan).identityChanges, { rowCount: 1, changedFieldCounts: { [field]: 1 }, onlyHolds: true })
  }

  // 规格 that came with the old name goes with it. One that came from anywhere else, or that cannot be told, stays.
  const nut = row({ componentSourceId: 'PART-NUT', pathTokens: ['PART-NUT'], componentName: 'Nut', nameAndSpec: 'Nut' })
  const bolt = { ...nut, componentName: 'Bolt', componentSpec: 'M8 x 20', ext_nameAndSpec: 'Bolt M8 x 20' }
  const planOf = (existing, next, extra) => planStockPreparationConflicts({ ...input, expandedRows: [next], existingRows: [existing], specificationFromName: true, ...extra })
  const clearedOf = (existing, next = nut, extra = {}) => {
    const { identityChanges } = summarizeConflictPlanForEvidence(planOf(existing, next, extra))
    const [update] = byDecision(planOf(existing, next, { ...extra, acceptIdentityUpdates: true }), DECISIONS.UPDATE)
    const cleared = update.patch.componentSpec === null
    assert.equal(identityChanges.clearedSpecCount, cleared ? 1 : undefined, 'the question says exactly what a yes does')
    return { cleared, changed: update.changedFields.slice().sort(), spec: update.patch.componentSpec }
  }
  assert.deepEqual(clearedOf(bolt), { cleared: true, changed: ['componentName', 'componentSpec'], spec: null })
  // A sheet without the column 名称及规格, or a row that nobody pulled since it was added.
  for (const full of [undefined, null, '']) {
    assert.deepEqual(clearedOf({ ...bolt, ext_nameAndSpec: full }), { cleared: true, changed: ['componentName', 'componentSpec'], spec: null })
    assert.equal(clearedOf({ ...bolt, ext_nameAndSpec: full, componentSpec: undefined }).cleared, false, 'there is nothing to empty')
  }
  for (const [why, existing, next, extra] of [
    ['typed by a person', { ...bolt, componentSpec: 'typed by a person' }],
    ['no full name on the sheet, and the name stays the same', { ...bolt, ext_nameAndSpec: undefined }, { ...nut, componentName: 'Bolt', nameAndSpec: 'Bolt', sourceVersion: 'V9' }],
    ['no full name on the sheet, and PLM sent none', { ...bolt, ext_nameAndSpec: undefined }, { ...nut, nameAndSpec: undefined }],
    ['the old full name had no such tail', { ...bolt, ext_nameAndSpec: 'Bolt' }],
    ['the deployment has a specification column of its own', bolt, nut, { specificationFromName: false }],
    ['nobody said where the specification comes from', bolt, nut, { specificationFromName: undefined }],
    ['a table without the column', bolt, nut, { template: { ...STOCK_PREPARATION_MAIN_TABLE_TEMPLATE, fields: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.filter((field) => field.id !== 'componentSpec') } }],
    ['another version under the same full name', bolt, { ...nut, componentName: 'Bolt', nameAndSpec: 'Bolt M8 x 20', sourceVersion: 'V9' }],
    ['another version, and PLM sent no name', bolt, { ...nut, componentName: undefined, nameAndSpec: undefined, sourceVersion: 'V9' }],
  ]) assert.deepEqual([clearedOf(existing, next, extra).cleared, clearedOf(existing, next, extra).spec], [false, undefined], why)
  assert.equal(clearedOf(bolt, { ...nut, nameAndSpec: 'Nut M10', spec: 'M10' }).spec, 'M10')
  // An update nobody was asked about never empties the column: under the same name the row is held as well.
  const samePlan = planOf({ ...bolt, componentName: 'Nut' }, { ...nut, totalQuantity: 9 })
  assert.deepEqual([samePlan.counts.update, summarizeConflictPlanForEvidence(samePlan).identityChanges], [0, { rowCount: 1, changedFieldCounts: { componentSpec: 1 }, clearedSpecCount: 1, onlyHolds: true }])

  // Next to any other held row the page must not ask, and that other row stays held whatever the flag says.
  const duplicate = row({ componentSourceId: 'PART-DUP', pathTokens: ['PART-DUP'] })
  const mixedInput = { ...input, expandedRows: [...input.expandedRows, duplicate, { ...duplicate }] }
  assert.equal(summarizeConflictPlanForEvidence(planStockPreparationConflicts(mixedInput)).identityChanges.onlyHolds, false)
  assert.equal(planStockPreparationConflicts({ ...mixedInput, acceptIdentityUpdates: true }).counts.manual_confirm, 1)
  const lineage = planStockPreparationConflicts({
    ...input, existingRows: [{ ...existingRows[0], parentSourceId: 'OTHER' }], expandedRows: [renamed], acceptIdentityUpdates: true,
  })
  assert.deepEqual([lineage.counts.manual_confirm, lineage.counts.update], [1, 0], 'another place is not a rename')
  const plain = summarizeConflictPlanForEvidence(planStockPreparationConflicts({ ...input, existingRows: [] }))
  assert.equal('identityChanges' in plain || 'acceptedIdentityUpdates' in plain, false, 'no such row, no new key')
}

function testMissingKeysAndStrategyGuards() {
  const plan = planStockPreparationConflicts({
    expandedRows: [{ componentSourceId: 'NO-KEY' }],
    existingRows: [{ active: true }],
    runId: 'run-4',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  assert.equal(plan.valid, false)
  assert.deepEqual(
    byDecision(plan, DECISIONS.MANUAL_CONFIRM).map((entry) => entry.conflictSummary.type).sort(),
    ['missing_existing_idempotency_key', 'missing_expanded_idempotency_key'],
  )

  assert.throws(
    () => planStockPreparationConflicts({ expandedRows: [], existingRows: [], conflictStrategy: { deleteByDefault: true } }),
    StockPreparationConflictPlannerError,
    'deleteByDefault rejected',
  )
  assert.throws(
    () => planStockPreparationConflicts({ expandedRows: [], existingRows: [], conflictStrategy: { preserveHumanFields: false } }),
    StockPreparationConflictPlannerError,
    'overwriting human fields rejected',
  )
  assert.throws(
    () => planStockPreparationConflicts({ expandedRows: [], existingRows: [], conflictStrategy: { missingFromPlmPolicy: 'delete' } }),
    StockPreparationConflictPlannerError,
    'delete missing rows rejected',
  )
  assert.throws(
    () => planStockPreparationConflicts({ expandedRows: [], existingRows: [], plannedAt: 'not-a-date' }),
    StockPreparationConflictPlannerError,
    'invalid plannedAt string rejected',
  )
  const plannedAtPlan = planStockPreparationConflicts({
    expandedRows: [],
    existingRows: [],
    plannedAt: '2026-06-04T09:00:00Z',
  })
  assert.equal(plannedAtPlan.plannedAt, '2026-06-04T09:00:00.000Z', 'valid plannedAt string is normalized')
}

function testHumanFieldWhitelistOrderIndependent() {
  const template = clone(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
  const humanFields = template.fields.filter((field) => field.ownership === 'human_preserved').reverse()
  const systemFields = template.fields.filter((field) => field.ownership !== 'human_preserved')
  template.fields = [...humanFields, ...systemFields]

  const plan = planStockPreparationConflicts({
    template,
    expandedRows: [row({ componentSourceId: 'PART-ORDER', pathTokens: ['PART-ORDER'] })],
    existingRows: [],
    runId: 'run-order',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(plan.valid, true)
  assert.equal(plan.counts.add, 1, 'same human field set is accepted even when template order changes')
  assert.equal(__internals.sameStringSet(['a', 'b', 'c'], ['a', 'a', 'b']), false, 'duplicate right-side entries are not set-equal')
}

function testPrimitiveValueComparisonFastPath() {
  assert.equal(__internals.valuesEqual(undefined, null), true, 'undefined and null retain legacy equivalence')
  assert.equal(__internals.valuesEqual(1, 1), true)
  assert.equal(__internals.valuesEqual(1, '1'), false, 'primitive comparisons stay type-sensitive')
  assert.equal(__internals.valuesEqual(true, false), false)
  assert.equal(__internals.valuesEqual({ a: 1 }, { a: 1 }), true, 'object fallback keeps structural comparison')
  assert.equal(__internals.valuesEqual(['a'], ['a']), true, 'array fallback keeps structural comparison')
}

function testTemplateTypeEquivalentValuesSkipAfterCreate() {
  const expanded = row({
    componentSourceId: 'PART-TYPE',
    parentSourceId: 0,
    pathTokens: ['ROOT', 'PART-TYPE'],
    depth: '1',
    componentCode: 1001,
    componentName: 2002,
    material: 3003,
    sourceVersion: 7,
    rawQuantity: '2',
    totalQuantity: '6',
    active: 'true',
  })
  const existing = {
    ...expanded,
    parentSourceId: '0',
    depth: 1,
    componentCode: '1001',
    componentName: '2002',
    material: '3003',
    sourceVersion: '7',
    rawQuantity: 2,
    totalQuantity: 6,
    active: true,
    lastPlmRefreshDecision: DECISIONS.ADD,
  }

  const plan = planStockPreparationConflicts({
    expandedRows: [expanded],
    existingRows: [existing],
    runId: 'run-type',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(plan.valid, true, 'type-only drift must not force manual confirmation')
  assert.deepEqual(plan.counts, {
    add: 0,
    update: 0,
    skip: 1,
    inactive: 0,
    manual_confirm: 0,
  })
  assert.deepEqual(byDecision(plan, DECISIONS.SKIP).map((entry) => entry.conflictSummary.type), ['unchanged'])
}

function testTemplateNormalizationDoesNotHideRealIdentityOrLineageConflicts() {
  const identityNext = row({
    componentSourceId: 'PART-REAL-ID',
    pathTokens: ['PART-REAL-ID'],
    componentCode: 1001,
  })
  const lineageNext = row({
    componentSourceId: 'PART-REAL-LINE',
    parentSourceId: 0,
    pathTokens: ['ROOT', 'PART-REAL-LINE'],
  })

  const plan = planStockPreparationConflicts({
    expandedRows: [identityNext, lineageNext],
    existingRows: [
      { ...identityNext, componentCode: '1002' },
      { ...lineageNext, parentSourceId: '1' },
    ],
    runId: 'run-real-conflict',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(plan.valid, false)
  assert.deepEqual(
    byDecision(plan, DECISIONS.MANUAL_CONFIRM).map((entry) => entry.conflictSummary.type).sort(),
    ['component_identity_conflict', 'lineage_mismatch'],
  )
  assert.equal(plan.counts.add, 0, 'real conflicts must not fall through to add')
  assert.equal(plan.counts.update, 0, 'real conflicts must not fall through to update')
}

function testValuesFreeEvidence() {
  const expanded = row({ componentSourceId: 'PART-SECRET', componentName: 'Widget Name', material: 'Copper' })
  const plan = planStockPreparationConflicts({
    expandedRows: [expanded],
    existingRows: [],
    runId: 'run-sensitive',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  const evidence = summarizeConflictPlanForEvidence(plan)
  const text = JSON.stringify(evidence)

  assert.equal(evidence.valid, true)
  assert.equal(evidence.counts.add, 1)
  assert.ok(!text.includes('P-001'), 'evidence must not include project value')
  assert.ok(!text.includes('PART-SECRET'), 'evidence must not include component source id')
  assert.ok(!text.includes('Widget Name'), 'evidence must not include component name')
  assert.ok(!text.includes('Copper'), 'evidence must not include material')
  assert.ok(evidence.humanPreservedFields.includes('notes'), 'evidence may include field names')
}

function testDuplicateExpandedKeyDiagnosticsValuesFree() {
  const sameParentA = row({
    idempotencyKey: 'DUP-SAME-PARENT',
    componentSourceId: 'PART-DUP-SAME-A',
    parentSourceId: 'PARENT-SAME',
    path: 'ROOT/PARENT-SAME/PART-DUP',
    pathTokens: ['ROOT', 'PARENT-SAME', 'PART-DUP'],
    componentCode: 'DUP-CODE',
    componentName: 'Duplicate Widget',
    material: 'Secret Alloy',
    totalQuantity: 2,
    sortLine: '10',
  })
  const sameParentB = {
    ...sameParentA,
    componentSourceId: 'PART-DUP-SAME-B',
    totalQuantity: 3,
    sortLine: '20',
  }
  const crossParentA = row({
    idempotencyKey: 'DUP-CROSS-PARENT',
    componentSourceId: 'PART-DUP-CROSS-A',
    parentSourceId: 'PARENT-A',
    path: 'ROOT/PARENT-A/PART-DUP',
    pathTokens: ['ROOT', 'PARENT-A', 'PART-DUP'],
    componentCode: 'CROSS-CODE',
    componentName: 'Cross Parent Widget',
    material: 'Cross Alloy',
    totalQuantity: 5,
    sourceDetailId: 'DETAIL-A',
  })
  const crossParentB = {
    ...crossParentA,
    componentSourceId: 'PART-DUP-CROSS-B',
    parentSourceId: 'PARENT-B',
    path: 'ROOT/PARENT-B/PART-DUP',
    pathTokens: ['ROOT', 'PARENT-B', 'PART-DUP'],
    sourceDetailId: 'DETAIL-B',
  }

  const plan = planStockPreparationConflicts({
    expandedRows: [sameParentA, sameParentB, crossParentA, crossParentB],
    existingRows: [],
    runId: 'run-duplicate-diagnostics',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  const evidence = summarizeConflictPlanForEvidence(plan)
  const diagnostics = evidence.duplicateExpandedKeyDiagnostics

  assert.equal(plan.valid, false)
  assert.equal(evidence.counts.manual_confirm, 2)
  assert.equal(diagnostics.conflictType, 'duplicate_expanded_key')
  assert.equal(diagnostics.groupCount, 2)
  assert.equal(diagnostics.rowCount, 4)
  assert.deepEqual(diagnostics.rowsPerGroup, [{ rowCount: 2, groups: 2 }])
  assert.equal(diagnostics.parentShapeCounts.same_parent, 1)
  assert.equal(diagnostics.parentShapeCounts.cross_parent, 1)
  assert.equal(diagnostics.quantityShapeCounts.varied, 1)
  assert.equal(diagnostics.quantityShapeCounts.all_equal, 1)
  assert.equal(diagnostics.attributeShapeCounts.all_equal, 2)
  assert.equal(diagnostics.stableDiscriminatorCounts.any, 2)
  assert.equal(diagnostics.stableDiscriminatorCounts.pathParent, 1)
  assert.equal(diagnostics.stableDiscriminatorCounts.sourceDetail, 1)
  assert.equal(diagnostics.stableDiscriminatorCounts.sortLine, 1)
  // POLICY HONESTY: allowedPolicies advertises only the policies the planner actually honours.
  // merge_quantity / select_representative / skip_selected stay in the frozen persisted vocabulary
  // (see the POLICY HONESTY section of stock-preparation-conflict-policies.test.cjs) but are never
  // offered as choices.
  assert.deepEqual(diagnostics.allowedPolicies, [
    'hold',
    'keep_multiple_rows',
    'source_correction_required',
  ])
  assert.deepEqual(diagnostics.unimplementedPolicies, [
    'merge_quantity',
    'select_representative',
    'skip_selected',
  ])
  assert.equal(diagnostics.defaultPolicy, 'hold')
  assert.equal(diagnostics.groups.length, 2)
  assert.match(diagnostics.groups[0].fingerprint, /^sha16:[a-f0-9]{16}$/)
  assert.equal(
    __internals.stableFingerprint('DUP-SAME-PARENT'),
    __internals.stableFingerprint('DUP-SAME-PARENT'),
    'collision fingerprints are deterministic',
  )

  const text = JSON.stringify(evidence)
  assert.ok(!text.includes('P-001'), 'evidence must not include project value')
  assert.ok(!text.includes('DUP-SAME-PARENT'), 'evidence must not include raw collision key')
  assert.ok(!text.includes('DUP-CROSS-PARENT'), 'evidence must not include raw collision key')
  assert.ok(!text.includes('PART-DUP'), 'evidence must not include component source ids')
  assert.ok(!text.includes('Duplicate Widget'), 'evidence must not include component names')
  assert.ok(!text.includes('Secret Alloy'), 'evidence must not include material')
  assert.ok(!text.includes('DETAIL-A'), 'evidence must not include source detail ids')
  assert.ok(!text.includes('PARENT-A'), 'evidence must not include parent ids')
  assert.ok(!text.includes('ROOT/PARENT'), 'evidence must not include paths')
}

function duplicatePolicyReviewFor(baseKey, policy = 'keep_multiple_rows', scope = 'table_scope') {
  return {
    conflictType: 'duplicate_expanded_key',
    selectedPolicies: [{
      fingerprint: __internals.stableFingerprint(baseKey),
      policy,
      scope,
    }],
  }
}

function testKeepMultipleRowsResolvesSurgically() {
  const duplicateKey = 'DUP-CROSS-PARENT-KEY'
  const duplicateA = row({
    idempotencyKey: duplicateKey,
    componentSourceId: 'PART-DUP-A',
    parentSourceId: 'PARENT-A',
    path: 'ROOT/PARENT-A/PART-DUP',
    pathTokens: ['ROOT', 'PARENT-A', 'PART-DUP'],
  })
  const duplicateB = row({
    ...duplicateA,
    idempotencyKey: duplicateKey,
    componentSourceId: 'PART-DUP-B',
    parentSourceId: 'PARENT-B',
    path: 'ROOT/PARENT-B/PART-DUP',
    pathTokens: ['ROOT', 'PARENT-B', 'PART-DUP'],
  })
  const clean = row({ componentSourceId: 'PART-CLEAN', pathTokens: ['PART-CLEAN'] })

  const plan = planStockPreparationConflicts({
    expandedRows: [duplicateA, duplicateB, clean],
    existingRows: [],
    duplicatePolicyReview: duplicatePolicyReviewFor(duplicateKey, 'keep_multiple_rows', 'table_scope'),
    runId: 'run-d3-resolve',
    plannedAt: '2026-06-07T09:00:00.000Z',
  })

  assert.equal(plan.valid, true, 'resolved duplicate groups should not leave manual_confirm')
  assert.equal(plan.counts.add, 3)
  assert.equal(plan.counts.manual_confirm, 0)
  const addKeys = byDecision(plan, DECISIONS.ADD).map((entry) => entry.idempotencyKey)
  const duplicateKeys = addKeys.filter((key) => key.startsWith(`${duplicateKey}::duplicate:pathParent:`))
  assert.equal(duplicateKeys.length, 2, 'only the duplicate group receives surgical discriminator keys')
  assert.equal(new Set(duplicateKeys).size, 2, 'resolved duplicate keys are distinct')
  assert.ok(addKeys.includes(clean.idempotencyKey), 'clean row keeps its original idempotency key')

  const resolution = summarizeConflictPlanForEvidence(plan).duplicateExpandedKeyResolution
  assert.equal(resolution.resolvedGroupCount, 1)
  assert.equal(resolution.resolvedRowCount, 2)
  assert.equal(resolution.tableScopeResolvedGroupCount, 1, 'saved table-scope policy activation is explicit')
  assert.equal(resolution.heldGroupCount, 0)
  assert.equal(resolution.resolvedPolicies[0].discriminator, 'pathParent')
  const text = JSON.stringify(resolution)
  assert.ok(!text.includes('PARENT-A'), 'resolution evidence hides parent values')
  assert.ok(!text.includes('ROOT/PARENT'), 'resolution evidence hides paths')
}

function testDuplicateResolutionEvidenceValuesFree() {
  const resolvedKey = 'DUP-RESOLVED-SECRET-KEY'
  const heldKey = 'DUP-HELD-SECRET-KEY'
  const resolvedA = row({
    idempotencyKey: resolvedKey,
    projectNo: 'PROJECT-LEAK',
    componentSourceId: 'COMP-RESOLVED-A',
    parentSourceId: 'PARENT-RESOLVED-A',
    path: 'ROOT/PARENT-RESOLVED-A/COMP-RESOLVED',
    pathTokens: ['ROOT', 'PARENT-RESOLVED-A', 'COMP-RESOLVED'],
    componentCode: 'RESOLVED-CODE',
    componentName: 'Resolved Secret Widget',
    material: 'Resolved Secret Alloy',
    sourceDetailId: 'DETAIL-RESOLVED-A',
    sortLine: 'SORT-RESOLVED-A',
  })
  const resolvedB = {
    ...resolvedA,
    componentSourceId: 'COMP-RESOLVED-B',
    parentSourceId: 'PARENT-RESOLVED-B',
    path: 'ROOT/PARENT-RESOLVED-B/COMP-RESOLVED',
    pathTokens: ['ROOT', 'PARENT-RESOLVED-B', 'COMP-RESOLVED'],
    sourceDetailId: 'DETAIL-RESOLVED-B',
    sortLine: 'SORT-RESOLVED-B',
  }
  const heldA = row({
    idempotencyKey: heldKey,
    projectNo: 'PROJECT-LEAK',
    componentSourceId: 'COMP-HELD-A',
    parentSourceId: 'PARENT-HELD',
    path: 'ROOT/PARENT-HELD/COMP-HELD',
    pathTokens: ['ROOT', 'PARENT-HELD', 'COMP-HELD'],
    componentCode: 'HELD-CODE',
    componentName: 'Held Secret Widget',
    material: 'Held Secret Alloy',
    sourceDetailId: '',
    sortLine: '',
  })
  const heldB = {
    ...heldA,
    componentSourceId: 'COMP-HELD-B',
  }

  const plan = planStockPreparationConflicts({
    expandedRows: [resolvedA, resolvedB, heldA, heldB],
    existingRows: [],
    duplicatePolicyReview: {
      conflictType: 'duplicate_expanded_key',
      selectedPolicies: [
        { fingerprint: __internals.stableFingerprint(resolvedKey), policy: 'keep_multiple_rows', scope: 'table_scope' },
        { fingerprint: __internals.stableFingerprint(heldKey), policy: 'keep_multiple_rows', scope: 'run_only' },
      ],
    },
    runId: 'run-d3-resolution-evidence',
    plannedAt: '2026-06-07T09:00:00.000Z',
  })
  const evidence = summarizeConflictPlanForEvidence(plan)
  const resolution = evidence.duplicateExpandedKeyResolution
  const text = JSON.stringify(resolution)

  assert.equal(evidence.valid, false, 'held group keeps the overall plan fail-closed')
  assert.equal(resolution.resolvedGroupCount, 1)
  assert.equal(resolution.resolvedRowCount, 2)
  assert.equal(resolution.heldGroupCount, 1)
  assert.equal(resolution.heldRowCount, 2)
  assert.equal(resolution.tableScopeResolvedGroupCount, 1)
  assert.equal(resolution.runOnlyResolvedGroupCount, 0)
  assert.equal(resolution.heldReasonCounts.missing_stable_discriminator, 1)
  assert.equal(resolution.resolvedPolicies[0].discriminator, 'sourceDetail')
  assert.equal(resolution.heldPolicies[0].reason, 'missing_stable_discriminator')

  for (const sensitive of [
    'PROJECT-LEAK',
    'DUP-RESOLVED-SECRET-KEY',
    'DUP-HELD-SECRET-KEY',
    'COMP-RESOLVED',
    'COMP-HELD',
    'PARENT-RESOLVED',
    'PARENT-HELD',
    'ROOT/',
    'RESOLVED-CODE',
    'HELD-CODE',
    'Resolved Secret Widget',
    'Held Secret Widget',
    'Resolved Secret Alloy',
    'Held Secret Alloy',
    'DETAIL-RESOLVED',
    'SORT-RESOLVED',
  ]) {
    assert.ok(!text.includes(sensitive), `duplicate resolution evidence must not include ${sensitive}`)
  }
}

function testKeepMultipleRowsBesideAnEarlierCleanRow() {
  const duplicateKey = 'DUP-CLEAN-TO-COLLISION'
  const duplicateA = row({ idempotencyKey: duplicateKey, componentSourceId: 'PART-DUP-A', parentSourceId: 'PARENT-A', pathTokens: ['ROOT', 'PARENT-A', 'PART-DUP'] })
  const duplicateB = row({ ...duplicateA, componentSourceId: 'PART-DUP-B', parentSourceId: 'PARENT-B', pathTokens: ['ROOT', 'PARENT-B', 'PART-DUP'] })

  const planBeside = (earlier) => planStockPreparationConflicts({
    expandedRows: [duplicateA, duplicateB],
    existingRows: [{ ...earlier, idempotencyKey: duplicateKey, notes: 'already written clean row' }],
    duplicatePolicyReview: duplicatePolicyReviewFor(duplicateKey, 'keep_multiple_rows', 'table_scope'),
    runId: 'run-d3-clean-collision',
    plannedAt: '2026-06-07T09:00:00.000Z',
  })

  // It is the one of the two lines whose place it has, and it stays under its own key; only the other line is new.
  for (const [earlier, other] of [[duplicateA, 'PART-DUP-B'], [duplicateB, 'PART-DUP-A']]) {
    const plan = planBeside(earlier)
    assert.equal(plan.valid, true)
    assert.deepEqual([plan.counts.skip, plan.counts.add, plan.counts.inactive], [1, 1, 0])
    assert.equal(byDecision(plan, DECISIONS.SKIP)[0].idempotencyKey, duplicateKey)
    assert.equal(byDecision(plan, DECISIONS.ADD)[0].record.componentSourceId, other)
    const resolution = summarizeConflictPlanForEvidence(plan).duplicateExpandedKeyResolution
    assert.deepEqual([resolution.resolvedGroupCount, resolution.heldGroupCount], [1, 0])
  }
}

function testKeptRowsAreNotGoneWhileTheirGroupIsHeldAgain() {
  const duplicateKey = 'DUP-KEPT-APART'
  const duplicateA = row({ idempotencyKey: duplicateKey, componentSourceId: 'PART-DUP-A', parentSourceId: 'PARENT-A', pathTokens: ['ROOT', 'PARENT-A', 'PART-DUP'] })
  const duplicateB = row({ ...duplicateA, componentSourceId: 'PART-DUP-B', parentSourceId: 'PARENT-B', pathTokens: ['ROOT', 'PARENT-B', 'PART-DUP'] })
  const gone = row({ componentSourceId: 'PART-GONE', pathTokens: ['PART-GONE'] })
  const pull = (extra) => planStockPreparationConflicts({
    expandedRows: [duplicateA, duplicateB],
    runId: 'run-kept-apart',
    plannedAt: '2026-06-07T09:00:00.000Z',
    ...extra,
  })
  const keep = duplicatePolicyReviewFor(duplicateKey, 'keep_multiple_rows', 'run_only')
  const written = byDecision(pull({ existingRows: [], duplicatePolicyReview: keep }), DECISIONS.ADD).map((entry) => entry.record)
  assert.equal(written.length, 2)

  // The answer was bound to the earlier rows, so the group is asked about again. Its rows are still in PLM.
  const held = pull({ existingRows: [...written, gone] })
  assert.equal(held.counts.manual_confirm, 1)
  assert.deepEqual(byDecision(held, DECISIONS.INACTIVE).map((entry) => entry.idempotencyKey), [gone.idempotencyKey], 'only the row that really left PLM')

  // Nor do they hand their entries to a new row of the same part, as a row that left PLM does.
  const elsewhere = row({ componentSourceId: 'PART-DUP-A', parentSourceId: 'PARENT-C', pathTokens: ['ROOT', 'PARENT-C', 'PART-DUP'] })
  const carrying = pull({
    expandedRows: [duplicateA, duplicateB, elsewhere],
    existingRows: written.map((entry) => ({ ...entry, notes: 'filled in by a person' })),
    carryPolicy: { carryKey: 'component_source_id' },
  })
  assert.equal(carrying.summary.carry.counts.noCarry, 1)
  assert.equal(carrying.summary.carry.counts.carryViaConfirm, 0)

  const keptAgain = pull({ existingRows: [...written, gone], duplicatePolicyReview: keep })
  assert.equal(keptAgain.counts.skip, 2)
  assert.equal(keptAgain.counts.inactive, 1)

  const corrected = pull({ expandedRows: [duplicateA], existingRows: written })
  assert.deepEqual([corrected.counts.skip, corrected.counts.inactive, corrected.counts.add], [1, 1, 0], 'once PLM has one row again, only the other kept one is gone')
}

// While a group is held, the rows that PLM still has stay and only the one that left goes.
function testARowThatLeftAHeldGroupIsGone() {
  const cases = [
    ['PART-DUP', {}],
    // The part's own number holds the text that separates the group's key from its suffix.
    ['part::duplicate:detail', {}],
    // Each line below another parent: after one is gone the rest is told apart by the same means as before.
    ['PART-DUP', { parents: true }],
  ]
  for (const [componentSourceId, { parents }] of cases) {
    const base = row({ componentSourceId, parentSourceId: 'PARENT-A', pathTokens: ['ROOT', 'PARENT-A', componentSourceId] })
    const lines = [10, 20, 30].map((sortLine) => ({
      ...base, sortLine, rawQuantity: sortLine, totalQuantity: sortLine, ...(parents ? { parentSourceId: `PARENT-${sortLine}` } : {}),
    }))
    const pull = (expandedRows, existingRows, policy) => planStockPreparationConflicts({
      expandedRows,
      existingRows,
      runId: 'run-shrinking-group',
      plannedAt: '2026-06-07T09:00:00.000Z',
      ...(policy ? { duplicatePolicyReview: duplicatePolicyReviewFor(base.idempotencyKey, policy, 'run_only') } : {}),
      carryPolicy: { carryKey: 'component_source_id' },
    })
    const written = byDecision(pull(lines, [], 'keep_multiple_rows'), DECISIONS.ADD).map((entry) => entry.record)
    assert.equal(written.length, 3)
    const lineOf = (key) => written.find((entry) => entry.idempotencyKey === key).totalQuantity
    const goneIn = (plan) => byDecision(plan, DECISIONS.INACTIVE).map((entry) => lineOf(entry.idempotencyKey)).sort()
    for (const policy of [null, 'hold', 'keep_multiple_rows']) {
      assert.deepEqual(goneIn(pull(lines, written, policy)), [], `${componentSourceId}: nothing left PLM (${policy})`)
      assert.deepEqual(goneIn(pull(lines.slice(0, 2), written, policy)), [30], `${componentSourceId}: line 30 left PLM (${policy})`)
    }
    // A row that carries the entries of a person and left PLM is offered to a new row of the same part; the others are not.
    const elsewhere = row({ componentSourceId, parentSourceId: 'PARENT-NEW', pathTokens: ['ROOT', 'PARENT-NEW', componentSourceId] })
    const filled = written.map((entry) => ({ ...entry, notes: 'filled in by a person' }))
    const carried = (expandedRows, existingRows) => pull([...expandedRows, elsewhere], existingRows).summary.carry.counts
    assert.equal(carried(lines, filled).carryViaConfirm, 0)
    assert.equal(carried(lines.slice(0, 2), filled).carryViaConfirm, 1)
    assert.equal(carried(lines.slice(0, 2), filled.map((entry) => ({ ...entry, active: entry.totalQuantity !== 30 }))).carryViaConfirm, 1)
  }

  // The rows of today no longer say which line they are: nobody can tell which one left, so none goes before the answer.
  const base = row({ componentSourceId: 'PART-DUP', pathTokens: ['PART-DUP'] })
  const plan = (expandedRows, existingRows, duplicatePolicyReview) => planStockPreparationConflicts({
    expandedRows, existingRows, duplicatePolicyReview, runId: 'run-unreadable-lines', plannedAt: '2026-06-07T09:00:00.000Z',
  })
  const written = byDecision(plan([10, 20, 30].map((sortLine) => ({ ...base, sortLine })), [],
    duplicatePolicyReviewFor(base.idempotencyKey, 'keep_multiple_rows', 'run_only')), DECISIONS.ADD).map((entry) => entry.record)
  assert.equal(written.length, 3)
  const inactive = (sortLines) => plan(sortLines.map((sortLine) => ({ ...base, ...(sortLine ? { sortLine } : {}) })), written).counts.inactive
  assert.equal(inactive([null, null]), 0, 'no line numbers')
  assert.equal(inactive([10, null]), 0, 'one without a line number')
  assert.equal(inactive([10, 10]), 0, 'the same line number twice')
  assert.equal(inactive([10, 20]), 1)
  assert.equal(inactive([10, 20, 30, 40]), 0, 'a new line takes nothing away')

  // Told apart by the line number then; after one is gone the source's own numbers would do as well. The two left stay.
  const byDetail = [['A', 10], ['A', 20], ['B', 30]].map(([sourceDetailId, sortLine]) => ({ ...base, sourceDetailId, sortLine }))
  const first = byDecision(plan(byDetail, [], duplicatePolicyReviewFor(base.idempotencyKey, 'keep_multiple_rows', 'run_only')), DECISIONS.ADD).map((entry) => entry.record)
  assert.deepEqual(first.map((entry) => entry.idempotencyKey.includes('::duplicate:sortLine:')), [true, true, true])
  assert.equal(plan([byDetail[0], byDetail[2]], first).counts.inactive, 1)
}

// 「几条都留着」 and the pulls after it: what a person filled in stays with its LINE. `sheet` plays the writer: one row
// per key, decisions in their order, and `chunk` stops a run after that many of them (a large pull that broke off).
function keptSheet({ number = false, part = 'PART-KEPT' } = {}) {
  const base = row({ componentSourceId: part, pathTokens: [part] })
  const lineOf = ([sortLine, quantity, extra]) => ({
    ...base, ...(sortLine === null ? {} : { sortLine }), rawQuantity: quantity, totalQuantity: quantity, ...extra,
  })
  const sheet = {
    base,
    rows: [],
    plan: (lines, { keep = true, yes = false, ...extra } = {}) => planStockPreparationConflicts({
      expandedRows: lines.map(lineOf),
      existingRows: clone(sheet.rows),
      runId: 'run-kept-sheet',
      plannedAt: '2026-12-28T09:00:00.000Z',
      ...(keep ? { duplicatePolicyReview: duplicatePolicyReviewFor(base.idempotencyKey) } : {}),
      // The column 当前组件排序号 of a customer pack: then the sheet itself says which line a row is.
      ...(number ? {
        extensionFieldIds: ['ext_componentSortNo'],
        installedFieldProperties: [installedPackColumn('ext_componentSortNo', 'number')],
      } : {}),
      ...(yes ? { acceptIdentityUpdates: true } : {}),
      ...extra,
    }),
    write(plan, chunk = plan.decisions.length) {
      for (const decision of plan.decisions.slice(0, chunk)) {
        const found = sheet.rows.find((entry) => entry.idempotencyKey === decision.idempotencyKey)
        if (decision.decision === DECISIONS.ADD) {
          assert.equal(found, undefined, 'an added row never lands on a row that is there')
          sheet.rows.push({ ...decision.record })
        } else if (decision.patch) Object.assign(found, decision.patch)
      }
      assert.equal(new Set(sheet.rows.map((entry) => entry.idempotencyKey)).size, sheet.rows.length, 'one row per key')
      return sheet
    },
    pull(lines, options = {}) {
      const plan = sheet.plan(lines, options)
      assert.equal(plan.valid, true, `${JSON.stringify(lines)}: ${JSON.stringify(plan.summary.conflictTypes)}`)
      sheet.write(plan, options.chunk)
      return plan
    },
    // Each active row as 「quantity: what a person wrote」, the inactive ones behind a minus.
    fill: () => sheet.rows.forEach((entry) => { entry.notes = entry.notes || `for ${entry.rawQuantity}` }),
    state: () => sheet.rows.map((entry) => `${entry.active === false ? '-' : ''}${entry.rawQuantity}: ${entry.notes || ''}`).sort(),
    settled(lines, options) {
      const { counts } = sheet.plan(lines, options)
      assert.deepEqual([counts.add, counts.update, counts.inactive, counts.manual_confirm], [0, 0, 0, 0], `the next pull of ${JSON.stringify(lines)} has nothing to write`)
      return sheet
    },
  }
  return sheet
}

function written(lines, options) {
  const sheet = keptSheet(options)
  sheet.pull(lines)
  sheet.fill()
  return sheet
}

function testAKeptGroupThatShrinksKeepsTheRowOfTheLineThatStays() {
  for (const number of [false, true]) {
    // One line left, whichever it is; the group needs no decision any more.
    for (const [left, state] of [[[[10, 2]], ['-3: for 3', '2: for 2']], [[[20, 3]], ['-2: for 2', '3: for 3']]]) {
      const sheet = written([[10, 2], [20, 3]], { number })
      const plan = sheet.pull(left, { keep: false })
      assert.deepEqual([plan.counts.add, plan.counts.inactive, plan.counts.skip], [0, 1, 1])
      assert.deepEqual(sheet.state(), state)
      sheet.settled(left, { keep: false })
    }
    // Its quantity changed as well: the number still says which line it is.
    const changed = written([[10, 2], [20, 3]], { number })
    changed.pull([[20, 7]], { keep: false })
    assert.deepEqual(changed.state(), ['-2: for 2', '7: for 3'])
    changed.settled([[20, 7]], { keep: false })
    // Three to two, with new numbers: the quantities say which.
    const renumbered = written([[10, 2], [20, 3], [30, 4]], { number })
    renumbered.pull([[1, 2], [2, 4]])
    assert.deepEqual(renumbered.state(), ['-3: for 3', '2: for 2', '4: for 4'])
    renumbered.settled([[1, 2], [2, 4]])
    // Every line renumbered, none gone.
    const all = written([[10, 2], [20, 3]], { number })
    all.pull([[1, 3], [2, 2]])
    assert.deepEqual(all.state(), ['2: for 2', '3: for 3'])
    all.settled([[1, 3], [2, 2]])
    // Only quantities changed.
    const edited = written([[10, 1], [20, 2], [30, 4]], { number })
    edited.pull([[10, 3], [20, 2], [30, 8]])
    assert.deepEqual(edited.state(), ['2: for 2', '3: for 1', '8: for 4'])
    // All gone and back.
    const back = written([[10, 2], [20, 3]], { number })
    back.pull([])
    assert.deepEqual(back.state(), ['-2: for 2', '-3: for 3'])
    back.pull([[20, 3]], { keep: false })
    assert.deepEqual(back.state(), ['-2: for 2', '3: for 3'])
  }
}

function testARowWrittenAloneStaysWhenItsPartGetsMoreLines() {
  for (const number of [false, true]) {
    const sheet = written([[10, 2]], { number })
    assert.equal(sheet.rows[0].idempotencyKey, sheet.base.idempotencyKey)
    assert.equal(sheet.plan([[10, 2], [20, 3]], { keep: false }).valid, false, 'the group is still asked about')
    const two = [[10, 2], [20, 3]]
    assert.equal(sheet.pull(two).counts.add, 1)
    assert.deepEqual(sheet.state(), ['2: for 2', '3: '])
    assert.equal(sheet.rows[0].idempotencyKey, sheet.base.idempotencyKey, 'a row keeps its key')
    sheet.settled(two)
    sheet.fill()
    // 1 -> 2 -> 1 -> 2
    sheet.pull([[10, 2]], { keep: false })
    assert.deepEqual(sheet.state(), ['-3: for 3', '2: for 2'])
    sheet.settled([[10, 2]], { keep: false })
    sheet.pull(two)
    assert.deepEqual(sheet.state(), ['2: for 2', '3: for 3'])
    sheet.settled(two)
    // The first line goes instead, and comes back.
    sheet.pull([[20, 3]], { keep: false })
    assert.deepEqual(sheet.state(), ['-2: for 2', '3: for 3'])
    sheet.settled([[20, 3]], { keep: false })
    sheet.pull(two)
    assert.deepEqual(sheet.state(), number ? ['2: for 2', '3: for 3'] : ['-2: for 2', '2: ', '3: for 3'], 'a quantity alone brings no old entries back')
    sheet.settled(two)

    // The line of the row got another number: its quantity says so.
    const later = written([[10, 2]], { number })
    later.pull([[1, 3], [2, 2]])
    assert.deepEqual(later.state(), ['2: for 2', '3: '])
    later.settled([[1, 3], [2, 2]])

    // Equal quantities do not tell which new line should inherit the old entries.
    const alike = written([[10, 5]], { number })
    const pair = [[20, 5], [10, 5]]
    if (number) {
      alike.pull(pair)
      assert.deepEqual(alike.state(), ['5: ', '5: for 5'])
      alike.settled(pair)
      alike.pull([[10, 5]], { keep: false })
      assert.deepEqual(alike.state(), ['-5: ', '5: for 5'])
    } else {
      for (const order of [pair, pair.slice().reverse()]) {
        const { identityChanges } = summarizeConflictPlanForEvidence(alike.plan(order))
        assert.deepEqual(identityChanges, { rowCount: 0, changedFieldCounts: {}, replacedRowCount: 1, replacedLineCount: 2, onlyHolds: true })
      }
      alike.pull(pair, { yes: true })
      assert.deepEqual(alike.state(), ['-5: for 5', '5: ', '5: '])
      alike.settled(pair)
    }

    // An inactive row is neither in the way nor brought back.
    const inactive = written([[10, 9]], { number })
    inactive.pull([])
    inactive.pull(two)
    assert.deepEqual(inactive.state(), ['-9: for 9', '2: ', '3: '])
    inactive.settled(two)
  }
  // The number the sheet itself shows decides where the quantity changed too.
  const shown = written([[10, 2]], { number: true })
  shown.pull([[10, 7], [20, 2.5]])
  assert.deepEqual(shown.state(), ['2.5: ', '7: for 2'])

  // Two rows under the clean key are still a hold of their own.
  const twice = written([[10, 2]])
  twice.rows.push({ ...twice.rows[0] })
  const plan = twice.plan([[10, 2], [20, 3]])
  assert.deepEqual(byDecision(plan, DECISIONS.MANUAL_CONFIRM).map((entry) => entry.conflictSummary.type), ['duplicate_existing_key'])
  assert.deepEqual([plan.valid, plan.counts.update, plan.counts.inactive], [false, 0, 0])
}

function testUnchangedKeptRowsArePairedRegardlessOfReadOrder() {
  const lines = Array.from({ length: 1000 }, (_, i) => [i + 1, i % 7 + 1])
  const sheet = written(lines)
  sheet.settled(lines.slice().reverse())
  const grown = sheet.plan([[1001, 1], ...lines])
  assert.deepEqual([grown.counts.skip, grown.counts.add, grown.counts.manual_confirm], [1000, 1, 0])
  const changed = sheet.plan([[1, 99], ...lines.slice(1)])
  assert.deepEqual([changed.counts.skip, changed.counts.update, changed.counts.manual_confirm], [999, 1, 0])
  const left = lines.slice(100).reverse()
  const shrunk = sheet.pull(left)
  assert.deepEqual([shrunk.counts.skip, shrunk.counts.inactive], [900, 100])
  sheet.settled(left)
}

function testAReplacementRowWrittenBeforeUpgradeKeepsItsEntries() {
  // The previous planner retired BOTH kept rows and wrote one new, clean row in the same pull.
  const prior = written([[10, 2], [20, 3]])
  prior.pull([], { runId: 'shrank' })
  const clean = written([[10, 2]]).rows[0]
  prior.rows.push({ ...clean, notes: 'filled again', lastPlmRefreshRunId: 'shrank' })
  prior.settled([[10, 2]])
  const edited = prior.plan([[10, 5]])
  assert.deepEqual([edited.counts.update, edited.counts.manual_confirm], [1, 0])
  assert.equal(byDecision(edited, DECISIONS.UPDATE)[0].idempotencyKey, clean.idempotencyKey)
  prior.pull([[10, 2], [20, 3]])
  assert.equal(prior.rows.find((entry) => entry.active && entry.rawQuantity === 2).notes, 'filled again')
  prior.settled([[10, 2], [20, 3]])

  // A later refresh of the clean row also wins, but an earlier write can be left over from an interrupted replacement.
  prior.rows[1].active = false
  Object.assign(prior.rows[2], { lastPlmRefreshRunId: 'edited', lastPlmRefreshAt: '2026-12-29T09:00:00.000Z' })
  prior.settled([[10, 2]])
  prior.rows[2].lastPlmRefreshAt = '2026-12-27T09:00:00.000Z'
  assert.equal(prior.plan([[10, 2]]).counts.manual_confirm, 2)
}

function testASingleReparentedLineCanCarryPastItsOldInactiveRows() {
  const source = row({ demandDate: '2027-01-05', [EXISTING_ROW_RECORD_REF]: { id: 'source-row', version: 1 } })
  const parent = row({ componentSourceId: 'ASSEMBLY', rawQuantity: 1, totalQuantity: 1 })
  const target = row({ parentSourceId: 'ASSEMBLY', pathTokens: ['ASSEMBLY', 'PART-A'], sortLine: 30 })
  const plan = (expandedRows, existingRows) => planStockPreparationConflicts({
    expandedRows, existingRows, preserveReparentedPrepFields: true,
    duplicatePolicyReview: duplicatePolicyReviewFor(target.idempotencyKey),
    runId: 'move-back', plannedAt: '2026-12-28T10:00:00.000Z',
  })
  const history = byDecision(plan([{ ...target, sortLine: 10 }, { ...target, sortLine: 20 }], []), DECISIONS.ADD)
    .map(({ record }) => ({ ...record, active: false, demandDate: '2026-12-01' }))
  assert.equal(history.length, 2)
  for (const sortLine of [30, 10]) {
    const moved = plan([parent, { ...target, sortLine }], [source, parent, ...history])
    assert.equal(moved.valid, true, JSON.stringify(moved.summary.conflictTypes))
    const [add] = byDecision(moved, DECISIONS.ADD)
    assert.deepEqual([add.idempotencyKey, add.prepFieldsFromKey], [target.idempotencyKey, source.idempotencyKey])
    assert.deepEqual(byDecision(moved, DECISIONS.INACTIVE).map((entry) => entry.idempotencyKey), [source.idempotencyKey])
  }
}

function testAReusedLineNumberSurvivesDeletionOfTheInactiveRows() {
  const sheet = written([[10, 2], [20, 3]])
  sheet.pull([[10, 3]], { yes: true })
  sheet.rows = sheet.rows.filter((entry) => entry.active)
  sheet.fill()
  sheet.pull([[10, 8]])
  assert.deepEqual(sheet.state(), ['8: for 3'])
}

function testRowsWhoseLineCannotBeToldAreAskedAbout() {
  const cases = [
    ['the first line went and the second took its number, or the second went and the first changed', [[10, 2], [20, 3]], [[10, 3]], 2, 1],
    ['two lines exchanged their quantities, or their numbers', [[10, 2], [20, 3]], [[10, 3], [20, 2]], 2, 2],
    ['the same beside a third line that changed', [[10, 2], [20, 3], [30, 4]], [[10, 3], [20, 2], [30, 9]], 2, 2],
    ['the first line went, one was added at the end, and all got new numbers', [[1, 2], [2, 3], [3, 4]], [[1, 3], [2, 4], [3, 9]], 3, 3],
    ['another number and another quantity', [[10, 2], [20, 3]], [[10, 2], [70, 9]], 1, 1],
    ['a single row, and neither line is like it', [[10, 2]], [[70, 8], [80, 9]], 1, 2],
    ['two rows alike with new numbers', [[10, 5], [20, 5]], [[1, 5], [2, 5]], 2, 2],
  ]
  for (const number of [false, true]) {
    for (const [why, before, after, rowCount, lineCount] of cases) {
      const sheet = written(before, { number })
      const held = sheet.plan(after)
      assert.equal(held.valid, false, why)
      assert.deepEqual([held.counts.add, held.counts.inactive, held.counts.manual_confirm], [0, 0, rowCount + lineCount], why)
      const { identityChanges } = summarizeConflictPlanForEvidence(held)
      assert.deepEqual(identityChanges, { rowCount: 0, changedFieldCounts: {}, replacedRowCount: rowCount, replacedLineCount: lineCount, onlyHolds: true }, why)
      for (const notYes of ['true', 1]) assert.deepEqual(sheet.plan(after, { acceptIdentityUpdates: notYes }), held)
      const answer = { acceptIdentityUpdates: true, replacedRowCount: rowCount }
      assert.equal(saysYesToIdentityUpdates(answer, identityChanges), true)
      for (const other of [undefined, 0, rowCount + 1]) {
        assert.equal(saysYesToIdentityUpdates({ ...answer, replacedRowCount: other }, identityChanges), false, 'only with the number that was shown')
      }

      // The yes: nothing that was filled in moves to another line; it stays readable in the old rows.
      const accepted = sheet.plan(after, { yes: true })
      assert.equal(accepted.valid, true, why)
      assert.deepEqual([accepted.counts.add, accepted.counts.inactive], [lineCount, rowCount], why)
      assert.equal(accepted.decisions.slice(0, rowCount).every((entry) => entry.decision === DECISIONS.INACTIVE), true, 'the old rows go first')
      const filled = new Map(sheet.rows.map((entry) => [entry.idempotencyKey, entry.notes]))
      // However far the run got, the next pull of the same lines gives no old entry to a line, asks again or finishes.
      for (let chunk = 0; chunk <= accepted.decisions.length; chunk += 1) {
        const broken = keptSheet({ number })
        broken.rows = clone(sheet.rows)
        broken.write(accepted, chunk)
        const next = broken.plan(after)
        if (!next.valid) assert.equal(summarizeConflictPlanForEvidence(next).identityChanges.onlyHolds, true)
        broken.write(next.valid ? next : broken.plan(after, { yes: true }))
        const kept = broken.rows.filter((entry) => entry.active !== false && entry.notes)
        assert.equal(broken.rows.filter((entry) => entry.active !== false).length, after.length, why)
        assert.equal(kept.length, before.length - rowCount, `${why}: broken off after ${chunk}`)
        for (const entry of broken.rows) assert.equal(entry.notes, filled.get(entry.idempotencyKey), 'the entries stay where they were typed')
        broken.settled(after)
      }
    }
  }

  // The sheet does not say which line the first row is: the second row alone does not decide it.
  const unknown = written([[10, 2]])
  unknown.pull([[10, 2], [20, 3]])
  unknown.fill()
  assert.equal(unknown.plan([[10, 3]]).counts.manual_confirm, 3)
  // A line that is exactly a row that left is not an old row under a new number.
  const returned = written([[10, 5], [20, 5]])
  returned.pull([[10, 5]], { keep: false })
  assert.equal(returned.plan([[20, 5]], { keep: false }).counts.manual_confirm, 2)

  // Beside any other held row there is nothing to say yes to.
  const sheet = written([[10, 2], [20, 3]])
  const mixed = sheet.plan([[10, 3]], { rowErrors: [{ type: 'invalid_quantity', field: 'quantity', depth: 1 }] })
  assert.equal(summarizeConflictPlanForEvidence(mixed).identityChanges.onlyHolds, false)
  assert.equal(/PART-KEPT|P-001|for 2/.test(JSON.stringify(summarizeConflictPlanForEvidence(mixed))), false, 'values-free')

  // Its old rows are not offered to the new lines either.
  const carrying = sheet.plan([[10, 3]], { yes: true, carryPolicy: { carryKey: 'component_source_id' } })
  assert.deepEqual([carrying.valid, carrying.summary.carry.counts.carryViaConfirm], [true, 0])
}

function testAnInterruptedReplacementNeverRevivesAnEarlierGeneration() {
  const original = [[10, 1], [20, 2]]
  const swapped = [[10, 2], [20, 1]]
  for (const number of [false, true]) {
    // The small lane reuses the same run id. After just the first retire, the still-active
    // original row cannot take the other row's line number and silently keep its old notes.
    const single = written([[10, 1]], { number })
    single.pull(original)
    single.fill()
    const remaining = [[20, 1]]
    const first = single.plan(remaining, { yes: true, plannedAt: '2026-12-28T09:02:00.000Z' })
    assert.equal(first.counts.inactive, 2)
    single.write(first, 1)
    const again = single.plan(remaining, { plannedAt: '2026-12-28T09:03:00.000Z' })
    assert.equal(again.counts.manual_confirm, 2)
    single.pull(remaining, { yes: true, plannedAt: '2026-12-28T09:04:00.000Z' })
    assert.deepEqual(single.state(), ['-1: for 1', '-2: for 2', '1: '])
    single.settled(remaining)
    if (!number) {
      const unknown = written([[10, 1]])
      unknown.pull(original)
      unknown.fill()
      unknown.pull([[10, 3]], { yes: true, chunk: 1, plannedAt: '2026-12-28T09:02:00.000Z' })
      assert.equal(unknown.plan([[10, 3]]).counts.manual_confirm, 2, 'an unrelated retired line still proves a replacement began')
    }

    for (const missing of [false, true]) {
      // In the second history PLM dropped both rows before the swapped pair appeared.
      // These pulls reuse the same run id, just as successive ordinary pulls can.
      const sheet = written(original, { number })
      if (missing) sheet.pull([], { plannedAt: '2026-12-28T09:00:30.000Z' })
      const swap = sheet.pull(swapped, {
        plannedAt: '2026-12-28T09:01:00.000Z', ...(missing ? {} : { runId: 'swap', yes: true }),
      })
      assert.deepEqual([swap.counts.inactive, swap.counts.add], [missing ? 0 : 2, 2])
      sheet.fill()
      const options = { plannedAt: '2026-12-28T09:02:00.000Z', ...(missing ? {} : { runId: 'swap-back' }) }
      assert.equal(sheet.plan(original, options).valid, false, 'swapping back needs another confirmation')
      const back = sheet.plan(original, { ...options, yes: true })
      assert.equal(back.valid, true)
      assert.deepEqual(back.decisions.slice(0, 4).map((entry) => entry.decision),
        [DECISIONS.INACTIVE, DECISIONS.INACTIVE, DECISIONS.ADD, DECISIONS.ADD])

      // Both swapped rows have gone. The original rows agree exactly with the incoming lines,
      // but the approved replacement calls for blank rows. Earlier notes stay in history.
      for (const chunk of [2, 3]) {
        const broken = keptSheet({ number })
        broken.rows = clone(sheet.rows)
        broken.write(back, chunk)
        const retry = { plannedAt: '2026-12-28T09:03:00.000Z', ...(missing ? {} : { runId: 'retry' }) }
        const next = broken.plan(original, retry)
        if (!next.valid) assert.equal(summarizeConflictPlanForEvidence(next).identityChanges.onlyHolds, true)
        broken.pull(original, { ...retry, yes: !next.valid })
        assert.deepEqual(broken.state(), ['-1: for 1', '-1: for 1', '-2: for 2', '-2: for 2', '1: ', '2: '],
          `stopped after ${chunk - 2} adds, sort number column: ${number}, original went missing: ${missing}`)
        broken.settled(original, { plannedAt: '2026-12-28T09:04:00.000Z' })
      }

      // Once the replacement finishes, a normal shrink and return restores just the latest notes.
      sheet.write(back)
      const activeKeys = () => sheet.rows.filter((entry) => entry.active).map((entry) => entry.idempotencyKey)
      const latest = activeKeys()
      for (const entry of sheet.rows) if (entry.active) entry.notes = `new for ${entry.rawQuantity}`
      sheet.pull([original[0]], { keep: false, plannedAt: '2026-12-28T09:03:00.000Z' })
      assert.deepEqual(sheet.state(), ['-1: for 1', '-1: for 1', '-2: for 2', '-2: for 2', '-2: new for 2', '1: new for 1'])
      sheet.pull(original, { plannedAt: '2026-12-28T09:04:00.000Z' })
      assert.deepEqual(activeKeys(), latest)
      assert.deepEqual(sheet.state(), ['-1: for 1', '-1: for 1', '-2: for 2', '-2: for 2', '1: new for 1', '2: new for 2'])
      sheet.settled(original, { plannedAt: '2026-12-28T09:05:00.000Z' })
    }
  }
}

function testASpecificationThatLeftUnderTheSameNameIsAskedAbout() {
  const valve = row({ componentSourceId: 'PART-VALVE', pathTokens: ['PART-VALVE'], componentName: 'Valve', nameAndSpec: 'Valve' })
  const existing = { ...valve, componentSpec: 'DN50', ext_nameAndSpec: 'Valve DN50', notes: 'typed by a person' }
  const planOf = (extra, stored = existing) => planStockPreparationConflicts({
    expandedRows: [valve], existingRows: [stored], specificationFromName: true, runId: 'run-spec', plannedAt: '2026-12-28T09:00:00.000Z', ...extra,
  })
  const held = planOf()
  assert.equal(held.counts.manual_confirm, 1, 'PLM dropped the specification: somebody is asked')
  const { identityChanges } = summarizeConflictPlanForEvidence(held)
  assert.deepEqual(identityChanges, { rowCount: 1, changedFieldCounts: { componentSpec: 1 }, clearedSpecCount: 1, onlyHolds: true })
  assert.equal(saysYesToIdentityUpdates({ acceptIdentityUpdates: true }, identityChanges), false)
  assert.equal(saysYesToIdentityUpdates({ acceptIdentityUpdates: true, clearedSpecCount: 1 }, identityChanges), true)
  const [update] = byDecision(planOf({ acceptIdentityUpdates: true }), DECISIONS.UPDATE)
  assert.deepEqual([update.patch.componentSpec, update.changedFields, update.conflictSummary.type], [null, ['componentSpec'], CONFIRMED_IDENTITY_UPDATE_TYPE])
  assertNoHumanFields(update.patch, 'cleared specification')
  // Also where the sheet keeps the old full name (the large pull does not write that column).
  assert.equal(planOf({}, { ...existing, ...update.patch }).counts.skip, 1, 'the next pull has nothing left to ask')

  for (const [why, stored, extra] of [
    ['nothing shows where it came from', { ...existing, ext_nameAndSpec: undefined }],
    ['it did not come from the name', { ...existing, componentSpec: 'typed by a person' }],
    ['the deployment has a specification column', existing, { specificationFromName: false }],
    ['the table leaves PLM changes alone', existing, { conflictStrategy: { ...STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.conflictStrategy, refreshPlmSystemFields: false } }],
  ]) assert.deepEqual([planOf(extra, stored).counts.skip, why], [1, why])
}

function testKeepMultipleRowsWithoutStableDiscriminatorHolds() {
  const duplicateKey = 'DUP-NO-STABLE-DISCRIMINATOR'
  const duplicateA = row({ idempotencyKey: duplicateKey, componentSourceId: 'PART-DUP', pathTokens: ['PART-DUP'] })
  const duplicateB = { ...duplicateA }

  const plan = planStockPreparationConflicts({
    expandedRows: [duplicateA, duplicateB],
    existingRows: [],
    duplicatePolicyReview: duplicatePolicyReviewFor(duplicateKey, 'keep_multiple_rows', 'run_only'),
    runId: 'run-d3-no-discriminator',
    plannedAt: '2026-06-07T09:00:00.000Z',
  })

  assert.equal(plan.valid, false)
  assert.equal(plan.counts.add, 0)
  assert.equal(plan.counts.manual_confirm, 1)
  const resolution = summarizeConflictPlanForEvidence(plan).duplicateExpandedKeyResolution
  assert.equal(resolution.runOnlyResolvedGroupCount, 0)
  assert.equal(resolution.heldReasonCounts.missing_stable_discriminator, 1)
}

function testSourceCorrectionRequiredHoldsWithExplicitReason() {
  const duplicateKey = 'DUP-SOURCE-CORRECTION'
  const duplicateA = row({
    idempotencyKey: duplicateKey,
    projectNo: 'PROJECT-LEAK',
    componentSourceId: 'COMP-SOURCE-CORRECTION-A',
    parentSourceId: 'PARENT-SOURCE-CORRECTION',
    path: 'ROOT/PARENT-SOURCE-CORRECTION/COMP-SOURCE-CORRECTION',
    pathTokens: ['ROOT', 'PARENT-SOURCE-CORRECTION', 'COMP-SOURCE-CORRECTION'],
    componentCode: 'SOURCE-CORRECTION-CODE',
    componentName: 'Source Correction Widget',
    material: 'Source Correction Alloy',
  })
  const duplicateB = {
    ...duplicateA,
    componentSourceId: 'COMP-SOURCE-CORRECTION-B',
  }

  const plan = planStockPreparationConflicts({
    expandedRows: [duplicateA, duplicateB],
    existingRows: [],
    duplicatePolicyReview: duplicatePolicyReviewFor(duplicateKey, 'source_correction_required', 'table_scope'),
    runId: 'run-d4-source-correction',
    plannedAt: '2026-06-08T09:00:00.000Z',
  })

  assert.equal(plan.valid, false, 'source correction keeps the plan fail-closed')
  assert.equal(plan.counts.add, 0, 'source correction must not produce add decisions')
  assert.equal(plan.counts.update, 0, 'source correction must not produce update decisions')
  assert.equal(plan.counts.skip, 0, 'source correction must not produce skip decisions')
  assert.equal(plan.counts.inactive, 0, 'source correction must not produce inactive decisions')
  assert.equal(plan.counts.manual_confirm, 1)

  const evidence = summarizeConflictPlanForEvidence(plan)
  const resolution = evidence.duplicateExpandedKeyResolution
  const held = resolution.heldPolicies[0]
  assert.equal(resolution.heldGroupCount, 1)
  assert.equal(resolution.heldRowCount, 2)
  assert.equal(resolution.heldReasonCounts.source_correction_required, 1)
  assert.equal(resolution.heldReasonCounts.unsupported_policy || 0, 0)
  assert.equal(held.policy, 'source_correction_required')
  assert.equal(held.reason, 'source_correction_required')
  assert.equal(held.scope, 'table_scope')
  assert.equal(held.rowCount, 2)

  const text = JSON.stringify(resolution)
  for (const sensitive of [
    'PROJECT-LEAK',
    duplicateKey,
    'COMP-SOURCE-CORRECTION',
    'PARENT-SOURCE-CORRECTION',
    'ROOT/',
    'SOURCE-CORRECTION-CODE',
    'Source Correction Widget',
    'Source Correction Alloy',
  ]) {
    assert.ok(!text.includes(sensitive), `source-correction evidence must not include ${sensitive}`)
  }
}

function testUnimplementedDuplicatePoliciesRemainHeldAsUnsupported() {
  for (const policy of ['merge_quantity', 'select_representative', 'skip_selected']) {
    const duplicateKey = `DUP-${policy}`
    const duplicateA = row({ idempotencyKey: duplicateKey, componentSourceId: `PART-${policy}` })
    const duplicateB = { ...duplicateA }

    const plan = planStockPreparationConflicts({
      expandedRows: [duplicateA, duplicateB],
      existingRows: [],
      duplicatePolicyReview: duplicatePolicyReviewFor(duplicateKey, policy, 'run_only'),
      runId: `run-${policy}`,
      plannedAt: '2026-06-08T09:00:00.000Z',
    })

    assert.equal(plan.valid, false, `${policy} must remain fail-closed`)
    assert.equal(plan.counts.add, 0, `${policy} must not produce add decisions`)
    assert.equal(plan.counts.update, 0, `${policy} must not produce update decisions`)
    assert.equal(plan.counts.skip, 0, `${policy} must not produce skip decisions`)
    assert.equal(plan.counts.inactive, 0, `${policy} must not produce inactive decisions`)
    assert.equal(plan.counts.manual_confirm, 1)
    const resolution = summarizeConflictPlanForEvidence(plan).duplicateExpandedKeyResolution
    assert.equal(resolution.heldReasonCounts.unsupported_policy, 1)
    assert.equal(resolution.heldPolicies[0].policy, policy)
    assert.equal(resolution.heldPolicies[0].reason, 'unsupported_policy')
  }
}

// ── O1-B: identity for the ANONYMOUS hold families ──────────────────────────
//
// RED-witnessed guards (mutation table in the landing commit body):
//   O1B-P1  every identity-capable anonymous family gets a derived identity,
//           at the granularity its emitter actually supports
//   O1B-P2  the identity is a pure function of the plan input (repeat-plan
//           reproducibility, the property supersede/reopen leans on)
//   O1B-P3  the reserved namespace is enforced at the planner too: an
//           idempotencyKey may not impersonate a derived identity
//   O1B-P4  a hold whose emitter attached nothing stable gets NO identity
//           (honest deferral, never a hash of nothing)
//   O1B-P5  keyed holds are untouched — no identity field appears on them

const ANONYMOUS_IDENTITY_PREFIX = 'anon-hold:v1:'

function anonymousPlanInput() {
  // Every identity-capable family shape at once, plus both deferral shapes.
  return {
    expandedRows: [
      row({ componentSourceId: 'PART-OK', pathTokens: ['PART-OK'] }),
      // keyless expanded row WITH lineage -> `row` granularity
      { projectNo: 'P-001', componentSourceId: 'PART-NOKEY', path: '["PART-NOKEY"]', depth: 0 },
    ],
    existingRows: [
      // keyless existing row WITH lineage -> `row` granularity
      { projectNo: 'P-001', componentSourceId: 'PART-OLD', parentSourceId: null, path: '["PART-OLD"]', depth: 0, active: true },
      // keyless existing row with NO discriminator at all -> deferral
      { active: true },
    ],
    rowErrors: [
      // two errors on the SAME locus -> one identity, deliberately
      { type: 'missing_component', field: 'OBJ_ID', depth: 2 },
      { type: 'missing_component', field: 'OBJ_ID', depth: 2 },
      // same type, different depth -> different locus
      { type: 'missing_component', field: 'OBJ_ID', depth: 3 },
      // depth 0 is a REAL discriminator, not a blank
      { type: 'missing_order_id', field: 'OrderNo', depth: 0 },
      { type: 'invalid_quantity', field: 'Qty', depth: 0, relation: 'root' },
      { type: 'invalid_quantity', field: 'Qty', depth: 0, relation: 'child' },
      // ext-mapping coercion refusal -> `cell` granularity
      { type: 'SOURCE_VALUE_NOT_A_NUMBER', target: 'ext_weight', sourceColumn: 'WGT', expectedType: 'number', depth: 0 },
      { type: 'SOURCE_VALUE_SECRET_SHAPED', target: 'ext_token', sourceColumn: 'TOK', expectedType: 'string', depth: 0 },
      // the unvalidated umbrella fallback: no type, no context -> deferral
      { message: 'only a message' },
    ],
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  }
}

function anonymousHolds(plan) {
  return plan.decisions.filter((entry) => entry.decision === DECISIONS.MANUAL_CONFIRM && !entry.idempotencyKey)
}

function testO1bAnonymousFamiliesGetGranularityCorrectIdentities() {
  const plan = planStockPreparationConflicts(anonymousPlanInput())
  const holds = anonymousHolds(plan)
  const identified = holds.filter((entry) => entry.derivedRowIdentity)
  const deferred = holds.filter((entry) => !entry.derivedRowIdentity)

  // O1B-P1: identity present exactly where the emitter carries stable context.
  assert.equal(holds.length, 12, 'every keyless hold is an anonymous hold')
  assert.equal(identified.length, 10)
  assert.deepEqual(
    deferred.map((entry) => entry.conflictSummary.type).sort(),
    ['c2_row_error', 'missing_existing_idempotency_key'],
    'O1B-P4: the contextless umbrella fallback and the discriminator-less row defer',
  )

  const identityByType = {}
  for (const hold of identified) {
    const type = hold.conflictSummary.type
    identityByType[type] = identityByType[type] || new Set()
    identityByType[type].add(hold.derivedRowIdentity)
  }

  // Granularity is encoded in the identity itself, so a reviewer can read it
  // off a ledger row without re-deriving anything.
  const granularityOf = (identity) => identity.slice(ANONYMOUS_IDENTITY_PREFIX.length).split(':')[0]
  for (const hold of identified) {
    assert.ok(hold.derivedRowIdentity.startsWith(ANONYMOUS_IDENTITY_PREFIX), 'identities are namespaced')
    assert.match(hold.derivedRowIdentity, /:sha256:[0-9a-f]{32}$/, 'identities are HASHES, never plaintext context')
  }
  assert.equal(granularityOf([...identityByType.missing_expanded_idempotency_key][0]), 'row')
  assert.equal(granularityOf([...identityByType.missing_existing_idempotency_key][0]), 'row')
  assert.equal(granularityOf([...identityByType.missing_component][0]), 'locus')
  assert.equal(granularityOf([...identityByType.missing_order_id][0]), 'locus')
  assert.equal(granularityOf([...identityByType.SOURCE_VALUE_NOT_A_NUMBER][0]), 'cell')
  assert.equal(granularityOf([...identityByType.SOURCE_VALUE_SECRET_SHAPED][0]), 'cell')

  // Locus semantics, stated as an assertion: same (type, field, depth) folds to
  // ONE identity; a different depth or relation is a DIFFERENT locus.
  assert.equal(identityByType.missing_component.size, 2, 'depth separates loci; same depth folds')
  assert.equal(identityByType.invalid_quantity.size, 2, 'relation separates loci')

  // No collision across families, granularities or loci.
  const all = identified.map((entry) => entry.derivedRowIdentity)
  assert.equal(new Set(all).size, 9, 'exactly 9 distinct identities behind 10 identified holds')

  // A source id that went INTO a hash must not come back OUT of the plan.
  for (const identity of new Set(all)) {
    for (const secret of ['PART-NOKEY', 'PART-OLD', 'OBJ_ID', 'ext_weight', 'WGT', 'P-001']) {
      assert.equal(identity.includes(secret), false, `identity must not leak ${secret}`)
    }
  }
}

function testO1bIdentityIsReproducibleFromTheSameInput() {
  // O1B-P2. Two independent planner runs over equal (not shared) input must
  // produce identical identities — without this, every reconcile would
  // supersede its own ledger rows and no confirmation could ever stick.
  const first = planStockPreparationConflicts(clone(anonymousPlanInput()))
  const second = planStockPreparationConflicts(clone(anonymousPlanInput()))
  const identitiesOf = (plan) => anonymousHolds(plan).map((entry) => entry.derivedRowIdentity || null)
  assert.deepEqual(identitiesOf(first), identitiesOf(second), 'identity must be a pure function of the input')

  // Key order in the source object must not move the identity either.
  const reordered = planStockPreparationConflicts({
    expandedRows: [],
    existingRows: [],
    rowErrors: [{ depth: 2, type: 'missing_component', field: 'OBJ_ID' }],
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  const straight = planStockPreparationConflicts({
    expandedRows: [],
    existingRows: [],
    rowErrors: [{ type: 'missing_component', field: 'OBJ_ID', depth: 2 }],
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  assert.equal(
    anonymousHolds(reordered)[0].derivedRowIdentity,
    anonymousHolds(straight)[0].derivedRowIdentity,
    'stable stringification makes key order irrelevant',
  )

  // A canonical read that hands `depth` back as a string must NOT re-key the row.
  const numericDepth = planStockPreparationConflicts({
    expandedRows: [],
    existingRows: [{ projectNo: 'P-001', componentSourceId: 'PART-OLD', depth: 2, active: true }],
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  const stringDepth = planStockPreparationConflicts({
    expandedRows: [],
    existingRows: [{ projectNo: 'P-001', componentSourceId: 'PART-OLD', depth: '2', active: true }],
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  assert.equal(
    anonymousHolds(numericDepth)[0].derivedRowIdentity,
    anonymousHolds(stringDepth)[0].derivedRowIdentity,
    'scalar normalisation survives the records-API round trip',
  )
}

function testO1bKeyedHoldsAndTheReservedNamespaceAreUntouched() {
  // O1B-P5: a keyed hold carries no identity field at all — the decision object
  // of every pre-O1-B class is unchanged, so no existing fingerprint moves.
  const duplicate = row({ componentSourceId: 'PART-DUP', pathTokens: ['PART-DUP'] })
  const plan = planStockPreparationConflicts({
    expandedRows: [duplicate, { ...duplicate }],
    existingRows: [],
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  const keyed = plan.decisions.filter((entry) => entry.decision === DECISIONS.MANUAL_CONFIRM && entry.idempotencyKey)
  assert.equal(keyed.length, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(keyed[0], 'derivedRowIdentity'), false)

  // O1B-P3: the reserved namespace is fenced at the planner, not only at the
  // ledger. A HOLD whose idempotencyKey impersonates a derived identity is
  // refused rather than keyed under somebody else's addressing scheme — this is
  // the ledger-relevant surface, since only holds ever reach the ledger.
  const forgedKey = `${ANONYMOUS_IDENTITY_PREFIX}row:sha256:${'0'.repeat(32)}`
  const forged = row({ idempotencyKey: forgedKey })
  assert.throws(
    () => planStockPreparationConflicts({
      expandedRows: [forged, { ...forged }],
      existingRows: [],
      rowErrors: [],
      runId: 'run-o1b',
      plannedAt: '2026-06-04T09:00:00.000Z',
    }),
    StockPreparationConflictPlannerError,
    'a forged anonymous-namespace idempotencyKey must be refused',
  )

  // THE WALL IS UNTOUCHED: a hold never carries a record or a patch, so adding
  // identity added no write capability anywhere.
  for (const hold of plan.decisions.filter((entry) => entry.decision === DECISIONS.MANUAL_CONFIRM)) {
    assert.equal(Object.prototype.hasOwnProperty.call(hold, 'record'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(hold, 'patch'), false)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 备料主表 gains 父组件图号 / 父组件名称 / 规格
//
// RED WITNESSES for the three PLM columns the WORKING SHEET was missing. They are
// composed at record construction, from the SAME expansion batch the snapshot line
// is built from:
//   * the parent pair through the in-batch parent index (the expansion emits the
//     parent as an OBJ_ID only), and
//   * 规格 from the expansion row's `spec`, which exists ONLY where the deployment
//     DECLARED readPlan.part.specField — undeclared means an empty column, never a
//     guessed source column and never a throw.
// ─────────────────────────────────────────────────────────────────────────────

// A two-level batch: one root and one child of it, as the expander emits them.
function parentChildBatch(childOverrides = {}) {
  const parent = row({ componentSourceId: 'PART-ROOT', componentCode: 'TZ-0001', componentName: '主体组件' })
  const child = row({
    componentSourceId: 'PART-CHILD',
    parentSourceId: 'PART-ROOT',
    pathTokens: ['PART-ROOT', 'PART-CHILD'],
    componentCode: 'GJ-0007',
    componentName: '筒体',
    ...childOverrides,
  })
  return { parent, child }
}

// 父组件名称 = 父件的**未切分** identityName(老系统口径),不是 F1c 切出来的首段。
//
// 老系统 StockInfoController 754-755:
//   stockInfo.setParentComponentCode(parentBomInfo.getIdentityNo());
//   stockInfo.setParentComponentName(parentBomInfo.getIdentityName());
// —— 父件那一侧取的是 identityName **全串**,老系统导出第 5 列 父组件名称 打印的就是它。切分
// (fillBasicStockInfo 762-770 的 split(" ", 2))只作用在**当前组件**那一侧的 名称/规格 上。
//
// F1c 把展开层的 `componentName` 改成了首段,如果这里照抄 `parent.componentName`,父组件名称 就从
// 「主体组件 DN1200」悄悄退成「主体组件」—— 既偏离老系统,也是对改前行为的回退。行上现成有全串
// (展开层 createRow 落的 `nameAndSpec`),所以先取它。
//
// 把 `firstPresentValue(parent, EXPANSION_NAME_AND_SPEC_KEYS)` 换回 `parent.componentName` ⇒ 本用例必红。
function testParentComponentNameIsTheUnsplitLegacyString() {
  const { parent, child } = parentChildBatch()
  parent.nameAndSpec = '主体组件 DN1200'
  const plan = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [],
    runId: 'run-parent-unsplit',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  const childAdd = byDecision(plan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD')
  assert.equal(
    childAdd.record.parentComponentName,
    '主体组件 DN1200',
    '父组件名称 取父件未切分的 名称及规格(老系统 754-755),不是 F1c 切出来的首段',
  )
  // 负控:父件没有全串时退回首段 —— 改前写进去的老行、以及源行本就没有 名称及规格 的行,
  // 都不会因为这条规则而丢值。
  const plain = parentChildBatch()
  const plainPlan = planStockPreparationConflicts({
    expandedRows: [plain.parent, plain.child],
    existingRows: [],
    runId: 'run-parent-fallback',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  const plainChild = byDecision(plainPlan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD')
  assert.equal(plainChild.record.parentComponentName, '主体组件', '父件没有全串时退回 componentName,不丢值')
}

function testDenormalizedParentAndSpecReachTheMainRow() {
  const { parent, child } = parentChildBatch({ spec: 'DN1200' })
  const plan = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [],
    runId: 'run-parent-spec',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  const adds = byDecision(plan, DECISIONS.ADD)
  assert.equal(adds.length, 2, 'both rows are added')

  const childAdd = adds.find((decision) => decision.record.componentSourceId === 'PART-CHILD')
  assert.equal(childAdd.record.parentComponentCode, 'TZ-0001', '父组件图号 lands on the child row')
  assert.equal(childAdd.record.parentComponentName, '主体组件', '父组件名称 lands on the child row')
  assert.equal(childAdd.record.componentSpec, 'DN1200', '规格 lands on the row')
  // ALL SEVEN on one record — the claim the project export depends on.
  for (const [fieldId, expected] of [
    ['parentComponentCode', 'TZ-0001'],
    ['parentComponentName', '主体组件'],
    ['componentCode', 'GJ-0007'],
    ['componentName', '筒体'],
    ['componentSpec', 'DN1200'],
    ['material', 'Steel'],
    ['totalQuantity', 2],
  ]) {
    assert.equal(childAdd.record[fieldId], expected, `the seven fields are all on the main row: ${fieldId}`)
  }
  assertNoHumanFields(childAdd.record, 'parent/spec add record')

  // A ROOT row has no parent: absence, not an empty string. `spec` still rides.
  const rootAdd = adds.find((decision) => decision.record.componentSourceId === 'PART-ROOT')
  assert.equal(Object.prototype.hasOwnProperty.call(rootAdd.record, 'parentComponentCode'), false, 'a root row carries no 父组件图号 key at all')
  assert.equal(Object.prototype.hasOwnProperty.call(rootAdd.record, 'parentComponentName'), false, 'a root row carries no 父组件名称 key at all')
}

function testUndeclaredSpecSlotYieldsAnEmptyColumnAndNoError() {
  // The DEFAULT read plan declares no part.specField, so the expansion row has no `spec` key at
  // all. That must be an empty column, never a crash and never a guessed source column.
  const { parent, child } = parentChildBatch()
  assert.equal(Object.prototype.hasOwnProperty.call(child, 'spec'), false, 'the fixture models an undeclared spec slot')
  const plan = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [],
    runId: 'run-no-spec',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  assert.equal(plan.valid, true, 'a deployment with no declared spec slot plans cleanly')
  for (const decision of byDecision(plan, DECISIONS.ADD)) {
    assert.equal(Object.prototype.hasOwnProperty.call(decision.record, 'componentSpec'), false, 'no 规格 key is invented')
  }
  // The parent join is unaffected by the missing spec slot.
  const childAdd = byDecision(plan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD')
  assert.equal(childAdd.record.parentComponentCode, 'TZ-0001')

  // A blank spec is the same as an absent one — no empty-string cell.
  for (const blank of ['', '   ', null, undefined]) {
    const blanked = parentChildBatch({ spec: blank })
    const blankPlan = planStockPreparationConflicts({
      expandedRows: [blanked.parent, blanked.child],
      existingRows: [],
      runId: 'run-blank-spec',
      plannedAt: '2026-09-02T00:00:00.000Z',
    })
    const add = byDecision(blankPlan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD')
    assert.equal(Object.prototype.hasOwnProperty.call(add.record, 'componentSpec'), false, `blank spec ${JSON.stringify(blank)} writes no cell`)
  }
}

function testUnresolvableParentIsAbsenceNotAGuess() {
  // The child's parent is NOT in this batch (a partial expansion). Nothing may be invented from
  // the OBJ_ID, and the plan must not fail.
  const { child } = parentChildBatch()
  const plan = planStockPreparationConflicts({
    expandedRows: [child],
    existingRows: [],
    runId: 'run-orphan',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  assert.equal(plan.valid, true)
  const add = byDecision(plan, DECISIONS.ADD)[0]
  assert.equal(Object.prototype.hasOwnProperty.call(add.record, 'parentComponentCode'), false, 'an unresolvable parent writes no 父组件图号')
  assert.equal(Object.prototype.hasOwnProperty.call(add.record, 'parentComponentName'), false, 'an unresolvable parent writes no 父组件名称')
  assert.equal(add.record.parentSourceId, 'PART-ROOT', 'the OBJ_ID lineage column itself is untouched')
}

function testExistingRowsAreBackfilledByAReRun() {
  // The migration answer for rows written BEFORE this change: an ordinary re-pull. The row is
  // otherwise unchanged, so before this change it was a SKIP; the three empty columns make it a
  // plm_system refresh like any other — no migration, no backfill script.
  const { parent, child } = parentChildBatch({ spec: 'DN1200' })
  const stale = { ...child, notes: 'human note that must survive' }
  delete stale.spec
  const plan = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [{ ...parent }, stale],
    runId: 'run-backfill',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  const updates = byDecision(plan, DECISIONS.UPDATE)
  assert.equal(updates.length, 1, 'only the child row needs a refresh')
  const patch = updates[0].patch
  assert.equal(patch.parentComponentCode, 'TZ-0001', 're-pull backfills 父组件图号')
  assert.equal(patch.parentComponentName, '主体组件', 're-pull backfills 父组件名称')
  assert.equal(patch.componentSpec, 'DN1200', 're-pull backfills 规格')
  assert.deepEqual(
    updates[0].changedFields.slice().sort(),
    ['componentSpec', 'parentComponentCode', 'parentComponentName'],
    'the three empty columns are exactly what changed — nothing else was touched',
  )
  assertNoHumanFields(patch, 'backfill patch')

  // Idempotent: a SECOND run over the already-backfilled sheet is a SKIP again.
  const backfilled = { ...stale, parentComponentCode: 'TZ-0001', parentComponentName: '主体组件', componentSpec: 'DN1200' }
  const second = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [{ ...parent }, backfilled],
    runId: 'run-backfill-2',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  assert.equal(byDecision(second, DECISIONS.UPDATE).length, 0, 'a re-run over a backfilled sheet writes nothing')
  assert.equal(byDecision(second, DECISIONS.SKIP).length, 2)
}

function testTheHumanFieldWallIsUnaffected() {
  const humanBand = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields
    .filter((field) => field.ownership === 'human_preserved')
    .map((field) => field.id)
  const { parent, child } = parentChildBatch({ spec: 'DN1200' })
  const plan = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [],
    runId: 'run-wall',
    plannedAt: '2026-09-02T00:00:00.000Z',
  })
  // The band is reported exactly as the template declares it, in template order. It is 13
  // today: the original 8 plus 自制/外购 and the departmental response band (makeOrBuy /
  // procurementDone / procurementReplyDate / warehouseDone / actualArrivalDate), which grew
  // it through the design gate — NOT through the three plm_system columns this test is about.
  assert.deepEqual(
    plan.summary.humanPreservedFields,
    humanBand,
    'the human-preserved band is untouched by three new plm_system columns',
  )
  assert.equal(plan.summary.humanPreservedFields.length, 13)
  assert.deepEqual(plan.summary.humanPreservedFields.slice(0, 8), [
    'materialType', 'blankType', 'stockPreparationStatus', 'demandDate', 'leadTimeDays', 'notes',
    'procurementReply', 'warehouseConfirmation',
  ], 'the original eight are first and unchanged')
  // The three newcomers are on the PLM side of the wall, and only there.
  for (const fieldId of ['parentComponentCode', 'parentComponentName', 'componentSpec']) {
    assert.ok(plan.summary.plmSystemFields.includes(fieldId), `${fieldId} is refreshable`)
    assert.equal(plan.summary.humanPreservedFields.includes(fieldId), false, `${fieldId} is never human-preserved`)
  }
  // MUTATION CONTROL: the guard still bites. Feed a human field into a record the way a mis-scoped
  // projection would, and the planner must refuse — if this passes silently the wall is decorative.
  let refused = null
  try {
    __internals.assertNoHumanFields({ componentSpec: 'DN1200', notes: 'smuggled' }, humanBand, 'add record')
  } catch (error) {
    refused = error
  }
  assert.ok(refused instanceof StockPreparationConflictPlannerError, 'the human-field wall still throws')
  assert.equal(refused.details.field, 'notes')
  // ...and it does NOT fire on the three new columns.
  __internals.assertNoHumanFields(
    { parentComponentCode: 'TZ-0001', parentComponentName: '主体组件', componentSpec: 'DN1200' },
    humanBand,
    'add record',
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// W3a M-03 / M-04 — THE MISSING-COMPONENT SIDE CHANNEL DOES NOT REACH THE PLANNER
// ─────────────────────────────────────────────────────────────────────────────
//
// W3a gives the expander a second, VALUE-BEARING output — `expansion.missingComponents`, carrying
// real PLM part numbers — so an operator can be told which parts to create. The planner's two
// durable surfaces must not be able to see it:
//
//   M-03 THE ANONYMOUS-HOLD IDENTITY. `ANONYMOUS_LOCUS_IDENTITY_FIELDS` reads {field, depth,
//        relation} off the ROWERROR, and the rowError did not change. Pinned against HARD-CODED
//        baselines rather than against a re-derivation: a re-derivation moves with the recipe and
//        would stay green through exactly the change that supersedes every pending hold in the
//        customer's ledger.
//   M-04 THE LEDGER PROJECTION. `details` is {field, depth, relation}, and `conflictSummary` is what
//        the confirmation ledger's `inputFingerprint` is computed over. Asserted as an absence of the
//        part-number literals over the WHOLE plan, not just over `details`.
function testW3aMissingComponentDetailNeverReachesTheHoldOrTheLedger() {
  // M-03: the recipe, frozen. These two strings were computed on the pre-W3a tree.
  assert.equal(
    __internals.anonymousRowErrorIdentity('missing_component', { type: 'missing_component', field: 'OBJ_ID', depth: 2 }),
    'anon-hold:v1:locus:sha256:71f697ebef98612c8b12ef96093b7e01',
    'M-03: the missing_component locus identity is byte-for-byte what it was before W3a',
  )
  assert.equal(
    __internals.anonymousRowErrorIdentity('missing_component', { type: 'missing_component', field: 'OBJ_ID', depth: 0 }),
    'anon-hold:v1:locus:sha256:6cbfb57eb7057856c257b2012e73796e',
    'M-03: depth 0 (the BOM root) too',
  )

  // The expansion the route would hold at this point: BOTH arrays populated, exactly as
  // `expandPlmProjectBom` now returns them. The planner is handed `expansion.rowErrors` — which is
  // the only thing table-actions passes it — so the side channel is structurally out of reach.
  const expansion = {
    rowErrors: [
      { type: 'missing_component', field: 'OBJ_ID', depth: 1 },
      { type: 'missing_component', field: 'OBJ_ID', depth: 1 },
    ],
    missingComponents: [
      { componentSourceId: 'ZZPARTZZ', parentSourceId: 'ZZPARENTZZ', bomId: 'ZZBOMZZ', path: '["ZZPARENTZZ","ZZPARTZZ"]', depth: 1 },
      { componentSourceId: 'ZZPARTZZ', parentSourceId: 'ZZOTHERPARENTZZ', bomId: 'ZZBOM2ZZ', path: '["ZZOTHERPARENTZZ","ZZPARTZZ"]', depth: 1 },
    ],
  }
  const plan = planStockPreparationConflicts({
    expandedRows: [row({ componentSourceId: 'PART-OK' })],
    existingRows: [],
    rowErrors: expansion.rowErrors,
    runId: 'run-w3a',
    plannedAt: '2026-09-05T00:00:00.000Z',
  })

  const holds = plan.decisions.filter((entry) => entry.decision === DECISIONS.MANUAL_CONFIRM)
  assert.equal(holds.length, 2, 'both missing-component rowErrors still hold the run')
  for (const hold of holds) {
    assert.deepEqual(
      Object.keys(hold.conflictSummary),
      ['type', 'field', 'depth'],
      'M-04: the ledger projection is the same key set it always was',
    )
  }

  // M-04, stated the way it matters: not one of these literals appears ANYWHERE in the plan — not in
  // details, not in a summary, not in an identity, not in the evidence projection.
  const planText = JSON.stringify(plan)
  const evidenceText = JSON.stringify(summarizeConflictPlanForEvidence(plan))
  for (const literal of ['ZZPARTZZ', 'ZZPARENTZZ', 'ZZOTHERPARENTZZ', 'ZZBOMZZ', 'ZZBOM2ZZ']) {
    assert.equal(planText.includes(literal), false, `M-04: the plan carries no ${literal}`)
    assert.equal(evidenceText.includes(literal), false, `M-04: the plan evidence carries no ${literal}`)
  }
}

// -----------------------------------------------------------------------------
// 规格 P(owner 2026-09-15)-- 客户包那一对 父组件图号 / 父组件名称 副本(ext_parentDrawingNo /
// ext_parentName)已撤:「留模板对做正本,改中文名,备料包去掉那一对,导出改读模板对」。
//
// 来历(F1c-b,现已撤):222 上模板列 parentComponentCode / parentComponentName 在 F1c 之后 579/581
// 行有值,而同名同义的包列 0 行有值;F1c-b 让规划器从刚写进 out 的模板对抄值派生那两列,于是客户看到
// 两对内容相同的列、把英文那对删了(已恢复)。裁决之后规划器对这两个 id **既不派生也不读**;既有安装
// 上的两列与其值原样保留(受管字段守卫也不允许删),只是不再有写手。
//
// 这几条用例钉住:①模板对照旧从批内父行解析,退回路径与缺席规则一字未动(正本;硬约束 (a));
// ②动作声明了那两个 ext_ id、包也装着(222 今晚就是这个形状)⇒ 记录上仍然一个键都不出现 ——
// 声明两列 / 一列 / 不声明 / 没装包四种形状同判,而可写 band 里它们还在(撤的是写手,不是列);
// ③来料自带的映射值原样透传(测得的,不是派生的),空白不再被派生填上;④登记表与源码一致:
// DENORMALIZED_PLM_FIELD_IDS 的 ext_ 半边只剩三列;⑤存量行:模板对已填的行不再因这两列产生 update,
// 模板对空着的行以 update 补**模板对**且 patch 里没有那两个键(#5625 那条 installed-fields 用例的
// 相应调整,不是删掉)。
//
// 变异(内存级):M1「把那两列留在 DENORMALIZED_PLM_FIELD_IDS 里 / 恢复派生」⇒ ① ② ③ ④ 全红。
// -----------------------------------------------------------------------------

// 已撤的那一对。既有部署的动作 extensionFieldIds(durable JSON)与包安装账本里今天仍然有它们,所以
// 用例照旧把它们声明进动作、装进表 —— 证的正是「声明了、装了,也不再写」。
const RETIRED_PARENT_PACK_COLUMN_IDS = Object.freeze(['ext_parentDrawingNo', 'ext_parentName'])
const PARENT_PACK_COLUMN_IDS = RETIRED_PARENT_PACK_COLUMN_IDS

// 包安装到表上之后的字段属性,与安装器盖的那一份同形(ownership=plm_system ⇒ 进 pickFields 的
// 可写 band)。只列扩展列:模板列由冻结模板自己管,写进 installed 也会被 template_governed 挡掉。
function installedPackColumn(fieldId, type = 'string') {
  return {
    logicalId: fieldId,
    name: fieldId,
    type,
    property: {
      stockPreparation: {
        ownership: 'plm_system',
        preserveOnRefresh: false,
        required: false,
        key: false,
        extension: true,
        packId: 'factory-a-rehearsal',
        packVersion: '1.0.0',
      },
    },
  }
}

function planWithParentPackColumns(input = {}) {
  const declared = input.extensionFieldIds === undefined ? PARENT_PACK_COLUMN_IDS : input.extensionFieldIds
  const installPack = input.installPack !== false
  return planStockPreparationConflicts({
    expandedRows: input.expandedRows,
    existingRows: input.existingRows || [],
    runId: input.runId || 'run-parent-pack',
    plannedAt: '2026-09-12T00:00:00.000Z',
    ...(declared === null ? {} : { extensionFieldIds: declared }),
    ...(installPack ? { installedFieldProperties: PARENT_PACK_COLUMN_IDS.map((id) => installedPackColumn(id)) } : {}),
  })
}

// 四个父 + 四个子 + 一个父件不在批内的孤儿。第二个父件**没有**未切分全串,走的是模板列自己的
// 退回路径(nameAndSpec -> componentName)—— 包列跟着同一条路径走,才叫同源。
// 第三、第四家族钉的是「模板列缺席 ⇒ 包列也缺席,不发明空串」这条硬规则里**父件在批内、但父件
// 自己那个字段为空**的象限:前两个家族的父件图号与名字都有值,`out.parentComponentCode !==
// undefined` / `out.parentComponentName !== undefined` 两道守卫在它们身上永远是真,去掉守卫改写
// 空串也照绿(反驳 B blocker 1 的 MXEMPTY / MXEMPTY2)。
function twoFamilyBatch() {
  const parentA = row({ componentSourceId: 'PART-ROOT', componentCode: 'TZ-0001', componentName: '主体组件', nameAndSpec: '主体组件 DN1200' })
  const childA = row({
    componentSourceId: 'PART-CHILD',
    parentSourceId: 'PART-ROOT',
    pathTokens: ['PART-ROOT', 'PART-CHILD'],
    componentCode: 'GJ-0007',
    componentName: '筒体',
  })
  const parentB = row({ componentSourceId: 'PART-ROOT-2', componentCode: 'TZ-0002', componentName: '副体组件' })
  const childB = row({
    componentSourceId: 'PART-CHILD-2',
    parentSourceId: 'PART-ROOT-2',
    pathTokens: ['PART-ROOT-2', 'PART-CHILD-2'],
    componentCode: 'GJ-0008',
    componentName: '封头',
  })
  // 父件在批内,但父件**自己的图号是空的** ⇒ 模板列 parentComponentCode 缺席 ⇒ 包列必须同样缺席。
  const parentC = row({ componentSourceId: 'PART-ROOT-3', componentCode: '', componentName: '无图号组件', nameAndSpec: '无图号组件 DN800' })
  const childC = row({
    componentSourceId: 'PART-CHILD-3',
    parentSourceId: 'PART-ROOT-3',
    pathTokens: ['PART-ROOT-3', 'PART-CHILD-3'],
    componentCode: 'GJ-0010',
    componentName: '裙座',
  })
  // 父件在批内,但父件**两个名字键都空**(没有 nameAndSpec 键、componentName 为空串)
  // ⇒ 模板列 parentComponentName 缺席 ⇒ 包列必须同样缺席。
  const parentD = row({ componentSourceId: 'PART-ROOT-4', componentCode: 'TZ-0004', componentName: '' })
  const childD = row({
    componentSourceId: 'PART-CHILD-4',
    parentSourceId: 'PART-ROOT-4',
    pathTokens: ['PART-ROOT-4', 'PART-CHILD-4'],
    componentCode: 'GJ-0011',
    componentName: '法兰',
  })
  const orphan = row({
    componentSourceId: 'PART-ORPHAN',
    parentSourceId: 'PART-NOT-IN-THIS-BATCH',
    pathTokens: ['PART-NOT-IN-THIS-BATCH', 'PART-ORPHAN'],
    componentCode: 'GJ-0009',
    componentName: '接管',
  })
  return {
    parentA,
    childA,
    parentB,
    childB,
    parentC,
    childC,
    parentD,
    childD,
    orphan,
    rows: [parentA, childA, parentB, childB, parentC, childC, parentD, childD, orphan],
  }
}

// ① + ②:模板对照旧解析;已撤的那一对在任何声明形状下都不出现。
// M1(恢复 out.ext_parentDrawingNo / out.ext_parentName 的派生)⇒ 本用例红。
function testRetiredParentPackColumnsAreNeverDerivedWhileTheTemplatePairStillIs() {
  const batch = twoFamilyBatch()
  const plan = planWithParentPackColumns({ expandedRows: batch.rows, runId: 'run-parent-pack-retired' })
  const adds = byDecision(plan, DECISIONS.ADD)
  assert.equal(adds.length, 9, 'nine rows are added')
  const recordOf = (sourceId) => adds.find((decision) => decision.record.componentSourceId === sourceId).record

  // 正本:模板对从批内父行解析,退回路径与缺席规则一字未动(硬约束 (a))。
  const childA = recordOf('PART-CHILD')
  assert.equal(childA.parentComponentCode, 'TZ-0001', '父组件图号 落进模板列')
  assert.equal(childA.parentComponentName, '主体组件 DN1200', '父组件名称 是父件**未切分**的全串')
  const childB = recordOf('PART-CHILD-2')
  assert.equal(childB.parentComponentCode, 'TZ-0002')
  assert.equal(childB.parentComponentName, '副体组件', '父件没有全串时退回 componentName —— 同一条路径')
  const childC = recordOf('PART-CHILD-3')
  assert.equal(Object.prototype.hasOwnProperty.call(childC, 'parentComponentCode'), false, '父件图号为空 ⇒ 模板列缺席,不写空串')
  assert.equal(childC.parentComponentName, '无图号组件 DN800', '名字那一列不受图号缺值牵连')
  const childD = recordOf('PART-CHILD-4')
  assert.equal(childD.parentComponentCode, 'TZ-0004', '图号那一列不受名字缺值牵连')
  assert.equal(Object.prototype.hasOwnProperty.call(childD, 'parentComponentName'), false, '父件两个名字键都空 ⇒ 模板列缺席,不写空串')
  for (const sourceId of ['PART-ROOT', 'PART-ROOT-2', 'PART-ROOT-3', 'PART-ROOT-4', 'PART-ORPHAN']) {
    for (const fieldId of ['parentComponentCode', 'parentComponentName']) {
      assert.equal(Object.prototype.hasOwnProperty.call(recordOf(sourceId), fieldId), false, sourceId + ' 不写 ' + fieldId + ' —— 无父就是无键,不是空串')
    }
  }

  // 已撤的那一对:声明了、包也装了,九行记录上一个键都没有 —— 不是空串,是没有。
  for (const decision of adds) {
    for (const fieldId of RETIRED_PARENT_PACK_COLUMN_IDS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(decision.record, fieldId),
        false,
        decision.record.componentSourceId + ': 已撤的 ' + fieldId + ' 不再派生(声明了、装了也不派生)',
      )
    }
    assert.deepEqual(
      Object.keys(decision.record).filter((key) => key.startsWith('ext_')),
      [],
      decision.record.componentSourceId + ': 只声明那两列 ⇒ 记录上没有任何 ext_ 键',
    )
    assertNoHumanFields(decision.record, 'retired parent pack add record')
  }
  // 可写 band 一字未动:装了包、声明了,它们仍在 plm_system band 里 —— 既有安装零删除,撤的是写手不是列。
  for (const fieldId of RETIRED_PARENT_PACK_COLUMN_IDS) {
    assert.equal(plan.summary.plmSystemFields.includes(fieldId), true, fieldId + ' 仍在包感知可写 band 里')
  }

  // 四种声明形状同判:只声明一列 / 只声明另一列 / 不声明 / 没装包。
  for (const [label, input] of [
    ['only-drawingNo', { extensionFieldIds: ['ext_parentDrawingNo'] }],
    ['only-name', { extensionFieldIds: ['ext_parentName'] }],
    ['undeclared', { extensionFieldIds: null }],
    ['no-pack', { installPack: false }],
  ]) {
    const shaped = planWithParentPackColumns({ expandedRows: batch.rows, runId: 'run-parent-pack-' + label, ...input })
    const shapedAdds = byDecision(shaped, DECISIONS.ADD)
    assert.equal(shapedAdds.length, 9, label + ': 声明形状不改变 add 的条数')
    for (const decision of shapedAdds) {
      assert.deepEqual(
        Object.keys(decision.record).filter((key) => key.startsWith('ext_')),
        [],
        label + ': ' + decision.record.componentSourceId + ' 上没有任何 ext_ 键',
      )
    }
    const shapedChild = shapedAdds.find((d) => d.record.componentSourceId === 'PART-CHILD').record
    assert.equal(shapedChild.parentComponentCode, 'TZ-0001', label + ': 模板列照旧')
    assert.equal(shapedChild.parentComponentName, '主体组件 DN1200', label + ': 模板列照旧')
  }
}

// ③ 来料自带的值原样透传 —— 那是部署自己 ext 映射测得的,pickFields 照抄;派生不再补空白。
// M1 的另一面:恢复派生 ⇒ 空白形状被填上模板值 ⇒ 红。
function testMappedRetiredPackValuesPassThroughAndBlanksStayBlank() {
  const batch = twoFamilyBatch()
  const mapped = { ...batch.childA, ext_parentDrawingNo: 'MAPPED-DWG-9', ext_parentName: '映射来的父件名' }
  const plan = planWithParentPackColumns({ expandedRows: [batch.parentA, mapped], runId: 'run-parent-pack-mapped' })
  const record = byDecision(plan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD').record
  assert.equal(record.ext_parentDrawingNo, 'MAPPED-DWG-9', '映射值原样透传 —— 测得的,不是派生的')
  assert.equal(record.ext_parentName, '映射来的父件名')
  assert.equal(record.parentComponentCode, 'TZ-0001', '模板列不受映射值影响')
  assert.equal(record.parentComponentName, '主体组件 DN1200')

  for (const blank of ['', '   ', null, undefined]) {
    const blanked = { ...batch.childA, ext_parentDrawingNo: blank, ext_parentName: blank }
    const blankedPlan = planWithParentPackColumns({ expandedRows: [batch.parentA, blanked], runId: 'run-parent-pack-blank' })
    const blankedRecord = byDecision(blankedPlan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD').record
    assert.notEqual(blankedRecord.ext_parentDrawingNo, 'TZ-0001', '空白 ' + JSON.stringify(blank) + ' 不再被派生填上')
    assert.notEqual(blankedRecord.ext_parentName, '主体组件 DN1200', '空白 ' + JSON.stringify(blank) + ' 不再被派生填上')
    assert.equal(blankedRecord.parentComponentCode, 'TZ-0001', '模板列照旧')
    assert.equal(blankedRecord.parentComponentName, '主体组件 DN1200')
  }
}

// DENORMALIZED_PLM_FIELD_IDS 是「这个函数会派生哪些列」的登记表,在这条用例之前它没有任何运行时
// 消费者,加进去两项也好、漏登记也好,整条套件照绿(反驳 B blocker 2 的 MXDEAD)。这里把它绑成
// 真闸,两半各管一个方向:
//  · **行为半**(一次让全部派生列同时落地的批次):记录上的 ext_ 键集合必须与登记表的 ext_ 半边
//    逐项相同(deepEqual,不是包含),登记表里的非 ext_ 三列也必须都在 —— 登记了却派生不出来
//    ⇒ 红,删掉一条已登记的派生 ⇒ 红。这一半**证不到「漏登记」**:没登记的新 id 不会出现在任何
//    用例的 extensionFieldIds 里,`canDeriveExtensionField` 先把它挡掉,记录上永远不出现,
//    deepEqual 照样相等(反驳 B blocker 2 的 MXNEWCOL)。
//  · **结构半**(直接读 lib 源码):派生点的两种字面量 —— 闸 `canDeriveExtensionField('ext_…'`
//    与落值 `out.ext_… =` —— 抽出来的 id 集合也必须与登记表的 ext_ 半边逐项相同。往
//    denormalizedPlmFields 里加第六列而**不**登记 ⇒ 这里红。两种抽法都留着:只有闸没有落值
//    (或反过来)的新列同样是漏登记,也同样是一条自相矛盾的派生。
function testDenormalizedFieldRegistryMatchesWhatIsActuallyDerived() {
  // 规格 P(2026-09-15):五列回到三列 —— ext_parentDrawingNo / ext_parentName 已撤。
  const ALL_DERIVED_EXT_IDS = ['ext_componentSortNo', 'ext_parentSortNo', 'ext_nameAndSpec']
  const parent = row({
    componentSourceId: 'PART-ROOT',
    componentCode: 'TZ-0001',
    componentName: '主体组件',
    nameAndSpec: '主体组件 DN1200',
    sortLine: 3,
  })
  const child = row({
    componentSourceId: 'PART-CHILD',
    parentSourceId: 'PART-ROOT',
    pathTokens: ['PART-ROOT', 'PART-CHILD'],
    componentCode: 'GJ-0007',
    componentName: '筒体',
    nameAndSpec: '筒体 DN1200',
    spec: 'DN1200',
    sortLine: 7,
  })
  const plan = planStockPreparationConflicts({
    expandedRows: [parent, child],
    existingRows: [],
    runId: 'run-denormalized-registry',
    plannedAt: '2026-09-12T00:00:00.000Z',
    extensionFieldIds: ALL_DERIVED_EXT_IDS,
    installedFieldProperties: ALL_DERIVED_EXT_IDS.map((id) => installedPackColumn(id, id.endsWith('SortNo') ? 'number' : 'string')),
  })
  const record = byDecision(plan, DECISIONS.ADD).find((d) => d.record.componentSourceId === 'PART-CHILD').record

  assert.deepEqual(
    Object.keys(record).filter((key) => key.startsWith('ext_')).sort(),
    DENORMALIZED_PLM_FIELD_IDS.filter((id) => id.startsWith('ext_')).slice().sort(),
    '派生出来的 ext_ 列集合必须与 DENORMALIZED_PLM_FIELD_IDS 的 ext_ 半边逐项相同',
  )
  for (const fieldId of DENORMALIZED_PLM_FIELD_IDS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(record, fieldId),
      true,
      '登记表里的 ' + fieldId + ' 必须真的派生得出来',
    )
  }
  assertNoHumanFields(record, 'denormalized registry record')

  // 结构半:漏登记那个方向只能从源码上抓(见函数头)。
  const plannerSource = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-planner.cjs'),
    'utf8',
  )
  const registeredExtIds = DENORMALIZED_PLM_FIELD_IDS.filter((id) => id.startsWith('ext_')).slice().sort()
  const gatedExtIds = [...new Set(
    Array.from(plannerSource.matchAll(/canDeriveExtensionField\('(ext_[A-Za-z0-9_]+)'/g), (match) => match[1]),
  )].sort()
  const assignedExtIds = [...new Set(
    Array.from(plannerSource.matchAll(/\bout\.(ext_[A-Za-z0-9_]+)\s*=[^=]/g), (match) => match[1]),
  )].sort()
  assert.deepEqual(
    gatedExtIds,
    registeredExtIds,
    '源码里过 canDeriveExtensionField 的 ext_ 列必须与 DENORMALIZED_PLM_FIELD_IDS 逐项相同(漏登记 ⇒ 红)',
  )
  assert.deepEqual(
    assignedExtIds,
    registeredExtIds,
    '源码里真的落值(out.ext_… =)的 ext_ 列必须与 DENORMALIZED_PLM_FIELD_IDS 逐项相同(漏登记 ⇒ 红)',
  )

  // 规格 P 的 M1 tripwire,按名点出来:已撤的那一对既不在登记表里,也不在源码的闸 / 落值两种字面量里。
  for (const fieldId of RETIRED_PARENT_PACK_COLUMN_IDS) {
    assert.equal(DENORMALIZED_PLM_FIELD_IDS.includes(fieldId), false, 'M1: 已撤的 ' + fieldId + ' 不得留在 DENORMALIZED_PLM_FIELD_IDS 里')
    assert.equal(gatedExtIds.includes(fieldId), false, 'M1: 源码里不得再有 canDeriveExtensionField(' + fieldId + ')')
    assert.equal(assignedExtIds.includes(fieldId), false, 'M1: 源码里不得再有 out.' + fieldId + ' =')
  }
  assert.equal(registeredExtIds.length, 3, '派生的 ext_ 列回到 F1c 的三列')
}

// ⑤ 存量行(222 上 581 行的答案:没有迁移,也没有删除)。#5625 那条「存量行以普通 update 补包列」
// 用例的相应调整 —— 补的对象从包列换成正本:
//   形状 A:模板对已填、已撤的那一对 不存在 / 空串 / 人手填 —— 来料上没有那两个键(X6:缺键 ≠
//         变更),模板对与来料相等 ⇒ 整行 SKIP,零 update;手填值原样留在表上(没人读、没人写、
//         没人删 —— 这是「既有安装零数据删除」在规划器层的形状)。
//   形状 B:模板对空着(#5446 之前写入、从未重拉的行)⇒ 一条 update 补**模板对**;patch 与
//         changedFields 里只有模板对,没有那两个 ext_ 键;不挂 manual_confirm;补完再拉是 SKIP。
// M1(恢复派生)⇒ 形状 A 的 empty-string / hand-authored 变成 update、形状 B 的 patch 多出两个键 ⇒ 红。
function testExistingRowsAreHealedOnTheTemplatePairAndNeverOnTheRetiredPair() {
  const batch = twoFamilyBatch()
  const HAND_AUTHORED = { ext_parentDrawingNo: '人手填的图号', ext_parentName: '人手填的父件名' }
  const TEMPLATE_PAIR_FILLED = { parentComponentCode: 'TZ-0001', parentComponentName: '主体组件 DN1200' }
  for (const existingShape of ['absent', 'empty-string', 'hand-authored']) {
    const retiredCells = existingShape === 'empty-string'
      ? { ext_parentDrawingNo: '', ext_parentName: '' }
      : existingShape === 'hand-authored' ? { ...HAND_AUTHORED } : {}
    const existingRoot = { ...batch.parentA, ...retiredCells }

    // 形状 A —— 模板对已填。
    const settledChild = { ...batch.childA, ...TEMPLATE_PAIR_FILLED, notes: '人工备注必须活下来', ...retiredCells }
    const settled = planWithParentPackColumns({
      expandedRows: [batch.parentA, batch.childA],
      existingRows: [existingRoot, settledChild],
      runId: 'run-parent-pack-settled',
    })
    assert.equal(settled.valid, true, existingShape + ': 计划仍然是可执行的')
    assert.equal(settled.counts[DECISIONS.MANUAL_CONFIRM], 0, existingShape + ': 不挂起任何一行')
    assert.equal(byDecision(settled, DECISIONS.UPDATE).length, 0, existingShape + ': 模板对已填 ⇒ 已撤的那一对不再制造 update(手填值原样留在表上)')
    assert.equal(byDecision(settled, DECISIONS.SKIP).length, 2, existingShape + ': 两行都是 SKIP')
    for (const decision of settled.decisions) {
      assert.equal(decision.conflictSummary.type, 'unchanged', existingShape + ': 理由是 unchanged,不点名任何一列')
    }

    // 形状 B —— 模板对空着(batch.childA 本身不带模板对;#5446 之前写入的行就是这个样子)。
    const unfilledChild = { ...batch.childA, notes: '人工备注必须活下来', ...retiredCells }
    const healing = planWithParentPackColumns({
      expandedRows: [batch.parentA, batch.childA],
      existingRows: [existingRoot, unfilledChild],
      runId: 'run-parent-pack-heal',
    })
    assert.equal(healing.valid, true)
    assert.equal(healing.counts[DECISIONS.MANUAL_CONFIRM], 0, existingShape + ': 补模板对不挂起任何一行')
    const updates = byDecision(healing, DECISIONS.UPDATE)
    assert.equal(updates.length, 1, existingShape + ': 只有模板对空着的子行需要刷新')
    assert.equal(updates[0].idempotencyKey, batch.childA.idempotencyKey, existingShape + ': 刷新的是有父的子行')
    assert.deepEqual(
      updates[0].changedFields.slice().sort(),
      ['parentComponentCode', 'parentComponentName'],
      existingShape + ': 变的只有模板对,别的一列没动',
    )
    assert.equal(updates[0].patch.parentComponentCode, 'TZ-0001', existingShape + ': update 把 父组件图号 填进模板列')
    assert.equal(updates[0].patch.parentComponentName, '主体组件 DN1200', existingShape + ': update 把 父组件名称 填进模板列')
    for (const fieldId of RETIRED_PARENT_PACK_COLUMN_IDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(updates[0].patch, fieldId), false, existingShape + ': patch 里没有已撤的 ' + fieldId)
      assert.equal(updates[0].changedFields.includes(fieldId), false, existingShape + ': changedFields 不点名已撤的 ' + fieldId)
    }
    assert.equal(Object.prototype.hasOwnProperty.call(updates[0].patch, 'notes'), false, existingShape + ': 真正的人工列(notes)不进 patch')
    assertNoHumanFields(updates[0].patch, 'template pair heal patch')
    const rootDecision = healing.decisions.find((decision) => decision.idempotencyKey === batch.parentA.idempotencyKey)
    assert.equal(rootDecision.decision, DECISIONS.SKIP, existingShape + ': 根行来料没有这些键 ⇒ SKIP')

    // 幂等:补好模板对之后再拉一次是 SKIP —— 已撤的那一对不论表上是什么都不再制造 update。
    const second = planWithParentPackColumns({
      expandedRows: [batch.parentA, batch.childA],
      existingRows: [existingRoot, { ...unfilledChild, ...TEMPLATE_PAIR_FILLED }],
      runId: 'run-parent-pack-heal-2',
    })
    assert.equal(byDecision(second, DECISIONS.UPDATE).length, 0, existingShape + ': 补好之后重拉不再写')
    assert.equal(byDecision(second, DECISIONS.SKIP).length, 2, existingShape + ': 两行都是 SKIP')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// X6 — 来料没这个键 ≠ 变更(#5625 三选一里的 ②,替 owner 定的口径,可撤回)
// ─────────────────────────────────────────────────────────────────────────────
//
// `changedFields` 只把**来料真正给了值**的格算作变更。判据与下游 `pickFields` 的投影判据是同一个量
// (`row[field] !== undefined`):来料上键缺席 / 键在但值为 `undefined` 的格根本写不进 patch,所以也
// 不能算变更 —— 否则就是「说变了、什么也没写」的空 update(#5625 代价 (a)(b);F1c-b 终审 r2)。
// `null` 与空串是值,不是缺席:键在 ⇒ 照 `valuesEqualForTemplateField` 比较。存量那一侧不看键的
// 在与不在:来料给了值、存量没这一列 ⇒ 仍是变更(回填方向,testExistingRowsAreBackfilledByAReRun)。
//
// 变异(内存级):M1「把收窄去掉」⇒ 本组缺键用例红 + table-actions 的端到端计数用例红;
// M2「把 null 也当缺席」⇒ null 用例红;M3「只在 refresh 调用点收窄、lineage/identity 不收」⇒
// testX6LineageAndIdentityIgnoreKeysTheIntakeDidNotProvide 红。
function testX6ChangedFieldsIgnoresKeysTheIntakeDidNotProvide() {
  const { changedFields } = __internals
  const existing = { f: 'x' }
  assert.deepEqual(changedFields({}, existing, ['f']), [], '键缺席 ⇒ 不算变更')
  assert.deepEqual(changedFields({ f: undefined }, existing, ['f']), [], '键在但值为 undefined ⇒ 与 pickFields 同判据,不算变更')
  assert.deepEqual(changedFields({}, { f: '' }, ['f']), [], '存量空串、来料无键 ⇒ 不算变更(F1c-b 终审 r2 那条永不收敛的空 update)')
  assert.deepEqual(changedFields({}, { f: null }, ['f']), [], '存量 null、来料无键 ⇒ 不算变更(改前就相等,保持)')
  assert.deepEqual(changedFields({ f: null }, existing, ['f']), ['f'], 'null 是值,不是缺席:键在且为 null ⇒ 仍照比较 ⇒ 变更')
  assert.deepEqual(changedFields({ f: '' }, existing, ['f']), ['f'], '空串是值 ⇒ 仍照比较 ⇒ 变更')
  assert.deepEqual(changedFields({ f: 'y' }, existing, ['f']), ['f'], '来料给了不同的值 ⇒ 变更')
  assert.deepEqual(changedFields({ f: 'x' }, existing, ['f']), [], '来料给了相同的值 ⇒ 相等')
  assert.deepEqual(changedFields({ f: 'x' }, {}, ['f']), ['f'], '来料给了值、存量没这一列 ⇒ 仍是变更(回填方向不受影响)')
  assert.deepEqual(changedFields({ f: 'x' }, { f: undefined }, ['f']), ['f'], '存量 undefined、来料有值 ⇒ 变更')
  // 模板归一化照旧 —— 只要来料给了键,比较的那一半一个字没改。
  const numberField = new Map([['f', { id: 'f', type: 'number' }]])
  assert.deepEqual(changedFields({ f: '5' }, { f: 5 }, ['f'], numberField), [], '来料 "5" 与存量 5 按 number 模板相等')
  assert.deepEqual(changedFields({ f: '6' }, { f: 5 }, ['f'], numberField), ['f'], '来料 "6" 与存量 5 按 number 模板不等')
  // 混合列表:保持 fields 的顺序,只留下「来料给了、且不等」的那些。
  assert.deepEqual(
    changedFields({ b: null, c: 'same', d: 'new' }, { a: 'x', b: 'y', c: 'same', d: 'old' }, ['a', 'b', 'c', 'd']),
    ['b', 'd'],
    'a 缺席不算;b 给了 null 算;c 相同不算;d 不同算',
  )
}

// refresh 调用点(:1629 那一带)——#5625 的两处代价与 F1c-b 的空 update,正向钉住。
function testX6RefreshSkipsRowsWhoseIntakeLacksTheColumn() {
  const EXT = 'ext_designer'
  const installed = [installedPackColumn(EXT)]
  const refreshReason = (decision) => JSON.parse(decision.patch.lastPlmConflictSummary)

  // (a) #5625 代价 (a):存量有值、来料上没这个键。
  const absentIntake = row({ componentSourceId: 'PART-ABSENT', pathTokens: ['PART-ABSENT'] })
  assert.equal(Object.prototype.hasOwnProperty.call(absentIntake, EXT), false, '前提:来料上没有这个键')
  // (b) F1c-b 终审 r2:存量空串、来料上没这个键。
  const absentIntakeEmpty = row({ componentSourceId: 'PART-ABSENT-EMPTY', pathTokens: ['PART-ABSENT-EMPTY'] })
  // (c) null 是值。
  const nullIntake = row({ componentSourceId: 'PART-NULL', pathTokens: ['PART-NULL'], [EXT]: null })
  // (d) 值不同 / (e) 值相同。
  const changedIntake = row({ componentSourceId: 'PART-CHANGED', pathTokens: ['PART-CHANGED'], [EXT]: '设计员乙' })
  const sameIntake = row({ componentSourceId: 'PART-SAME', pathTokens: ['PART-SAME'], [EXT]: '设计员甲' })
  // (f) #5625 代价 (b):别的列真变了、来料仍没这个键 ⇒ 理由只能列 patch 里真有的列。
  const quantityIntake = row({ componentSourceId: 'PART-QTY', pathTokens: ['PART-QTY'], rawQuantity: 9, totalQuantity: 9 })

  const plan = planStockPreparationConflicts({
    expandedRows: [absentIntake, absentIntakeEmpty, nullIntake, changedIntake, sameIntake, quantityIntake],
    existingRows: [
      { ...absentIntake, [EXT]: '设计员甲' },
      { ...absentIntakeEmpty, [EXT]: '' },
      { ...nullIntake, [EXT]: '设计员甲' },
      { ...changedIntake, [EXT]: '设计员甲' },
      { ...sameIntake },
      { ...quantityIntake, rawQuantity: 2, totalQuantity: 2, [EXT]: '设计员甲' },
    ],
    runId: 'run-x6-refresh',
    plannedAt: '2026-09-12T00:00:00.000Z',
    installedFieldProperties: installed,
  })
  // 这一列**确实在**比较 band 里 —— 不然下面每一条 SKIP 都是空话(守卫没接线那类漏法)。
  assert.ok(plan.summary.plmSystemFields.includes(EXT), '包列在 plm_system 可写/比较 band 里')
  assert.equal(plan.valid, true)
  assert.deepEqual(plan.counts, { add: 0, update: 3, skip: 3, inactive: 0, manual_confirm: 0 })
  const byKey = new Map(plan.decisions.map((decision) => [decision.idempotencyKey, decision]))

  for (const [intake, label] of [[absentIntake, '存量有值'], [absentIntakeEmpty, '存量空串']]) {
    const decision = byKey.get(intake.idempotencyKey)
    assert.equal(decision.decision, DECISIONS.SKIP, label + '、来料无键 ⇒ SKIP(X6 之前是 update:1 的空 update)')
    assert.equal(decision.conflictSummary.type, 'unchanged', label + ': 理由是 unchanged')
    assert.equal(Object.prototype.hasOwnProperty.call(decision, 'patch'), false, label + ': 没有 patch,一个字不写')
    assert.equal(JSON.stringify(decision).includes(EXT), false, label + ': 决策里不点名这一列')
  }

  const nullDecision = byKey.get(nullIntake.idempotencyKey)
  assert.equal(nullDecision.decision, DECISIONS.UPDATE, 'null 是值,不是缺席 ⇒ 仍是变更')
  assert.deepEqual(nullDecision.changedFields, [EXT])
  assert.equal(Object.prototype.hasOwnProperty.call(nullDecision.patch, EXT), true, 'null 进 patch(pickFields 同样投影 null)')
  assert.equal(nullDecision.patch[EXT], null)
  assert.deepEqual(refreshReason(nullDecision).changedFields, [EXT], '理由点名的列就是 patch 里的列')

  const changedDecision = byKey.get(changedIntake.idempotencyKey)
  assert.equal(changedDecision.decision, DECISIONS.UPDATE, '来料给了不同的值 ⇒ 仍是变更')
  assert.deepEqual(changedDecision.changedFields, [EXT])
  assert.equal(changedDecision.patch[EXT], '设计员乙')

  const sameDecision = byKey.get(sameIntake.idempotencyKey)
  assert.equal(sameDecision.decision, DECISIONS.SKIP, '来料给了相同的值 ⇒ 相等')

  const quantityDecision = byKey.get(quantityIntake.idempotencyKey)
  assert.equal(quantityDecision.decision, DECISIONS.UPDATE, '别的列真变了 ⇒ 照常 update')
  assert.deepEqual(quantityDecision.changedFields.slice().sort(), ['rawQuantity', 'totalQuantity'], '理由只列真正变了的列')
  assert.equal(Object.prototype.hasOwnProperty.call(quantityDecision.patch, EXT), false, 'patch 里没有来料没给的列')
  assert.equal(
    refreshReason(quantityDecision).changedFields.includes(EXT),
    false,
    'lastPlmConflictSummary 不点名 patch 里没有的列(#5625 代价 (b):理由与写入一致)',
  )
}

// lineage(:1605)/ identity(:1617)两处调用点:此前来料缺键同样从不写入(pickFields 一样跳过),
// 判成变更只会把行推进 manual_confirm;收窄后归 SKIP。键在值变 ⇒ 仍挂起。M3 ⇒ 本用例红。
function testX6LineageAndIdentityIgnoreKeysTheIntakeDidNotProvide() {
  // lineage:来料没有 `path` 键,存量的 path 是另一串 ⇒ 不算 lineage 变更。
  const lineageAbsent = row({ componentSourceId: 'PART-LN-ABSENT', pathTokens: ['PART-LN-ABSENT'] })
  delete lineageAbsent.path
  const lineageAbsentExisting = {
    ...row({ componentSourceId: 'PART-LN-ABSENT', pathTokens: ['PART-LN-ABSENT'] }),
    path: JSON.stringify(['ELSEWHERE', 'PART-LN-ABSENT']),
  }
  // lineage 对照:来料给了不同的 path ⇒ 仍是 lineage_mismatch。
  const lineageChanged = row({ componentSourceId: 'PART-LN-CHANGED', pathTokens: ['PART-LN-CHANGED'] })
  const lineageChangedExisting = { ...lineageChanged, path: JSON.stringify(['ELSEWHERE', 'PART-LN-CHANGED']) }
  // identity:来料没有 `material` 键,存量有 ⇒ 不算 identity 变更。
  const identityAbsent = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'] })
  delete identityAbsent.material
  const identityAbsentExisting = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'] })
  assert.equal(typeof identityAbsentExisting.material, 'string', '前提:存量这一列有值')
  // identity 对照:来料给了不同的 material ⇒ 仍是 component_identity_conflict。
  const identityChanged = row({ componentSourceId: 'PART-ID-CHANGED', pathTokens: ['PART-ID-CHANGED'], material: 'Iron' })
  const identityChangedExisting = { ...identityChanged, material: 'Steel' }

  const plan = planStockPreparationConflicts({
    expandedRows: [lineageAbsent, lineageChanged, identityAbsent, identityChanged],
    existingRows: [lineageAbsentExisting, lineageChangedExisting, identityAbsentExisting, identityChangedExisting],
    runId: 'run-x6-lineage-identity',
    plannedAt: '2026-09-12T00:00:00.000Z',
  })
  const byKey = new Map(plan.decisions.map((decision) => [decision.idempotencyKey, decision]))

  const lineageAbsentDecision = byKey.get(lineageAbsent.idempotencyKey)
  assert.equal(lineageAbsentDecision.decision, DECISIONS.SKIP, 'lineage:来料无 path 键 ⇒ 不算变更(X6 之前是 lineage_mismatch 挂起)')
  assert.equal(lineageAbsentDecision.conflictSummary.type, 'unchanged')
  const lineageChangedDecision = byKey.get(lineageChanged.idempotencyKey)
  assert.equal(lineageChangedDecision.decision, DECISIONS.MANUAL_CONFIRM, 'lineage:来料给了不同的 path ⇒ 仍挂起')
  assert.equal(lineageChangedDecision.conflictSummary.type, 'lineage_mismatch')
  assert.deepEqual(lineageChangedDecision.changedFields, ['path'])

  const identityAbsentDecision = byKey.get(identityAbsent.idempotencyKey)
  assert.equal(identityAbsentDecision.decision, DECISIONS.SKIP, 'identity:来料无 material 键 ⇒ 不算变更(X6 之前是 component_identity_conflict 挂起)')
  assert.equal(identityAbsentDecision.conflictSummary.type, 'unchanged')
  const identityChangedDecision = byKey.get(identityChanged.idempotencyKey)
  assert.equal(identityChangedDecision.decision, DECISIONS.MANUAL_CONFIRM, 'identity:来料给了不同的 material ⇒ 仍挂起')
  assert.equal(identityChangedDecision.conflictSummary.type, 'component_identity_conflict')
  assert.deepEqual(identityChangedDecision.changedFields, ['material'])

  assert.deepEqual(plan.counts, { add: 0, update: 0, skip: 2, inactive: 0, manual_confirm: 2 })
}

// 反驳 r1 blocker A1 —— **批级**后果,不只是行级。lineage / identity 调用点收窄后,那一行从
// manual_confirm 变 SKIP 的同时,整批的「挂起必须被显式承认」闸门也跟着松开:
//   `valid: counts[MANUAL_CONFIRM] === 0`(lib 的 return 处)由 false 翻成 true
//   ⇒ dry-run 状态 manual_confirm_required → ready(table-actions `dryRunStatus`)
//   ⇒ apply 不再 409 TABLE_ACTION_MANUAL_CONFIRM_REQUIRED(table-actions apply 的 MANUAL_CONFIRM 闸)
//   ⇒ 大 BOM 检查点 apply 的同一闸(large-bom-jobs LARGE_BOM_APPLY_MANUAL_CONFIRM_ACK_REQUIRED)
//   ⇒ MVP 快照路径的 `!plan.valid` 拒绝(STOCK_PREPARATION_MVP_SOURCE_EXPANSION_NOT_READY)
// 都不再触发 —— 同一批里那条 add 由「整批 409 拒绝」变成「直接写」。
// 可达性是**真实配置**,不是构造:readPlan.part.materialField 是可选项(bom-expansion normalizeReadPlan
// 的 part 可选列表);不配时 rowFromPart 照样把 `material` 键放到展开行上、值 undefined。
// 这里把「缺身份键的行 + 同批一条 add」的 valid 与 counts 前后钉死;对照组(键在值变)证明闸门本身
// 没丢。M1(去掉收窄)⇒ 本用例红:counts 回到 {add:1, manual_confirm:1}、valid=false。
function testX6AbsentIdentityKeyNoLongerHoldsTheWholeBatch() {
  const addRow = row({ componentSourceId: 'PART-NEW', pathTokens: ['PART-NEW'] })
  // 展开行的真实形状:键在、值 undefined(readPlan 未配 materialField)。
  const identityAbsent = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'], material: undefined })
  assert.equal(Object.prototype.hasOwnProperty.call(identityAbsent, 'material'), true, '前提:来料上键在')
  assert.equal(identityAbsent.material, undefined, '前提:来料上值为 undefined')
  const identityAbsentExisting = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'] })
  assert.equal(typeof identityAbsentExisting.material, 'string', '前提:存量这一列有值')

  const plan = planStockPreparationConflicts({
    expandedRows: [addRow, identityAbsent],
    existingRows: [identityAbsentExisting],
    runId: 'run-x6-batch-gate',
    plannedAt: '2026-09-12T00:00:00.000Z',
  })
  // X6 之前:counts = {add:1, manual_confirm:1}、valid=false ⇒ 同批那条 add 被整批 409 拦住,要
  // acceptManualConfirmHold=true 才能过。X6 之后:整批可执行,add 直接写。
  assert.deepEqual(
    plan.counts,
    { add: 1, update: 0, skip: 1, inactive: 0, manual_confirm: 0 },
    'X6:来料缺身份键的行是 SKIP、不是 manual_confirm(X6 之前 {add:1, manual_confirm:1})',
  )
  assert.equal(plan.valid, true, 'X6:整批不再挂起(X6 之前 valid=false ⇒ dry-run manual_confirm_required、apply 409)')
  const byKey = new Map(plan.decisions.map((decision) => [decision.idempotencyKey, decision]))
  const absentDecision = byKey.get(identityAbsent.idempotencyKey)
  assert.equal(absentDecision.decision, DECISIONS.SKIP)
  assert.equal(absentDecision.conflictSummary.type, 'unchanged')
  assert.equal(Object.prototype.hasOwnProperty.call(absentDecision, 'patch'), false, 'SKIP 行没有 patch:存量 material 一个字不动')
  const addDecision = byKey.get(addRow.idempotencyKey)
  assert.equal(addDecision.decision, DECISIONS.ADD, '同批那条 add 在闸门松开后直接写')
  assert.equal(addDecision.record.lastPlmRefreshRunId, 'run-x6-batch-gate')

  // 对照:来料给了**不同**的 material ⇒ 闸门原样:整批 valid=false,同批的 add 仍被拦在闸后。
  const identityChanged = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'], material: 'Iron' })
  const held = planStockPreparationConflicts({
    expandedRows: [addRow, identityChanged],
    existingRows: [identityAbsentExisting],
    runId: 'run-x6-batch-gate-control',
    plannedAt: '2026-09-12T00:00:00.000Z',
  })
  assert.deepEqual(held.counts, { add: 1, update: 0, skip: 0, inactive: 0, manual_confirm: 1 }, '键在值变 ⇒ 仍是 manual_confirm')
  assert.equal(held.valid, false, '键在值变 ⇒ 整批仍挂起(闸门本身没丢,只是缺键的行不再触发它)')
  const heldAdd = held.decisions.find((decision) => decision.idempotencyKey === addRow.idempotencyKey)
  assert.equal(heldAdd.decision, DECISIONS.ADD, '对照组里那条 add 的行级决策不变,变的是整批能否执行')
}

// 终审 blocker 1 —— 批级边界的**完整清单**。上一条用例只钉住了三类里的 add;`plan.valid`
// (lib 的 `valid: counts[MANUAL_CONFIRM] === 0`)由 false 翻 true,放开的是三类写:
//   (1) **add**:新建行(testX6AbsentIdentityKeyNoLongerHoldsTheWholeBatch 已钉);
//   (2) **mark_inactive**:既有行的 `active` 由 true 翻成 false —— 存量里不在本批的 active 行走
//       planner 的 existing-only 循环,补丁 = { active:false } + 四列刷新戳(makeInactiveDecision);
//   (3) **同批其余 update**:既有行的完整 `pickFields` 补丁(全部已给值 plm 列,不只 changed 列)。
// 生产闸 `cleanRowCount = add + update`(stock-preparation-table-actions.cjs:2191)**不数 inactive**:
// 「X6 让闸触发量变小」这句只约束 (1)(3),**不约束 (2)** —— mark_inactive 的写本来就在 maxCleanRows
// 覆盖面之外,X6 之前唯一拦住它的就是整批 409。
// 形状:一条来料缺身份键的既有行(readPlan 未配 materialField ⇒ 键在、值 undefined)+ 一条**不在批内**
// 的 active 既有行(⇒ mark_inactive)+ 一条数量真变的既有行(⇒ update)。
// X6 之前:counts.manual_confirm=1 ⇒ valid=false ⇒ dry-run manual_confirm_required、apply 409
// (不带 acceptManualConfirmHold)⇒ inactive 补丁与 update 补丁一起**永不落表**;X6 之后:valid=true,
// 三类都落。对照组(键在值变)证明闸门本身没丢。M1(去掉收窄)⇒ 本用例红在 `plan.valid` 那条断言。
function testX6AbsentIdentityKeyAlsoReleasesInactiveAndSameBatchUpdates() {
  // (a) 来料缺身份键的既有行:键在、值 undefined(真实形状,readPlan 未配 materialField)。
  const identityAbsent = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'], material: undefined })
  assert.equal(Object.prototype.hasOwnProperty.call(identityAbsent, 'material'), true, '前提:来料上键在')
  assert.equal(identityAbsent.material, undefined, '前提:来料上值为 undefined')
  const identityAbsentExisting = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'] })
  assert.equal(typeof identityAbsentExisting.material, 'string', '前提:存量这一列有值')
  // (b) 同批另一条既有行,数量真变 ⇒ 一次带值 update。
  const quantityChanged = row({ componentSourceId: 'PART-UPD', pathTokens: ['PART-UPD'], rawQuantity: 5, totalQuantity: 5 })
  const quantityChangedExisting = { ...quantityChanged, rawQuantity: 4, totalQuantity: 4 }
  // (c) 存量里一条**不在本批**的 active 行 ⇒ mark_inactive。
  const goneExisting = row({ componentSourceId: 'PART-GONE', pathTokens: ['PART-GONE'] })
  assert.equal(goneExisting.active, true, '前提:这条既有行当前是 active')

  const plan = planStockPreparationConflicts({
    expandedRows: [identityAbsent, quantityChanged],
    existingRows: [identityAbsentExisting, quantityChangedExisting, goneExisting],
    runId: 'run-x6-batch-inactive',
    plannedAt: '2026-09-12T00:00:00.000Z',
  })

  assert.equal(
    plan.valid,
    true,
    'X6:整批可执行 —— mark_inactive 与同批 update 的补丁这才会落表(X6 之前 valid=false ⇒ 整批 409,两者一起永不落)',
  )
  assert.deepEqual(
    plan.counts,
    { add: 0, update: 1, skip: 1, inactive: 1, manual_confirm: 0 },
    'X6:缺身份键的行是 SKIP(X6 之前 {update:1, skip:0, inactive:1, manual_confirm:1})',
  )

  // (2) mark_inactive:这是一次**真写**,且不在生产闸的覆盖面里。
  const inactive = byDecision(plan, DECISIONS.INACTIVE)[0]
  assert.equal(inactive.idempotencyKey, goneExisting.idempotencyKey)
  assert.equal(inactive.patch.active, false, 'mark_inactive:既有行的 active 由 true 翻成 false')
  assert.equal(typeof inactive.patch.active, 'boolean', 'active 是布尔 false,不是空串/字符串')
  assert.deepEqual(
    Object.keys(inactive.patch).sort(),
    ['active', 'lastPlmConflictSummary', 'lastPlmRefreshAt', 'lastPlmRefreshDecision', 'lastPlmRefreshRunId'],
    'inactive 补丁 = active + 四列刷新戳',
  )
  assert.equal(inactive.conflictSummary.type, 'missing_from_plm')

  // (3) 同批其余 update:补丁是 pickFields 的全部已给值 plm 列,不只 changed 列。
  const update = byDecision(plan, DECISIONS.UPDATE)[0]
  assert.equal(update.idempotencyKey, quantityChanged.idempotencyKey)
  assert.deepEqual(update.changedFields.slice().sort(), ['rawQuantity', 'totalQuantity'])
  assert.equal(update.patch.rawQuantity, 5)
  assert.equal(
    Object.prototype.hasOwnProperty.call(update.patch, 'componentName'),
    true,
    '同批 update 落的是全部已给值 plm 列(componentName 没变也在补丁里),不只 changed 列',
  )

  const skip = byDecision(plan, DECISIONS.SKIP)[0]
  assert.equal(skip.idempotencyKey, identityAbsent.idempotencyKey)
  assert.equal(skip.conflictSummary.type, 'unchanged')
  assert.equal(Object.prototype.hasOwnProperty.call(skip, 'patch'), false, 'SKIP 行没有 patch:存量 material 一个字不动')

  // 对照:来料给了**不同**的 material ⇒ 闸门原样,inactive / update 的行级决策不变,变的是整批能否执行。
  const identityChanged = row({ componentSourceId: 'PART-ID-ABSENT', pathTokens: ['PART-ID-ABSENT'], material: 'Iron' })
  const held = planStockPreparationConflicts({
    expandedRows: [identityChanged, quantityChanged],
    existingRows: [identityAbsentExisting, quantityChangedExisting, goneExisting],
    runId: 'run-x6-batch-inactive-control',
    plannedAt: '2026-09-12T00:00:00.000Z',
  })
  assert.deepEqual(held.counts, { add: 0, update: 1, skip: 0, inactive: 1, manual_confirm: 1 }, '键在值变 ⇒ 仍是 manual_confirm')
  assert.equal(held.valid, false, '键在值变 ⇒ 整批仍挂起:inactive 与 update 的补丁仍被整批 409 拦在闸后')
  assert.equal(byDecision(held, DECISIONS.INACTIVE)[0].patch.active, false, '对照组里 inactive 的行级决策不变')
  assert.equal(byDecision(held, DECISIONS.UPDATE)[0].idempotencyKey, quantityChanged.idempotencyKey, '对照组里 update 的行级决策不变')
}

function main() {
  testW3aMissingComponentDetailNeverReachesTheHoldOrTheLedger()
  testAddUpdateSkipInactive()
  testRowErrorsDoNotAbortGoodRows()
  testDuplicatesAndConflictsFailClosed()
  testConfirmedIdentityUpdates()
  testMissingKeysAndStrategyGuards()
  testHumanFieldWhitelistOrderIndependent()
  testPrimitiveValueComparisonFastPath()
  testTemplateTypeEquivalentValuesSkipAfterCreate()
  testTemplateNormalizationDoesNotHideRealIdentityOrLineageConflicts()
  testValuesFreeEvidence()
  testDuplicateExpandedKeyDiagnosticsValuesFree()
  testKeepMultipleRowsResolvesSurgically()
  testDuplicateResolutionEvidenceValuesFree()
  testKeepMultipleRowsBesideAnEarlierCleanRow()
  testKeptRowsAreNotGoneWhileTheirGroupIsHeldAgain()
  testARowThatLeftAHeldGroupIsGone()
  testAKeptGroupThatShrinksKeepsTheRowOfTheLineThatStays()
  testARowWrittenAloneStaysWhenItsPartGetsMoreLines()
  testAReplacementRowWrittenBeforeUpgradeKeepsItsEntries()
  testUnchangedKeptRowsArePairedRegardlessOfReadOrder()
  testASingleReparentedLineCanCarryPastItsOldInactiveRows()
  testAReusedLineNumberSurvivesDeletionOfTheInactiveRows()
  testRowsWhoseLineCannotBeToldAreAskedAbout()
  testAnInterruptedReplacementNeverRevivesAnEarlierGeneration()
  testASpecificationThatLeftUnderTheSameNameIsAskedAbout()
  testKeepMultipleRowsWithoutStableDiscriminatorHolds()
  testSourceCorrectionRequiredHoldsWithExplicitReason()
  testUnimplementedDuplicatePoliciesRemainHeldAsUnsupported()
  testO1bAnonymousFamiliesGetGranularityCorrectIdentities()
  testO1bIdentityIsReproducibleFromTheSameInput()
  testO1bKeyedHoldsAndTheReservedNamespaceAreUntouched()
  testDenormalizedParentAndSpecReachTheMainRow()
  testParentComponentNameIsTheUnsplitLegacyString()
  testRetiredParentPackColumnsAreNeverDerivedWhileTheTemplatePairStillIs()
  testMappedRetiredPackValuesPassThroughAndBlanksStayBlank()
  testDenormalizedFieldRegistryMatchesWhatIsActuallyDerived()
  testExistingRowsAreHealedOnTheTemplatePairAndNeverOnTheRetiredPair()
  testX6ChangedFieldsIgnoresKeysTheIntakeDidNotProvide()
  testX6RefreshSkipsRowsWhoseIntakeLacksTheColumn()
  testX6LineageAndIdentityIgnoreKeysTheIntakeDidNotProvide()
  testX6AbsentIdentityKeyNoLongerHoldsTheWholeBatch()
  testX6AbsentIdentityKeyAlsoReleasesInactiveAndSameBatchUpdates()
  testUndeclaredSpecSlotYieldsAnEmptyColumnAndNoError()
  testUnresolvableParentIsAbsenceNotAGuess()
  testExistingRowsAreBackfilledByAReRun()
  testTheHumanFieldWallIsUnaffected()

  console.log('stock-preparation-conflict-planner.test.cjs OK')
}

main()

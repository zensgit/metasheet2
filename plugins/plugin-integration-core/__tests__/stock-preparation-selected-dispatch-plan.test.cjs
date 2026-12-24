'use strict'

const assert = require('node:assert/strict')
const { attest, determination } = require('./fixtures/selected-execution-evidence.cjs')
const { indexSelectedExecutionEvidence } = require('../lib/stock-preparation-selected-execution-evidence.cjs')
const test = require('node:test')
const { planSelectedDispatch, indexSelectedDispatchOccurrences, provenRawQuantity, matchesSelectedChangeFields }
  = require('../lib/stock-preparation-selected-dispatch-plan.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
const {
  expandPlmProjectBom, PLM_STOCK_PREPARATION_BOM_READ_PLAN: legacy, __internals: { makeIdempotencyKey },
} = require('../lib/stock-preparation-bom-expansion.cjs')
const { bomReviewReceipts } = require('../lib/stock-preparation-bom-review-receipts.cjs')
const { __internals: { readExistingStockPreparationRows } } = require('../lib/stock-preparation-table-actions.cjs')
const {
  planStockPreparationConflicts, EXISTING_ROW_RECORD_REF, EXISTING_ROW_CREATED_BY, __internals: { duplicateResolvedKey },
} = require('../lib/stock-preparation-conflict-planner.cjs')

// No server or persistent store. The production mapper and record reader give us the actual
// snapshot vocabulary, logical fields, collision bit and non-JSON record envelope.
const scope = { tenantId: 'tenant-a', projectNo: 'P-7', sheetId: 'sheet-a' }
const path = ['assembly', 'part']
const key = makeIdempotencyKey(scope.projectNo, 'part', 'assembly', path)
const incoming = {
  componentSourceId: 'part', parentSourceId: 'assembly', path: JSON.stringify(path),
  componentCode: 'drawing', componentName: 'part-name', spec: 'M1', material: 'steel',
  sourceVersion: 'v1', rawQuantity: 1, totalQuantity: 5, designUnit: 'mg',
}
const { snapshotBatch, snapshotLines: [snapshotLine] } = planBomSnapshotSyncRun({
  permission: 'admin', projectId: 'sample-business-project', snapshotBatchId: 'batch-2', snapshotVersion: 2,
  syncRunId: 'sample-run', expansionResult: { rows: [incoming] },
})

function fixture({ mode = 'supplement', quantities = [2], target = 5, spec = 'M1' } = {}) {
  const source = {
    ...scope, demandId: 'stable-demand', matchCount: 1, activeRecordCount: quantities.length, declaredUnit: incoming.designUnit,
    snapshotBatchId: snapshotBatch.snapshotBatchId, snapshotVersion: snapshotBatch.snapshotVersion,
    snapshotLineId: snapshotLine.snapshotLineId, line: { ...snapshotLine, totalQuantity: target, spec },
  }
  const rows = quantities.map((totalQuantity, i) => {
    const recordId = 'rec-' + i
    const idempotencyKey = quantities.length === 1 ? key : duplicateResolvedKey(key, 'same-group', 'sourceDetail', 'line-' + i)
    return {
      ...scope, recordId, idempotencyKey, designUnit: 'mg', demandId: source.demandId,
      completion: { recordId, recordVersion: i + 1, state: i ? 'open' : 'completed' },
      row: {
        [EXISTING_ROW_RECORD_REF]: { id: recordId, version: i + 1 },
        projectNo: scope.projectNo, active: true, idempotencyKey, path: incoming.path,
        componentSourceId: 'part', parentSourceId: 'assembly', componentCode: 'drawing',
        componentName: 'part-name', sourceVersion: 'v1', material: 'steel', componentSpec: 'M1', totalQuantity,
        notes: 'never copy', leadTimeDays: 0, demandDate: '2026-01-01', ext_note: 'operator-only',
      },
    }
  })
  const references = mode === 'independent' ? [] : rows.map(({ recordId }, i) => ({ recordId, recordVersion: i + 1 }))
  const input = { scope: { ...scope }, source, rows, decision: { mode, references } }
  if (mode === 'reduce') {
    input.scope.registrationId = 'registered-a'
    input.source.registrationId = input.scope.registrationId
    for (const binding of rows) {
      binding.registrationId = input.scope.registrationId
      attest(binding, source, binding.completion.state === 'completed' ? 0 : binding.row.totalQuantity)
    }
  }
  return input
}

function reduction() {
  const input = fixture({ mode: 'reduce', quantities: [4, 2], spec: 'M2', target: 5 })
  input.rows[1].row.componentSpec = 'M2'
  attest(input.rows[1], input.source)
  input.decision.references[1].reduceBy = 1
  return input
}

function blocked(input, code) {
  // A refusal returns no partial plan and no business values, including on the last invalid item.
  assert.deepEqual(planSelectedDispatch(input), { ok: false, code })
}

test('a real mapped snapshot and a scoped envelope use totalQuantity, never per-level quantity or cell ids', async () => {
  const input = fixture()
  input.source.line = snapshotLine
  const binding = input.rows[0]
  const data = JSON.parse(JSON.stringify(binding.row))
  delete data.totalQuantity
  data.physicalQty = 2
  data.id = 'forged'
  data.version = 999
  const target = { sheetId: scope.sheetId, fieldIdMap: { totalQuantity: 'physicalQty' } }
  const records = { async queryRecords(query) {
    assert.equal(query.sheetId, scope.sheetId)
    assert.deepEqual(query.filters, { projectNo: scope.projectNo })
    return [{ id: binding.recordId, version: 1, data }]
  } }
  const read = async () => (await readExistingStockPreparationRows(records, target, scope.projectNo))[0]
  binding.row = await read()
  assert.equal(snapshotLine.designQty, 1)
  assert.equal(snapshotLine.totalQuantity, 5)
  assert.equal(planSelectedDispatch(input).delta, 3)
  data.totalQuantity = 2
  binding.row = await read()
  blocked(input, 'RECORD_UNBOUND')
})

test('completed 2 → 5 creates only 3, independent 5 totals 7, original fields are neither copied nor modified', () => {
  for (const [mode, basis, delta, total] of [['supplement', 2, 3, 5], ['independent', 0, 5, 7]]) {
    const input = fixture({ mode })
    input.rows[0].row.issueConfirmDate = '2026-02-02'
    const before = JSON.stringify(input)
    const plan = planSelectedDispatch(input)
    assert.equal(plan.ok, true)
    assert.deepEqual([plan.basis, plan.delta, plan.total], [basis, delta, total])
    assert.deepEqual(plan.create, { kind: mode, fields: { totalQuantity: delta, componentSpec: 'M1' } })
    assert.deepEqual(plan.reductions, [])
    assert.deepEqual(plan.checks, [{ recordId: 'rec-0', recordVersion: 1, idempotencyKey: key }])
    assert.equal(plan.source.snapshotLineId, snapshotLine.snapshotLineId)
    assert.equal(plan.source.snapshotVersion, 2)
    assert.equal(JSON.stringify(input), before)
    assert.equal(/never copy|operator-only|issueConfirmDate|demandDate|leadTimeDays/.test(JSON.stringify(plan)), false)
  }
})

test('change model only on the increment and keep previous models, including later mixed batches', () => {
  const input = fixture({ quantities: [4, 2], spec: 'M2', target: 8 })
  input.rows[1].row.componentSpec = 'M2'
  blocked(input, 'MODEL_TREATMENT_REQUIRED')
  input.decision.treatment = 'all'
  blocked(input, 'MODEL_TREATMENT_INVALID')
  input.decision.treatment = 'increment'
  const plan = planSelectedDispatch(input)
  assert.deepEqual(plan.create, { kind: 'supplement', fields: { totalQuantity: 2, componentSpec: 'M2' } })
  assert.deepEqual(plan.reductions, [])
  assert.equal(input.rows[0].row.componentSpec, 'M1')
  assert.equal(plan.total, 8)
})

test('reductions allocate exactly across open versions, never rewrite models or human cells', () => {
  const input = reduction()
  const before = JSON.stringify(input)
  const plan = planSelectedDispatch(input)
  assert.deepEqual([plan.basis, plan.delta, plan.total, plan.create], [6, -1, 5, null])
  assert.deepEqual(plan.reductions, [{ recordId: 'rec-1', recordVersion: 2, patch: { totalQuantity: 1 } }])
  assert.equal(JSON.stringify(input), before)
  const multi = fixture({ mode: 'reduce', quantities: [2, 2, 3], target: 4 })
  multi.decision.references[1].reduceBy = 1
  multi.decision.references[2].reduceBy = 2
  assert.deepEqual(planSelectedDispatch(multi).reductions, [
    { recordId: 'rec-1', recordVersion: 2, patch: { totalQuantity: 1 } },
    { recordId: 'rec-2', recordVersion: 3, patch: { totalQuantity: 1 } },
  ])
  attest(multi.rows[2], multi.source, 0)
  blocked(multi, 'RECORD_COMPLETED')
})

test('a recorded department completion protects the row even when a separate determination says open', async () => {
  for (const [field, value, code] of [
    ['warehouseDone', true, 'RECORD_COMPLETED'],
    ['procurementDone', true, 'RECORD_COMPLETED'],
    ['warehouseDone', 'true', 'COMPLETION_UNVERIFIED'],
    ['procurementDone', false, null],
  ]) {
    const input = reduction()
    const binding = input.rows[1]
    const data = { ...binding.row, physicalDone: value }
    const target = { sheetId: scope.sheetId, fieldIdMap: { [field]: 'physicalDone' } }
    const records = { async queryRecords() { return [{ id: binding.recordId, version: 2, data }] } }
    const [read] = await readExistingStockPreparationRows(records, target, scope.projectNo)
    binding.row = read
    attest(binding, input.source)
    if (code) blocked(input, code)
    else assert.equal(planSelectedDispatch(input).ok, true)
  }
  const unchecked = reduction()
  unchecked.rows[1].row.warehouseDone = false
  unchecked.rows[1].row.procurementDone = false
  delete unchecked.rows[1].completion
  blocked(unchecked, 'COMPLETION_UNVERIFIED')
})

test('only a version-bound server determination can open a reduction', () => {
  for (const change of [
    entry => { delete entry.completion },
    entry => { entry.completion.state = 'unknown' },
    entry => { entry.completion.state = false },
    entry => { entry.completion.recordId = 'rec-0' },
    entry => { entry.completion.recordVersion = 1 },
  ]) {
    const input = reduction()
    const entry = input.rows[1]
    Object.assign(entry.row, { procurementDone: false, warehouseDone: false, stockPreparationStatus: 'open', state: 'open' })
    entry.completion = { ...entry.completion }
    change(entry)
    blocked(input, 'COMPLETION_UNVERIFIED')
  }
  const input = reduction()
  input.decision.references[0].reduceBy = 1
  delete input.decision.references[1].reduceBy
  blocked(input, 'RECORD_COMPLETED')
})

test('open alone or a different registration, demand, model, unit or prior total cannot prove a quantity', () => {
  for (const field of ['tenantId', 'projectNo', 'sheetId', 'registrationId', 'demandId', 'componentSpec', 'designUnit', 'totalQuantity']) {
    const input = reduction()
    input.rows[1].completion = { ...input.rows[1].completion, [field]: field === 'totalQuantity' ? 3 : 'other' }
    blocked(input, 'COMPLETION_UNVERIFIED')
  }
  for (const value of [undefined, null, 0, -1, 0.5, '1', true, 3, Number.MAX_SAFE_INTEGER + 1]) {
    const input = reduction()
    input.rows[1].completion = { ...input.rows[1].completion, unexecutedQuantity: value }
    blocked(input, 'COMPLETION_UNVERIFIED')
  }
  for (const change of [
    input => { input.scope.registrationId = 'other' },
    input => { input.source.registrationId = 'other' },
    input => { input.rows[0].registrationId = 'other' },
    input => { delete input.rows[1].registrationId },
    input => { input.rows[1].row.issueConfirmDate = '2026-01-02' },
    input => { input.rows[1].row.actualArrivalDate = '2026-01-02' },
    input => {
      const entry = input.rows[1]
      entry.row.completion = entry.completion
      entry.row.unexecutedQuantity = 2
      entry.completion = { recordId: entry.recordId, recordVersion: 2, state: 'open' }
    },
  ]) {
    const input = reduction()
    change(input)
    blocked(input, 'COMPLETION_UNVERIFIED')
  }
})

test('completed and open facts require the same current registration, demand, physical row and batch', () => {
  const { scope, source, rows } = reduction()
  const facts = [determination(rows[0], source, 0), determination(rows[1], source, 1)]
  const index = values => indexSelectedExecutionEvidence(scope, source, rows, values)
  assert.equal(index([...facts].reverse()).size, 2)
  for (const i of [0, 1]) {
    const fail = patch => {
      const reply = facts.slice()
      reply[i] = { ...facts[i], ...patch }
      assert.equal(index(reply).size, 0, JSON.stringify(patch))
    }
    for (const key of ['tenantId', 'projectNo', 'sheetId', 'registrationId', 'demandId', 'componentSpec',
      'designUnit', 'recordId', 'snapshotBatchId', 'snapshotLineId']) fail({ [key]: 'unrelated' })
    for (const key of ['recordVersion', 'totalQuantity', 'snapshotVersion']) fail({ [key]: facts[i][key] + 1 })
    for (const patch of [{ determinationId: '' }, { determinationVersion: 0 }, { determinationVersion: '1' },
      { state: 'pending' }, { revoked: true }, { unexecutedQuantity: i ? 0 : 1 }, { unexecutedQuantity: null },
      { unexecutedQuantity: '1' }, { unexecutedQuantity: 0.5 }, { unexecutedQuantity: 9 }]) fail(patch)
  }
  assert.equal(index([facts[0], facts[0]]).size, 0)
  assert.equal(index([facts[0], { ...facts[1], determinationId: facts[0].determinationId }]).size, 0)
  assert.equal(index(null).size, 0)
})

test('a copied completed flag cannot clear a sibling or bypass the retained-model decision', () => {
  for (const mutate of [
    input => { input.rows[0].completion = JSON.parse(JSON.stringify(input.rows[0].completion)) },
    input => { input.rows[0].completion = { recordId: 'rec-0', recordVersion: 1, state: 'completed' } },
    input => { input.rows[0].completion = { ...input.rows[0].completion, tenantId: 'elsewhere' } },
    input => { input.rows[0].completion = reduction().rows[0].completion },
    input => { input.rows[1].completion = { ...input.rows[1].completion } },
  ]) {
    const input = reduction()
    mutate(input)
    input.decision.treatment = 'keep'
    blocked(input, 'COMPLETION_UNVERIFIED')
  }
  const input = reduction()
  input.rows[0].row.procurementDone = true
  input.rows[0].completion = { ...input.rows[0].completion, tenantId: 'elsewhere' }
  blocked(input, 'MODEL_TREATMENT_REQUIRED')
  input.decision.treatment = 'keep'
  assert.equal(planSelectedDispatch(input).ok, true)
})

test('the exact unexecuted quantity caps a private plan even when the row would stay positive', () => {
  const input = fixture({ mode: 'reduce', quantities: [4, 5], target: 7 })
  attest(input.rows[1], input.source, 1)
  input.decision.references[1].reduceBy = 2
  blocked(input, 'REDUCTION_EXCEEDS_UNEXECUTED')
  input.source.line.totalQuantity = 8
  input.decision.references[1].reduceBy = 1
  assert.deepEqual(planSelectedDispatch(input).reductions, [
    { recordId: 'rec-1', recordVersion: 2, patch: { totalQuantity: 4 } },
  ])
  delete input.rows[0].completion
  blocked(input, 'COMPLETION_UNVERIFIED')
})

test('zero would require retirement, never return an active zero row, partial patch or delete', () => {
  const input = reduction()
  input.source.line.totalQuantity = 4
  input.decision.references[1].reduceBy = 2
  blocked(input, 'ROW_RETIREMENT_REQUIRED')
  attest(input.rows[1], input.source, 0)
  blocked(input, 'RECORD_COMPLETED')
  delete input.rows[1].completion
  blocked(input, 'COMPLETION_UNVERIFIED')
  const all = fixture({ mode: 'reduce', target: 0 })
  attest(all.rows[0], all.source)
  all.decision.references[0].reduceBy = 2
  blocked(all, 'ROW_RETIREMENT_REQUIRED')
  const partial = fixture({ mode: 'reduce', quantities: [3, 2, 2], target: 4 })
  partial.decision.references[1].reduceBy = 1
  partial.decision.references[2].reduceBy = 2
  blocked(partial, 'ROW_RETIREMENT_REQUIRED')
})

test('a different retained open model requires keep, and a model change cannot rewrite old rows', () => {
  const input = reduction()
  input.rows[1].row.componentSpec = 'M1'
  attest(input.rows[1], input.source)
  blocked(input, 'MODEL_TREATMENT_REQUIRED')
  input.decision.treatment = 'all'
  blocked(input, 'MODEL_TREATMENT_INVALID')
  input.decision.treatment = 'keep'
  assert.deepEqual(planSelectedDispatch(input).reductions, [
    { recordId: 'rec-1', recordVersion: 2, patch: { totalQuantity: 1 } },
  ])
  const mixed = reduction()
  attest(mixed.rows[0], mixed.source)
  blocked(mixed, 'MODEL_TREATMENT_REQUIRED')
})

test('an identity or PLM version conflict blocks only its own server-bound demand', () => {
  const second = fixture()
  second.source.demandId = second.rows[0].demandId = 'other-demand'
  second.source.snapshotLineId = second.source.line.snapshotLineId = 'other-snapshot-line'
  second.rows[0].recordId = second.rows[0].row[EXISTING_ROW_RECORD_REF].id = 'other-record'
  second.decision.references[0].recordId = second.rows[0].completion.recordId = 'other-record'
  const expected = planSelectedDispatch(second)
  assert.equal(expected.ok, true)
  for (const mode of ['supplement', 'independent', 'reduce']) {
    for (const field of ['componentCode', 'componentName', 'sourceVersion', 'material']) {
      const first = mode === 'reduce' ? reduction() : fixture({ mode })
      first.rows[0].row[field] = 'changed'
      blocked(first, 'IDENTITY_MISMATCH')
      assert.deepEqual(planSelectedDispatch(second), expected)
    }
  }
  const unknown = fixture()
  delete unknown.source.line.childVersion
  delete unknown.rows[0].row.sourceVersion
  blocked(unknown, 'SOURCE_INVALID')
})

test('declared quantity, unit, model, status, demand and record data are never client inputs', () => {
  for (const field of ['quantity', 'incoming', 'totalQuantity', 'unexecutedQuantity', 'spec', 'unit', 'state', 'completion', 'demandId', 'row', 'patch', 'verified']) {
    const input = fixture()
    input.decision[field] = 'forged'
    blocked(input, 'DECISION_INVALID')
    delete input.decision[field]
    input.decision.references[0][field] = 'forged'
    blocked(input, 'REFERENCE_INVALID')
  }
  blocked(null, 'INPUT_INVALID')
  blocked({}, 'DECISION_INVALID')
  const input = fixture({ mode: 'independent' })
  input.decision.references = fixture().decision.references
  blocked(input, 'INDEPENDENT_HAS_REFERENCES')
})

test('scope, stable demand, complete set, snapshot identity and source uniqueness are mandatory', () => {
  for (const field of ['tenantId', 'projectNo', 'sheetId']) {
    for (const part of ['scope', 'source', 'binding']) {
      const input = fixture()
      const target = part === 'binding' ? input.rows[0] : input[part]
      target[field] = 'another'
      blocked(input, 'SCOPE_MISMATCH')
    }
  }
  for (const [field, value, code] of [
    ['demandId', '', 'DEMAND_UNBOUND'], ['matchCount', 0, 'SOURCE_NOT_UNIQUE'], ['matchCount', 2, 'SOURCE_NOT_UNIQUE'],
    ['snapshotVersion', '02', 'SOURCE_INVALID'], ['snapshotBatchId', 'wrong', 'SOURCE_INVALID'],
    ['snapshotLineId', 'wrong', 'SOURCE_INVALID'], ['activeRecordCount', 2, 'RECORD_SET_INCOMPLETE'],
  ]) {
    const input = fixture()
    input.source[field] = value
    blocked(input, code)
  }
  for (const [field, value, code] of [
    ['lineStatus', 'inactive', 'SOURCE_INVALID'], ['lineStatus', 'incomplete', 'SOURCE_INVALID'],
    ['missingChildBom', true, 'SOURCE_INVALID'], ['designUnit', '', 'UNIT_UNVERIFIED'],
    ['designUnit', 'Mg', 'UNIT_UNVERIFIED'], ['spec', '', 'MODEL_UNVERIFIED'],
    ['pathKey', '["root"]', 'SOURCE_POSITION_UNSUPPORTED'], ['pathKey', 'invalid', 'SOURCE_POSITION_UNSUPPORTED'],
    ['pathKey', '["other","part"]', 'POSITION_MISMATCH'],
  ]) {
    const input = fixture()
    input.source.line[field] = value
    blocked(input, code)
  }
})

test('one-to-one record binding survives neither a forged envelope nor a moved, foreign or ambiguous row', () => {
  for (const [field, value, code] of [
    ['recordId', 'another', 'RECORD_UNBOUND'], ['demandId', 'another', 'DEMAND_MISMATCH'],
    ['idempotencyKey', 'another', 'RECORD_UNBOUND'], ['designUnit', undefined, 'UNIT_UNVERIFIED'],
  ]) {
    const input = fixture()
    input.rows[0][field] = value
    blocked(input, code)
  }
  for (const [field, value, code] of [
    [EXISTING_ROW_RECORD_REF, undefined, 'RECORD_UNBOUND'], [EXISTING_ROW_CREATED_BY, 'human', 'RECORD_UNBOUND'],
    ['active', 1, 'RECORD_UNBOUND'], ['projectNo', 'another', 'SCOPE_MISMATCH'],
    ['parentSourceId', 'another', 'POSITION_MISMATCH'], ['componentSourceId', 'another', 'POSITION_MISMATCH'],
    ['componentCode', 'different', 'IDENTITY_MISMATCH'], ['componentName', 'different', 'IDENTITY_MISMATCH'],
    ['sourceVersion', 'different', 'IDENTITY_MISMATCH'], ['material', 'different', 'IDENTITY_MISMATCH'],
    ['componentSpec', '', 'MODEL_UNVERIFIED'],
  ]) {
    const input = fixture()
    input.rows[0].row[field] = value
    blocked(input, code)
  }
  for (const wrong of ['manual:v1:rec-0', key + '::duplicate:sortLine:sha16:0000000000000000', key + 'x']) {
    const input = fixture()
    input.rows[0].row.idempotencyKey = input.rows[0].idempotencyKey = wrong
    blocked(input, 'POSITION_MISMATCH')
  }
  const duplicateKey = reduction()
  duplicateKey.rows[1].row.idempotencyKey = duplicateKey.rows[1].idempotencyKey = duplicateKey.rows[0].idempotencyKey
  blocked(duplicateKey, 'RECORD_NOT_UNIQUE')
  const duplicateId = reduction()
  duplicateId.rows[1].recordId = duplicateId.rows[1].row[EXISTING_ROW_RECORD_REF].id = 'rec-0'
  blocked(duplicateId, 'RECORD_NOT_UNIQUE')
})

test('stale, malformed, duplicate, foreign and omitted references do not shrink the comparison basis', () => {
  for (const [change, code] of [
    [refs => { refs[1].recordVersion = 1 }, 'REFERENCE_STALE'],
    [refs => { refs[0].recordVersion = '1' }, 'REFERENCE_INVALID'],
    [refs => { refs[1] = refs[0] }, 'REFERENCE_DUPLICATE'],
    [refs => { refs[1].recordId = 'other' }, 'REFERENCE_UNBOUND'],
    [refs => { refs.pop() }, 'REFERENCES_INCOMPLETE'],
    [refs => { refs.length = 0 }, 'REFERENCES_REQUIRED'],
  ]) {
    const input = reduction()
    change(input.decision.references)
    blocked(input, code)
  }
})

test('no implicit allocation, unsafe arithmetic, sign change, silent no-op or per-level fallback', () => {
  for (const value of [-1, 0.25, '5', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    const input = fixture()
    input.source.line.totalQuantity = value
    blocked(input, 'QUANTITY_INVALID')
    const prior = fixture()
    prior.rows[0].row.totalQuantity = value
    blocked(prior, 'QUANTITY_INVALID')
  }
  blocked(fixture({ mode: 'independent', target: Number.MAX_SAFE_INTEGER }), 'QUANTITY_INVALID')
  blocked(fixture({ quantities: [Number.MAX_SAFE_INTEGER, 1] }), 'QUANTITY_INVALID')
  blocked(fixture({ target: 2 }), 'NO_CHANGE')
  blocked(fixture({ target: 1 }), 'DIRECTION_MISMATCH')
  blocked(fixture({ mode: 'reduce' }), 'DIRECTION_MISMATCH')
  for (const value of [0, -1, 0.5, '1', 3]) {
    const input = reduction()
    input.decision.references[1].reduceBy = value
    blocked(input, 'REDUCTION_INVALID')
  }
  const input = reduction()
  delete input.decision.references[1].reduceBy
  blocked(input, 'REDUCTION_INCOMPLETE')
  input.rows[1].row.totalQuantity = 3
  attest(input.rows[1], input.source)
  input.source.line.totalQuantity = 6
  input.decision.references[1].reduceBy = 2
  blocked(input, 'REDUCTION_INCOMPLETE')
})

// Exercise the production expander, mapper, previous pull receipt and record reader together.
// Two positions have the same drawing, component, parent, version and path. Their descendants
// even share the same local relationship id/config. The ancestor config chain still differs.
const readPlan = {
  ...legacy,
  bomDetail: { ...legacy.bomDetail, relationshipIdField: 'LineId', relationshipConfigField: 'LineConfig' },
}

async function namedExpansion(quantity, reverse = false) {
  const details = [
    { bom_pid: 'top', part_id: 'part', LineId: 'left', LineConfig: 'cfg-left', Bom_ExAttr1: quantity },
    { bom_pid: 'top', part_id: 'part', LineId: 'right', LineConfig: 'cfg-right', Bom_ExAttr1: 7 },
    { bom_pid: 'sub', part_id: 'bolt', LineId: 'bolt-id', LineConfig: 'bolt-cfg', Bom_ExAttr1: 1 },
  ]
  const data = {
    DN_PDM_PathExAttrInfo: [{ FileCode: scope.projectNo, Parent_OBJ_ID: 'folder' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'folder' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'order', path_id: 'folder' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'order', part_id: 'assembly', quantity: 1 }],
    DN_PDM_PartLibraryInfo: ['assembly', 'part', 'bolt'].map(id => ({
      OBJ_ID: id, IdentityNo: id + '-drawing', IdentityName: id + ' M1', Material: 'steel', SysVer: 'v1',
    })),
    DN_PDM_BomHeadInfo: [
      { part_id: 'assembly', bom_id: 'top', SysVer: 'v1', bom_able: true },
      { part_id: 'part', bom_id: 'sub', SysVer: 'v1', bom_able: true },
    ],
    DN_PDM_BomDetailsInfo: reverse ? details.reverse() : details,
  }
  const sourceAdapter = { async read({ object, filters }) {
    const records = data[object].filter(row => Object.entries(filters).every(([field, value]) => row[field] === value))
    return { records, done: true, metadata: { filtersApplied: true, filterFields: Object.keys(filters) } }
  } }
  const expansion = await expandPlmProjectBom({ sourceAdapter, projectNo: scope.projectNo, readPlan })
  assert.equal(expansion.status, 'expanded')
  assert.equal(expansion.rows.length, 5)
  return expansion
}

function namedBatch(expansionResult, version) {
  return planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'sample-business-project', snapshotBatchId: 'batch-' + version,
    snapshotVersion: version, syncRunId: 'sync-' + version, defaultDesignUnit: 'mg', readPlan, expansionResult,
  })
}

function occurrenceIndex(expansionResult, batch) {
  return indexSelectedDispatchOccurrences({
    scope, expansionResult, ...batch, defaultDesignUnit: 'mg', confirmedUnit: confirmedUnitFor(batch.snapshotBatch),
  })
}

async function namedFixture() {
  const prior = await namedExpansion(2)
  const expansion = await namedExpansion(5, true)
  const batch = namedBatch(expansion, 2)
  const plan = planStockPreparationConflicts({
    expandedRows: prior.rows, existingRows: [], rowErrors: [], runId: 'prior-run', plannedAt: '2026-09-01T00:00:00.000Z',
  })
  const results = plan.decisions.map(({ decision, idempotencyKey }, index) =>
    ({ decision, index, idempotencyKey, recordId: 'record-' + index, status: 'created' }))
  const candidates = [...prior.rows.filter(row => row.componentSourceId === 'part'),
    prior.rows.find(row => row.componentSourceId === 'bolt')]
  const rules = candidates.map(row => ({
    ...scope, key: row.sourceRelationship.id, path: row.path, sourceVersion: row.sourceVersion,
    componentSourceId: row.componentSourceId, parentSourceId: row.parentSourceId,
    sourceLineId: row.sourceRelationship.id, sourceLineConfig: row.sourceRelationship.config,
    sourceContentDigest: 'a'.repeat(32), externalSystemId: 'synthetic-source',
  }))
  const receipts = bomReviewReceipts({
    rules, dryRun: { expansion: prior, refresh: { complete: true }, plan, existingRows: [] },
    applyResult: { status: 'succeeded', results },
  })
  // Current receipt production cannot resolve a repeated child with the same path, id
  // and config below two different parent occurrences. Do not invent a previous binding.
  assert.equal(receipts['bolt-id'], undefined)
  const recordsApi = { async queryRecords() {
    return results.map(({ index, recordId }) => ({ id: recordId, version: 3, data: plan.decisions[index].record }))
  } }
  const records = await readExistingStockPreparationRows(recordsApi, { sheetId: scope.sheetId, fieldIdMap: {} }, scope.projectNo)
  const index = occurrenceIndex(expansion, batch)
  function select(position) {
    const receipt = receipts[position]
    const row = records.find(record => record.idempotencyKey === receipt.idempotencyKey)
    const line = batch.snapshotLines.find(candidate => candidate.pathKey === receipt.idempotencyKey)
    const demandId = 'demand-' + position
    return {
      scope, source: {
        ...scope, demandId, matchCount: 1, activeRecordCount: 1, snapshotVersion: batch.snapshotBatch.snapshotVersion,
        snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId, line: { ...line },
        occurrence: index.get(line.snapshotLineId),
      },
      rows: [{ ...scope, ...receipt, demandId, designUnit: 'mg', row }],
      decision: { mode: 'supplement', references: [{ recordId: receipt.recordId, recordVersion: 3 }] },
    }
  }
  return { select, expansion, batch, index }
}

test('an exact occurrence survives reordered expansion, mapper, previous receipt and scoped record read', async () => {
  const { select, expansion, batch, index } = await namedFixture()
  const left = select('left')
  const right = select('right')
  assert.equal(index.size, 4)
  assert.equal(left.rows[0].row.path, right.rows[0].row.path)
  assert.notEqual(left.source.line.pathKey, right.source.line.pathKey)
  assert.equal(left.source.occurrence.path, incoming.path)
  assert.equal(Object.hasOwn(left.source.line, 'sourceRelationship'), false)
  assert.equal(planSelectedDispatch(right).code, 'NO_CHANGE')
  const plan = planSelectedDispatch(left)
  assert.equal(plan.ok, true)
  assert.deepEqual([plan.basis, plan.delta, plan.total], [2, 3, 5])
  assert.deepEqual(plan.checks, [{
    recordId: left.rows[0].recordId, recordVersion: 3, idempotencyKey: left.source.line.pathKey,
  }])
  assert.equal(plan.source.snapshotLineId, left.source.snapshotLineId)
  assert.equal(plan.source.demandId, left.source.demandId)
  assert.equal(Object.hasOwn(plan.source, 'occurrence'), false)
  left.decision = { mode: 'independent', references: [] }
  assert.equal(planSelectedDispatch(left).total, 7)
  const descendants = batch.snapshotLines.filter(line => line.childDrawingNo === 'bolt-drawing')
  const [a, b] = descendants.map(line => index.get(line.snapshotLineId))
  assert.equal(a.path, b.path)
  assert.equal(a.sourceLineId, b.sourceLineId)
  assert.equal(a.sourceLineConfig, b.sourceLineConfig)
  assert.notEqual(a.idempotencyKey, b.idempotencyKey)
  assert.equal(index.size, expansion.rows.length - 1)
})

test('a named proof cannot be inferred from a drawing, copied from JSON, or replayed across scope or batch', async () => {
  const { select, expansion, batch } = await namedFixture()
  const earlier = namedBatch(expansion, 1)
  const earlierIndex = occurrenceIndex(expansion, earlier)
  const left = select('left')
  const { occurrence, line } = left.source
  const priorLine = earlier.snapshotLines.find(candidate => candidate.pathKey === line.pathKey)
  assert.equal(priorLine.sourceFingerprint, line.sourceFingerprint)
  assert.notEqual(priorLine.snapshotLineId, line.snapshotLineId)
  const otherScope = indexSelectedDispatchOccurrences({
    ...batch, scope: { ...scope, tenantId: 'different' }, expansionResult: expansion, defaultDesignUnit: 'mg',
  })
  for (const proof of [
    null, JSON.parse(JSON.stringify(occurrence)), { ...occurrence, sourceLineId: 'forged' },
    select('right').source.occurrence, earlierIndex.get(priorLine.snapshotLineId), otherScope.get(line.snapshotLineId),
  ]) {
    const input = select('left')
    input.source.occurrence = proof
    blocked(input, 'SOURCE_OCCURRENCE_UNVERIFIED')
  }
  const missing = select('left')
  delete missing.source.occurrence
  blocked(missing, 'SOURCE_POSITION_UNSUPPORTED')
  const moved = select('left')
  moved.source.snapshotVersion++
  blocked(moved, 'SOURCE_OCCURRENCE_UNVERIFIED')
  for (const [field, value] of [
    ['pathKey', incoming.path], ['sourceFingerprint', 'changed'], ['totalQuantity', 50], ['designQty', 50],
    ['spec', 'other'], ['designUnit', 'Mg'], ['childDrawingNo', 'other'],
  ]) {
    const input = select('left')
    input.source.line[field] = value
    blocked(input, 'SOURCE_OCCURRENCE_UNVERIFIED')
  }
})

test('a named source needs the exact previous target, receipt, pull stamps and full key', async () => {
  const { select } = await namedFixture()
  for (const field of ['sourceLineId', 'sourceLineConfig', 'runId', 'writtenAt']) {
    const input = select('left')
    delete input.rows[0][field]
    blocked(input, 'POSITION_MISMATCH')
    input.rows[0][field] = 'different'
    blocked(input, 'POSITION_MISMATCH')
  }
  const right = select('right')
  const crossed = select('left')
  crossed.rows[0] = { ...right.rows[0], demandId: crossed.source.demandId }
  crossed.decision.references = right.decision.references
  blocked(crossed, 'POSITION_MISMATCH')
  for (const [field, value] of [
    ['path', '["assembly", "part"]'], ['parentSourceId', 'different'], ['componentSourceId', 'different'],
    ['lastPlmRefreshRunId', 'other'], ['lastPlmRefreshAt', 'other'],
    ['idempotencyKey', key], ['idempotencyKey', right.rows[0].idempotencyKey],
    ['idempotencyKey', duplicateResolvedKey(key, 'same-group', 'sourceDetail', 'left')],
  ]) {
    const input = select('left')
    const binding = input.rows[0]
    binding.row = { ...binding.row, [EXISTING_ROW_RECORD_REF]: binding.row[EXISTING_ROW_RECORD_REF], [field]: value }
    if (field === 'idempotencyKey') binding.idempotencyKey = value
    blocked(input, 'POSITION_MISMATCH')
  }
  const legacyInput = fixture()
  legacyInput.rows[0].sourceLineId = 'left'
  blocked(legacyInput, 'POSITION_MISMATCH')
})

test('an ambiguous, incomplete, ungrounded or re-keyed expansion cannot issue named evidence', async () => {
  const { expansion, batch } = await namedFixture()
  const reordered = structuredClone(batch)
  reordered.snapshotLines.reverse()
  assert.equal(occurrenceIndex(expansion, reordered).size, 4)
  for (const damage of [
    result => { result.valid = false },
    result => { result.status = 'failed' },
    result => { result.rowErrors.push({ type: 'missing_child_bom' }) },
    result => { result.errors.push({ type: 'ambiguous_bom_relationship' }) },
    result => { result.summary.duplicateSiblingsCollapsed = 1 },
    result => { result.summary.rowErrorsTruncated = true },
    result => { result.summary.rowsExpanded++ },
    result => { result.rows.pop() },
    result => { result.rows[1].sourceRelationship.id = 'other-id' },
    result => { result.rows[1].sourceFingerprint = batch.snapshotLines[1].sourceFingerprint },
    result => { result.rows[1].snapshotLineId = batch.snapshotLines[1].snapshotLineId },
  ]) {
    const damaged = structuredClone(expansion)
    damage(damaged)
    assert.equal(occurrenceIndex(damaged, batch).size, 0)
  }
  // Remap even the malformed inputs: validation must see the contradictions in the raw
  // expansion itself, not just that an immutable snapshot no longer matches its source.
  for (const damage of [
    rows => { rows[1].sourceRelationship.id = rows[3].sourceRelationship.id },
    rows => { rows[1].idempotencyKey = rows[3].idempotencyKey },
    rows => { rows[1].sourceRelationship.config = 'not-the-key' },
    rows => { rows[1].sourceRelationship.id = ' padded ' },
    rows => { delete rows[1].sourceRelationship },
    rows => { rows[1].path = '["assembly", "part"]' },
    rows => { rows[1].idempotencyKey += '::duplicate:sourceDetail:sha16:0000000000000000' },
    rows => { rows[1].idempotencyKey = makeIdempotencyKey('other', 'part', 'assembly', path, ['cfg-right']) },
    rows => { rows[2].parentOccurrenceKey = rows[3].idempotencyKey },
    rows => { rows[2].idempotencyKey = makeIdempotencyKey(scope.projectNo, 'bolt', 'part', [...path, 'bolt'], ['bolt-cfg']) },
    rows => { rows[2].idempotencyKey = makeIdempotencyKey(scope.projectNo, 'bolt', 'part', [...path, 'bolt'], ['other', 'bolt-cfg']) },
    rows => {
      rows[2].parentOccurrenceKey = makeIdempotencyKey(scope.projectNo, 'part', 'assembly', path, ['gone'])
      rows[2].idempotencyKey = makeIdempotencyKey(scope.projectNo, 'bolt', 'part', [...path, 'bolt'], ['gone', 'bolt-cfg'])
    },
  ]) {
    const damaged = structuredClone(expansion)
    damage(damaged.rows)
    assert.equal(occurrenceIndex(damaged, namedBatch(damaged, 2)).size, 0)
  }
  const duplicate = structuredClone(batch)
  duplicate.snapshotLines[1] = duplicate.snapshotLines[3]
  assert.equal(occurrenceIndex(expansion, duplicate).size, 0)
})

test('a valid named proof cannot reduce the guarded record set or loosen client permissions', async () => {
  const { select } = await namedFixture()
  for (const [change, code] of [
    [input => { input.source.matchCount = 2 }, 'SOURCE_NOT_UNIQUE'],
    [input => { input.source.activeRecordCount = 2 }, 'RECORD_SET_INCOMPLETE'],
    [input => { input.rows[0].demandId = 'another' }, 'DEMAND_MISMATCH'],
    [input => { input.rows[0].designUnit = 'Mg' }, 'UNIT_UNVERIFIED'],
    [input => { input.decision.references[0].recordVersion = 2 }, 'REFERENCE_STALE'],
    [input => { input.decision.references[0].recordId = 'another' }, 'REFERENCE_UNBOUND'],
  ]) {
    const input = select('left')
    change(input)
    blocked(input, code)
  }
  for (const field of [
    'scope', 'path', 'occurrence', 'sourceLineId', 'sourceLineConfig', 'idempotencyKey', 'runId', 'writtenAt',
    'declaredUnit', 'defaultDesignUnit', 'confirmedUnit', 'permission', 'role',
  ]) {
    const input = select('left')
    input.decision[field] = input.source.occurrence
    blocked(input, 'DECISION_INVALID')
    delete input.decision[field]
    input.decision.references[0][field] = input.source.occurrence
    blocked(input, 'REFERENCE_INVALID')
  }
})

function confirmedUnitFor(batch) {
  return { ...scope, snapshotBatchId: batch.snapshotBatchId, snapshotVersion: batch.snapshotVersion, designUnit: 'mg' }
}

test('a mapped default on a canonical path needs a confirmed unit for this project, snapshot and version', () => {
  const raw = { ...incoming }
  delete raw.designUnit
  const mapped = namedBatch({ rows: [raw] }, 2)
  const input = fixture()
  input.source.line = mapped.snapshotLines[0]
  assert.deepEqual(input.source.line, snapshotLine, 'mapper output alone cannot distinguish a default')
  delete input.source.declaredUnit
  blocked(input, 'UNIT_UNVERIFIED')
  input.source.defaultDesignUnit = 'mg'
  blocked(input, 'UNIT_UNVERIFIED')
  input.source.confirmedUnit = confirmedUnitFor(snapshotBatch)
  assert.equal(planSelectedDispatch(input).delta, 3)
  for (const [field, value] of [
    ['tenantId', 'other'], ['projectNo', 'other'], ['sheetId', 'other'], ['snapshotBatchId', 'batch-1'],
    ['snapshotVersion', 1], ['snapshotVersion', '02'], ['designUnit', 'Mg'],
  ]) {
    input.source.confirmedUnit = { ...confirmedUnitFor(snapshotBatch), [field]: value }
    blocked(input, 'UNIT_UNVERIFIED')
  }
  input.source.confirmedUnit = confirmedUnitFor(snapshotBatch)
  input.source.defaultDesignUnit = 'Mg'
  blocked(input, 'UNIT_UNVERIFIED')
  input.source.defaultDesignUnit = 'mg'
  for (const declared of ['Mg', ' mg ', '', false, null]) {
    input.source.declaredUnit = declared
    blocked(input, 'UNIT_UNVERIFIED')
  }
  input.source.declaredUnit = incoming.designUnit
  delete input.source.confirmedUnit
  assert.equal(planSelectedDispatch(input).delta, 3)
})

test('a named position uses explicit source units or a scoped confirmation, never a bare template default', async () => {
  const { select, expansion, batch } = await namedFixture()
  const confirmed = confirmedUnitFor(batch.snapshotBatch)
  function withUnit(rows, confirmedUnit) {
    const input = select('left')
    const index = indexSelectedDispatchOccurrences({
      scope, ...batch, expansionResult: { ...expansion, rows }, defaultDesignUnit: 'mg', confirmedUnit,
    })
    input.source.occurrence = index.get(input.source.snapshotLineId)
    return input
  }
  for (const config of [
    undefined, true, { ...confirmed, designUnit: 'Mg' }, { ...confirmed, snapshotBatchId: 'batch-1' },
    { ...confirmed, snapshotVersion: 1 }, { ...confirmed, projectNo: 'another' }, { ...confirmed, sheetId: 'other' },
  ]) {
    const input = withUnit(expansion.rows, config)
    input.source.declaredUnit = 'mg'
    input.source.confirmedUnit = confirmed
    blocked(input, 'UNIT_UNVERIFIED')
  }
  assert.equal(planSelectedDispatch(withUnit(expansion.rows, confirmed)).delta, 3)
  for (const field of ['designUnit', 'unit']) {
    const explicit = expansion.rows.map(row => ({ ...row, [field]: 'mg' }))
    assert.equal(planSelectedDispatch(withUnit(explicit)).delta, 3)
  }
  const conflicting = expansion.rows.map(row => ({ ...row, designUnit: 'mg', unit: 'Mg' }))
  blocked(withUnit(conflicting, confirmed), 'UNIT_UNVERIFIED')
  const malformed = expansion.rows.map(row => ({ ...row, designUnit: ' mg ' }))
  blocked(withUnit(malformed, confirmed), 'UNIT_UNVERIFIED')
})

test('a newly mapped relationship id cannot inherit a receipt with the old id and identical config and key', async () => {
  const { select, expansion } = await namedFixture()
  const input = select('left')
  const original = input.source.line
  const current = expansion.rows.find(row => row.idempotencyKey === original.pathKey)
  current.sourceRelationship.id = 'revised-left'
  const next = namedBatch(expansion, 3)
  const line = next.snapshotLines.find(candidate => candidate.pathKey === original.pathKey)
  const occurrence = occurrenceIndex(expansion, next).get(line.snapshotLineId)
  assert.equal(occurrence.sourceLineConfig, input.rows[0].sourceLineConfig)
  assert.equal(occurrence.idempotencyKey, input.rows[0].idempotencyKey)
  assert.notEqual(occurrence.sourceLineId, input.rows[0].sourceLineId)
  assert.notEqual(line.sourceFingerprint, original.sourceFingerprint)
  input.source = {
    ...input.source, line, occurrence, snapshotBatchId: line.snapshotBatchId,
    snapshotLineId: line.snapshotLineId, snapshotVersion: 3,
  }
  blocked(input, 'POSITION_MISMATCH')
  input.decision = { mode: 'independent', references: [] }
  blocked(input, 'POSITION_MISMATCH')
})

// Materialize an actual first append and round-trip its physical fields through the row reader.
const { indexSelectedAppendReceipts } = require('../lib/stock-preparation-selected-dispatch-plan.cjs')
const { buildSelectedAppendData } = require('../lib/stock-preparation-selected-append-data.cjs')
const { deriveProjectSheetObjectId } = require('../lib/stock-preparation-project-targets.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template } = require('../lib/stock-preparation-templates.cjs')
const registrationId = 'registered-a'
async function splitFixture(mode = 'supplement', spec = 'M1') {
  const old = fixture({ mode })
  const target = { sheetId: scope.sheetId, objectId: deriveProjectSheetObjectId(scope.tenantId, scope.projectNo),
    fieldIdMap: Object.fromEntries(template.fields.map(({ id }, i) => [id, 'fld_' + i])) }
  const { append } = buildSelectedAppendData({ ...old, registrationId, target, actorId: 'actor-a',
    operationId: '6f834020-99c3-4b97-a1a2-dd737133c852', plannedAt: '2026-12-19T06:20:00.000Z' })
  const { data, checks, fieldIdMap, actorId, ...metadata } = append
  const receipt = { ...metadata, recordId: 'new-row', recordVersion: 1, currentVersion: 2 }
  const [row] = await readExistingStockPreparationRows({ async queryRecords() {
    return [{ id: receipt.recordId, version: receipt.currentVersion, data }]
  } }, target, scope.projectNo)
  const evidence = { scope, registrationId, receipts: [receipt], sources: [old.source] }
  const split = { ...scope, row, designUnit: receipt.designUnit, recordId: receipt.recordId,
    demandId: receipt.demandId, idempotencyKey: receipt.recordKey,
    appendReceipt: indexSelectedAppendReceipts(evidence).get(receipt.recordId) }
  const input = fixture()
  input.scope.registrationId = registrationId
  const { snapshotLines: [line] } = planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'sample-business-project', snapshotBatchId: 'batch-3', snapshotVersion: 3,
    syncRunId: 'run-next', expansionResult: { rows: [{ ...incoming, totalQuantity: 6, spec }] },
  })
  if (mode === 'independent') { input.rows = []; input.decision.references = [] }
  input.rows.push(split)
  input.decision.references.push({ recordId: receipt.recordId, recordVersion: 2 })
  Object.assign(input.source, { snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId,
    snapshotVersion: 3, line, demandId: receipt.demandId, activeRecordCount: input.rows.length })
  return { input, split, receipt, evidence, old }
}

test('a committed +3 on 2 is counted once on the next pull of 6, with the latest live version', async () => {
  const { input, split } = await splitFixture()
  const plan = planSelectedDispatch(input)
  assert.deepEqual([plan.basis, plan.delta, plan.total], [5, 1, 6])
  assert.deepEqual(plan.checks[1], { recordId: split.recordId, recordVersion: 2, idempotencyKey: split.idempotencyKey })
  input.decision.references[1].recordVersion = 1
  blocked(input, 'REFERENCE_STALE')
  input.decision.references.pop()
  blocked(input, 'REFERENCES_INCOMPLETE')
})

test('an independent 5 next to the original 2 is its own demand even at the exact same position', async () => {
  const { input, old, split } = await splitFixture('independent')
  assert.equal(planSelectedDispatch(input).delta, 1)
  const original = fixture({ target: 6 })
  assert.equal(planSelectedDispatch(original).delta, 4)
  input.rows.push(old.rows[0])
  input.source.activeRecordCount++
  blocked(input, 'DEMAND_MISMATCH')
  split.demandId = input.source.demandId = old.source.demandId
  blocked(input, 'APPEND_RECEIPT_UNVERIFIED')
})

test('new specification on an existing split requires explicit increment, never an implicit reduction', async () => {
  const { input } = await splitFixture('supplement', 'M2')
  blocked(input, 'MODEL_TREATMENT_REQUIRED')
  input.decision.treatment = 'increment'
  const plan = planSelectedDispatch(input)
  assert.deepEqual(plan.create.fields, { totalQuantity: 1, componentSpec: 'M2' })
  assert.deepEqual(plan.reductions, [])
  input.source.line.totalQuantity = 4
  blocked(input, 'DIRECTION_MISMATCH')
  input.decision.mode = 'reduce'
  delete input.decision.treatment
  blocked(input, 'REDUCTION_INCOMPLETE')
  input.decision.references[1].reduceBy = 1
  blocked(input, 'COMPLETION_UNVERIFIED')
})

test('copies, stale records and mismatched append scope, origin or demand do not prove a split', async () => {
  const { input, split, evidence, receipt } = await splitFixture()
  const proof = split.appendReceipt
  for (const copy of [receipt, { ...proof }, JSON.parse(JSON.stringify(proof)), null, undefined]) {
    split.appendReceipt = copy
    blocked(input, 'APPEND_RECEIPT_UNVERIFIED')
  }
  split.appendReceipt = proof
  for (const [target, key, value] of [[input.scope, 'registrationId', 'new'], [split.row, 'lastPlmRefreshRunId', 'other'],
    [split.row, 'totalQuantity', 2], [split.row, 'componentSpec', 'M2'], [split, 'row', { ...split.row, [EXISTING_ROW_RECORD_REF]: { id: split.recordId, version: 3 } }]]) {
    const before = target[key]
    target[key] = value
    blocked(input, 'APPEND_RECEIPT_UNVERIFIED')
    target[key] = before
  }
  for (const [field, value] of [['recordKey', 'split:v1:' + '0'.repeat(64)], ['registrationId', 'other'],
    ['sourceLineId', 'other'], ['sourceBatchId', 'other'], ['sourceVersion', 1], ['designUnit', 'MG'],
    ['priorDemandId', 'other'], ['demandId', 'other'], ['currentVersion', undefined], ['recordVersion', undefined],
    ['operationId', 'other'], ['sourceQuantity', 99], ['quantity', 5], ['mode', 'independent'], ['sheetId', 'other']]) {
    assert.equal(indexSelectedAppendReceipts({ ...evidence, receipts: [{ ...receipt, [field]: value }] }).size, 0, field)
  }
  assert.equal(indexSelectedAppendReceipts({ ...evidence, receipts: [receipt, receipt] }).size, 0)
  assert.equal(indexSelectedAppendReceipts({ ...evidence, sources: [] }).size, 0)
  input.decision.appendReceipt = proof
  blocked(input, 'DECISION_INVALID')
})

test('a raw BOM usage change requires the actual archived relationship value as well as a matching baseline', () => {
  const fields = { totalQuantity: { before: 2, after: 5 }, rawQuantity: { before: 2, after: 5 } }
  const prior = { spec: 'M1', rawQuantity: 2 }
  const line = { spec: 'M1', designQty: 5, totalQuantity: 5 }
  const rawQuantity = provenRawQuantity({ rawQuantity: 5 }, line)
  assert.equal(rawQuantity, 5)
  assert.equal(matchesSelectedChangeFields(fields, prior, { line, rawQuantity }), true)

  for (const raw of [{ totalQuantity: 5 }, { rawQuantity: 3 }, { rawQuantity: 0 }, { rawQuantity: "5" }]) {
    const quantity = provenRawQuantity(raw, line)
    assert.equal(quantity, undefined)
    assert.equal(matchesSelectedChangeFields(fields, prior, { line, rawQuantity: quantity }), false)
  }
  assert.equal(matchesSelectedChangeFields(fields, { ...prior, rawQuantity: 4 }, { line, rawQuantity }), false)
  assert.equal(matchesSelectedChangeFields({ ...fields, material: { before: 'A', after: 'B' } }, prior, { line, rawQuantity }), false)
})

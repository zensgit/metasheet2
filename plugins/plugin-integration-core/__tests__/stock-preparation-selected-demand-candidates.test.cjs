'use strict'

const assert = require('node:assert/strict')
const { attest } = require('./fixtures/selected-execution-evidence.cjs')
const test = require('node:test')
const { createHash } = require('node:crypto')
const { resolveSelectedDemandCandidates: resolve, explainSelectedReduction: explain } = require('../lib/stock-preparation-selected-demand-candidates.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')

const scope = { tenantId: 'tenant', projectNo: 'P-7', sheetId: 'sheet', registrationId: 'registration' }
const path = ['assembly', 'part']
const key = makeIdempotencyKey(scope.projectNo, 'part', 'assembly', path)
const row = {
  projectNo: scope.projectNo, path: JSON.stringify(path), componentSourceId: 'part', parentSourceId: 'assembly',
  active: true, componentCode: 'drawing', componentName: 'part', sourceVersion: 'v1', componentSpec: 'M1',
  material: 'steel', totalQuantity: 2, idempotencyKey: key, notes: 'private', warehouseDone: true,
}
function snapshot(version, totalQuantity, demandId = 'original') {
  const { snapshotLines: [line] } = planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'project', snapshotBatchId: 'batch-' + version,
    snapshotVersion: version, syncRunId: 'run-' + version,
    expansionResult: { rows: [{ ...row, spec: 'M1', rawQuantity: 1, totalQuantity, designUnit: '件' }] },
  })
  return { ...scope, demandId, activeRecordCount: 1, matchCount: 1, declaredUnit: '件',
    snapshotVersion: version, snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId, line }
}
function fixture(mode = 'independent') {
  const prior = snapshot(2, 5)
  const digest = createHash('sha256').update(JSON.stringify([
    scope.tenantId, scope.projectNo, scope.sheetId, scope.registrationId, prior.snapshotBatchId, prior.snapshotLineId,
  ])).digest('hex')
  const receipt = {
    ...scope, operationId: '6f834020-99c3-4b97-a1a2-dd737133c852', mode, priorDemandId: prior.demandId,
    demandId: mode === 'supplement' ? prior.demandId : 'demand:v1:' + digest,
    sourceBatchId: prior.snapshotBatchId, sourceLineId: prior.snapshotLineId, sourceVersion: 2,
    recordKey: 'split:v1:' + digest, recordId: 'added', recordVersion: 1, currentVersion: 2,
    designUnit: '件', sourceQuantity: 5, quantity: mode === 'supplement' ? 3 : 5,
  }
  const original = { ...scope, demandId: prior.demandId, recordId: 'old', designUnit: '件', idempotencyKey: key,
    row: { ...row, [REF]: { id: 'old', version: 1 } } }
  const split = { ...scope, demandId: receipt.demandId, recordId: 'added', designUnit: '件', idempotencyKey: receipt.recordKey,
    row: { ...row, idempotencyKey: receipt.recordKey, totalQuantity: receipt.quantity,
      lastPlmRefreshRunId: receipt.operationId, [REF]: { id: 'added', version: 2 } } }
  const groups = mode === 'supplement' ? [[split, original]] : [[split], [original]]
  const demands = groups.map(rows => ({ demandId: rows[0].demandId, activeRecordCount: rows.length, rows }))
  return { scope, source: snapshot(3, 6), demands, receipts: [receipt], sources: [prior] }
}

test('independent quantities are sorted, require a choice and never total 7', () => {
  const input = fixture()
  const preview = resolve(input)
  assert.equal(preview.ok, true, preview.code)
  assert.equal(preview.selectionRequired, true)
  assert.equal(preview.selected, null)
  assert.deepEqual(preview.candidates.map(c => [c.basis, c.delta]), [[2, 4], [5, 1]])
  for (const candidate of preview.candidates) {
    assert.deepEqual(resolve({ ...input, selection: candidate.selection }).selected, candidate)
  }
  assert.equal(JSON.stringify(preview).includes('private'), false)
})

test('supplement is one complete baseline including the latest split version', () => {
  const input = fixture('supplement')
  const preview = resolve(input)
  assert.equal(preview.ok, true, preview.code)
  assert.equal(preview.selectionRequired, false)
  assert.equal(preview.candidates.length, 1)
  assert.equal(preview.selected.basis, 5)
  assert.equal(preview.selected.delta, 1)
  assert.deepEqual(preview.selected.references, [{ recordId: 'added', recordVersion: 2 }, { recordId: 'old', recordVersion: 1 }])
})

test('old implicit choice expires when an independent demand enters the same comparison', () => {
  const input = fixture()
  const single = resolve({ ...input, demands: input.demands.slice(1), receipts: [], sources: [] })
  assert.equal(single.selected.basis, 2)
  assert.deepEqual(resolve({ ...input, selection: single.selected.selection }), { ok: false, code: 'DEMAND_SELECTION_STALE' })
})

test('stale choices, partial and cross-demand references are rejected even after a JSON round trip', () => {
  const input = fixture()
  const [first, second] = JSON.parse(JSON.stringify(resolve(input).candidates))
  const selection = first.selection
  assert.equal(resolve({ ...input, selection }).selected.delta, 4)
  for (const change of [{ references: [] }, { references: second.references }, { demandId: second.demandId },
    { references: [{ recordId: 'old', recordVersion: 2 }] }, { snapshotVersion: 2 }, { reduceBy: 1 }]) {
    assert.deepEqual(resolve({ ...input, selection: { ...selection, ...change } }), { ok: false, code: 'DEMAND_SELECTION_STALE' })
  }
  input.demands.reverse()
  assert.deepEqual(resolve({ ...input, selection }).selected, first)
  input.demands[1].rows[0].row[REF].version = input.receipts[0].currentVersion = 3
  assert.deepEqual(resolve({ ...input, selection }), { ok: false, code: 'DEMAND_SELECTION_STALE' })
})

test('missing, stale or mismatched evidence never yields a partial list', () => {
  for (const mutate of [
    i => { i.demands.shift() }, i => { i.demands.pop() }, i => { i.receipts = []; i.sources = [] },
    i => { i.sources = [] }, i => { i.receipts[0].currentVersion = 1 }, i => { i.receipts[0].registrationId = 'other' },
    i => { i.sources[0].demandId = 'other' }, i => { i.demands[0].activeRecordCount++ },
    i => { i.demands[1].rows[0].row.idempotencyKey = 42 }, i => { i.demands[1].rows[0].sheetId = 'other' },
    i => { i.demands[0].rows[0].demandId = 'original' }, i => { i.demands.push(i.demands[1]) },
  ]) {
    const input = fixture()
    mutate(input)
    const result = resolve(input)
    assert.deepEqual(result, { ok: false, code: result.code }, String(mutate))
  }
})

test('smaller, unchanged and different-model quantities are previews with no implicit instructions', () => {
  const input = fixture('supplement')
  for (const [amount, effect] of [[4, 'review_reduction'], [5, 'no_change'], [6, 'supplement']]) {
    input.source.line.totalQuantity = amount
    input.source.line.spec = 'M2'
    const { selected } = resolve(input)
    assert.equal(selected.effect, effect)
    assert.equal(selected.modelTreatmentRequired, amount === 6)
    assert.equal(selected.references.some(r => 'reduceBy' in r), false)
    assert.equal('completion' in selected, false)
  }
})

function reductionFixture() {
  const input = fixture('supplement')
  input.source = snapshot(3, 2)
  const [split, original] = input.demands[0].rows
  original.row.componentSpec = 'M0'
  Object.assign(split.row, { procurementDone: false, warehouseDone: false, procurementReply: 'private',
    issueConfirmDate: '2026-12-19', stockPreparationStatus: 'open', state: 'open',
    completion: { state: 'open', recordId: 'added', recordVersion: 2 } })
  return input
}

test('reduction review separates completed and unknown quantities by physical record and model without leaking cells', () => {
  const input = reductionFixture()
  const before = JSON.stringify(input)
  const review = explain(input)
  assert.deepEqual(review, {
    ok: true, canApply: false, demandId: 'original', basis: 5, incomingQuantity: 2, incomingModel: 'M1',
    designUnit: '件', requestedReduction: 3, protectedQuantity: 2, unknownQuantity: 3,
    maxReduction: 0, unmetReduction: 3, modelTreatmentRequired: true,
    records: [
      { recordId: 'added', recordVersion: 2, model: 'M1', quantity: 3, state: 'unknown', completionEvidence: 'unverified',
        reason: 'COMPLETION_UNVERIFIED', maxReduction: 0 },
      { recordId: 'old', recordVersion: 1, model: 'M0', quantity: 2, state: 'protected', completionEvidence: 'department',
        reason: 'RECORD_COMPLETED', maxReduction: 0 },
    ],
    models: [
      { model: 'M0', quantity: 2, protectedQuantity: 2, unknownQuantity: 0, maxReduction: 0 },
      { model: 'M1', quantity: 3, protectedQuantity: 0, unknownQuantity: 3, maxReduction: 0, executionSignals: ['issue_confirmed'] },
    ],
  })
  assert.equal(JSON.stringify(input), before)
  assert.equal(JSON.stringify(review).includes('private'), false)
  assert.deepEqual(explain({ ...input, completion: { state: 'open' }, verified: true, reduceBy: 2 }), review)
  input.demands[0].rows.reverse()
  assert.deepEqual(explain(input), review)
})

test('no combination of empty, false, malformed or human completion values can open a reduction', () => {
  for (const value of [undefined, null, false, 'false', 0, '', 'open', 'true']) {
    const input = reductionFixture()
    const [split] = input.demands[0].rows
    Object.assign(split.row, { procurementDone: value, warehouseDone: value })
    const review = explain(input)
    assert.equal(review.records[0].state, 'unknown')
    assert.equal(review.maxReduction, 0)
  }
  for (const change of [
    binding => { binding.completion.recordVersion++ }, binding => { binding.completion.recordId = 'old' },
    binding => { binding.row.procurementDone = 'false' }, binding => { binding.row.warehouseDone = 0 },
    binding => { binding.completion.state = 'pending' },
  ]) {
    const input = reductionFixture()
    const [split] = input.demands[0].rows
    split.completion = { state: 'open', recordId: 'added', recordVersion: 2 }
    change(split)
    assert.equal(explain(input).maxReduction, 0, String(change))
  }
})

test('four completed and two new of another model against five incoming stay held without exact quantities', () => {
  const input = reductionFixture()
  const [split, original] = input.demands[0].rows
  original.row.totalQuantity = 4
  split.row.totalQuantity = 2
  delete split.row.issueConfirmDate
  split.completion = { state: 'open', recordId: 'added', recordVersion: 2 }
  input.receipts[0].quantity = 2
  input.receipts[0].sourceQuantity = 6
  input.sources[0] = snapshot(2, 6)
  input.source = snapshot(3, 5)
  attest(original, input.source, 0)
  const review = explain(input)
  assert.equal(review.ok, true, review.code)
  assert.equal(review.canApply, false)
  assert.deepEqual([review.basis, review.requestedReduction, review.maxReduction, review.unmetReduction], [6, 1, 0, 1])
  assert.deepEqual(review.models, [
    { model: 'M0', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
    { model: 'M1', quantity: 2, protectedQuantity: 0, unknownQuantity: 2, maxReduction: 0 },
  ])
  attest(split, input.source, 1)
  const partial = explain(input)
  assert.deepEqual([partial.maxReduction, partial.protectedQuantity, partial.unknownQuantity], [1, 4, 1])
  assert.equal(partial.canApply, false)
  split.registrationId = 'other'
  assert.equal(explain(input).maxReduction, 0)
})

test('execution dates hold the demand without exporting dates, implying completion or counting the same signal twice', () => {
  const input = reductionFixture()
  const [split, original] = input.demands[0].rows
  original.row.warehouseDone = false
  original.row.componentSpec = 'M1'
  Object.assign(split.row, { actualArrivalDate: '2026-11-15', unexecutedQuantity: 3 })
  attest(split, input.source)
  attest(original, input.source)
  const first = explain(input)
  assert.equal(first.maxReduction, 0)
  assert.equal(first.protectedQuantity, 0)
  assert.equal(first.unknownQuantity, 3)
  assert.deepEqual(first.models[0].executionSignals, ['issue_confirmed', 'arrival_recorded'])
  assert.deepEqual(first.records.map(r => r.maxReduction), [0, 0])
  assert.doesNotMatch(JSON.stringify(first), /2026-|unexecutedQuantity|determinationId/)
  original.row.issueConfirmDate = '2026-11-12'
  assert.deepEqual(explain(input).models[0].executionSignals, first.models[0].executionSignals)
  delete original.row.issueConfirmDate
  split.row.actualArrivalDate = '2026-02-30'
  split.row.issueConfirmDate = 'malformed'
  const invalid = explain(input)
  assert.equal(invalid.maxReduction, 0)
  assert.equal(Object.hasOwn(invalid.models[0], 'executionSignals'), false)
})

test('one unverified sibling holds the full demand even if a different model could cover the requested reduction', () => {
  const input = reductionFixture()
  const [split, original] = input.demands[0].rows
  input.source = snapshot(3, 4)
  original.row.warehouseDone = false
  delete split.row.issueConfirmDate
  attest(split, input.source)
  const review = explain(input)
  assert.equal(review.canApply, false)
  assert.deepEqual([review.requestedReduction, review.maxReduction, review.unknownQuantity], [1, 0, 2])
  assert.deepEqual(review.records.map(row => row.maxReduction), [0, 0])
  assert.deepEqual(review.models.map(model => model.maxReduction), [0, 0])
})

test('a version-bound server determination caps each retained row and model without allocating the reduction', () => {
  const input = reductionFixture()
  const [split, original] = input.demands[0].rows
  // Synthetic server bindings only. No open determination is supplied by current runtime reads.
  delete split.row.issueConfirmDate
  attest(split, input.source, 1)
  attest(original, input.source, 0)
  assert.equal(explain(input).maxReduction, 1)
  attest(split, input.source)
  const review = explain(input)
  assert.equal(review.canApply, false)
  assert.equal(review.modelTreatmentRequired, false)
  assert.deepEqual(review.records.map(r => [r.state, r.completionEvidence]), [['open', 'server'], ['completed', 'server']])
  assert.deepEqual([review.maxReduction, review.unmetReduction], [2, 1])
  assert.deepEqual(review.models.map(m => [m.model, m.maxReduction]), [['M0', 0], ['M1', 2]])
  for (const field of ['procurementDone', 'warehouseDone']) {
    split.row[field] = true
    const protectedResult = explain(input)
    assert.equal(protectedResult.protectedQuantity, 5)
    assert.equal(protectedResult.records[0].state, 'protected')
    assert.equal(protectedResult.records[0].completionEvidence, 'department')
    assert.equal(protectedResult.maxReduction, 0)
    split.row[field] = false
  }
  attest(original, input.source)
  original.row.warehouseDone = false
  input.source = snapshot(3, 4)
  const small = explain(input)
  assert.equal(small.modelTreatmentRequired, true)
  assert.deepEqual(small.models.map(m => m.maxReduction), [1, 1])
  assert.deepEqual([small.maxReduction, small.requestedReduction, small.unmetReduction], [1, 1, 0])
  assert.equal(small.records.some(entry => 'patch' in entry || 'reduceBy' in entry), false)
  input.source = snapshot(3, 0)
  const retire = explain(input)
  assert.deepEqual([retire.maxReduction, retire.unmetReduction], [3, 2])
  assert.equal(retire.canApply, false)
})

test('reduction explanation requires a current complete comparison and excludes other independent demand rows', () => {
  const input = fixture('independent')
  assert.deepEqual(explain(input), { ok: false, code: 'DEMAND_SELECTION_REQUIRED' })
  input.source = snapshot(3, 3)
  const [small, large] = resolve(input).candidates
  assert.deepEqual(explain({ ...input, selection: small.selection }), { ok: false, code: 'DIRECTION_MISMATCH' })
  const selection = JSON.parse(JSON.stringify(large.selection))
  const selected = explain({ ...input, selection })
  assert.deepEqual(selected.records.map(item => item.recordId), ['added'])
  assert.equal(selected.requestedReduction, 2)
  assert.equal(selected.protectedQuantity, 5)
  assert.deepEqual(explain({ ...input, selection: { ...selection, completion: 'open' } }), { ok: false, code: 'DEMAND_SELECTION_STALE' })
  input.demands[1].rows[0].row[REF].version++
  assert.deepEqual(explain({ ...input, selection }), { ok: false, code: 'DEMAND_SELECTION_STALE' })
  input.receipts[0].registrationId = 'other'
  assert.deepEqual(explain({ ...input, selection }), { ok: false, code: 'APPEND_RECEIPT_UNVERIFIED' })
})

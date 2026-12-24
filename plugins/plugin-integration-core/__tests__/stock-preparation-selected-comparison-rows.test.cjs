'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createHash } = require('node:crypto')
const { projectSelectedComparisonRows: project } = require('../lib/stock-preparation-selected-comparison-rows.cjs')
const { projectSelectedHolds } = require('../lib/stock-preparation-selected-hold-projection.cjs')
const { EXISTING_ROWS_MANUAL_PREFIX: MANUAL } = require('../lib/stock-preparation-manual-rows.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
const { holdFingerprint } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')

const scope = { tenantId: 'tenant', projectNo: 'P-7', sheetId: 'sheet', registrationId: 'registration' }
const path = ['assembly', 'part']
const key = makeIdempotencyKey(scope.projectNo, 'part', 'assembly', path)
const row = {
  projectNo: scope.projectNo, path: JSON.stringify(path), componentSourceId: 'part', parentSourceId: 'assembly',
  active: true, componentCode: 'drawing', componentName: 'part', sourceVersion: 'v1', componentSpec: 'M1',
  material: 'steel', totalQuantity: 2, idempotencyKey: key, notes: 'private', warehouseDone: true,
}
function snapshot(version, totalQuantity) {
  const { snapshotLines: [line] } = planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'project', snapshotBatchId: 'batch-' + version,
    snapshotVersion: version, syncRunId: 'run-' + version,
    expansionResult: { rows: [{ ...row, spec: 'M1', rawQuantity: 1, totalQuantity, designUnit: '件' }] },
  })
  return { ...scope, matchCount: 1, declaredUnit: '件', snapshotVersion: version,
    snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId, line }
}
function fixture(mode = 'supplement') {
  const hold = { kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', subject: { recordId: 'old' },
    detail: { recordId: 'old', recordVersion: 2, key, fields: { totalQuantity: { before: 2, after: 5 } } } }
  hold.fingerprint = holdFingerprint(hold)
  const input = { scope, hold, existingRows: [{ ...row, [REF]: { id: 'old', version: 2 } }],
    sources: [], appendReceipts: { ok: true, receipts: [] }, holdReceipts: [] }
  const prior = { ...snapshot(2, 5), sourceContentDigest: 'digest' }
  const digest = createHash('sha256').update(JSON.stringify([
    scope.tenantId, scope.projectNo, scope.sheetId, scope.registrationId, prior.snapshotBatchId, prior.snapshotLineId,
  ])).digest('hex')
  const receipt = {
    ...scope, operationId: '6f834020-99c3-4b97-a1a2-dd737133c852', mode, priorDemandId: 'legacy',
    demandId: mode === 'supplement' ? 'legacy' : 'demand:v1:' + digest,
    sourceBatchId: prior.snapshotBatchId, sourceLineId: prior.snapshotLineId, sourceVersion: 2,
    recordKey: 'split:v1:' + digest, recordId: 'added', recordVersion: 1, currentVersion: 2,
    designUnit: '件', sourceQuantity: 5, quantity: mode === 'supplement' ? 3 : 5,
  }
  input.sources.push(prior)
  input.appendReceipts.receipts.push(receipt)
  input.holdReceipts.push({ ...receipt, priorRecordId: 'old', priorRecordVersion: 2, holdId: 'history',
    holdFingerprint: hold.fingerprint, sourceContentDigest: 'digest' })
  input.existingRows.push({ ...row, idempotencyKey: receipt.recordKey, totalQuantity: receipt.quantity,
    lastPlmRefreshRunId: receipt.operationId, [REF]: { id: 'added', version: 2 } })
  return input
}

for (const mode of ['supplement', 'independent']) {
  test(`only a verified ${mode} is removed from read comparison, preserving manual and structural evidence`, () => {
    const input = fixture(mode)
    const original = input.existingRows[0]
    const other = { ...row, active: false, idempotencyKey: 'unrelated', [REF]: { id: 'other', version: 1 } }
    input.existingRows.push(other)
    const manual = ['manual']
    Object.defineProperty(input.existingRows, MANUAL, { value: manual })
    Object.freeze(input.existingRows)
    const result = project(input)
    assert.deepEqual(result, { ok: true, canApply: false, comparisonRows: [original, other] })
    assert.equal(result.comparisonRows[0], original)
    assert.equal(result.comparisonRows[1], other)
    assert.equal(result.comparisonRows[MANUAL], manual)
    assert.equal(input.existingRows.length, 3)
  })
}

for (const [reason, change] of Object.entries({
  'unverified ledger': x => { x.appendReceipts.ok = false },
  'incomplete links': x => x.holdReceipts.pop(),
  'duplicate link': x => x.holdReceipts.push(x.holdReceipts[0]),
  'foreign tenant': x => { x.sources[0].tenantId = 'elsewhere' },
  'foreign registration': x => { x.holdReceipts[0].registrationId = 'other' },
  'foreign sheet': x => { x.appendReceipts.receipts[0].sheetId = 'other' },
  'mismatched project': x => { x.existingRows[1].projectNo = 'other' },
  'stale link': x => { x.holdReceipts[0].sourceVersion++ },
  'different archive digest': x => { x.sources[0].sourceContentDigest = 'different' },
  'ambiguous occurrence': x => { x.sources[0].matchCount++ },
  'invalid archive path': x => { x.sources[0].line.pathKey = '["other","part"]' },
  'missing original': x => x.existingRows.shift(),
  'inactive original': x => { x.existingRows[0].active = false },
  'stale original': x => { x.existingRows[0][REF].version-- },
  'missing split': x => x.existingRows.pop(),
  'inactive split': x => { x.existingRows[1].active = false },
  'changed revision': x => { x.existingRows[1][REF].version++ },
  'changed quantity': x => { x.existingRows[1].totalQuantity++ },
  'changed origin': x => { x.existingRows[1].lastPlmRefreshRunId = 'other' },
  'aliased record': x => x.existingRows.push(x.existingRows[1]),
  'unknown marker': x => x.existingRows.push({ ...row, idempotencyKey: ' split:v2:pending', [REF]: { id: 'new', version: 1 } }),
})) {
  test(`refuses ${reason} without returning rows or write authority`, () => {
    const input = fixture()
    change(input)
    assert.deepEqual(project(input), { ok: false, code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' })
  })
}

test('only settled exact-batch holds leave the read preview, preserving structural and new-source holds', () => {
  const input = fixture()
  const { hold, sources: [source] } = input
  assert.equal(project(input).ok, true)
  const structural = { kind: 'removed', detail: { recordId: 'other' } }
  const holds = [hold, structural]
  const params = { ...input, ...source, holds, sourceLineByFingerprint: new Map([[hold.fingerprint, source.snapshotLineId]]) }
  assert.deepEqual(projectSelectedHolds(params), { processed: [hold], pending: [structural] })
  assert.deepEqual(projectSelectedHolds({ ...params, snapshotBatchId: 'next' }), { processed: [], pending: holds })
})

'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { resolveSelectedOriginalSource: resolve, resolveSelectedOriginalReceipt } = require('../lib/stock-preparation-selected-original-source.cjs')
const { buildExecutionIntent } = require('../lib/stock-preparation-execution-intent.cjs')
const { assembleSelectedRuntimeDemands } = require('../lib/stock-preparation-selected-runtime-demands.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
const { holdFingerprint } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')

const path = ['assembly', 'part']
const key = makeIdempotencyKey('P-7', 'part', 'assembly', path)
const ruleKey = 'a'.repeat(32)
const planDigest = 'plan'
function fixture() {
  const scope = { tenantId: 'tenant', projectNo: 'P-7', sheetId: 'sheet', registrationId: 'registration' }
  const row = { projectNo: scope.projectNo, path: JSON.stringify(path), componentSourceId: 'part', parentSourceId: 'assembly',
    active: true, componentCode: 'drawing', componentName: 'part', sourceVersion: 'v1', componentSpec: 'M1',
    material: 'steel', totalQuantity: 2, idempotencyKey: key, lastPlmRefreshRunId: 'run', lastPlmRefreshAt: '2026-12-19T08:00:00Z',
    [REF]: { id: 'old', version: 3 } }
  const hold = { kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', subject: { recordId: 'old' },
    detail: { recordId: 'old', recordVersion: 3, key, fields: { totalQuantity: { before: 2, after: 6 } } } }
  hold.fingerprint = holdFingerprint(hold)
  const archive = (version, totalQuantity) => {
    const { snapshotBatch, snapshotLines: [line] } = planBomSnapshotSyncRun({
      permission: 'admin', projectId: 'project', snapshotBatchId: 'batch-' + version,
      snapshotVersion: version, syncRunId: 'run-' + version,
      expansionResult: { rows: [{ ...row, spec: 'M1', rawQuantity: 1, totalQuantity, designUnit: '件' }] },
    })
    const source = { ...scope, matchCount: 1, declaredUnit: '件', snapshotVersion: version,
      snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId, line }
    return { snapshotBatch, sourceContentDigest: String(version).repeat(32), sourcesByKey: new Map([[key, source]]),
      sourcesByLineId: new Map([[line.snapshotLineId, source]]) }
  }
  const archives = [archive(1, 2), archive(2, 5), archive(3, 2)]
  const receipt = { recordId: 'old', runId: row.lastPlmRefreshRunId, writtenAt: row.lastPlmRefreshAt,
    sourceContentDigest: archives[0].sourceContentDigest, externalSystemId: 'system' }
  const execution = { id: 'written', status: 'succeeded', lane: 'small_apply', tenant_id: scope.tenantId,
    sheet_id: scope.sheetId, project_no: scope.projectNo, plan_digest: planDigest, bom_review_receipts: { [ruleKey]: receipt } }
  bindIntent(execution, [{ decision: 'add', idempotencyKey: key, record: row }])
  return { scope, existingRows: [row], hold, source: archive(4, 6).sourcesByKey.get(key), externalSystemId: 'system',
    executions: [execution], archives }
}
function bindIntent(execution, decisions, expectedRecords) {
  const intent = buildExecutionIntent({ plan: { decisions }, planDigest, expectedRecords })
  Object.assign(execution, { intent, intent_version: intent.version, intent_digest: intent.digest, intent_entry_count: intent.entryCount })
}

test('2 → 5 → 2 resolves the exact physical write, including after human edits and reordering', () => {
  const input = fixture()
  input.existingRows[0].notes = 'private'
  input.archives.reverse()
  const proof = resolve(input)
  assert.equal(proof.ok, true, proof.code)
  assert.equal(proof.originalSource.snapshotBatchId, 'batch-1')
  const result = assembleSelectedRuntimeDemands({ ...input, ...proof, holdReceipts: [], appendReceipts: { ok: true, receipts: [] }, sources: [] })
  assert.equal(result.ok, true, result.code)
  assert.equal(result.preview.selected.delta, 4)
})

test('unchanged skip receipts can reuse the original stamps but are never proof of a write', () => {
  const input = fixture()
  const skipped = structuredClone(input.executions[0])
  skipped.id = 'skipped'
  skipped.bom_review_receipts[ruleKey].sourceContentDigest = input.archives[2].sourceContentDigest
  bindIntent(skipped, [{ decision: 'skip', idempotencyKey: key }])
  input.executions.unshift(skipped)
  assert.equal(resolve(input).originalSource.snapshotBatchId, 'batch-1')
  input.executions.pop()
  assert.equal(resolve(input).ok, false)
})

test('a proven update needs the exact prior physical record and a higher live version', () => {
  const input = fixture()
  const row = input.existingRows[0]
  const bind = (id, version) => bindIntent(input.executions[0], [{ decision: 'update', idempotencyKey: key,
    patch: { totalQuantity: 2 } }], new Map([[key, { id, version, row: { ...row, totalQuantity: 1 } }]]))
  bind('old', 1)
  assert.equal(resolve(input).ok, true)
  bind('replacement', 1)
  assert.equal(resolve(input).ok, false)
  bind('old', 3)
  assert.equal(resolve(input).ok, false)
})

test('wrong scope, ambiguous writes, missing receipts and drift refuse without leaking physical evidence', () => {
  for (const change of [
    x => { x.archives.shift() }, x => { x.archives.push(x.archives[0]) }, x => { x.executions = [] },
    x => { x.executions[0].tenant_id = 'other' }, x => { x.executions[0].status = 'failed' },
    x => { x.executions[0].intent_digest = 'other' }, x => { x.executions[0].plan_digest = 'other' },
    x => { x.executions.push(x.executions[0]) }, x => { x.executions[0].bom_review_receipts[ruleKey].recordId = 'other' },
    x => { x.existingRows[0].lastPlmRefreshAt = 'other' }, x => { x.existingRows[0].lastPlmRefreshRunId = 'other' },
    x => { x.existingRows[0].totalQuantity = 3 }, x => { x.existingRows[0][REF].version++ },
    x => { x.externalSystemId = 'other' }, x => { x.archives[0].sourcesByKey.get(key).registrationId = 'other' },
    x => { x.archives[0].sourcesByLineId.clear() }, x => { x.hold.subject.recordId = 'other' },
    x => { x.source.line.pathKey = 'other' }, x => { x.existingRows.push(x.existingRows[0]) },
  ]) {
    const input = fixture()
    change(input)
    const result = resolve(input)
    assert.deepEqual(result, { ok: false, code: result.code }, String(change))
  }
  const input = fixture()
  delete input.archives
  assert.equal(resolveSelectedOriginalReceipt(input).bomReviewReceipt.sourceContentDigest, '1'.repeat(32))
})

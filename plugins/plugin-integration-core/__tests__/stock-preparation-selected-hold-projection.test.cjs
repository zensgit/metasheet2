'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { holdFingerprint } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { projectSelectedHolds } = require('../lib/stock-preparation-selected-hold-projection.cjs')

function fixture() {
  const scope = { tenantId: 'tenant', sheetId: 'sheet', projectNo: 'project', registrationId: 'registration' }
  const holds = ['prior', 'deferred'].map(recordId => {
    const hold = { kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', subject: { recordId },
      detail: { recordId, recordVersion: 3, key: 'same', fields: { totalQuantity: { before: 2, after: 5 } } } }
    return { ...hold, fingerprint: holdFingerprint(hold) }
  })
  const member = { ...scope, operationId: 'operation', recordId: 'split', recordVersion: 1,
    sourceBatchId: 'batch', sourceLineId: 'line', sourceVersion: 2 }
  return { scope, holds, sourceLineByFingerprint: new Map([[holds[0].fingerprint, 'line']]),
    snapshotBatchId: 'batch', snapshotVersion: 2, sourceContentDigest: 'digest',
    holdReceipts: [{ ...member, holdId: 'original', holdFingerprint: holds[0].fingerprint,
      priorRecordId: 'prior', priorRecordVersion: 3, sourceContentDigest: 'digest' }],
    appendReceipts: { ok: true, receipts: [{ ...member, currentVersion: 4 }] } }
}

test('a verified repeat observes a newer human fill, preserves deferrals and never changes the plan', () => {
  const input = fixture()
  const before = structuredClone(input)
  const [selected, deferred] = input.holds
  assert.deepEqual(projectSelectedHolds(input), { processed: [selected], pending: [deferred] })
  assert.deepEqual(input, before)
  Object.assign(selected, { id: 'original', status: 'open', ...input.scope })
  assert.deepEqual(projectSelectedHolds(input), { processed: [selected], pending: [deferred] })
})

test('new batches, changed evidence, unavailable live evidence and ambiguous matches remain visible', () => {
  for (const move of [
    x => { x.snapshotBatchId = 'new' }, x => { x.snapshotVersion++ }, x => { x.sourceContentDigest = 'new' },
    x => { x.scope.registrationId = 'next' }, x => { x.sourceLineByFingerprint.clear() },
    x => { x.sourceLineByFingerprint.set(x.holds[0].fingerprint, 'other') },
    x => { x.holds[0].detail.recordVersion++ }, x => { x.holds[0].detail.fields.totalQuantity.after++ },
    x => { x.holds[0].id = 'replacement' }, x => { x.holds.push(x.holds[0]) },
    x => { x.appendReceipts.ok = false }, x => { x.appendReceipts.receipts.length = 0 },
    x => { x.holdReceipts.push(x.holdReceipts[0]) }, x => { x.holdReceipts.length = 0 },
    ...['operationId', 'recordId', 'sourceLineId', 'sourceVersion', 'recordVersion', 'currentVersion', 'sheetId']
      .map(key => x => { delete x.appendReceipts.receipts[0][key] }),
    ...['holdFingerprint', 'holdId', 'priorRecordId', 'priorRecordVersion', 'tenantId', 'projectNo', 'registrationId']
      .map(key => x => { delete x.holdReceipts[0][key] }),
  ]) {
    const input = fixture()
    move(input)
    assert.deepEqual(projectSelectedHolds(input), { processed: [], pending: input.holds }, String(move))
  }
})

'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  normalizeMyReductionRequest, normalizeReductionHistoryQuery, publicReductionPage, readReductionWithin,
} = require('../lib/stock-preparation-selected-reduction-reads.cjs')
const { reductionRequestDigest } = require('../lib/stock-preparation-selected-reduction.cjs')

const scope = {
  tenantId: 'tenant-demo', projectNo: 'PREP-DEMO', sheetId: 'sheet-demo',
  actorId: 'operator-demo', registrationId: 'registration-demo',
}
const ctx = {
  scope: { tenantId: scope.tenantId, projectNo: scope.projectNo, sheetId: scope.sheetId },
  actorId: scope.actorId, registrationId: scope.registrationId,
}
const operationId = '00000000-0000-4000-8000-000000000001'
const otherOperation = '00000000-0000-4000-8000-000000000002'
const committedAt = '2026-12-15T04:05:06.000Z'
const selector = { page: 0, snapshotBatchId: 'batch-demo', snapshotVersion: 3 }
const invalid = { status: 400, code: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID' }
const unverified = { status: 409, code: 'STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED' }

function makeRequest() {
  const references = [
    { recordId: 'original', recordVersion: 4 },
    { recordId: 'supplement', recordVersion: 2 },
  ]
  return {
    operationId, confirmReduction: true, confirmProjectNo: scope.projectNo, decisionVersion: 7,
    holdIds: ['hold-demo'], deferredHoldIds: ['hold-later'], holdSetFingerprint: 'a'.repeat(64),
    planFingerprint: 'b'.repeat(64), sourceContentDigest: 'c'.repeat(32), readReceipt: 'e'.repeat(32),
    disposition: {
      mode: 'reduce', treatment: 'keep', holdId: 'hold-demo', fingerprint: 'f'.repeat(64),
      comparisonSelection: {
        demandId: 'demand-demo', references, snapshotBatchId: selector.snapshotBatchId,
        snapshotVersion: selector.snapshotVersion, snapshotLineId: 'line-demo', candidateSetFingerprint: 'd'.repeat(64),
      },
      allocations: [{ ...references[0], reduceBy: 3 }, { ...references[1], reduceBy: 0 }],
    },
  }
}

function makeReceipt() {
  const request = makeRequest()
  return {
    ...scope, operationId, committedAt, requestDigest: reductionRequestDigest(scope, request),
    sourceBatchId: selector.snapshotBatchId, sourceVersion: selector.snapshotVersion, sourceLineId: 'line-demo',
    basis: 10, requestedReduction: 3, sourceQuantity: 7, designUnit: 'piece',
    holdId: 'hold-demo', demandId: 'demand-demo', decisionVersion: request.decisionVersion,
    fingerprint: request.disposition.fingerprint, planFingerprint: request.planFingerprint,
    sourceContentDigest: request.sourceContentDigest, holdSetFingerprint: request.holdSetFingerprint,
    allocations: [
      { recordId: 'original', recordVersion: 4, afterVersion: 5, componentSpec: 'A', totalQuantity: 6,
        reduceBy: 3, afterQuantity: 3, idempotencyKey: 'private-key', determinationId: 'private-proof' },
      { recordId: 'supplement', recordVersion: 2, afterVersion: 2, componentSpec: 'B', totalQuantity: 4,
        reduceBy: 0, afterQuantity: 4, signerId: 'private-signer' },
    ],
  }
}

function page(...rows) {
  return { page: { index: 0, next: null }, rows }
}

test('normalizes canonical page and paired snapshot selectors', () => {
  assert.deepEqual(normalizeReductionHistoryQuery({}), { page: 0 })
  assert.deepEqual(normalizeReductionHistoryQuery({ page: '12', tenantId: 'tenant-demo' }),
    { page: 12, tenantId: 'tenant-demo' })
  assert.deepEqual(normalizeReductionHistoryQuery({ snapshotBatchId: 'batch-demo', snapshotVersion: '3' }), selector)
  for (const query of [
    null, [], { page: 1 }, { page: ['1'] }, { page: '-1' }, { page: '01' }, { page: '1.0' },
    { page: String(Number.MAX_SAFE_INTEGER) }, { pageSize: '10' }, { actorId: 'other' },
    { tenantId: ' tenant-demo' }, { snapshotBatchId: 'batch-demo' }, { snapshotVersion: '3' },
    { snapshotBatchId: '界'.repeat(86), snapshotVersion: '3' },
    ...['0', '03', '1.5', '9007199254740992'].map(snapshotVersion => ({ snapshotVersion, snapshotBatchId: 'batch-demo' })),
  ]) assert.throws(() => normalizeReductionHistoryQuery(query), invalid, JSON.stringify(query))
})

test('scopes the history query and projects only business quantities and row versions', async () => {
  const trx = {}
  let reads = 0
  const history = {
    async readReductionsWithin(transaction, args) {
      reads++
      assert.equal(transaction, trx)
      assert.deepEqual(args, { ...scope, ...selector })
      return page(makeReceipt())
    },
  }
  const result = await readReductionWithin(trx, history, ctx, selector, false)
  assert.equal(reads, 1)
  assert.deepEqual(result, {
    registeredTarget: { projectNo: scope.projectNo, sheetId: scope.sheetId, registrationId: scope.registrationId },
    page: { index: 0, next: null },
    rows: [{
      operationId, committedAt, snapshotBatchId: 'batch-demo', snapshotVersion: 3, snapshotLineId: 'line-demo',
      designUnit: 'piece', beforeQuantity: 10, requestedReduction: 3, afterQuantity: 7,
      allocations: [
        { recordId: 'original', recordVersion: 4, afterVersion: 5, model: 'A', beforeQuantity: 6, reduceBy: 3, afterQuantity: 3 },
        { recordId: 'supplement', recordVersion: 2, afterVersion: 2, model: 'B', beforeQuantity: 4, reduceBy: 0, afterQuantity: 4 },
      ],
    }],
  })
})

test('rejects a whole history page if any receipt has the wrong target, batch, totals or record revisions', () => {
  for (const [label, mutate] of Object.entries({
    ...Object.fromEntries(['tenantId', 'projectNo', 'sheetId', 'registrationId', 'sourceBatchId']
      .map(key => [key, row => { row[key] = 'other' }])),
    snapshotVersion: row => { row.sourceVersion++ },
    requestedTotal: row => { row.requestedReduction--; row.sourceQuantity++ },
    beforeTotal: row => { row.basis++; row.sourceQuantity++ },
    resultingQuantity: row => { row.sourceQuantity++ },
    allocationQuantity: row => { row.allocations[0].afterQuantity++ },
    reducedVersion: row => { row.allocations[0].afterVersion-- },
    unchangedVersion: row => { row.allocations[1].afterVersion++ },
    duplicateRecord: row => { row.allocations[1].recordId = row.allocations[0].recordId },
    duplicateOperation: row => { row.operationId = operationId },
    duplicateLine: row => { row.sourceLineId = 'line-demo' },
    invalidOperation: row => { row.operationId = 'wrong-id' },
    invalidDate: row => { row.committedAt = 'invalid' },
  })) {
    const bad = { ...makeReceipt(), operationId: otherOperation, sourceLineId: 'second-line' }
    mutate(bad)
    assert.throws(() => publicReductionPage(page(makeReceipt(), bad), scope, selector), unverified, label)
  }
})

test('rejects out of order batches or conflicting batch versions even without a batch filter', () => {
  const second = { ...makeReceipt(), operationId: otherOperation, sourceLineId: 'line-2', sourceBatchId: 'batch-2' }
  for (const sourceVersion of [3, 4]) {
    assert.throws(() => publicReductionPage(page(makeReceipt(), { ...second, sourceVersion }), scope, { page: 0 }), unverified)
  }
  assert.equal(publicReductionPage(page(makeReceipt(), { ...second, sourceVersion: 2 }), scope, { page: 0 }).rows.length, 2)
})

test('accepts full pages with a successor and rejects inconsistent pagination', () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    ...makeReceipt(), sourceLineId: 'line-' + index, operationId: '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
  }))
  const data = { rows, page: { index: 0, next: 1 } }
  assert.deepEqual(publicReductionPage(data, scope, selector).page, data.page)
  for (const bad of [
    { ...data, rows: rows.slice().reverse() }, { ...data, rows: rows.slice(1) }, { ...data, page: { index: 0, next: 2 } },
    { ...data, page: { index: 1, next: null } }, { ...data, rows: [...rows, makeReceipt()] },
  ]) assert.throws(() => publicReductionPage(bad, scope, selector), unverified)
})

// Supplying only the lookup capability makes an attempt to write or obtain a lease fail the test.
async function recover(request, receipt) {
  const trx = {}
  let reads = 0
  const api = {
    async findReductionWithin(transaction, args) {
      reads++
      assert.equal(transaction, trx)
      assert.deepEqual(args, { ...scope, operationId: request.operationId, requestDigest: reductionRequestDigest(scope, request) })
      return receipt
    },
  }
  try {
    return await readReductionWithin(trx, api, ctx, request, true)
  } finally {
    assert.equal(reads, 1)
  }
}

test('recovers the exact request with one lookup and returns only its public acknowledgement', async () => {
  assert.deepEqual(await recover(makeRequest(), makeReceipt()), {
    state: 'selection_applied', decisionVersion: 8, selectedHoldIds: ['hold-demo'], deferredHoldIds: ['hold-later'],
    receipt: {
      mode: 'reduce', operationId, holdId: 'hold-demo', demandId: 'demand-demo', requestedReduction: 3, replayed: true,
      allocations: [
        { recordId: 'original', recordVersion: 4, afterVersion: 5, reduceBy: 3, afterQuantity: 3 },
        { recordId: 'supplement', recordVersion: 2, afterVersion: 2, reduceBy: 0, afterQuantity: 4 },
      ],
    },
  })
  assert.equal(await recover(makeRequest(), null), null)
})

test('recovery rejects different requests sharing an operation ID and mismatched stored receipts', async () => {
  const receipt = makeReceipt()
  for (const request of [
    { ...makeRequest(), readReceipt: '0'.repeat(32) }, { ...makeRequest(), deferredHoldIds: ['another-hold'] },
    { ...makeRequest(), operationId: otherOperation },
  ]) await assert.rejects(recover(request, receipt), unverified)
  for (const changed of [
    { actorId: 'other' }, { tenantId: 'other' }, { holdId: 'other' }, { sourceVersion: 2 },
    { sourceBatchId: 'other' }, { operationId: otherOperation }, { allocations: [...receipt.allocations].reverse() },
    { requestedReduction: 1 }, { basis: 9 },
  ]) await assert.rejects(recover(makeRequest(), { ...receipt, ...changed }), unverified)
})

test('translates a conflicting stored receipt into an unverified read', async () => {
  const history = {
    async findReductionWithin() { throw Object.assign(new Error('conflicting receipt'), { code: 'STOCK_PREP_SELECTED_REDUCTION_CONFLICT' }) },
  }
  await assert.rejects(readReductionWithin({}, history, ctx, makeRequest(), true), unverified)
})

test('personal lookup accepts only an optional operation ID on page zero and never trusts a supplied scope', () => {
  assert.deepEqual(normalizeMyReductionRequest({ page: 3 }), { mine: true, page: 3 })
  assert.deepEqual(normalizeMyReductionRequest({ tenantId: scope.tenantId, page: 0, operationId }),
    { tenantId: scope.tenantId, page: 0, operationId, mine: true })
  for (const body of [null, [], {}, { page: '0' }, { page: -1 }, { page: 0.5 }, { page: Number.MAX_SAFE_INTEGER },
    { page: 1, operationId }, { page: 0, operationId: 'invalid' }, { page: 0, operationId: [operationId] },
    { page: 0, operationId: 'A'.repeat(8) + operationId.slice(8) }, { page: 0, operationId: null },
    { page: 0, tenantId: ' ' }, ...['actorId', 'registrationId', 'sheetId', 'mine', 'confirmReduction',
      'readReceipt', 'disposition', 'snapshotBatchId', 'snapshotVersion'].map(key => ({ page: 0, [key]: 'private' })),
  ]) assert.throws(() => normalizeMyReductionRequest(body), invalid)
})

test('new login recovers the actor’s verified historical rows, without creating a write acknowledgement', async () => {
  const trx = {}
  const read = (input, ...rows) => readReductionWithin(trx, {
    async readReductionsWithin(transaction, args) {
      assert.equal(transaction, trx)
      assert.deepEqual(args, { ...scope, ...input })
      return page(...rows)
    },
  }, ctx, input, false)
  const list = { mine: true, page: 0 }
  const exact = { ...list, operationId }
  const receipt = makeReceipt()
  const expected = { ...publicReductionPage(page(receipt), scope, list), view: 'my_reductions' }
  assert.deepEqual(await read(list, receipt), expected)
  assert.deepEqual(await read(exact, receipt), expected)
  assert.deepEqual(await read(list), { ...expected, rows: [] })
  assert.equal(await read(exact), null)
  for (const input of [list, exact]) {
    await assert.rejects(read(input, { ...receipt, actorId: 'other' }), unverified)
    await assert.rejects(read(input, { ...receipt, actorId: undefined }), unverified)
  }
  const another = { ...receipt, operationId: otherOperation, sourceLineId: 'other' }
  await assert.rejects(read(exact, another), unverified)
  await assert.rejects(read(exact, receipt, another), unverified)
})

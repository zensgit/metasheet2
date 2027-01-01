'use strict'

const assert = require('node:assert/strict')
const { attest } = require('./fixtures/selected-execution-evidence.cjs')
const { mock } = require('node:test')
const tests = []
const test = (name, fn) => tests.push([name, async () => {
  try { await fn({ mock }) } finally { mock.reset() }
}])
const decisions = require('../lib/stock-preparation-refresh-decisions.cjs')
const { createSelectedDispatchService } = require('../lib/stock-preparation-selected-dispatch-service.cjs')
const { verifyReduction } = require('../lib/stock-preparation-selected-reduction.cjs')
const { resolveSelectedRuntimeProof, readSelectedHistorySources } = require('../lib/stock-preparation-selected-runtime-proof.cjs')
const { buildSelectedAppendData } = require('../lib/stock-preparation-selected-append-data.cjs')
const { holdFingerprint } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
const { deriveProjectSheetObjectId } = require('../lib/stock-preparation-project-targets.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template } = require('../lib/stock-preparation-templates.cjs')

async function fixture(t, { priorMode, incomingQuantity, originalQuantity = 2, incomingSpec = 'M1',
  priorSupplement = { quantity: 6, spec: 'M2' }, incomingVersion = 3, incomingRawQuantity = 1 } = {}) {
  const scope = { tenantId: 'tenant', projectNo: 'P-7', sheetId: 'sheet', registrationId: 'registration' }
  const ctx = { scope, registrationId: scope.registrationId, actorId: 'actor' }
  const path = ['assembly', 'part']
  const key = makeIdempotencyKey(scope.projectNo, 'part', 'assembly', path)
  const row = { projectNo: scope.projectNo, path: JSON.stringify(path), componentSourceId: 'part', parentSourceId: 'assembly',
    active: true, componentCode: 'drawing', componentName: 'part', sourceVersion: 'v1', componentSpec: 'M1',
    material: 'steel', totalQuantity: originalQuantity, warehouseDone: true, idempotencyKey: key, [REF]: { id: 'old', version: 1 } }
  function sourceFor(snapshotVersion, totalQuantity, spec = 'M1', rawQuantity = 1) {
    const { snapshotLines: [line] } = planBomSnapshotSyncRun({ permission: 'admin', projectId: 'project',
      snapshotBatchId: 'batch-' + snapshotVersion, snapshotVersion, syncRunId: 'run-' + snapshotVersion,
      expansionResult: { rows: [{ ...row, spec, rawQuantity, totalQuantity, designUnit: 'mg' }] } })
    return { ...scope, matchCount: 1, declaredUnit: 'mg', snapshotVersion, rawQuantity,
      snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId, line }
  }
  const source = sourceFor(priorMode ? incomingVersion : 2, incomingQuantity ?? (priorMode ? 6 : 5), incomingSpec, incomingRawQuantity)
  const fieldsFor = ({ line }) => ({ totalQuantity: { before: originalQuantity, after: line.totalQuantity },
    ...(line.spec !== row.componentSpec ? { componentSpec: { before: row.componentSpec, after: line.spec } } : {}) })
  const fields = fieldsFor(source)
  const hold = { id: 'hold', status: 'open', kind: 'content_change', confirmable: false,
    notConfirmableReason: 'needs_step5', subject: { recordId: 'old' }, detail: { key, recordId: 'old', recordVersion: 1, fields } }
  hold.fingerprint = holdFingerprint(hold)
  ctx.consult = { holds: [hold] }
  let evidence = { source, receipts: [], sources: [], demands: [{ demandId: 'prior', activeRecordCount: 1,
    rows: [{ ...scope, demandId: 'prior', recordId: 'old', designUnit: 'mg', idempotencyKey: key, row }] }],
  target: { sheetId: scope.sheetId, keyField: 'idempotencyKey', objectId: deriveProjectSheetObjectId(scope.tenantId, scope.projectNo),
    fieldIdMap: Object.fromEntries(template.fields.map(({ id }, index) => [id, 'fld_' + index])) } }
  const sourceContentDigest = 'current-digest'
  if (priorMode) {
    const prior = priorMode === 'supplement' ? sourceFor(2, priorSupplement.quantity, priorSupplement.spec) : sourceFor(2, 5)
    const originalSource = sourceFor(1, originalQuantity)
    const decision = priorMode === 'supplement'
      ? { mode: priorMode, references: [{ recordId: 'old', recordVersion: 1 }],
          ...(prior.line.spec === row.componentSpec ? {} : { treatment: 'increment' }) }
      : { mode: priorMode, references: [] }
    const operationId = '00000000-0000-0000-0000-000000000012'
    const plannedAt = '2026-12-19T10:41:00.000Z'
    const append = buildSelectedAppendData({ scope, registrationId: scope.registrationId, actorId: ctx.actorId,
      operationId, plannedAt, source: { ...prior, demandId: 'prior', activeRecordCount: 1 },
      target: evidence.target, rows: evidence.demands[0].rows, decision })
    assert.equal(append.ok, true, append.code)
    const { recordKey, demandId, priorDemandId, quantity, designUnit, data, fieldIdMap } = append.append
    const receipt = { ...scope, operationId, mode: priorMode, recordKey, demandId, priorDemandId, quantity, designUnit,
      sourceBatchId: prior.snapshotBatchId, sourceVersion: prior.snapshotVersion, sourceLineId: prior.snapshotLineId,
      sourceQuantity: prior.line.totalQuantity, recordId: 'prior-' + priorMode, recordVersion: 1, currentVersion: 1 }
    const link = { ...receipt, priorRecordId: 'old', priorRecordVersion: 1, holdId: 'prior-hold',
      holdFingerprint: holdFingerprint({ ...hold, detail: { ...hold.detail, fields: fieldsFor(prior) } }),
      sourceContentDigest: 'prior-digest' }
    row.lastPlmRefreshRunId = 'origin-run'
    const added = Object.fromEntries(Object.entries(fieldIdMap).map(([key, id]) => [key, data[id]]))
    added[REF] = { id: receipt.recordId, version: 1 }
    evidence = await resolveSelectedRuntimeProof({ trx: {}, hold, existingRows: [row, added],
      ctx: { ...ctx, action: { target: evidence.target }, store: { readSelectedOriginalExecutionWithin: () => ({ id: 'origin' }) } },
      captured: { sourcesByKey: new Map([[key, source]]), sourceContentDigest },
      ledger: { receipts: [receipt], links: [link] },
      currentArchive: { readHistoryWithin: () => ({ sourcesByLineId: new Map([[prior.snapshotLineId, prior]]), sourceContentDigest: 'prior-digest' }) },
      originalArchive: { readWithin: () => ({ ok: true, originalSource }) },
    })
    assert.ok(evidence)
  }
  const trx = {}, fence = {}, calls = []
  const host = {
    lockWriteLeaseWithin(tx, input) { assert.equal(tx, trx); assert.equal(input.writeFence, fence) },
    appendAndLink(tx, input) {
      assert.equal(tx, trx)
      assert.equal(input.writeFence, fence)
      calls.push(input)
      const { quantity, operationId, demandId, recordKey } = input
      return { quantity, operationId, demandId, recordKey, recordId: 'new', recordVersion: 1, replayed: false }
    },
    verifyLinkWithin(tx) { assert.equal(tx, trx); return { sourceLineId: source.snapshotLineId } },
  }
  // Exercise the service hooks with the same frozen evidence. Store locks and durable reads run in the PG suite.
  t.mock.method(decisions, 'executeSelectedChangePlan', async (_ctx, _body, _allow, hooks) => {
    const binding = { ...scope, actorId: ctx.actorId, selectedHoldIds: ['hold'], snapshotVersion: hooks.snapshotVersion,
      snapshotBatchId: hooks.snapshotBatchId, sourceContentDigest, holds: [{ id: 'hold', fingerprint: hold.fingerprint, recordId: 'old', recordVersion: 1 }] }
    await hooks.lockWriteLeaseWithin(trx)
    await hooks.observeWithin(trx, binding)
    const receipt = await hooks.effectWithin(trx, binding)
    await hooks.verifyEffectWithin(trx, binding, receipt)
    return { state: 'selection_applied', decisionVersion: 2, selectedHoldIds: ['hold'], deferredHoldIds: [] }
  })
  const preflight = { ...evidence }
  const service = createSelectedDispatchService({ host, withWriteFence: (_, use) => use(fence), readProof: () => preflight,
    observeWithin: () => ({ plan: { holds: [hold] } }), resolveWithin(tx) { assert.equal(tx, trx); return evidence } })
  const describe = () => service.describe(ctx, { proposal: { holdIds: ['hold'], records: [{ recordId: hold.detail.recordId }] } })
  const offer = await describe()
  const comparisonSelection = offer.holds[0].candidates[0].selection
  const body = { holdIds: ['hold'], deferredHoldIds: [], disposition: { holdId: 'hold', mode: 'supplement', comparisonSelection } }
  return { run: () => service.execute(ctx, body, async () => true), calls, ctx, body, hold, evidence, preflight, host, offer, describe }
}

function changeAt(id, path) {
  const key = makeIdempotencyKey('P-7', path.at(-1), path.at(-2) ?? null, path)
  return { id, kind: 'content_change', detail: { recordId: 'row-' + id, key } }
}

function advicePage(plan, visible = plan) {
  return { proposal: { holdIds: plan.map(hold => hold.id), records: visible.map(hold => ({ recordId: hold.detail.recordId })) } }
}

test('a later changed ancestor blocks both rows on separate pages without requesting a proof', async t => {
  const { ctx, hold, calls } = await fixture(t)
  const child = changeAt('child', ['assembly', 'part', 'subassembly', 'piece'])
  const plan = [child, hold]
  const service = createSelectedDispatchService({ readProof() { assert.fail('linked rows need no proof') } })
  for (const order of [plan, plan.toReversed()]) {
    ctx.consult.holds = order
    for (const item of plan) {
      assert.deepEqual(await service.describe(ctx, advicePage(plan, [item])), { holds: [], linkedHoldIds: [item.id] })
    }
  }
  assert.equal(decisions.executeSelectedChangePlan.mock.callCount(), 0)
  assert.deepEqual(calls, [])
})

test('reused changed sources under two roots are linked, while siblings under an unchanged assembly retain their offers', async t => {
  const { ctx, hold, preflight, offer } = await fixture(t)
  const left = changeAt('left', ['assembly', 'shared'])
  const right = changeAt('right', ['another-assembly', 'shared'])
  const plan = [left, hold, right]
  ctx.consult.holds = [...plan, changeAt('not-in-plan', ['assembly'])]
  const reads = []
  const service = createSelectedDispatchService({
    readProof() { assert.fail('use the batched advice reader') },
    async readAdvice(context, items, collect) {
      assert.equal(context, ctx)
      assert.deepEqual(items, [hold])
      return collect(items, item => { reads.push(item.id); return preflight })
    },
  })
  assert.deepEqual(await service.describe(ctx, advicePage(plan)), { ...offer, linkedHoldIds: [left.id, right.id] })
  assert.deepEqual(await service.describe(ctx, advicePage(plan, [left])), { holds: [], linkedHoldIds: [left.id] })
  assert.deepEqual(await service.describe(ctx, advicePage(plan, [hold])), offer)
  assert.deepEqual(reads, [hold.id, hold.id])
})

test('missing, duplicate or unclassifiable paths never establish independence from a partial scan', async t => {
  const { ctx, hold } = await fixture(t)
  const parent = changeAt('parent', ['assembly'])
  const page = advicePage([hold, parent], [hold])
  const service = createSelectedDispatchService({ readProof() { assert.fail('incomplete proposal') } })
  for (const holds of [[hold], [hold, hold], [hold, { ...parent, detail: { ...parent.detail, key: 'invalid' } }]]) {
    ctx.consult.holds = holds
    assert.deepEqual(await service.describe(ctx, page), { holds: [] })
  }
})

test('dispatch advice reads proofs only for this record page and the full plan’s allowed hold ids', async t => {
  const { ctx, hold, preflight, offer, calls } = await fixture(t)
  const first = Array.from({ length: 100 }, (_, i) => changeAt('other-' + i, ['assembly', 'other-' + i]))
  const holdIds = [...first.map(item => item.id), hold.id]
  const page = items => ({ proposal: { holdIds, records: items.map(item => ({ recordId: item.detail.recordId })) } })
  ctx.consult.holds = [...first, hold, { ...hold, id: 'not-in-plan' }]
  const reads = []
  let unavailable = first[0]
  const service = createSelectedDispatchService({
    readProof(context, item) {
      assert.equal(context, ctx)
      reads.push(item.id)
      if (item === unavailable) throw new Error('unavailable proof')
      return item === hold ? preflight : null
    },
  })
  // An unavailable proof on the first page must not suppress a valid offer on the last page.
  assert.deepEqual(await service.describe(ctx, page([hold])), offer)
  assert.deepEqual(reads.splice(0), [hold.id])
  unavailable = hold
  assert.deepEqual(await service.describe(ctx, page(first)), { holds: [] })
  assert.deepEqual(reads.splice(0), first.map(item => item.id))
  await assert.rejects(service.describe(ctx, page([hold])), /unavailable proof/)
  assert.deepEqual(reads.splice(0), [hold.id])
  for (const proposal of [{ holdIds }, { holdIds, records: [] }, { holdIds, records: [null, {}] },
    { holdIds: [], records: [{ recordId: hold.detail.recordId }] }, { records: [{ recordId: hold.detail.recordId }] }]) {
    assert.deepEqual(await service.describe(ctx, { proposal }), { holds: [] })
  }
  assert.deepEqual(reads, [])
  assert.deepEqual(calls, [])
})

const coveredPart = { priorMode: 'supplement', priorSupplement: { quantity: 5, spec: 'M1' }, incomingQuantity: 5 }

test('an unchanged sibling already covered by 2 + 3 stays visible but cannot be added again as independent', async t => {
  const f = await fixture(t, coveredPart)
  const [offer] = f.offer.holds
  assert.deepEqual(offer.candidates.map(c => [c.basis, c.delta, c.effect]), [[5, 0, 'no_change']])
  assert.equal(Object.hasOwn(offer.candidates[0], 'basisLabel'), false)
  assert.deepEqual(offer.allowedModes, ['supplement'])
  f.body.disposition = { holdId: f.hold.id, mode: 'independent' }
  await assert.rejects(f.run, { status: 409 })
  assert.equal(decisions.executeSelectedChangePlan.mock.callCount(), 0)
  // Even a preflight that did not see the coverage cannot override the locked proof.
  delete f.preflight.coveredByPreviousSupplement
  await assert.rejects(f.run, { status: 409 })
  assert.equal(decisions.executeSelectedChangePlan.mock.callCount(), 1)
  assert.deepEqual(f.calls, [])
  assert.equal(f.hold.status, 'open')
})

for (const [change, options] of [
  ['quantity', { incomingQuantity: 6 }], ['model', { incomingSpec: 'M2' }],
  ['raw usage', { incomingRawQuantity: 2 }], ['intervening unproved batch', { incomingVersion: 4 }],
]) {
  test(`a different ${change} does not prove that the previous supplement covers this line`, async t => {
    const f = await fixture(t, { ...coveredPart, ...options })
    assert.deepEqual(f.offer.holds[0].allowedModes, ['supplement', 'independent'])
    f.body.disposition = { holdId: f.hold.id, mode: 'independent' }
    assert.equal((await f.run()).receipt.quantity, options.incomingQuantity ?? 5)
  })
}

for (const [mode, quantity] of [['supplement', 3], ['independent', 5]]) {
  test(`uses the frozen quantity for ${mode} and returns only public receipt fields`, async t => {
    const f = await fixture(t)
    if (mode === 'independent') f.body.disposition = { holdId: 'hold', mode }
    const result = await f.run()
    assert.equal(f.calls.length, 1)
    assert.deepEqual(result.receipt, { mode, quantity, operationId: f.calls[0].operationId, recordId: 'new', recordVersion: 1, replayed: false })
    assert.equal(f.evidence.demands[0].rows[0].row.totalQuantity, 2)
  })
}

for (const [name, change, status] of [
  ['injected quantity', f => { f.body.disposition.quantity = 88 }, 400],
  ['reduction', f => { f.body.disposition.mode = 'reduce' }, 400],
  ['competing hold', f => { f.body.holdIds.push('second') }, 400],
  ['stale comparison', f => { f.body.disposition.comparisonSelection.candidateSetFingerprint = 'stale' }, 409],
  ['changed version', f => { f.hold.detail.recordVersion++ }, 409],
  ['different archived total', f => { f.hold.detail.fields.totalQuantity.after++ }, 409],
  ['incomplete demand ledger', f => { f.evidence.demands[0].activeRecordCount++ }, 409],
]) {
  test(`refuses ${name} before append`, async t => {
    const f = await fixture(t)
    change(f)
    await assert.rejects(f.run, { status })
    assert.deepEqual(f.calls, [])
  })
}

test('refuses a verified link from a different archival line inside the transaction', async t => {
  const f = await fixture(t)
  f.host.verifyLinkWithin = () => ({ sourceLineId: 'unrelated' })
  await assert.rejects(f.run, { status: 409 })
  assert.equal(f.calls.length, 1)
})

test('offers both existing demand bases and writes just the increment owned by the selected independent group', async t => {
  const f = await fixture(t, { priorMode: 'independent' })
  const [base, independent] = f.offer.holds[0].candidates
  assert.deepEqual([base, independent].map(c => [c.basis, c.delta]), [[2, 4], [5, 1]])
  assert.match(base.basisLabel, /1/)
  assert.match(independent.basisLabel, /2/)
  f.body.disposition.comparisonSelection = independent.selection
  const result = await f.run()
  assert.equal(result.receipt.quantity, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].demandId, independent.demandId)
  assert.deepEqual(f.calls[0].checks.map(ref => ref.recordId), ['prior-independent'])
  assert.equal(f.evidence.demands[0].rows[0].row.totalQuantity, 2)
})

test('rejects a stale or unbound alternate comparison before append', async t => {
  const f = await fixture(t, { priorMode: 'independent' })
  const [, independent] = f.offer.holds[0].candidates
  f.body.disposition.comparisonSelection = { ...independent.selection, comparisonFingerprint: '0'.repeat(64) }
  await assert.rejects(f.run, { status: 409 })
  const { comparisonFingerprint: _stale, ...withoutProof } = independent.selection
  f.body.disposition.comparisonSelection = withoutProof
  await assert.rejects(f.run, { status: 409 })
  assert.deepEqual(f.calls, [])
})

test('verifies one complete historic archive per batch and still binds each requested line', async () => {
  const references = ['part', 'other'].map(sourceLineId => ({ sourceLineId, sourceBatchId: 'batch', sourceVersion: 2 }))
  const lines = references.map(ref => [ref.sourceLineId, { snapshotLineId: ref.sourceLineId, snapshotBatchId: 'batch', snapshotVersion: 2 }])
  let reads = 0
  const input = { ledger: { receipts: references }, currentArchive: { readHistoryWithin() {
    reads++
    const sourcesByLineId = new Map(lines)
    return { sourcesByLineId, sourceContentDigest: 'frozen', readHeldLine: lineId => sourcesByLineId.get(lineId) }
  } } }
  const result = await readSelectedHistorySources(input)
  assert.deepEqual(result.map(line => line.snapshotLineId), ['part', 'other'])
  assert.equal(reads, 1)
  assert.equal(await readSelectedHistorySources({ ...input, ledger: {
    receipts: [references[0], { ...references[1], sourceLineId: 'missing-line' }],
  } }), null)
  assert.equal(reads, 2)
})

for (const [quantity, effect] of [[4, 'review_reduction'], [5, 'no_change']]) {
  test(`shows ${effect} on the independent basis without accepting it as an append`, async t => {
    const f = await fixture(t, { priorMode: 'independent', incomingQuantity: quantity })
    const candidate = f.offer.holds[0].candidates.find(item => item.basis === 5)
    assert.equal(candidate.effect, effect)
    if (effect === 'review_reduction') {
      assert.deepEqual(candidate.reduction, { incomingModel: 'M1', requestedReduction: 1, protectedQuantity: 0, unknownQuantity: 5,
        maxReduction: 0, designUnit: 'mg', models: [{ model: 'M1', quantity: 5, protectedQuantity: 0, unknownQuantity: 5, maxReduction: 0 }] })
    } else assert.equal(candidate.reduction, undefined)
    f.body.disposition.comparisonSelection = candidate.selection
    await assert.rejects(f.run, { status: 409 })
    assert.deepEqual(f.calls, [])
  })
}

for (const priorMode of [undefined, 'supplement', 'independent']) {
  test(`attested 5 to 4 reduction keeps only eligible actions (${priorMode ?? 'original'})`, async t => {
    const f = await fixture(t, { priorMode, originalQuantity: priorMode ? 2 : 5,
      priorSupplement: { quantity: 5, spec: 'M1' }, incomingQuantity: 4 })
    const { source, demands } = f.evidence
    const row = demands.at(-1).rows.at(-1)
    if (!priorMode) row.row.warehouseDone = false
    attest(row, source, 1)
    const [{ holdId, candidates }] = (await f.describe()).holds
    delete f.evidence.target.fieldIdMap.designUnit
    assert.deepEqual((await f.describe()).holds[0].candidates, candidates)
    const candidate = candidates.at(-1)
    const { reduction, selection } = candidate
    assert.deepEqual([candidate.basis, candidate.delta, reduction.requestedReduction, reduction.maxReduction], [5, -1, 1, 1])
    if (priorMode === 'independent') {
      assert.ok(selection.demandId.startsWith('demand:v1:'))
      assert.equal(Object.hasOwn(reduction, 'preflight'), false)
      assert.match(candidate.basisLabel, /第 2 批独立需求.*不能在此扣减.*发起人/)
      assert.deepEqual(selection, f.offer.holds[0].candidates.at(-1).selection)
      assert.equal((await f.run()).receipt.quantity, 2)
      assert.equal(f.calls[0].demandId, candidates[0].demandId)
    } else {
      const { fingerprint, rows } = reduction.preflight
      const allocations = rows.map(({ recordId, recordVersion, maxReduction }) => ({ recordId, recordVersion, reduceBy: maxReduction }))
      const verified = verifyReduction({ mode: 'reduce', treatment: 'keep', holdId, comparisonSelection: selection,
        fingerprint, allocations }, candidates, { ...f.evidence, scope: f.ctx.scope })
      assert.equal(verified?.status, 'verified')
    }
  })
}

test('an old independent preflight cannot authorize a reduction or reach the writer', async t => {
  const f = await fixture(t, { priorMode: 'independent', incomingQuantity: 4 })
  const { source, demands } = f.evidence
  attest(demands.at(-1).rows[0], source, 1)
  const [{ holdId, candidates }] = (await f.describe()).holds
  const candidate = candidates.at(-1)
  const comparisonSelection = candidate.selection
  const [ref] = comparisonSelection.references
  const fingerprint = 'a'.repeat(64)
  const disposition = { holdId, mode: 'reduce', treatment: 'keep', comparisonSelection, fingerprint,
    allocations: [{ ...ref, reduceBy: 1 }] }
  const legacy = { ...candidate, reduction: { ...candidate.reduction,
    preflight: { fingerprint, rows: [{ ...ref, model: 'M1', quantity: 5, maxReduction: 1 }] } } }
  assert.ok(verifyReduction(disposition, [legacy], f.evidence) === null)

  const unexpected = () => assert.fail('independent reduction must be refused before locking or writing')
  const service = createSelectedDispatchService({
    host: { ...f.host, reduceWithin: unexpected, findReductionWithin: unexpected }, withWriteFence: unexpected,
    observeWithin: unexpected, readReductionWithin: unexpected, findReduction: () => null,
  })
  const body = { ...f.body, confirmProjectNo: f.ctx.scope.projectNo, disposition }
  const refusal = { status: 409, code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED',
    message: /独立需求.*不能.*扣减.*刷新.*待确认.*发起人/, details: { reason: 'independent_reduction', partial: false } }
  const allow = async () => true
  await assert.rejects(service.preflightReduction(f.ctx, body, allow), refusal)
  await assert.rejects(service.applyReduction(f.ctx, { ...body, confirmReduction: true,
    operationId: '00000000-0000-4000-8000-000000000001' }, allow), refusal)
})

test('points out which models apply to the original row and added quantity, with explicit consent for the change', async t => {
  const f = await fixture(t, { incomingQuantity: 6, originalQuantity: 4, incomingSpec: 'M2' })
  const [offer] = f.offer.holds[0].candidates
  assert.deepEqual(offer.modelChange, { priorModel: 'M1', receivedModel: 'M2' })
  assert.deepEqual([offer.basis, offer.delta], [4, 2])
  await assert.rejects(f.run, { status: 409 })
  assert.deepEqual(f.calls, [])
  f.body.disposition.treatment = 'increment'
  assert.equal((await f.run()).receipt.quantity, 2)
  const replacement = f.calls[0]
  const incoming = replacement.data
  assert.equal(incoming[replacement.fieldIdMap.componentSpec], 'M2')
  assert.equal(incoming[replacement.fieldIdMap.totalQuantity], 2)
  assert.equal(incoming[f.evidence.target.fieldIdMap.warehouseDone], undefined)
  assert.deepEqual(f.evidence.demands[0].rows.map(({ row }) => [row.componentSpec, row.totalQuantity, row.warehouseDone]),
    [['M1', 4, true]])
})

test('keeps M1 × 4 and the receipted M2 × 2, requiring consent to append only M2 × 2 for eight', async t => {
  const f = await fixture(t, { priorMode: 'supplement', originalQuantity: 4, incomingQuantity: 8, incomingSpec: 'M2' })
  const { candidates } = f.offer.holds[0]
  assert.equal(candidates.length, 1)
  const [candidate] = candidates
  assert.deepEqual(candidate.modelChange, { priorModel: 'M1', receivedModel: 'M2', mixedBasis: true })
  assert.deepEqual([candidate.basis, candidate.delta, candidate.modelTreatmentRequired], [6, 2, true])
  assert.equal(Object.hasOwn(candidate, 'basisLabel'), false)
  const history = () => f.evidence.demands[0].rows.map(({ row }) =>
    [row[REF].id, row[REF].version, row.componentSpec, row.totalQuantity, row.warehouseDone])
  const before = history()
  assert.deepEqual(before, [['old', 1, 'M1', 4, true], ['prior-supplement', 1, 'M2', 2, undefined]])
  await assert.rejects(f.run, { status: 409, details: { reason: 'selection_moved', partial: false } })
  assert.deepEqual(f.calls, [])
  f.body.disposition.treatment = 'increment'
  const { receipt } = await f.run()
  assert.equal(receipt.quantity, 2)
  assert.equal(f.calls.length, 1)
  const [append] = f.calls
  assert.deepEqual([append.mode, append.sourceQuantity, append.quantity], ['supplement', 8, 2])
  assert.equal(append.demandId, candidate.demandId)
  assert.equal(append.priorDemandId, candidate.demandId)
  assert.deepEqual(append.checks.map(check => [check.recordId, check.recordVersion, check.componentSpec, check.totalQuantity]),
    [['old', 1, 'M1', 4], ['prior-supplement', 1, 'M2', 2]])
  assert.equal(append.data[append.fieldIdMap.componentSpec], 'M2')
  assert.equal(append.data[append.fieldIdMap.totalQuantity], 2)
  assert.equal(Object.hasOwn(append.data, f.evidence.target.fieldIdMap.warehouseDone), false)
  assert.deepEqual(history(), before)
})

test('a version-bound M2 reduction limit is advisory even when it covers the full decrease', async t => {
  const f = await fixture(t, { priorMode: 'supplement', originalQuantity: 4, incomingQuantity: 5, incomingSpec: 'M2' })
  const verify = t.mock.method(f.host, 'verifyLinkWithin')
  const [initial] = f.offer.holds[0].candidates
  assert.equal(initial.basisLabel, '原需求（第 1 批）')
  assert.equal(initial.selection.snapshotVersion, 3)
  assert.equal(Object.hasOwn(initial.selection, 'basisLabel'), false)
  assert.equal(initial.reduction.maxReduction, 0)
  const [original, split] = f.preflight.demands[0].rows
  const history = () => structuredClone([original, split].map(({ row }) => ({ row, ref: row[REF] })))
  const before = history()
  // Only the synthetic server proof carries this quantity. The client echoes the same selection.
  attest(split, f.preflight.source, 1)
  const [offer] = (await f.describe()).holds
  const [candidate] = offer.candidates
  assert.equal(offer.allowedModes.includes('reduce'), false)
  assert.equal(candidate.effect, 'review_reduction')
  assert.deepEqual(candidate.selection, initial.selection)
  const { preflight, ...limits } = candidate.reduction
  assert.match(preflight.fingerprint, /^[0-9a-f]{64}$/)
  assert.deepEqual(preflight.rows, candidate.selection.references.map(ref => ref.recordId === split.recordId
    ? { ...ref, model: 'M2', quantity: 2, maxReduction: 1 }
    : { ...ref, model: 'M1', quantity: 4, maxReduction: 0 }))
  assert.deepEqual(limits, { incomingModel: 'M2', requestedReduction: 1, protectedQuantity: 4,
    unknownQuantity: 1, maxReduction: 1, designUnit: 'mg', models: [
      { model: 'M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 },
      { model: 'M2', quantity: 2, protectedQuantity: 0, unknownQuantity: 1, maxReduction: 1 },
    ] })
  f.body.disposition.comparisonSelection = candidate.selection
  f.body.disposition.mode = 'reduce'
  await assert.rejects(f.run, { status: 400 })
  f.body.disposition.mode = 'supplement'
  await assert.rejects(f.run, { status: 409 })
  split.completion = { ...split.completion, recordVersion: split.completion.recordVersion + 1 }
  assert.deepEqual((await f.describe()).holds[0].candidates[0].reduction, initial.reduction)
  assert.deepEqual(history(), before)
  assert.deepEqual(f.calls, [])
  assert.equal(verify.mock.callCount(), 0)
})

test('explains why a reduction cannot use a row with a completed department mark', async t => {
  const f = await fixture(t, { originalQuantity: 4, incomingQuantity: 3, incomingSpec: 'M2' })
  const [candidate] = f.offer.holds[0].candidates
  // This fixture supplies no original archive proof. The incoming batch is not the origin.
  assert.equal(Object.hasOwn(candidate, 'basisLabel'), false)
  assert.deepEqual(candidate.reduction, { incomingModel: 'M2', requestedReduction: 1, protectedQuantity: 4, unknownQuantity: 0,
    maxReduction: 0, designUnit: 'mg', models: [{ model: 'M1', quantity: 4, protectedQuantity: 4, unknownQuantity: 0, maxReduction: 0 }] })
  assert.equal(Object.hasOwn(candidate.selection, 'incomingModel'), false)
  await assert.rejects(f.run, { status: 409 })
  assert.deepEqual(f.calls, [])
})

for (const invalid of ['\u0007', '\u007f', '\u0085', '\u2028', '\u2029']) {
  test('omits an incoming model containing U+' + invalid.charCodeAt(0).toString(16) + ' without losing reduction limits', async t => {
    const f = await fixture(t, { originalQuantity: 4, incomingQuantity: 3, incomingSpec: 'M2' + invalid + 'X' })
    const [candidate] = f.offer.holds[0].candidates
    assert.equal(Object.hasOwn(candidate.reduction, 'incomingModel'), false)
    assert.deepEqual([candidate.reduction.requestedReduction, candidate.reduction.protectedQuantity, candidate.reduction.maxReduction], [1, 4, 0])
    assert.deepEqual(f.calls, [])
  })
}

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-selected-dispatch-service.test.cjs', tests)

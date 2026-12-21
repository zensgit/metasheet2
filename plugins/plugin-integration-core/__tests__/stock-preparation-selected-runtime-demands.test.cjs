'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { createHash } = require('node:crypto')
const { buildSelectedAppendData } = require('../lib/stock-preparation-selected-append-data.cjs')
const { indexSelectedAppendReceipts } = require('../lib/stock-preparation-selected-dispatch-plan.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require('../lib/stock-preparation-templates.cjs')
const { deriveProjectSheetObjectId } = require('../lib/stock-preparation-project-targets.cjs')
const { assembleSelectedRuntimeDemands: assemble, resolveSelectedRuntimeComparison: compare } = require('../lib/stock-preparation-selected-runtime-demands.cjs')
const { projectSelectedComparisonRows } = require('../lib/stock-preparation-selected-comparison-rows.cjs')
const { createSelectedDispatchService, selectedDispatchOffer } = require('../lib/stock-preparation-selected-dispatch-service.cjs')
const { resolveSelectedRuntimeProof, createSelectedAdviceReader } = require('../lib/stock-preparation-selected-runtime-proof.cjs')
const { createSelectedRuntimeDispatch } = require('../lib/stock-preparation-selected-runtime-dispatch.cjs')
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
function snapshot(version, totalQuantity, spec = 'M1', part = row, rawQuantity = 1) {
  const { snapshotLines: [line] } = planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'project', snapshotBatchId: 'batch-' + version,
    snapshotVersion: version, syncRunId: 'run-' + version,
    expansionResult: { rows: [{ ...part, spec, rawQuantity, totalQuantity, designUnit: '件' }] },
  })
  return { ...scope, matchCount: 1, declaredUnit: '件', snapshotVersion: version,
    snapshotBatchId: line.snapshotBatchId, snapshotLineId: line.snapshotLineId, line }
}
function fixture(mode) {
  const hold = { kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', subject: { recordId: 'old' },
    detail: { recordId: 'old', recordVersion: 2, key, fields: { totalQuantity: { before: 2, after: 6 } } } }
  hold.fingerprint = holdFingerprint(hold)
  const input = { scope, hold, existingRows: [{ ...row, [REF]: { id: 'old', version: 2 } }],
    source: snapshot(3, 6), originalSource: snapshot(1, 2), sources: [], appendReceipts: { ok: true, receipts: [] }, holdReceipts: [] }
  if (!mode) return input
  const prior = snapshot(2, 5)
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
  input.holdReceipts.push({ ...receipt, priorRecordId: 'old', priorRecordVersion: 1, holdId: 'history' })
  input.existingRows.push({ ...row, idempotencyKey: receipt.recordKey, totalQuantity: receipt.quantity,
    lastPlmRefreshRunId: receipt.operationId, [REF]: { id: 'added', version: 2 } })
  return input
}

test('stable original identity comes from the scope and physical occurrence', () => {
  const input = fixture()
  const first = assemble(input)
  assert.equal(first.ok, true, first.code)
  assert.match(first.preview.selected.demandId, /^original:v1:[a-f0-9]{64}$/)
  input.source = { ...snapshot(4, 6), demandId: 'request' }
  assert.equal(assemble(input).preview.selected.demandId, first.preview.selected.demandId)
  assert.equal(first.demands[0].rows[0].row, input.existingRows[0])
})

test('independent demand offers two read candidates but only the original binds this hold', () => {
  const input = fixture('independent')
  input.existingRows.reverse()
  const result = assemble(input)
  assert.equal(result.ok, true, result.code)
  assert.deepEqual(result.preview.candidates.map(c => [c.basis, c.delta]), [[2, 4], [5, 1]])
  assert.equal(result.preview.selected, null)
  assert.deepEqual(selectedDispatchOffer({ ...result, hold: input.hold }).candidates.map(c => c.basis), [2])
})

test('supplements supply every live row and version for one group', () => {
  const result = assemble(fixture('supplement'))
  assert.equal(result.ok, true, result.code)
  assert.equal(result.preview.selected.basis, 5)
  assert.equal(result.preview.selected.delta, 1)
  assert.equal(result.demands[0].activeRecordCount, 2)
  assert.deepEqual(result.preview.selected.references, [{ recordId: 'added', recordVersion: 2 }, { recordId: 'old', recordVersion: 2 }])
})

function mixedModelDemand() {
  const input = fixture('supplement')
  input.originalSource = snapshot(1, 4)
  input.sources[0] = snapshot(2, 6, 'M2')
  input.source = snapshot(3, 8, 'M2')
  input.hold.detail.fields = { totalQuantity: { before: 4, after: 8 }, componentSpec: { before: 'M1', after: 'M2' } }
  input.hold.fingerprint = holdFingerprint(input.hold)
  for (const receipt of [input.appendReceipts.receipts[0], input.holdReceipts[0]]) {
    Object.assign(receipt, { quantity: 2, sourceQuantity: 6 })
  }
  Object.assign(input.existingRows[0], { totalQuantity: 4 })
  Object.assign(input.existingRows[1], { componentSpec: 'M2', totalQuantity: 2 })
  return input
}

test('counts both preserved models of the same demand for the next receipt', () => {
  const input = mixedModelDemand()
  const joined = assemble(input)
  assert.equal(joined.ok, true, joined.code)
  const offer = selectedDispatchOffer({ ...joined, hold: input.hold })
  assert.deepEqual(offer.candidates.map(({ basis, delta, modelTreatmentRequired }) => [basis, delta, modelTreatmentRequired]),
    [[6, 2, true]])
  assert.deepEqual(offer.candidates[0].modelChange, { priorModel: 'M1', receivedModel: 'M2', mixedBasis: true })
  assert.deepEqual(joined.demands[0].rows.map(({ row }) => [row.componentSpec, row.totalQuantity]), [['M1', 4], ['M2', 2]])
})

function returnedToOriginalQuantity() {
  const input = mixedModelDemand()
  input.source = snapshot(4, 4, 'M2')
  input.existingRows[0].lastPlmRefreshRunId = 'original-write'
  const { hold, existingRows, appendReceipts, holdReceipts } = input
  Object.assign(hold, { id: 'next', status: 'open' })
  Object.assign(hold.detail, { reason: 'plm_system_refresh', inContinuation: null,
    fields: { componentSpec: { before: 'M1', after: 'M2' } } })
  const read = async () => {
    hold.fingerprint = holdFingerprint(hold)
    const proof = { trx: {}, hold, existingRows, ledger: { receipts: appendReceipts.receipts, links: holdReceipts },
      captured: { sourcesByKey: new Map([[key, input.source]]), sourceContentDigest: 'current' },
      ctx: { scope, registrationId: scope.registrationId, action: { target: { sheetId: scope.sheetId } },
        store: { readSelectedOriginalExecutionWithin: () => ({ id: 'original-write' }) } },
      originalArchive: { readWithin: () => ({ ok: true, originalSource: input.originalSource }) },
      currentArchive: { readHistoryWithin: () => ({ sourcesByLineId: new Map(input.sources.map(line => [line.snapshotLineId, line])) }) } }
    assert.equal(await resolveSelectedRuntimeProof(proof), null)
    assert.equal(compare({ ...input, sourceContentDigest: 'current' }).ok, false)
    const lookup = await createSelectedAdviceReader(proof)
    return lookup && lookup(hold)
  }
  return { input, read }
}

function restoredQuantityFixture() {
  const input = mixedModelDemand()
  const { existingRows, hold, appendReceipts: { receipts }, holdReceipts: links } = input
  input.source = snapshot(5, 4)
  const [prior] = input.sources
  for (const source of [input.originalSource, prior, input.source]) source.rawQuantity = source.line.designQty
  const demandId = assemble(fixture()).preview.selected.demandId
  Object.assign(receipts[0], { demandId, priorDemandId: demandId, currentVersion: 1 })
  Object.assign(hold, { id: 'history', status: 'resolved', resolution: 'selected_append_applied' })
  Object.assign(hold.detail, { reason: 'plm_system_refresh', inContinuation: null })
  hold.detail.fields.totalQuantity.after = 6
  hold.fingerprint = holdFingerprint(hold)
  Object.assign(links[0], { priorRecordVersion: 2, holdFingerprint: hold.fingerprint, sourceContentDigest: 'history',
    stateId: 'state', stateVersion: 2, decisionVersion: 0, generationToken: 'generation' })
  Object.assign(existingRows[0], { lastPlmRefreshRunId: 'original-write', rawQuantity: 1 })
  existingRows[1][REF].version = 1
  const sibling = { ...hold, id: 'sibling', status: 'open', subject: { recordId: 'other' },
    detail: { ...hold.detail, recordId: 'other', key: makeIdempotencyKey(scope.projectNo, 'other', 'assembly', ['assembly', 'other']) } }
  const ctx = { scope, actorId: 'puller', registrationId: scope.registrationId,
    consult: { holds: [sibling], state: { id: 'state', version: 8, decisionVersion: 2, lastComputationSuspended: true,
      lastComputationGenerationToken: 'generation', lastComputationSourceContentDigest: 'current', holdSetFingerprint: 'holds' } },
    action: { projectTarget: { status: 'active' }, target: { sheetId: scope.sheetId, fieldIdMap: {} } },
    store: { readSelectedOriginalExecutionWithin: () => ({ id: 'execution' }) } }
  const page = { proposal: { blocked: null, recordPage: { index: 0 }, sourceContentDigest: 'current',
    holdSetFingerprint: 'holds', holdIds: [sibling.id], records: [{ recordId: 'other' }] } }
  const trx = { setTransactionIsolationLevel() {} }
  const runtime = createSelectedRuntimeDispatch({
    db: { transaction: run => run(trx) },
    host: {
      resolveWriteFence() { assert.fail('review cannot write') },
      readScopes: () => ({ receipts, links, reductions: input.reductions }),
      readProjectWithin: (_tx, _binding, read) => read({ queryRecords: () => existingRows.map(data => ({ ...data[REF], data })) }),
    },
    currentArchive: {
      verifyEmptyPreviewWithin: tx => tx === trx && !input.stale,
      captureReturnWithin: (tx, args) => {
        assert.equal(tx, trx)
        assert.equal(args.link, links[0])
        return input.capture(args)
      },
      readWithin: () => ({ snapshotBatch: input.source, sourceContentDigest: 'current',
        sourcesByKey: new Map([[key, input.source], ...(input.additionalSources ?? [])]),
        sourcesByLineId: new Map([[input.source.snapshotLineId, input.source]]) }),
      readHistoryWithin: (_tx, _scope, receipt) => {
        const source = [...input.sources, ...(input.reductionSources ?? [])].find(item => item.snapshotBatchId === receipt.sourceBatchId)
        return source && { sourceContentDigest: source.sourceContentDigest ?? 'history',
          sourcesByLineId: new Map([[source.snapshotLineId, source]]),
          readHeldLine: id => source.snapshotLineId === id && source,
          readSelectedHold: link => link.holdId === 'history' ? input.hold : source.resolvedHold ?? input.closed?.get(link.holdId) }
      },
    },
    originalArchive: { readWithin(tx, args) {
      assert.equal(tx, trx)
      assert.equal(args.hold, hold)
      return input.originalSource && { ok: true, originalSource: input.originalSource,
        bomReviewReceipt: { sourceContentDigest: 'a'.repeat(32) } }
    } },
  })
  return { input, ctx, page, describe: () => runtime.describe(ctx, page), readEmpty: () => runtime.readRestoredQuantityReviews(ctx),
    captureEmpty: intake => runtime.captureRestoredPreview(ctx, intake) }
}

function emptyReviewFixture() {
  const f = restoredQuantityFixture()
  const { ctx } = f
  ctx.action.projectTarget.projectNo = scope.projectNo
  ctx.readPilotWithin = () => ({ enabled: true })
  ctx.materialRulesBinding = { version: 0, targetId: scope.registrationId, status: 'active', sheetId: scope.sheetId }
  Object.assign(ctx.consult, { governed: true, holds: [], pilot: { enabled: true }, lock: { generation: { generationToken: 'generation' } } })
  Object.assign(ctx.consult.state, { lastComputationLane: 'small_preview', holdSetFingerprint: null,
    lastComputationSourceContentDigest: 'a'.repeat(32), settledAt: null, settledSheetMachineDigest: null })
  return f
}

function separateDemandReturn() {
  const f = emptyReviewFixture()
  const { input, ctx } = f
  const { existingRows, appendReceipts: { receipts }, holdReceipts: links } = input
  input.closed = new Map()
  input.capture = () => assert.fail('a multi-demand read must never enter an archive operation')
  Object.assign(ctx.consult.state, { version: 15, decisionVersion: 3 })
  for (const [version, mode, model, quantity, currentVersion] of [
    [6, 'supplement', 'M2', 1, 3], [8, 'independent', 'M4', 7, 1],
  ]) {
    const source = { ...snapshot(version, 7, model), rawQuantity: 1, sourceContentDigest: 'content-' + version }
    const digest = createHash('sha256').update(JSON.stringify([
      ...Object.values(scope), source.snapshotBatchId, source.snapshotLineId,
    ])).digest('hex')
    const hold = structuredClone(input.hold)
    hold.id = 'resolved-' + version
    hold.detail.fields.totalQuantity.after = 7
    hold.detail.fields.componentSpec.after = model
    hold.fingerprint = holdFingerprint(hold)
    const receipt = { ...receipts[0], mode, operationId: '6f834020-99c3-4b97-a1a2-dd737133c85' + version,
      sourceBatchId: source.snapshotBatchId, sourceLineId: source.snapshotLineId, sourceVersion: version,
      demandId: mode === 'independent' ? 'demand:v1:' + digest : receipts[0].demandId,
      recordKey: 'split:v1:' + digest, recordId: 'record-' + version, currentVersion, quantity, sourceQuantity: 7 }
    input.sources.push(source)
    input.closed.set(hold.id, hold)
    links.push({ ...links[0], ...receipt, holdId: hold.id, holdFingerprint: hold.fingerprint,
      sourceContentDigest: source.sourceContentDigest, stateVersion: version + 2, decisionVersion: receipts.length })
    receipts.push(receipt)
    existingRows.push({ ...existingRows[1], componentSpec: model, totalQuantity: quantity, idempotencyKey: receipt.recordKey,
      lastPlmRefreshRunId: receipt.operationId, [REF]: { id: receipt.recordId, version: currentVersion } })
  }
  return f
}

test('a first-source return distinguishes the original increments from a separate demand on reads only', async () => {
  const { input, readEmpty, captureEmpty } = separateDemandReturn()
  const item = { snapshotLineId: input.originalSource.snapshotLineId, componentCode: 'drawing', model: 'M1',
    receivedQuantity: 4, comparisonQuantity: 7, designUnit: '件',
    independentDemand: { snapshotVersion: 8, model: 'M4', quantity: 7 } }
  assert.deepEqual(await readEmpty(), [item])
  input.appendReceipts.receipts.reverse()
  input.holdReceipts.reverse()
  assert.deepEqual(await readEmpty(), [item])
  assert.equal(await captureEmpty({ existingRows: input.existingRows }), null)
})

test('a separate-demand review fails closed on missing, stale, mixed or incomplete evidence', async () => {
  for (const damage of [
    f => { f.ctx.consult.state.lastComputationSourceContentDigest = 'c'.repeat(32) },
    f => { f.input.existingRows[0][REF].version++ },
    f => { f.input.existingRows[2][REF].version++ },
    f => { f.input.existingRows[3].totalQuantity++ },
    f => { f.input.existingRows.push({ ...row, idempotencyKey: 'extra', [REF]: { id: 'extra', version: 1 } }) },
    f => { f.input.closed.delete('resolved-6') },
    f => { f.input.closed.get('resolved-8').resolution = 'superseded_by_computation' },
    f => {
      const hold = f.input.closed.get('resolved-8')
      delete hold.detail.fields.componentSpec
      hold.fingerprint = holdFingerprint(hold)
      f.input.holdReceipts[2].holdFingerprint = hold.fingerprint
    },
    f => {
      // A matching split and receipt still have to account for the whole increment.
      f.input.appendReceipts.receipts[1].quantity++
      f.input.existingRows[2].totalQuantity++
    },
    f => { f.ctx.consult.state.decisionVersion++ },
    f => { f.input.holdReceipts[1].generationToken = 'other' },
    f => { f.input.holdReceipts[2].stateVersion = f.ctx.consult.state.version },
    f => { f.input.holdReceipts[1].decisionVersion = f.input.holdReceipts[0].decisionVersion },
    f => { f.input.holdReceipts[2].priorRecordVersion-- },
    f => { f.input.sources[2].line.material = 'other' },
    f => { f.input.sources[1].line.designUnit = 'kg' },
    f => { f.input.sources[2].sourceContentDigest = 'wrong' },
    f => { f.input.appendReceipts.receipts[1].quantity++ },
    f => { f.input.appendReceipts.receipts[2].priorDemandId = 'wrong' },
    f => { f.input.holdReceipts.pop() },
    f => { f.input.stale = true },
  ]) {
    const f = separateDemandReturn()
    damage(f)
    assert.deepEqual(await f.readEmpty(), [], String(damage))
  }
})

test('a fully processed repeat confirms the live partition without entering the intake or relying on a stale preview', async () => {
  for (const damage of [
    null,
    f => { f.intake.previous.state.version-- },
    f => { f.intake.previous.state.lastComputationGenerationToken = 'old' },
    f => { f.intake.previous.state.lastComputationSourceContentDigest = 'b'.repeat(32) },
    f => { f.intake.previous.holds.push({ id: 'different' }) },
    f => { f.intake.result.holds.superseded = 1 },
    f => { f.input.holdReceipts[0].decisionVersion-- },
    f => { f.input.holdReceipts.push({ ...f.input.holdReceipts[0] }) },
    f => { f.input.holdReceipts[0].sourceContentDigest = 'b'.repeat(32) },
    f => { f.input.existingRows[1][REF].version++ },
    f => { f.input.existingRows[0][REF].version++ },
    f => { f.input.stale = true },
    f => { f.ctx.readPilotWithin = () => ({ enabled: false }) },
  ]) {
    const f = emptyReviewFixture()
    const { input, ctx, captureEmpty } = f
    const { state } = ctx.consult
    Object.assign(input.holdReceipts[0], { decisionVersion: state.decisionVersion - 1,
      sourceContentDigest: state.lastComputationSourceContentDigest })
    input.capture = () => assert.fail('a closed partition is never a new raw intake')
    const intake = {
      coveredByDispatch: true,
      previous: { state: { ...state, version: state.version - 1 }, holds: [] },
      result: { holds: { open: 0, opened: 0, superseded: 0 } },
      existingRows: input.existingRows.map(row => ({ ...row, [REF]: { ...row[REF] } })),
    }
    damage?.({ ...f, intake })
    const result = await captureEmpty(intake)
    if (damage) assert.equal(result?.alreadyCoveredByDispatch, undefined, String(damage))
    else assert.deepEqual(result, { alreadyCoveredByDispatch: true })
  }
})

test('only an accepted return can enter the archive and a late edit or authority change aborts it', async () => {
  for (const change of ['none', 'before', 'during', 'pilot', 'access']) {
    const { input, ctx, readEmpty, captureEmpty } = emptyReviewFixture()
    const intake = {
      existingRows: input.existingRows.map(row => ({ ...row, [REF]: { ...row[REF] } })),
      recheckAccess() { if (change === 'access') throw new Error('authority changed') },
    }
    let captures = 0
    const bundle = { archived: true }
    input.capture = ({ review, scope: target }) => {
      captures++
      assert.equal(review.receivedQuantity, 4)
      assert.equal(review.comparisonQuantity, 6)
      assert.equal(target.registrationId, scope.registrationId)
      if (change === 'during') input.existingRows[1][REF].version++
      if (change === 'pilot') ctx.readPilotWithin = () => ({ enabled: false })
      return bundle
    }
    assert.equal((await readEmpty()).length, 1)
    assert.equal(captures, 0)
    if (change === 'before') intake.existingRows[0][REF].version--
    if (change === 'none') assert.equal(await captureEmpty(intake), bundle)
    else if (change === 'before') assert.equal(await captureEmpty(intake), null)
    else await assert.rejects(() => captureEmpty(intake), /authority changed|STOCK_PREP_SELECTED_ARCHIVE_CONFLICT/)
    assert.equal(captures, change === 'before' ? 0 : 1)
  }
})

test('an empty pending set reuses only the first registered line, never a synthetic current snapshot', async () => {
  const { input, readEmpty } = emptyReviewFixture()
  input.source = null
  assert.deepEqual(await readEmpty(), [{ snapshotLineId: input.originalSource.snapshotLineId, componentCode: 'drawing',
    model: 'M1', receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件' }])
  for (const damage of [
    f => { f.input.stale = true },
    f => { f.input.originalSource = null },
    f => { f.input.originalSource.snapshotVersion = 2 },
    f => { f.input.originalSource.line.spec = 'M3' },
    f => { f.ctx.consult.state.lastComputationSourceContentDigest = 'b'.repeat(32) },
    f => { f.ctx.consult.state.lastComputationLane = 'small_apply' },
    f => { f.ctx.consult.state.holdSetFingerprint = 'stale' },
    f => { f.ctx.consult.holds.push(f.input.hold) },
    f => { f.ctx.readPilotWithin = () => ({ enabled: false }) },
    f => { f.ctx.consult.lock.generation.generationToken = 'changed' },
    f => { f.input.existingRows[0][REF].version++ },
    f => { f.input.existingRows[1][REF].version++; f.input.appendReceipts.receipts[0].currentVersion++ },
    f => { f.input.holdReceipts[0].holdFingerprint = 'moved' },
    f => { f.input.hold = null },
    f => { f.input.sources[0].line.material = 'other' },
  ]) {
    const f = emptyReviewFixture()
    damage(f)
    assert.deepEqual(await f.readEmpty(), [], String(damage))
  }
})

test('restored model and quantity are compared with a direct supplement without creating a hold or selection', async () => {
  const { input, describe } = restoredQuantityFixture()
  assert.deepEqual(await describe(), { holds: [], restoredQuantityReviews: [{
    snapshotLineId: input.source.snapshotLineId, componentCode: 'drawing', model: 'M1',
    receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
  }] })
  assert.equal(assemble(input).ok, false)
  assert.equal(compare(input).ok, false)
})

test('restored quantity advice needs one exact unheld original, matching archive, historical hold and live versions', async () => {
  for (const damage of [
    f => { f.input.originalSource = null },
    f => { f.input.source.line.spec = 'M3' },
    f => { f.input.source.rawQuantity = 2 },
    f => { f.input.source.line.totalQuantity = 3 },
    f => { f.input.source.registrationId = 'replaced' },
    f => { f.input.additionalSources = [['another-position', snapshot(5, 4)]] },
    f => { f.input.hold = null },
    f => { f.input.hold.detail.fields.totalQuantity.after = 7 },
    f => { f.input.holdReceipts[0].holdFingerprint = 'wrong' },
    f => { f.input.holdReceipts[0].stateId = 'wrong' },
    f => { f.input.holdReceipts[0].decisionVersion = null },
    f => { f.input.existingRows[0][REF].version++ },
    f => { f.input.existingRows[1][REF].version++; f.input.appendReceipts.receipts[0].currentVersion++ },
    f => { f.input.appendReceipts.receipts[0].mode = 'independent' },
    f => { f.input.existingRows.push({ ...row, idempotencyKey: 'duplicate', [REF]: { id: 'extra', version: 1 } }) },
    f => { f.ctx.consult.holds.push({ ...f.input.hold, id: 'later', status: 'open' }) },
    f => { f.page.proposal.recordPage.index = 1 },
    f => { f.page.proposal.blocked = 'stale' },
  ]) {
    const f = restoredQuantityFixture()
    damage(f)
    assert.deepEqual(await f.describe(), { holds: [] }, String(damage))
  }
})

test('a spec-only hold at the original quantity shows a verified aggregate reduction only in read advice', async () => {
  const { input, read } = returnedToOriginalQuantity()
  const evidence = await read()
  assert.ok(evidence)
  assert.equal(evidence.alternateComparison, undefined)
  assert.deepEqual(assemble(input), { ok: false, code: 'RECORD_SET_INCOMPLETE' })
  assert.deepEqual(compare({ ...input, sourceContentDigest: 'current' }), { ok: false, code: 'RECORD_SET_INCOMPLETE' })
  const { hold } = input
  const offer = selectedDispatchOffer({ ...evidence, hold })
  assert.deepEqual(offer.allowedModes, [])
  assert.equal(offer.sourceQuantity, 4)
  assert.deepEqual(offer.candidates.map(c => [c.effect, c.basis, c.delta]), [['review_reduction', 6, -2]])
  const service = createSelectedDispatchService({ readProof: () => evidence })
  const advice = await service.describe({ scope, registrationId: scope.registrationId, consult: { holds: [hold] } },
    { proposal: { holdIds: [hold.id], records: [{ recordId: hold.detail.recordId }] } })
  const [display] = advice.holds
  assert.deepEqual(display.allowedModes, [])
  assert.equal(display.candidates[0].basisLabel, '原需求（第 1 批）')
  assert.deepEqual(display.candidates[0].selection, offer.candidates[0].selection)
  assert.equal(display.candidates[0].selection.snapshotVersion, 4)
  assert.equal(selectedDispatchOffer({ ...evidence, hold: { ...hold, id: 'other' } }), null)
  assert.deepEqual(hold.detail.fields, { componentSpec: { before: 'M1', after: 'M2' } })
})

test('spec-only advice requires the exact original, current model, ordinary hold and live supplement evidence', async () => {
  for (const damage of [
    f => { f.source = snapshot(4, 5, 'M2') },
    f => { f.originalSource = snapshot(1, 3) },
    f => { f.existingRows[0].totalQuantity = 3 },
    f => { f.hold.detail.fields.componentSpec.before = 'M0' },
    f => { f.hold.detail.fields.componentSpec.after = 'M3' },
    f => { f.hold.detail.fields.componentName = { before: 'A', after: 'B' } },
    f => { f.hold.detail.inContinuation = 'continuation' },
    f => { f.hold.runbookOnly = true },
    f => { f.hold.continuationId = 'other' },
    f => { f.holdReceipts[0].priorRecordId = 'other' },
    f => { f.existingRows[1].totalQuantity = 1 },
    f => {
      f.appendReceipts.receipts.pop()
      f.holdReceipts.pop()
      f.existingRows.pop()
    },
    f => {
      const independent = fixture('independent')
      f.appendReceipts.receipts[0] = independent.appendReceipts.receipts[0]
      f.holdReceipts[0] = independent.holdReceipts[0]
      f.existingRows[1] = independent.existingRows[1]
      f.sources[0] = independent.sources[0]
    },
  ]) {
    const { input, read } = returnedToOriginalQuantity()
    damage(input)
    assert.equal(await read(), null)
  }
})

test('runtime evidence joins the original committed write and each exact archived append in the caller transaction', async () => {
  const fixtureEvidence = fixture('independent')
  const { hold, source, originalSource, existingRows, appendReceipts, holdReceipts, sources: [prior] } = fixtureEvidence
  existingRows[0].lastPlmRefreshRunId = 'original-write'
  const calls = []
  const trx = {}
  const action = { target: { sheetId: scope.sheetId } }
  const proofInput = {
    trx, hold, existingRows,
    ledger: { receipts: appendReceipts.receipts, links: holdReceipts },
    captured: { snapshotBatch: { snapshotBatchId: source.snapshotBatchId, snapshotVersion: source.snapshotVersion },
      sourcesByKey: new Map([[key, source]]) },
    ctx: { scope, registrationId: scope.registrationId, action, store: {
      async readSelectedOriginalExecutionWithin(tx, input) {
        assert.equal(tx, trx)
        assert.deepEqual(input, { ...scope, leaseRunId: 'original-write' })
        calls.push('journal')
        return { id: 'original-execution' }
      },
    } },
    originalArchive: {
      async readWithin(tx, input) {
        assert.equal(tx, trx)
        assert.equal(input.source, source)
        assert.deepEqual(input.executions, [{ id: 'original-execution' }])
        calls.push('baseline')
        return { ok: true, originalSource }
      },
    },
    currentArchive: {
      async readHistoryWithin(tx, requestedScope, receipt, archiveAction) {
        assert.equal(tx, trx)
        assert.deepEqual(requestedScope, scope)
        assert.equal(archiveAction, action)
        assert.equal(receipt.sourceBatchId, prior.snapshotBatchId)
        assert.equal(receipt.sourceLineId, prior.snapshotLineId)
        calls.push('history')
        return { sourcesByLineId: new Map([[prior.snapshotLineId, prior]]) }
      },
    },
  }
  const result = await resolveSelectedRuntimeProof(proofInput)
  assert.deepEqual(calls, ['journal', 'baseline', 'history'])
  assert.equal(result.target, action.target)
  assert.deepEqual(result.preview.candidates.map(candidate => [candidate.basis, candidate.delta]), [[2, 4], [5, 1]])
  assert.equal(await resolveSelectedRuntimeProof({ ...proofInput, originalArchive: { async readWithin() { return null } } }), null)
  assert.equal(await resolveSelectedRuntimeProof({ ...proofInput, currentArchive: { async readHistoryWithin() { return null } } }), null)
})

test('runtime change plan offers only an archived current source with the verified original on the same transaction', async () => {
  const { hold, source, originalSource, existingRows } = fixture()
  const change = { ...hold, id: 'current-hold' }
  const existing = existingRows[0]
  existing.lastPlmRefreshRunId = 'written'
  const trx = { async setTransactionIsolationLevel(level) { assert.equal(level, 'read committed') } }
  const action = { projectTarget: { projectNo: scope.projectNo, status: 'active' }, target: { sheetId: scope.sheetId, fieldIdMap: {} } }
  const ctx = {
    scope, registrationId: scope.registrationId, action, actorId: 'holder',
    consult: { holds: [change], state: { id: 'state', version: 4, lastComputationSuspended: true,
      lastComputationGenerationToken: 'generation', lastComputationSourceContentDigest: 'source', holdSetFingerprint: 'holds' } },
    store: { async readSelectedOriginalExecutionWithin(tx) { assert.equal(tx, trx); return { id: 'run' } } },
  }
  let archived = true
  const runtime = createSelectedRuntimeDispatch({
    db: { transaction: execute => execute(trx) },
    host: {
      resolveWriteFence() { throw new Error('a preview never writes') },
      async readProjectWithin(tx, binding, read) {
        assert.equal(tx, trx)
        assert.equal(binding.actorId, 'holder')
        return read({ async queryRecords() { return [{ id: 'old', version: 2, data: { ...existing } }] } })
      },
      async readScopes(tx) { assert.equal(tx, trx); return { receipts: [], links: [] } },
    },
    currentArchive: {
      async readWithin(tx, binding) {
        assert.equal(tx, trx)
        assert.equal(binding.stateVersion, 4)
        assert.equal(binding.sourceContentDigest, 'source')
        return archived ? { snapshotBatch: source, sourcesByKey: new Map([[key, source]]) } : null
      },
      async readHistoryWithin() { throw new Error('no previous dispatches') },
    },
    originalArchive: { async readWithin(tx) { assert.equal(tx, trx); return { ok: true, originalSource } } },
  })
  const page = { proposal: { holdIds: [change.id], records: [{ recordId: change.detail.recordId }] } }
  const offered = await runtime.describe(ctx, page)
  assert.equal(offered.holds[0].holdId, change.id)
  assert.deepEqual(offered.holds[0].candidates.map(candidate => [candidate.basis, candidate.delta]), [[2, 4]])
  archived = false
  assert.deepEqual(await runtime.describe(ctx, page), { holds: [] })
  assert.equal(createSelectedRuntimeDispatch(), null)
})

function advicePage(count, fault, { reduction = false, readExecutionEvidenceWithin } = {}) {
  const base = fixture('supplement')
  if (reduction) {
    base.source = snapshot(3, 4)
    base.hold.detail.fields.totalQuantity.after = 4
    base.hold.fingerprint = holdFingerprint(base.hold)
    base.existingRows[1].warehouseDone = false
  }
  const holds = [{ ...base.hold, id: 'first' }]
  const current = new Map([[key, base.source]])
  const original = new Map([[key, base.originalSource]])
  const rows = base.existingRows.map(item => ({ ...item[REF], data: { ...item } }))
  rows[0].data.lastPlmRefreshRunId = 'written'
  if (fault === 'unversioned') delete rows[0].version
  for (let i = 1; i < count; i++) {
    const id = 'part-' + i
    const path = ['assembly', id]
    const key = makeIdempotencyKey(scope.projectNo, id, 'assembly', path)
    const part = { ...row, idempotencyKey: key, path: JSON.stringify(path), componentSourceId: id, lastPlmRefreshRunId: 'written' }
    const hold = { ...base.hold, id, subject: { recordId: id }, detail: { ...base.hold.detail, recordId: id, key } }
    hold.fingerprint = holdFingerprint(hold)
    holds.push(hold)
    rows.push({ id, version: 2, data: part })
    current.set(key, snapshot(3, 6, 'M1', part))
    original.set(key, snapshot(1, 2, 'M1', part))
  }
  const stats = []
  const state = { id: 'state', version: 4, decisionVersion: 2, lastComputationSuspended: true,
    lastComputationGenerationToken: 'generation', lastComputationSourceContentDigest: 'source', holdSetFingerprint: 'holds' }
  const ctx = {
    scope, registrationId: scope.registrationId, actorId: 'holder', consult: { holds, state },
    action: { projectTarget: { status: 'active' }, target: { sheetId: scope.sheetId, fieldIdMap: {} } },
    store: { readSelectedOriginalExecutionWithin(tx) { tx.journal++; return { id: 'run' } } },
  }
  const page = { proposal: { holdIds: holds.map(h => h.id), records: holds.map(h => ({ recordId: h.detail.recordId })) } }
  const runtime = createSelectedRuntimeDispatch({
    readExecutionEvidenceWithin,
    db: { async transaction(run) {
      const tx = { index: stats.length, current: 0, ledger: 0, scans: 0, visits: 0, history: 0, journal: 0, originals: 0, checked: 0,
        setTransactionIsolationLevel(level) { assert.equal(level, 'read committed'); this.isolated = true } }
      stats.push(tx)
      if (fault === 'isolation') delete tx.setTransactionIsolationLevel
      return run(tx)
    } },
    currentArchive: {
      readWithin(tx, binding) {
        assert.equal(tx.isolated, true)
        assert.equal(binding.registrationId, scope.registrationId)
        assert.equal(binding.stateVersion, 4)
        assert.equal(binding.decisionVersion, 2)
        assert.equal(binding.holdSetFingerprint, 'holds')
        tx.current++
        if (tx.index === 1 && fault === 'stale') return null
        if (tx.index === 1) {
          assert.equal(binding.snapshotBatchId, base.source.snapshotBatchId)
          assert.equal(binding.snapshotVersion, base.source.snapshotVersion)
          if (fault === 'batch') return { snapshotBatch: { ...base.source, snapshotBatchId: 'replaced' }, sourcesByKey: current }
        }
        return { snapshotBatch: base.source, sourcesByKey: current }
      },
      readHistoryWithin(tx) {
        tx.history++
        if (tx.index === 1 && fault === 'history') return null
        const [prior] = base.sources
        return { sourcesByLineId: new Map([[prior.snapshotLineId, prior]]) }
      },
    },
    host: {
      resolveWriteFence() { assert.fail('advice cannot write') },
      readScopes(tx) {
        assert.equal(tx.current, 1)
        assert.ok(!tx.inside, 'host operations cannot nest')
        tx.ledger++
        if (tx.index === 1 && fault === 'ledger') return null
        return { receipts: base.appendReceipts.receipts, links: base.holdReceipts }
      },
      async readProjectWithin(tx, binding, read) {
        assert.deepEqual(binding, { ...scope, actorId: 'holder' })
        assert.equal(tx.ledger, 1)
        assert.ok(!tx.inside)
        tx.inside = true
        if (tx.index === 1 && typeof fault === 'function') fault(rows)
        const result = await read({ queryRecords() { tx.scans++; tx.visits += rows.length; return rows } })
        tx.inside = false
        tx.checked = tx.originals
        if (tx.index === 1 && fault === 'revoked') throw new Error('permission revoked')
        return result
      },
    },
    originalArchive: { readWithin(tx, { hold }) {
      assert.ok(tx.inside)
      tx.originals++
      if (fault === 'one original' && hold.id === 'part-2') return null
      return { ok: true, originalSource: original.get(hold.detail.key) }
    } },
  })
  return { describe: () => runtime.describe(ctx, page), stats, page }
}

test('only a fresh reader inside the authorized preview supplies unexecuted quantities, never a write mode', async () => {
  let calls = 0
  let answer = 'current'
  const readExecutionEvidenceWithin = async (tx, query) => {
    calls++
    assert.equal(tx.inside, true)
    assert.equal(tx.originals, 1)
    const { snapshotBatchId, snapshotLineId, snapshotVersion } = snapshot(3, 4)
    assert.deepEqual(query, { ...scope, snapshotBatchId, snapshotLineId, snapshotVersion, actorId: 'holder',
      records: [{ demandId: 'legacy', recordId: 'old', recordVersion: 2 },
        { demandId: 'legacy', recordId: 'added', recordVersion: 2 }] })
    const fact = { ...scope, snapshotBatchId, snapshotLineId, snapshotVersion, demandId: 'legacy',
      recordId: 'added', recordVersion: 2, state: 'open', totalQuantity: 3, unexecutedQuantity: 1,
      designUnit: '件', componentSpec: 'M1', determinationId: 'internal-evidence', determinationVersion: 3 }
    if (answer === 'missing') return []
    if (answer === 'stale') return [{ ...fact, recordVersion: 1 }]
    if (answer === 'duplicate') return [fact, fact]
    return [fact]
  }
  const page = advicePage(1, null, { reduction: true, readExecutionEvidenceWithin })
  const [offer] = (await page.describe()).holds
  const [candidate] = offer.candidates
  assert.deepEqual(offer.allowedModes, ['supplement', 'independent'])
  assert.equal(candidate.reduction.maxReduction, 1)
  assert.equal(candidate.reduction.protectedQuantity, 2)
  assert.equal(candidate.reduction.unknownQuantity, 2)
  assert.doesNotMatch(JSON.stringify(offer), /internal-evidence|determinationVersion|unexecutedQuantity|completionEvidence/)
  const fallback = await advicePage(1, null, { reduction: true }).describe()
  assert.equal(fallback.holds[0].candidates[0].reduction.maxReduction, 0)
  for (answer of ['missing', 'stale', 'duplicate']) {
    // Restart the fixture's page-relative checkout counter on each new request.
    page.stats.length = 0
    assert.deepEqual(await page.describe(), fallback)
  }
  await advicePage(1, null, { readExecutionEvidenceWithin }).describe()
  assert.equal(calls, 4)
})

test('100 visible rows share 13 bounded checkouts, but prove each original before the final host authorization', async () => {
  const { describe, stats, page } = advicePage(100)
  const offers = await describe()
  assert.deepEqual(offers.holds.map(h => h.holdId), page.proposal.holdIds)
  assert.deepEqual(offers.holds.map(h => h.candidates[0].delta), [1, ...Array(99).fill(4)])
  assert.deepEqual(stats.map(tx => tx.originals), [...Array(12).fill(8), 4])
  assert.equal(stats.reduce((total, tx) => total + tx.visits, 0), 1313)
  for (const tx of stats) {
    assert.deepEqual([tx.current, tx.ledger, tx.scans, tx.history], [1, 1, 1, 1])
    assert.equal(tx.journal, tx.originals)
    assert.equal(tx.checked, tx.originals)
  }
  page.proposal.records = page.proposal.records.slice(-1)
  assert.deepEqual((await describe()).holds.map(h => h.holdId), ['part-99'])
  assert.equal(stats.length, 14)
  assert.equal(stats.at(-1).history, 1)
})

test('maximum 200-record page uses 25 main reads and still proves 200 originals', async () => {
  const { describe, stats } = advicePage(200)
  assert.equal((await describe()).holds.length, 200)
  assert.equal(stats.length, 25)
  assert.ok(stats.every(tx => tx.scans === 1 && tx.visits === 201 && tx.originals === 8))
})

test('later checkout withdraws all offers after a physical row change with the same state, decision and batch', async () => {
  for (const change of [
    rows => { rows[0].version++ },
    rows => { rows[0].id = 'replacement' },
    rows => { rows[0].id = rows[1].id },
    rows => { delete rows[0].version },
    rows => { rows.shift() },
    rows => { rows.push({ ...rows[0], id: 'new' }) },
  ]) {
    const { describe, stats } = advicePage(9, change)
    const result = await describe()
    assert.equal(result.holds.length, 0)
    assert.deepEqual(stats.map(tx => [tx.scans, tx.originals]), [[1, 8], [1, 0]])
  }
  const reordered = advicePage(9, rows => rows.reverse())
  assert.deepEqual((await reordered.describe()).holds.map(h => h.holdId), reordered.page.proposal.holdIds)
  const unversioned = advicePage(9, 'unversioned')
  assert.deepEqual(await unversioned.describe(), { holds: [] })
  assert.equal(unversioned.stats.length, 1)
  assert.equal(unversioned.stats[0].originals, 0)
})

test('lost shared evidence or authorization discards previous groups, but an unverified original affects only its own offer', async () => {
  for (const fault of ['stale', 'batch', 'ledger', 'history', 'isolation']) {
    const { describe, stats } = advicePage(17, fault)
    assert.deepEqual(await describe(), { holds: [] })
    assert.equal(stats.length, fault === 'isolation' ? 1 : 2)
  }
  const revoked = advicePage(17, 'revoked')
  await assert.rejects(revoked.describe, /permission revoked/)
  assert.equal(revoked.stats.length, 2)
  assert.equal(revoked.stats[1].checked, 8)
  const partial = advicePage(9, 'one original')
  assert.deepEqual((await partial.describe()).holds.map(item => item.holdId), partial.page.proposal.holdIds.filter(id => id !== 'part-2'))
})

test('incomplete joins, changed quantities, stale links, unknown splits and ambiguous originals fail closed', () => {
  for (const change of [
    x => { x.existingRows.shift() }, x => { x.existingRows.pop() }, x => { x.existingRows.push(x.existingRows[0]) },
    x => { x.appendReceipts.ok = false }, x => { x.sources.pop() }, x => { x.holdReceipts.pop() },
    x => { x.holdReceipts[0].priorRecordId = 'equal-quantity' }, x => { x.holdReceipts[0].priorRecordVersion = 3 },
    x => { x.sources[0].registrationId = 'other' }, x => { x.existingRows[1][REF].version++ },
    x => { x.originalSource.line.designUnit = 'other' }, x => { x.originalSource.line.totalQuantity++ },
    x => { x.existingRows[0][REF].id = 'other' }, x => { x.existingRows[0].active = false },
    x => { x.existingRows.push({ ...row, idempotencyKey: 'split:unknown', [REF]: { id: 'extra', version: 1 } }) },
    x => { x.existingRows[1].totalQuantity = x.appendReceipts.receipts[0].quantity = 2 },
    x => { x.hold.detail.fields.totalQuantity.after = 5 }, x => { x.existingRows[1].lastPlmRefreshRunId = 'other' },
  ]) {
    const input = fixture('supplement')
    change(input)
    const result = assemble(input)
    assert.deepEqual(result, { ok: false, code: result.code }, String(change))
  }
})

function comparisonFixture(mode = 'independent') {
  const input = fixture(mode)
  input.sourceContentDigest = 'current-content'
  Object.assign(input.hold, { id: 'current', status: 'open' })
  Object.assign(input.holdReceipts[0], { holdFingerprint: 'prior-change', sourceContentDigest: 'prior-content' })
  input.sources[0].sourceContentDigest = 'prior-content'
  input.existingRows[1].lastPlmRefreshAt = '2026-12-19T06:19:00.000Z'
  return input
}

test('the 2 and 5 groups produce separate +4 and +1 checks but share one original hold and one spend key', () => {
  const input = comparisonFixture()
  const preview = compare(input)
  assert.equal(preview.ok, true, preview.code)
  assert.equal(preview.canApply, false)
  assert.equal(preview.selected, null)
  assert.equal(preview.effect, null)
  assert.deepEqual(preview.candidates.map(c => [c.basis, c.delta]), [[2, 4], [5, 1]])
  assert.equal(JSON.stringify(preview).includes('private'), false)
  const joined = assemble(input)
  const proofs = indexSelectedAppendReceipts({ ...joined, registrationId: scope.registrationId })
  const fieldIdMap = Object.fromEntries(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map(({ id }, index) => [id, 'fld_' + index]))
  const target = { sheetId: scope.sheetId, objectId: deriveProjectSheetObjectId(scope.tenantId, scope.projectNo), fieldIdMap }
  const keys = new Set()
  for (const candidate of preview.candidates) {
    const selected = compare(input, JSON.parse(JSON.stringify(candidate.selection)))
    assert.equal(selected.ok, true, selected.code)
    assert.equal(selected.canApply, false)
    const { holdAnchor, occurrence, comparison } = selected.effect
    assert.deepEqual(holdAnchor, { holdId: 'current', holdFingerprint: input.hold.fingerprint, recordId: 'old', recordVersion: 2 })
    const { references, demandId, basis, delta } = comparison
    assert.deepEqual(references, [{ recordId: basis === 2 ? 'old' : 'added', recordVersion: 2 }])
    const group = joined.demands.find(item => item.demandId === demandId)
    const rows = group.rows.map(item => proofs.has(item.recordId) ? { ...item, appendReceipt: proofs.get(item.recordId) } : item)
    const built = buildSelectedAppendData({ scope, registrationId: scope.registrationId, target, actorId: 'holder',
      source: { ...joined.source, activeRecordCount: rows.length, demandId }, rows,
      operationId: '5f834020-99c3-4b97-a1a2-dd737133c85' + basis, plannedAt: '2026-12-19T06:20:00.000Z',
      decision: { mode: 'supplement', references } })
    assert.equal(built.ok, true, built.code)
    assert.equal(built.append.quantity, delta)
    assert.equal(built.append.recordKey, occurrence.recordKey)
    assert.equal(built.append.priorDemandId, demandId)
    assert.deepEqual(built.append.checks.map(check => check.recordId), references.map(ref => ref.recordId))
    keys.add(occurrence.recordKey)
  }
  assert.equal(keys.size, 1)
  assert.deepEqual(selectedDispatchOffer({ ...joined, hold: input.hold }).candidates.map(c => c.basis), [2])
})

test('both comparison echoes expire on sibling edits, changed history, held lifetime or source drift', () => {
  const original = compare(comparisonFixture())
  for (const change of [
    x => { x.hold.id = 'reopened' }, x => { x.sourceContentDigest = 'other' },
    x => { x.holdReceipts[0].holdFingerprint = 'other' }, x => { x.holdReceipts[0].sourceContentDigest = 'other' },
    x => { x.existingRows[1][REF].version = x.appendReceipts.receipts[0].currentVersion = 3 },
    x => { x.existingRows[0][REF].version = x.hold.detail.recordVersion = 3; x.hold.fingerprint = holdFingerprint(x.hold) },
    x => { x.holdReceipts[0].holdId = x.hold.id }, x => { x.hold.status = 'closed' },
    x => { x.existingRows.pop(); x.appendReceipts.receipts = []; x.holdReceipts = []; x.sources = [] },
    x => { x.appendReceipts.receipts[0].sourceBatchId = x.source.snapshotBatchId
      x.appendReceipts.receipts[0].sourceLineId = x.source.snapshotLineId },
  ]) {
    const input = comparisonFixture()
    change(input)
    for (const { selection } of original.candidates) {
      const result = compare(input, selection)
      assert.deepEqual(result, { ok: false, code: result.code }, String(change))
    }
  }
  const [a, b] = original.candidates
  for (const selection of [{ ...a.selection, references: b.references }, { ...b.selection, delta: 1 },
    { ...a.selection, comparisonFingerprint: 'other' }, assemble(comparisonFixture()).preview.candidates[0].selection]) {
    assert.deepEqual(compare(comparisonFixture(), selection), { ok: false, code: 'DEMAND_SELECTION_STALE' })
  }
})

test('a fresh sibling-only change shows a covered 2 + 3 as no_change without spending or waiving the new hold', () => {
  for (const mode of ['supplement', 'independent']) {
    const input = comparisonFixture(mode)
    input.source = snapshot(3, 5)
    input.hold.detail.fields.totalQuantity.after = 5
    input.hold.fingerprint = holdFingerprint(input.hold)
    // Even a matching physical-row fingerprint cannot carry processing across batches.
    input.holdReceipts[0].holdFingerprint = input.hold.fingerprint
    const preview = compare(input)
    assert.equal(preview.ok, true, preview.code)
    assert.equal(preview.canApply, false)
    assert.equal(preview.effect, null)
    const covered = preview.candidates.find(c => c.basis === 5)
    assert.equal(covered.delta, 0)
    assert.equal(covered.effect, 'no_change')
    assert.deepEqual(compare(input, covered.selection), { ok: false, code: 'NO_CHANGE' })
    assert.equal(input.hold.status, 'open')
    if (mode === 'supplement') {
      assert.equal(preview.candidates.length, 1)
      assert.equal(covered.references.length, 2)
    } else {
      assert.equal(preview.candidates.length, 2)
      assert.equal(compare(input, preview.candidates[0].selection).effect.comparison.delta, 3)
    }
  }
})

// Match the native split receipt and hold-link reader shapes. The second link
// still names the original two, even though its comparison checks contain five.
function replayFixture() {
  const input = comparisonFixture()
  const first = input.appendReceipts.receipts[0]
  const prior = { ...input.source, sourceContentDigest: input.sourceContentDigest }
  const digest = createHash('sha256').update(JSON.stringify([
    scope.tenantId, scope.projectNo, scope.sheetId, scope.registrationId, prior.snapshotBatchId, prior.snapshotLineId,
  ])).digest('hex')
  const next = {
    ...scope, operationId: '6f834020-99c3-4b97-a1a2-dd737133c853', mode: 'supplement', priorDemandId: first.demandId,
    demandId: first.demandId, sourceBatchId: prior.snapshotBatchId, sourceLineId: prior.snapshotLineId, sourceVersion: 3,
    recordKey: 'split:v1:' + digest, recordId: 'third', recordVersion: 1, currentVersion: 1,
    designUnit: '件', sourceQuantity: 6, quantity: 1,
  }
  input.sources.push(prior)
  input.appendReceipts.receipts.push(next)
  input.holdReceipts.push({ ...scope, operationId: next.operationId, recordId: next.recordId, recordVersion: 1,
    sourceBatchId: next.sourceBatchId, sourceLineId: next.sourceLineId, sourceVersion: next.sourceVersion,
    priorRecordId: 'old', priorRecordVersion: 2, holdId: input.hold.id, holdFingerprint: input.hold.fingerprint,
    sourceContentDigest: input.sourceContentDigest })
  input.existingRows.push({ ...row, idempotencyKey: next.recordKey, totalQuantity: next.quantity,
    lastPlmRefreshRunId: next.operationId, lastPlmRefreshAt: '2026-12-19T06:20:00.000Z', [REF]: { id: 'third', version: 1 } })
  input.source = snapshot(4, 8)
  input.sourceContentDigest = 'fourth-content'
  input.hold.id = 'fourth'
  input.hold.detail.fields.totalQuantity.after = 8
  input.hold.fingerprint = holdFingerprint(input.hold)
  return input
}

test('batch four replays 2, independent 5 and alternate +1 as separate bases of 2 and 6 for raw 8', () => {
  const input = replayFixture()
  const original = input.existingRows[0]
  input.appendReceipts.receipts.reverse()
  input.existingRows.reverse()
  const projection = projectSelectedComparisonRows(input)
  assert.deepEqual(projection, { ok: true, canApply: false, comparisonRows: [original] })
  assert.equal(projection.comparisonRows[0], original)
  const result = assemble(input)
  assert.equal(result.ok, true, result.code)
  const preview = compare(input)
  assert.equal(preview.ok, true, preview.code)
  assert.deepEqual(preview.candidates.map(c => [c.basis, c.delta]), [[2, 6], [6, 2]])
  const alternate = preview.candidates[1]
  assert.deepEqual(alternate.references, [{ recordId: 'added', recordVersion: 2 }, { recordId: 'third', recordVersion: 1 }])
  const choice = compare(input, alternate.selection)
  assert.equal(choice.effect.holdAnchor.recordId, 'old')
  assert.equal(choice.effect.comparison.demandId, input.appendReceipts.receipts[1].demandId)
  assert.equal(choice.effect.comparison.delta, 2)
  assert.equal(choice.canApply, false)
  assert.equal(original.totalQuantity, 2)
  input.existingRows[0][REF].version = input.appendReceipts.receipts[0].currentVersion = 2
  assert.deepEqual(compare(input, alternate.selection), { ok: false, code: 'DEMAND_SELECTION_STALE' })
})

test('alternate history refuses missing creators, forged anchors, stale or disordered evidence and wrong subtotals', () => {
  for (const change of [
    x => { x.appendReceipts.receipts.shift(); x.holdReceipts.shift(); x.sources.shift(); x.existingRows.splice(1, 1) },
    x => { x.holdReceipts[0].priorRecordId = 'third' }, x => { x.holdReceipts[1].priorRecordId = 'added' },
    x => { x.holdReceipts[1].priorRecordVersion = 3 },
    x => { x.holdReceipts[0].priorRecordVersion = 2; x.holdReceipts[1].priorRecordVersion = 1 },
    x => { x.holdReceipts[1].holdId = x.holdReceipts[0].holdId },
    x => { x.sources[1].snapshotVersion = x.holdReceipts[1].sourceVersion = x.appendReceipts.receipts[1].sourceVersion = 2 },
    x => { x.appendReceipts.receipts[1].priorDemandId = x.appendReceipts.receipts[1].demandId = 'demand:v1:' + '0'.repeat(64) },
    x => { x.sources[1].sourceContentDigest = 'other' }, x => { delete x.sources[0].sourceContentDigest },
    x => { x.sources[1].line.spec = x.existingRows[2].componentSpec = 'changed' },
    x => { x.sources[0].line.childDrawingNo = x.existingRows[1].componentCode = 'other' },
    x => { x.appendReceipts.receipts[0].priorDemandId = 'original:v1:' + '0'.repeat(64) },
    x => { x.existingRows[2].totalQuantity = x.appendReceipts.receipts[1].quantity = 2 },
    x => { x.existingRows[1][REF].version++ }, x => { x.holdReceipts[1].registrationId = 'other' },
    x => { x.existingRows.push({ ...x.existingRows[0], [REF]: { id: 'impostor', version: 2 } })
      x.holdReceipts[1].priorRecordId = 'impostor' },
  ]) {
    const input = replayFixture()
    change(input)
    for (const resolve of [projectSelectedComparisonRows, assemble, compare]) {
      const result = resolve(input)
      assert.deepEqual(result, { ok: false, code: result.code }, String(change) + ' / ' + resolve.name)
    }
  }
})

test('the fourth runtime proof resolves both historical physical batches for the existing independent demand', async () => {
  const input = replayFixture()
  const { hold, existingRows, source, sourceContentDigest, originalSource } = input
  existingRows[0].lastPlmRefreshRunId = 'original-run'
  const trx = {}
  const batches = []
  const runtime = await resolveSelectedRuntimeProof({
    trx, hold, existingRows, ledger: { receipts: input.appendReceipts.receipts, links: input.holdReceipts },
    ctx: { scope, registrationId: scope.registrationId, action: { target: { sheetId: scope.sheetId } },
      store: { async readSelectedOriginalExecutionWithin(tx, request) {
        assert.equal(tx, trx)
        assert.equal(request.leaseRunId, 'original-run')
        return { id: 'original-execution' }
      } } },
    captured: { snapshotBatch: { snapshotBatchId: source.snapshotBatchId, snapshotVersion: source.snapshotVersion },
      sourceContentDigest, sourcesByKey: new Map([[key, source]]) },
    originalArchive: { async readWithin(tx) { assert.equal(tx, trx); return { ok: true, originalSource } } },
    currentArchive: { async readHistoryWithin(tx, requestedScope, receipt) {
      assert.equal(tx, trx)
      assert.deepEqual(requestedScope, scope)
      const past = input.sources.find(item => item.snapshotBatchId === receipt.sourceBatchId)
      batches.push(past.snapshotVersion)
      return { sourceContentDigest: past.sourceContentDigest, sourcesByLineId: new Map([[past.snapshotLineId, past]]) }
    } },
  })
  assert.deepEqual(batches, [2, 3])
  assert.deepEqual(runtime.preview.candidates.map(c => [c.basis, c.delta]), [[2, 6], [6, 2]])
  const alternate = runtime.alternateComparison()
  assert.equal(alternate.candidates.length, 1)
  const resolved = runtime.alternateComparison(alternate.candidates[0].selection)
  assert.equal(resolved.effect.holdAnchor.recordId, 'old')
  assert.equal(resolved.effect.comparison.basis, 6)
  assert.equal(resolved.effect.comparison.delta, 2)
})

// A formal deduction updates totalQuantity only. Raw usage and earlier models
// must remain unchanged on the sheet, even while the source changes again.
function reducedDemand(mixed) {
  const input = mixed ? mixedModelDemand() : fixture()
  const [original, split] = input.existingRows
  const net = mixed ? 5 : 2
  const spec = mixed ? 'M2' : 'M1'
  const version = mixed ? 3 : 2
  const demandId = assemble(fixture()).preview.selected.demandId
  const snapshotOf = (v, n, model = spec) => ({ ...snapshot(v, n, model, row, n), rawQuantity: n, sourceContentDigest: 'batch-digest-' + v })
  const held = (id, n, previous, recordVersion) => {
    const fields = { ...(previous === n ? {} : { totalQuantity: { before: previous, after: n } }),
      ...(n === 4 ? {} : { rawQuantity: { before: 4, after: n } }),
      ...(mixed ? { componentSpec: { before: 'M1', after: 'M2' } } : {}) }
    const hold = { id, status: 'open', kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5',
      subject: { recordId: 'old' }, detail: { key, recordId: 'old', recordVersion, reason: 'plm_system_refresh', inContinuation: null, fields } }
    hold.fingerprint = holdFingerprint(hold)
    return hold
  }
  input.originalSource = snapshotOf(1, 4, 'M1')
  Object.assign(original, { totalQuantity: mixed ? 4 : net, rawQuantity: 4, lastPlmRefreshRunId: 'original-run' })
  original[REF].version = mixed ? 2 : 3
  if (mixed) {
    const prior = input.sources[0] = snapshotOf(2, 6)
    const receipt = input.appendReceipts.receipts[0]
    Object.assign(receipt, { priorDemandId: demandId, demandId, sourceLineId: prior.snapshotLineId, currentVersion: 3 })
    const suffix = createHash('sha256').update(JSON.stringify([...Object.values(scope), prior.snapshotBatchId, prior.snapshotLineId])).digest('hex')
    split.idempotencyKey = receipt.recordKey = 'split:v1:' + suffix
    split[REF].version = 3
    split.totalQuantity = 1
    Object.assign(input.holdReceipts[0], { ...receipt, priorRecordVersion: 2, holdFingerprint: held('history', 6, 4, 2).fingerprint,
      sourceContentDigest: prior.sourceContentDigest })
  }
  const allocation = (item, quantity, reduceBy) => ({ recordId: item[REF].id, recordVersion: 2,
    idempotencyKey: item.idempotencyKey, componentSpec: item.componentSpec, totalQuantity: quantity, reduceBy,
    afterQuantity: quantity - reduceBy, afterVersion: reduceBy ? 3 : 2 })
  const resolvedHold = { ...held('reduced', net, 4, 2), status: 'resolved', resolution: 'selected_reduction_applied' }
  const prior = { ...snapshotOf(version, net), resolvedHold }
  const reduction = { ...scope, demandId, basis: mixed ? 6 : 4, sourceQuantity: net, designUnit: '件',
    requestedReduction: mixed ? 1 : 2, operationId: 'fdd02848-384c-471d-a68b-d7c738627b0a',
    sourceVersion: version, sourceBatchId: prior.snapshotBatchId, sourceLineId: prior.snapshotLineId,
    sourceContentDigest: prior.sourceContentDigest, holdId: resolvedHold.id, holdFingerprint: resolvedHold.fingerprint,
    priorRecordId: 'old', priorRecordVersion: 2, stateId: 'state', stateVersion: 6, decisionVersion: mixed ? 1 : 0,
    generationToken: 'generation', allocations: [allocation(original, 4, mixed ? 0 : 2), ...(mixed ? [allocation(split, 2, 1)] : [])] }
  input.reductions = [reduction]
  input.reductionSources = [prior]
  input.source = snapshotOf(version + 1, net + 1)
  input.hold = held('next', net + 1, original.totalQuantity, original[REF].version)
  input.sourceContentDigest = input.source.sourceContentDigest
  return { input, net, prior, reduction, held, snapshotOf, original, split }
}

for (const mixed of [false, true]) {
  const label = mixed ? 'original 4 + split 2 → 5' : 'original 4 → 2'
  test(label + ' uses the verified net basis in the next comparison without editing historical data', () => {
    const { input, net } = reducedDemand(mixed)
    const before = structuredClone(input)
    const joined = assemble(input)
    assert.equal(joined.ok, true, joined.code)
    assert.deepEqual([joined.preview.selected.basis, joined.preview.selected.delta], [net, 1])
    assert.equal(selectedDispatchOffer({ ...joined, hold: input.hold }).candidates[0].delta, 1)
    assert.equal(compare(input).candidates[0].basis, net)
    assert.deepEqual(structuredClone(input), before)
    assert.equal(projectSelectedComparisonRows(input).comparisonRows[0], input.existingRows[0])
    if (mixed) {
      assert.equal(joined.receipts[0].quantity, 2)
      // A forged currentQuantity cannot replace a host/archival replay.
      assert.equal(selectedDispatchOffer({ ...joined, hold: input.hold,
        receipts: joined.receipts.map(r => ({ ...r, currentQuantity: 1 })) }), null)
    }
  })

  test(label + ' only suppresses the matching resolved source, even with residual raw/model fields', async () => {
    const { input, net, prior, held, original } = reducedDemand(mixed)
    const { existingRows, appendReceipts, holdReceipts, reductions } = input
    const ledger = { receipts: appendReceipts.receipts, links: holdReceipts, reductions }
    const captured = { snapshotBatch: prior, sourceContentDigest: prior.sourceContentDigest,
      sourcesByKey: new Map([[key, prior]]) }
    const currentArchive = {
      readWithin: () => captured,
      readHistoryWithin(_tx, _scope, member) {
        const line = [...input.sources, prior].find(s => s.snapshotBatchId === member.sourceBatchId)
        return { sourcesByLineId: new Map([[line.snapshotLineId, line]]), sourceContentDigest: line.sourceContentDigest,
          readHeldLine: id => id === line.snapshotLineId && line, readSelectedHold: () => line.resolvedHold }
      },
    }
    const dispatch = createSelectedRuntimeDispatch({
      db: { transaction: run => run({}) }, currentArchive, originalArchive: { readWithin: () => assert.fail('only a projection') },
      host: { resolveWriteFence: () => assert.fail('read only'), readScopes: () => ledger,
        readProjectWithin: (_tx, _scope, read) => read({ queryRecords: () => existingRows.map(data => ({ ...data[REF], data })) }) },
    })
    const options = { action: { target: { sheetId: scope.sheetId, fieldIdMap: {} } }, actorId: 'reader', scope, existingRows,
      consult: { governed: true, holds: [], state: { lastComputationSuspended: true, lastComputationSourceContentDigest: prior.sourceContentDigest } },
      sourceContentDigest: prior.sourceContentDigest }
    const observation = held('ephemeral', net, original.totalQuantity, original[REF].version)
    delete observation.id
    delete observation.status
    const review = await dispatch.projectReview(options)
    assert.equal(review?.exactReductionReplay, true)
    assert.deepEqual(await review.projectHolds({ holds: [observation] }), { pending: [], processed: [observation] })
    const ambiguous = [observation, structuredClone(observation)]
    assert.deepEqual(await review.projectHolds({ holds: ambiguous }), { pending: ambiguous, processed: [] })
    const unrelated = structuredClone(observation)
    unrelated.detail.fields.componentName = { before: 'part', after: 'another' }
    unrelated.fingerprint = holdFingerprint(unrelated)
    assert.deepEqual(await review.projectHolds({ holds: [unrelated] }), { pending: [unrelated], processed: [] })
    const fresh = await dispatch.projectReview({ ...options, sourceContentDigest: 'another' })
    assert.equal(fresh.projectHolds, undefined)
    assert.equal(fresh.canApply, false)
    prior.resolvedHold.resolution = 'selected_append_applied'
    assert.equal(await dispatch.projectReview(options), null)
  })
}

for (const [label, mutate] of Object.entries({
  'missing allocation': f => f.reduction.allocations.shift(),
  'wrong version': f => f.reduction.allocations[1].afterVersion++,
  'stale physical version': f => f.split[REF].version--,
  'wrong original quantity': f => f.original.totalQuantity++,
  'same key on a second row': f => f.input.existingRows.push({ ...f.original, [REF]: { id: 'alias', version: 2 } }),
  'wrong split quantity': f => f.split.totalQuantity++,
  'orphan reduction': f => f.input.reductionSources.length = 0,
  'different batch': f => f.reduction.sourceBatchId = 'other',
  'wrong archive digest': f => f.reduction.sourceContentDigest = 'other',
  'different demand': f => f.reduction.demandId = 'another',
  'different scope': f => f.reduction.registrationId = 'elsewhere',
  'forged previous hold': f => f.prior.resolvedHold.detail.fields.rawQuantity.after++,
  'ambiguous operation': f => f.reduction.operationId = f.input.appendReceipts.receipts[0].operationId,
  'missing append': f => f.input.appendReceipts.receipts.length = 0,
  'reused source version': f => f.reduction.sourceVersion--,
  'stale basis': f => f.reduction.basis++,
  'different material': f => f.prior.line.childDrawingNo = 'unrelated',
})) {
  test('refuses a broken deduction history: ' + label, () => {
    const f = reducedDemand(true)
    mutate(f)
    assert.equal(assemble(f.input).ok, false)
    assert.equal(projectSelectedComparisonRows(f.input).ok, false)
  })
}

test('consecutive original decreases preserve the initial archive and bind the next comparison to the last physical version', () => {
  const { input, reduction, held, snapshotOf, original } = reducedDemand(false)
  const next = snapshotOf(3, 1)
  const resolvedHold = { ...held('second', 1, 2, 3), status: 'resolved', resolution: 'selected_reduction_applied' }
  const second = { ...reduction, sourceVersion: 3, sourceBatchId: next.snapshotBatchId, sourceLineId: next.snapshotLineId,
    operationId: 'cc707ea0-3973-4953-b42f-5a43651dbcb6', sourceContentDigest: next.sourceContentDigest, holdId: resolvedHold.id,
    holdFingerprint: resolvedHold.fingerprint, priorRecordVersion: 3, stateVersion: 8, decisionVersion: 1,
    basis: 2, sourceQuantity: 1, requestedReduction: 1, allocations: [{ ...reduction.allocations[0],
      recordVersion: 3, afterVersion: 4, totalQuantity: 2, reduceBy: 1, afterQuantity: 1 }] }
  input.reductions.unshift(second)
  input.reductionSources.push({ ...next, resolvedHold })
  original[REF].version = 4
  original.totalQuantity = 1
  input.source = snapshotOf(4, 3)
  input.sourceContentDigest = input.source.sourceContentDigest
  input.hold = held('next', 3, 1, 4)
  const preview = assemble(input).preview
  assert.deepEqual([preview.selected.basis, preview.selected.delta], [1, 2])
  assert.deepEqual(preview.selected.references, [{ recordId: 'old', recordVersion: 4 }])
  assert.equal(input.originalSource.line.totalQuantity, 4)
  second.allocations[0].recordVersion--
  second.allocations[0].afterVersion--
  assert.equal(assemble(input).ok, false)
})

test('a return to the first source after a split reduction explains 5 → 4 rather than 6 → 4', async () => {
  const { input, readEmpty } = emptyReviewFixture()
  const { reduction } = reducedDemand(true)
  const [receipt] = input.appendReceipts.receipts
  const split = input.existingRows[1]
  split.totalQuantity = 1
  split[REF].version = receipt.currentVersion = 2
  const resolvedHold = structuredClone(input.hold)
  resolvedHold.id = reduction.holdId
  resolvedHold.resolution = 'selected_reduction_applied'
  resolvedHold.detail.fields.totalQuantity.after = 5
  resolvedHold.fingerprint = reduction.holdFingerprint = holdFingerprint(resolvedHold)
  const source = { ...snapshot(3, 5, 'M2'), rawQuantity: 1, sourceContentDigest: reduction.sourceContentDigest, resolvedHold }
  reduction.sourceLineId = source.snapshotLineId
  Object.assign(reduction.allocations[1], { idempotencyKey: split.idempotencyKey, recordVersion: 1, afterVersion: 2 })
  input.reductions = [reduction]
  input.reductionSources = [source]
  assert.deepEqual(await readEmpty(), [{ snapshotLineId: input.originalSource.snapshotLineId, componentCode: 'drawing',
    model: 'M1', receivedQuantity: 4, comparisonQuantity: 5, designUnit: '件' }])
  reduction.allocations[1].afterVersion++
  assert.deepEqual(await readEmpty(), [])
})

function reducedThenSupplemented(rawChange) {
  const { input, prior, reduction, held, original, snapshotOf } = reducedDemand(false)
  const added = input.source
  const closed = { ...input.hold, status: 'resolved', resolution: 'selected_append_applied' }
  const suffix = createHash('sha256').update(JSON.stringify([...Object.values(scope), added.snapshotBatchId, added.snapshotLineId])).digest('hex')
  const receipt = { ...scope, sourceBatchId: added.snapshotBatchId, sourceLineId: added.snapshotLineId, sourceVersion: 3,
    operationId: '49ec43cd-7d18-456e-b0e5-a988682442d0', recordId: 'added', recordVersion: 1, currentVersion: 1,
    recordKey: 'split:v1:' + suffix, mode: 'supplement', designUnit: '件', quantity: 1, sourceQuantity: 3,
    demandId: reduction.demandId, priorDemandId: reduction.demandId }
  const link = { ...receipt, priorRecordId: 'old', priorRecordVersion: 3, holdId: closed.id, holdFingerprint: closed.fingerprint,
    sourceContentDigest: added.sourceContentDigest, stateId: 'state', stateVersion: 8, decisionVersion: 1, generationToken: 'generation' }
  input.sources = [added]
  input.appendReceipts.receipts.push(receipt)
  input.holdReceipts.push(link)
  input.existingRows.push({ ...row, idempotencyKey: receipt.recordKey, totalQuantity: 1,
    lastPlmRefreshRunId: receipt.operationId, [REF]: { id: receipt.recordId, version: 1 } })
  input.hold = held('returned', 2, 2, 3)
  input.source = snapshotOf(4, 2)
  if (!rawChange) {
    delete prior.resolvedHold.detail.fields.rawQuantity
    prior.resolvedHold.fingerprint = reduction.holdFingerprint = holdFingerprint(prior.resolvedHold)
    Object.assign(prior, snapshot(2, 2, 'M1', row, 4), { rawQuantity: 4 })
    reduction.sourceLineId = prior.snapshotLineId
    Object.assign(input.source, snapshot(4, 2, 'M1', row, 4), { rawQuantity: 4 })
    delete input.hold.detail.fields.rawQuantity
  }
  input.sourceContentDigest = input.source.sourceContentDigest = reduction.sourceContentDigest = prior.sourceContentDigest = 'c'.repeat(32)
  const ledger = { receipts: [receipt], links: [link], reductions: [reduction] }
  const state = { id: 'state', version: 10, decisionVersion: 2, lastComputationSuspended: true,
    lastComputationSourceContentDigest: input.sourceContentDigest, lastComputationLane: 'small_preview', lastComputationGenerationToken: 'generation',
    holdSetFingerprint: rawChange ? 'hold-set' : null, settledAt: null, settledSheetMachineDigest: null }
  const ctx = { scope, registrationId: scope.registrationId, actorId: 'puller',
    consult: { governed: true, state, holds: rawChange ? [input.hold] : [], pilot: { enabled: true }, lock: { generation: { generationToken: 'generation' } } },
    store: { readSelectedOriginalExecutionWithin: () => ({ id: 'original-run' }) },
    action: { projectTarget: { status: 'active', projectNo: scope.projectNo }, target: { sheetId: scope.sheetId, fieldIdMap: {} } },
    readPilotWithin: () => ({ enabled: true }),
    materialRulesBinding: { version: 0, targetId: scope.registrationId, status: 'active', sheetId: scope.sheetId } }
  const currentArchive = {
    readWithin: () => rawChange ? { snapshotBatch: input.source, sourcesByKey: new Map([[key, input.source]]),
      sourceContentDigest: input.sourceContentDigest } : null,
    readHistoryWithin(_tx, _scope, item) {
      const source = item.operationId === receipt.operationId ? added : prior
      return { sourceContentDigest: source.sourceContentDigest, sourcesByLineId: new Map([[source.snapshotLineId, source]]),
        readHeldLine: id => id === source.snapshotLineId && source,
        readSelectedHold: (_link, options) => options?.reduction ? prior.resolvedHold : closed }
    },
    verifyEmptyPreviewWithin: () => true,
    captureReturnWithin: () => assert.fail('read-only return cannot create an archive'),
  }
  const originalArchive = { readWithin(_tx, args) {
    assert.equal(args.existingRows.find(r => r[REF].id === 'old').totalQuantity, 4)
    assert.equal(args.restoredSourceContentDigest, undefined)
    return { ok: !!input.originalSource, originalSource: input.originalSource }
  } }
  const runtime = createSelectedRuntimeDispatch({
    db: { transaction: run => run({ setTransactionIsolationLevel() {} }) }, currentArchive, originalArchive,
    host: { resolveWriteFence: () => assert.fail('read only'), readScopes: () => ledger,
      readProjectWithin: (_tx, _scope, read) => read({
        queryRecords: () => input.existingRows.map(data => ({ ...data[REF], data })),
        readExecutionEvidence: () => assert.fail('a raw-usage review cannot obtain executable proof'),
      }) },
  })
  const page = { proposal: { holdIds: [input.hold.id], records: [{ recordId: 'old' }] } }
  return { input, reduction, prior, original, link, receipt, closed, state, ctx,
    describe: () => runtime.describe(ctx, page), readEmpty: () => runtime.readRestoredQuantityReviews(ctx),
    intake: () => runtime.captureRestoredPreview(ctx, { existingRows: input.existingRows }),
    project: () => runtime.projectReview({ ...ctx, existingRows: input.existingRows, sourceContentDigest: input.sourceContentDigest }) }
}

test('4 → 2 → 3 → 2 with only raw usage changed reports the one-unit net decrease but cannot authorize it', async () => {
  const { input, describe } = reducedThenSupplemented(true)
  assert.deepEqual(Object.keys(input.hold.detail.fields), ['rawQuantity'])
  const { holds: [offer] } = await describe()
  assert.deepEqual(offer.allowedModes, [])
  const [candidate] = offer.candidates
  assert.deepEqual([offer.sourceQuantity, candidate.effect, candidate.basis, candidate.delta], [2, 'review_reduction', 3, -1])
  assert.equal(candidate.reduction.requestedReduction, 1)
  assert.equal(candidate.reduction.maxReduction, 0)
  assert.equal(candidate.reduction.preflight, undefined)
  assert.equal(assemble(input).ok, false)
  assert.equal(compare(input).ok, false)
})

test('4 → 2 → 3 → 2 with no cell changes reuses the exact reduced source for a read-only comparison', async () => {
  const { prior, project, readEmpty, intake } = reducedThenSupplemented(false)
  const review = await project()
  assert.equal(review?.canApply, false)
  assert.equal(review.projectHolds, undefined)
  assert.equal(review.exactReductionReplay, undefined)
  assert.deepEqual(await readEmpty(), [{ snapshotLineId: prior.snapshotLineId, componentCode: 'drawing',
    model: 'M1', receivedQuantity: 2, comparisonQuantity: 3, designUnit: '件' }])
  assert.equal(await intake(), null)
})

test('a raw-only review rejects unbound usage and an ambiguous history', async () => {
  for (const mutate of [
    f => { f.input.hold.detail.fields.rawQuantity.before = 1 },
    f => { f.input.hold.detail.fields.rawQuantity.after = 1 },
    f => { f.input.hold.detail.fields.componentName = { before: 'a', after: 'b' } },
    f => { f.input.hold.detail.inContinuation = 'relationship' },
    f => { f.input.hold.runbookOnly = true },
    f => { f.input.source.line.spec = 'other' },
    f => { f.reduction.allocations[0].afterVersion++ },
    f => { f.original.totalQuantity++ },
    f => { f.receipt.quantity++ },
  ]) {
    const fixture = reducedThenSupplemented(true)
    mutate(fixture)
    fixture.input.hold.fingerprint = holdFingerprint(fixture.input.hold)
    assert.deepEqual((await fixture.describe()).holds, [], String(mutate))
  }
})

test('the empty return refuses a stale source, missing write, changed split, or incorrect closed decision', async () => {
  for (const mutate of [
    f => { f.state.lastComputationSourceContentDigest = 'a'.repeat(32) },
    f => { f.input.originalSource = null },
    f => { f.closed.resolution = 'selected_reduction_applied' },
    f => { f.link.priorRecordVersion-- },
    f => { f.reduction.sourceContentDigest = 'd'.repeat(32) },
    f => { f.input.existingRows[1].totalQuantity++ },
    f => { f.link.decisionVersion = f.reduction.decisionVersion },
    f => { f.state.decisionVersion-- },
    f => { f.prior.rawQuantity++ },
  ]) {
    const fixture = reducedThenSupplemented(false)
    mutate(fixture)
    assert.deepEqual(await fixture.readEmpty(), [], String(mutate))
  }
})

'use strict'

const { withExecutionEvidence } = require('./stock-preparation-selected-execution-evidence.cjs')
const { isDeepStrictEqual } = require('node:util')
const { holdFingerprint, recordRefOf } = require('./stock-preparation-continuation-pairing.cjs')
const { projectSelectedComparisonRows } = require('./stock-preparation-selected-comparison-rows.cjs')
const { replaySelectedReductionHistory } = require('./stock-preparation-selected-reduction-history.cjs')
const { matchesSelectedChangeFields, selectedSourceError } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { resolveSelectedDemandCandidates } = require('./stock-preparation-selected-demand-candidates.cjs')
const { MAX_RESTORED_REVIEWS, publicRestoredQuantityReviews } = require('./stock-preparation-restored-quantity-reviews.cjs')
const { assembleSelectedRuntimeDemands, resolveSelectedRuntimeComparison } = require('./stock-preparation-selected-runtime-demands.cjs')

async function readSelectedHistorySources({ trx, scope, action, captured, ledger, currentArchive }, selectedHoldReaders) {
  const sources = []
  const batches = new Map()
  const key = (id, version) => JSON.stringify([id, version])
  if (captured?.snapshotBatch && typeof captured.readHeldLine === 'function') {
    const { snapshotBatchId, snapshotVersion } = captured.snapshotBatch
    batches.set(key(snapshotBatchId, snapshotVersion), captured)
  }
  for (const receipt of ledger.receipts) {
    const batchKey = key(receipt.sourceBatchId, receipt.sourceVersion)
    let batch = batches.get(batchKey)
    let archived
    if (batch) {
      archived = await batch.readHeldLine(receipt.sourceLineId)
    } else {
      batch = await currentArchive.readHistoryWithin(trx, scope, receipt, action)
      archived = batch?.sourcesByLineId?.get(receipt.sourceLineId)
      if (typeof batch?.readHeldLine === 'function') batches.set(batchKey, batch)
    }
    if (!archived || archived.snapshotBatchId !== receipt.sourceBatchId || archived.snapshotVersion !== receipt.sourceVersion) return null
    if (selectedHoldReaders && typeof batch.readSelectedHold === 'function') {
      selectedHoldReaders.set(receipt.operationId, batch.readSelectedHold)
    }
    sources.push({ ...archived, sourceContentDigest: batch.sourceContentDigest })
  }
  return sources
}

// A reduction is a separate closed hold. It cannot serve as an append
// receipt, and a batch id alone cannot prove its origin or its quantity.
async function readSelectedHistory(input, readers) {
  const { trx, scope, action, ledger, currentArchive, existingRows } = input
  const reductions = ledger.reductions === undefined ? [] : ledger.reductions
  if (!Array.isArray(reductions)) return null
  const sources = await readSelectedHistorySources(input, readers)
  if (!sources) return null
  const reductionSources = []
  const originals = reductions.length && new Map(existingRows.map(row => [recordRefOf(row)?.id, row]))
  const batches = new Map()
  for (const receipt of reductions) {
    if (!receipt) return null
    const key = JSON.stringify([receipt.sourceBatchId, receipt.sourceVersion])
    let archive = batches.get(key)
    if (!archive) {
      archive = await currentArchive.readHistoryWithin(trx, scope, receipt, action)
      if (!archive) return null
      batches.set(key, archive)
    }
    const prior = await archive.readHeldLine?.(receipt.sourceLineId)
    const resolvedHold = await archive.readSelectedHold?.(receipt, { reduction: true })
    const original = originals.get(receipt.priorRecordId)
    if (!prior || !original || !resolvedHold?.detail?.fields || selectedSourceError(scope, { ...prior, demandId: receipt.demandId })
      || !matchesSelectedChangeFields(resolvedHold.detail.fields, { spec: original.componentSpec, rawQuantity: original.rawQuantity }, prior)
      || archive.sourceContentDigest !== receipt.sourceContentDigest) return null
    reductionSources.push({ ...prior, sourceContentDigest: archive.sourceContentDigest, resolvedHold })
  }
  const history = { sources, reductionSources, reductions, appendReceipts: { ok: true, receipts: ledger.receipts }, holdReceipts: ledger.links }
  const replay = replaySelectedReductionHistory({ scope, existingRows, ...history })
  return replay && { ...history, initialRows: replay.initialRows, liveReceipts: replay.receipts }
}

// The source fingerprint alone omits model and unit. Compare the full physical
// snapshot line, allowing only the two batch-specific identifiers to differ.
function sameRequirement(prior, source) {
  return !prior.occurrence && !source.occurrence && Number.isFinite(prior.rawQuantity)
    && prior.rawQuantity === source.rawQuantity && !!prior.declaredUnit && prior.declaredUnit === source.declaredUnit
    && isDeepStrictEqual({ ...prior.line, snapshotBatchId: source.snapshotBatchId,
      snapshotLineId: source.snapshotLineId }, source.line)
}

// An unrelated BOM change can reopen a comparison against the unchanged original
// row. Keep its no-change explanation and hold. Never bridge a gap by comparing
// only its endpoints: the requirement may have changed and then returned.
async function coveredByPreviousSupplement(joined, hold, links, captured, history) {
  const { preview, source, receipts, sources } = joined
  if (preview.candidates.length !== 1 || preview.selected?.effect !== 'no_change') return false
  const { demandId } = preview.selected
  let receipt = receipts.at(-1)
  let prior = sources.at(-1)
  let link
  // The last application can be a deduction. Its source supersedes the
  // supplement's gross quantity, and its original row may have advanced.
  let reduction
  for (const event of history.reductions) {
    if (event.demandId === demandId && (!reduction || event.sourceVersion > reduction.sourceVersion)) reduction = event
  }
  if (reduction && (!receipt || reduction.sourceVersion > receipt.sourceVersion)) {
    const anchor = reduction.allocations.find(row => row.recordId === hold.detail.recordId)
    if (!anchor || anchor.afterVersion > hold.detail.recordVersion || anchor.afterQuantity !== hold.detail.fields.totalQuantity?.before
      || reduction.sourceQuantity !== source.line.totalQuantity) return false
    receipt = reduction
    link = reduction
    prior = history.reductionSources.find(item => item.resolvedHold.id === reduction.holdId)
  } else {
    if (receipt?.mode !== 'supplement' || receipt.demandId !== demandId) return false
    link = links.find(item => item.operationId === receipt.operationId)
    if (!link || link.holdFingerprint !== hold.fingerprint || link.priorRecordVersion !== hold.detail.recordVersion) return false
  }
  if (!prior || !sameRequirement(prior, source) || link.holdId === hold.id || link.priorRecordId !== hold.detail.recordId
    || !prior.sourceContentDigest || link.sourceContentDigest !== prior.sourceContentDigest) return false
  if (receipt.sourceVersion + 1 === source.snapshotVersion) return true
  const between = await captured.readInterveningHeldLines?.(hold, link)
  return Array.isArray(between) && between.length === source.snapshotVersion - receipt.sourceVersion - 1
    && between.every((line, i) => line?.snapshotVersion === receipt.sourceVersion + i + 1 && sameRequirement(line, source))
}

// Only the page reader can reuse verified historical lines. Preflight and execution
// always reconstruct them on their own checkout, after proving the original.
async function createSelectedAdviceReader(input, includeRestored = false) {
  const { trx, ctx, captured, ledger, currentArchive } = input
  const scope = { ...ctx.scope, registrationId: ctx.registrationId }
  const readers = includeRestored ? new Map() : null
  const history = await readSelectedHistory({ trx, scope, action: ctx.action, captured, ledger, currentArchive,
    existingRows: input.existingRows }, readers)
  if (!history) return null
  const lookup = async hold => {
    const joined = await resolveProof({ ...input, hold }, history)
    if (joined?.reviewOnlyHold?.detail.fields.rawQuantity) return joined
    return withExecutionEvidence(joined, trx, ctx.actorId, input.readExecutionEvidenceWithin)
  }
  if (readers?.size) lookup.restoredQuantityReviews = await restoredReviews({ ...input, scope }, history, readers)
  return lookup
}

function resolveSelectedRuntimeProof(input) {
  return resolveProof(input)
}

async function originalFor({ trx, ctx, scope, existingRows, originalArchive, restoredSourceContentDigest }, hold, source) {
  if (typeof ctx.store?.readSelectedOriginalExecutionWithin !== 'function') return null
  const original = existingRows.find(row => recordRefOf(row)?.id === hold.detail.recordId)
  if (typeof original?.lastPlmRefreshRunId !== 'string' || !original.lastPlmRefreshRunId) return null
  const execution = await ctx.store.readSelectedOriginalExecutionWithin(trx, {
    ...scope, leaseRunId: original.lastPlmRefreshRunId,
  })
  if (!execution) return null
  return originalArchive.readWithin(trx, {
    scope, action: ctx.action, existingRows, hold, source, executions: [execution],
    ...(restoredSourceContentDigest ? { restoredSourceContentDigest } : {}),
  })
}

// The locked zero-hold computation must match the *entire* registered first
// archive, not just a drawing and quantity.
async function readFirstArchiveReviews(input) {
  const restoredSourceContentDigest = input.ctx.consult.state.lastComputationSourceContentDigest
  if (typeof restoredSourceContentDigest !== 'string' || !/^[a-f0-9]{32}$/.test(restoredSourceContentDigest)) return []
  const readers = new Map()
  const history = await readSelectedHistory({ ...input, action: input.ctx.action }, readers)
  return history && readers.size ? restoredReviews({ ...input, restoredSourceContentDigest }, history, readers) : []
}

function firstArchiveReview(initial, original, prior, receipt, input) {
  const { originalSource: source, bomReviewReceipt } = initial
  const { demandId, designUnit } = receipt
  if (bomReviewReceipt?.sourceContentDigest !== input.restoredSourceContentDigest
    || source?.snapshotVersion !== 1 || source.occurrence || source.matchCount !== 1
    || source.snapshotBatchId === prior.snapshotBatchId || source.snapshotVersion >= receipt.sourceVersion
    || source.snapshotLineId !== source.line?.snapshotLineId || source.snapshotBatchId !== source.line.snapshotBatchId
    || source.line.pathKey !== original.path || source.line.spec !== original.componentSpec
    || source.line.totalQuantity !== original.totalQuantity || source.line.designUnit !== designUnit
    || source.declaredUnit !== designUnit || !Number.isFinite(source.rawQuantity) || source.rawQuantity !== original.rawQuantity
    || ['tenantId', 'projectNo', 'registrationId', 'sheetId'].some(k => source[k] !== input.scope[k])) return null
  // Replay the real historical increment against its original row only. The
  // original line predates the split and cannot serve as a new selection.
  const row = { ...input.scope, demandId, designUnit, row: original, recordId: recordRefOf(original).id, idempotencyKey: original.idempotencyKey }
  const { selected } = resolveSelectedDemandCandidates({ scope: input.scope, source: prior,
    demands: [{ demandId, rows: [row], activeRecordCount: 1 }], receipts: [], sources: [] })
  if (selected?.effect !== 'supplement' || selected.delta !== receipt.quantity || selected.basis !== original.totalQuantity) return null
  return { snapshotLineId: source.snapshotLineId, componentCode: source.line.childDrawingNo, model: source.line.spec,
    receivedQuantity: source.line.totalQuantity, comparisonQuantity: receipt.sourceQuantity, designUnit }
}

function earlierSelection(state, prior, link) {
  return link.stateId === state.id && link.generationToken === state.lastComputationGenerationToken
    && Number.isSafeInteger(link.stateVersion) && link.stateVersion >= 1 && link.stateVersion < state.version
    && Number.isSafeInteger(link.decisionVersion) && link.decisionVersion >= 0 && link.decisionVersion < state.decisionVersion
    && !!prior.sourceContentDigest && prior.sourceContentDigest === link.sourceContentDigest
}

async function resolvedSelection(readers, original, prior, receipt, link) {
  const hold = await readers.get(receipt.operationId)?.(link)
  const fields = hold?.detail?.fields
  if (!hold || hold.id !== link.holdId || hold.status !== 'resolved' || hold.resolution !== 'selected_append_applied'
    || hold.kind !== 'content_change' || hold.confirmable !== false || hold.notConfirmableReason !== 'needs_step5'
    || hold.runbookOnly || hold.continuationId || hold.detail?.inContinuation
    || hold.detail?.reason !== 'plm_system_refresh' || hold.detail.key !== original.idempotencyKey || hold.subject?.recordId !== link.priorRecordId
    || hold.detail.recordId !== link.priorRecordId || hold.detail.recordVersion !== link.priorRecordVersion
    || hold.fingerprint !== link.holdFingerprint || holdFingerprint(hold) !== link.holdFingerprint
    || fields?.totalQuantity?.before !== original.totalQuantity || fields.totalQuantity.after !== receipt.sourceQuantity
    || !matchesSelectedChangeFields(fields, { spec: original.componentSpec, rawQuantity: original.rawQuantity }, prior)) return null
  return hold
}

// Read only. Replay two increments against the original group, then verify
// that a different model at the same quantity was dispatched independently.
// Each replay uses the real historical source and only its predecessors.
async function independentReturnReview(input, sources, readers, linkByOperation, byId, counts) {
  const { scope, ledger: { receipts }, ctx: { consult: { state } } } = input
  const entries = receipts.map((receipt, i) => ({ receipt, prior: sources[i], link: linkByOperation.get(receipt.operationId) }))
    .sort((a, b) => a.receipt.sourceVersion - b.receipt.sourceVersion)
  const [first, second, separate] = entries
  const { demandId, designUnit } = first.receipt
  const original = byId.get(first.link.priorRecordId)
  if (!demandId.startsWith('original:v1:') || counts.get(original.path) !== entries.length + 1
    || first.receipt.mode !== 'supplement' || second.receipt.mode !== 'supplement' || separate.receipt.mode !== 'independent'
    || separate.receipt.quantity !== second.receipt.sourceQuantity || separate.prior.line.spec === original.componentSpec
    || separate.prior.line.spec === first.prior.line.spec || separate.prior.line.spec === second.prior.line.spec) return null
  const rows = []
  const earlier = [], history = []
  let review
  for (const [i, { receipt, prior, link }] of entries.entries()) {
    if (prior.occurrence || prior.line.pathKey !== original.path || receipt.designUnit !== designUnit
      || receipt.priorDemandId !== demandId || link.priorRecordId !== first.link.priorRecordId
      || link.priorRecordVersion !== recordRefOf(original).version || link.decisionVersion !== i
      || !earlierSelection(state, prior, link) || (i > 0 && link.stateVersion <= entries[i - 1].link.stateVersion)) return null
    const hold = await resolvedSelection(readers, original, prior, receipt, link)
    if (!hold || (prior.line.spec !== original.componentSpec && !hold.detail.fields.componentSpec)) return null
    if (i === 0) {
      const initial = await originalFor(input, hold, prior)
      review = initial?.ok && firstArchiveReview(initial, original, prior, receipt, input)
      if (!review) return null
      rows.push({ ...scope, demandId, designUnit, row: original, recordId: link.priorRecordId, idempotencyKey: original.idempotencyKey })
    } else {
      const { selected } = resolveSelectedDemandCandidates({ scope, source: prior,
        demands: [{ demandId, rows, activeRecordCount: rows.length }], receipts: earlier, sources: history })
      if (selected?.basis !== review.comparisonQuantity) return null
      if (receipt.mode === 'independent') {
        if (selected.effect !== 'no_change') return null
        return { ...review, independentDemand: { snapshotVersion: receipt.sourceVersion, model: prior.line.spec, quantity: receipt.quantity } }
      }
      if (selected.effect !== 'supplement' || selected.delta !== receipt.quantity) return null
      review.comparisonQuantity = receipt.sourceQuantity
    }
    // The host checks all machine fields against the creation revision. The
    // complete ledger check also pins the current manual-fill version.
    rows.push({ ...scope, demandId, designUnit, row: byId.get(receipt.recordId),
      recordId: receipt.recordId, idempotencyKey: receipt.recordKey })
    earlier.push(receipt)
    history.push({ ...prior, demandId })
  }
  return null
}

// A source can also return to a previously reduced original after a
// supplement. With no current hold, the locked computation must match a
// physical archive of that exact requirement. The initial write still proves
// the original row, but its gross quantity is not the current comparison.
async function reducedOriginalReturn(input, history, readers, original, receipt, link, prior, source, changes) {
  const { state } = input.ctx.consult
  const last = changes.at(-1)
  const returned = history.reductionSources.find(s => s.resolvedHold.id === last.holdId)
  const initialRow = history.initialRows.find(r => recordRefOf(r)?.id === link.priorRecordId)
  if (!returned || !initialRow || returned.occurrence || returned.line.pathKey !== original.path
    || returned.line.spec !== original.componentSpec || returned.line.totalQuantity !== original.totalQuantity
    || returned.line.designUnit !== receipt.designUnit || returned.declaredUnit !== receipt.designUnit
    || returned.rawQuantity !== original.rawQuantity || !Number.isFinite(returned.rawQuantity)
    || changes.some(r => r.sourceVersion >= receipt.sourceVersion || r.allocations.length !== 1
      || r.allocations[0].recordId !== link.priorRecordId || r.allocations[0].reduceBy <= 0
      || !earlierSelection(state, history.reductionSources.find(s => s.resolvedHold.id === r.holdId), r))
    || last.allocations[0].afterVersion !== link.priorRecordVersion
    || last.decisionVersion >= link.decisionVersion || last.stateVersion >= link.stateVersion
    || receipt.currentVersion !== receipt.recordVersion || original.totalQuantity + receipt.quantity !== receipt.sourceQuantity
    || (source ? !sameRequirement(returned, source) : returned.sourceContentDigest !== input.restoredSourceContentDigest)) return null
  const hold = await resolvedSelection(readers, original, prior, receipt, link)
  if (!hold) return null
  const initial = await originalFor({ ...input, existingRows: history.initialRows, restoredSourceContentDigest: undefined }, hold, prior)
  const first = initial?.originalSource
  if (!initial?.ok || !first || first.occurrence || first.matchCount !== 1 || !(first.snapshotVersion < changes[0].sourceVersion)
    || first.line.pathKey !== original.path || first.line.spec !== original.componentSpec
    || first.line.totalQuantity !== initialRow.totalQuantity || first.rawQuantity !== original.rawQuantity
    || first.line.designUnit !== receipt.designUnit || first.declaredUnit !== receipt.designUnit
    || ['tenantId', 'projectNo', 'registrationId', 'sheetId'].some(k => first[k] !== input.scope[k])) return null
  return { snapshotLineId: (source ?? returned).snapshotLineId, componentCode: returned.line.childDrawingNo,
    model: returned.line.spec, receivedQuantity: original.totalQuantity, comparisonQuantity: receipt.sourceQuantity,
    designUnit: receipt.designUnit }
}

// An exact return to the original source leaves no fields to reconcile.
// The ordinary single-supplement path also gates the archive-only intake.
// Never pass a closed hold into the live demand or execution paths.
async function restoredReviews(input, history, readers) {
  const { scope, ctx, captured, existingRows, ledger: { links } } = input
  const { sources, reductions, reductionSources, liveReceipts: receipts } = history
  const { state, holds } = ctx.consult
  const firstArchive = input.restoredSourceContentDigest !== undefined
  if ((firstArchive ? captured || input.restoredSourceContentDigest !== state.lastComputationSourceContentDigest
    : captured.sourceContentDigest !== state.lastComputationSourceContentDigest)
    || !projectSelectedComparisonRows({ ...history, scope, existingRows }).ok) return []
  const linkByOperation = new Map(links.map(link => [link.operationId, link]))
  const byId = new Map(existingRows.map(row => [recordRefOf(row).id, row]))
  const held = new Set(holds.flatMap(hold => [hold.detail?.recordId, hold.detail?.key]))
  // The compact public review has no BOM path. Do not make two positions
  // with the same visible part and model look like one combined requirement.
  const displayKey = line => JSON.stringify([line.childDrawingNo, line.spec])
  const positions = new Map()
  for (const { line } of captured?.sourcesByKey.values() ?? []) {
    const label = displayKey(line)
    positions.set(label, positions.has(label) ? null : line)
  }
  const counts = new Map()
  for (const row of existingRows) {
    if (row.active !== false) counts.set(row.path, (counts.get(row.path) ?? 0) + 1)
  }
  if (firstArchive && !reductions.length && input.allowIndependentReview === true && !holds.length
    && receipts.length === 3 && state.decisionVersion === receipts.length) {
    const separate = await independentReturnReview(input, sources, readers, linkByOperation, byId, counts)
    if (separate) return publicRestoredQuantityReviews([separate], { allowIndependentReview: true })
  }
  const reviews = []
  let remaining = MAX_RESTORED_REVIEWS
  for (const [i, receipt] of receipts.entries()) {
    const prior = sources[i]
    const link = linkByOperation.get(receipt.operationId)
    const original = byId.get(link.priorRecordId)
    const split = byId.get(receipt.recordId)
    const key = original.idempotencyKey
    const source = captured?.sourcesByKey.get(key)
    const changes = reductions.filter(r => r.demandId === receipt.demandId).sort((a, b) => a.sourceVersion - b.sourceVersion)
    const last = changes.at(-1)
    const reducedBeforeAppend = last && last.sourceVersion < receipt.sourceVersion
    // A deduction from the split leaves an unchanged first archive eligible
    // for explanation. Never quote its gross creation quantity after that.
    if (!reducedBeforeAppend && changes.some(r => r.sourceVersion <= receipt.sourceVersion || (!firstArchive && !(r.sourceVersion < source?.snapshotVersion))
      || r.priorRecordVersion !== link.priorRecordVersion || r.allocations.some(a => a.recordId === link.priorRecordId && a.reduceBy)
      || !earlierSelection(state, reductionSources.find(s => s.resolvedHold.id === r.holdId), r))) continue
    const splitVersion = last?.allocations.find(a => a.recordId === receipt.recordId)?.afterVersion ?? receipt.recordVersion
    const comparisonQuantity = reducedBeforeAppend ? receipt.sourceQuantity : last?.sourceQuantity ?? receipt.sourceQuantity
    if (prior.occurrence || held.has(key) || held.has(link.priorRecordId) || held.has(receipt.recordId)
      || receipt.mode !== 'supplement' || !receipt.demandId.startsWith('original:v1:')
      || receipt.currentVersion !== splitVersion || recordRefOf(original).version !== link.priorRecordVersion
      || counts.get(original.path) !== 2 || split.path !== original.path
      || original.totalQuantity + receipt.quantity !== receipt.sourceQuantity || original.totalQuantity + split.totalQuantity !== comparisonQuantity
      || !earlierSelection(state, prior, link)) continue
    if (!firstArchive && (!source || source.occurrence || positions.get(displayKey(source.line)) !== source.line
      || original.path !== source.line.pathKey || original.componentSpec !== source.line.spec
      || original.totalQuantity !== source.line.totalQuantity
      || source.snapshotBatchId !== captured.snapshotBatch.snapshotBatchId || source.snapshotVersion !== captured.snapshotBatch.snapshotVersion
      || captured.sourcesByLineId?.get(source.snapshotLineId) !== source || !(receipt.sourceVersion < source.snapshotVersion)
      || ['tenantId', 'projectNo', 'registrationId', 'sheetId'].some(k => source[k] !== scope[k]))) continue
    if (remaining === 0) return []
    remaining--
    if (reducedBeforeAppend) {
      if (existingRows.some(r => r.active !== false && r.path !== original.path
        && r.componentCode === original.componentCode && r.componentSpec === original.componentSpec)) continue
      const review = await reducedOriginalReturn(input, history, readers, original, receipt, link, prior, source, changes)
      if (review) reviews.push(review)
      continue
    }
    const hold = await resolvedSelection(readers, original, prior, receipt, link)
    if (!hold) continue
    const initial = await originalFor(input, hold, prior)
    if (!initial?.ok) continue
    if (firstArchive) {
      const review = firstArchiveReview(initial, original, prior, receipt, input)
      if (review) reviews.push({ ...review, comparisonQuantity })
      continue
    }
    if (!sameRequirement(initial.originalSource, source)) continue
    const { demandId, designUnit } = receipt
    const rows = [original, split].map(row => ({ ...scope, demandId, designUnit, row,
      recordId: recordRefOf(row).id, idempotencyKey: row.idempotencyKey }))
    const preview = resolveSelectedDemandCandidates({ scope, source, demands: [{ demandId, rows, activeRecordCount: 2 }],
      receipts: [receipt], sources: [{ ...prior, demandId }] })
    if (preview.selected?.effect !== 'review_reduction' || preview.selected.basis !== comparisonQuantity) continue
    reviews.push({ snapshotLineId: source.snapshotLineId, componentCode: source.line.childDrawingNo, model: source.line.spec,
      receivedQuantity: source.line.totalQuantity, comparisonQuantity: preview.selected.basis, designUnit })
  }
  return publicRestoredQuantityReviews(reviews)
}

async function resolveProof({ trx, ctx, hold, captured, existingRows, ledger, currentArchive, originalArchive }, verifiedSources) {
  const scope = { ...ctx.scope, registrationId: ctx.registrationId }
  const source = captured?.sourcesByKey?.get(hold.detail?.key)
  if (!source || !Array.isArray(existingRows) || !Array.isArray(ledger?.receipts) || !Array.isArray(ledger.links)) return null
  const readHistory = () => readSelectedHistory({ trx, scope, action: ctx.action, captured, ledger, currentArchive, existingRows })
  let history = verifiedSources
  if (!history && ledger.reductions?.length) {
    history = await readHistory()
    if (!history) return null
  }
  const prior = await originalFor({ trx, ctx, scope, existingRows: history?.initialRows ?? existingRows, originalArchive }, hold, source)
  if (!prior?.ok) return null
  history ??= await readHistory()
  if (!history) return null
  const input = {
    ...history, scope, source, originalSource: prior.originalSource, existingRows, hold,
    bomReviewReceipt: prior.bomReviewReceipt, sourceContentDigest: captured.sourceContentDigest,
  }
  // Only createSelectedAdviceReader supplies the page's verified history.
  // Preflight and execution still require a real quantity cell on the hold.
  const joined = assembleSelectedRuntimeDemands(input, {
    allowSpecReview: verifiedSources !== undefined, allowRawReview: verifiedSources !== undefined,
  })
  if (!joined.ok) return null
  const originalBasisLabel = '原需求（第 ' + prior.originalSource.snapshotVersion + ' 批）'
  if (joined.reviewOnlyHold) return { ...joined, originalBasisLabel }
  const independent = new Map()
  for (const [index, receipt] of joined.receipts.entries()) {
    const origin = joined.sources[index]
    if (receipt.mode === 'independent' && !origin.occurrence
      && ['childDrawingNo', 'childName', 'childVersion', 'material', 'designUnit'].every(key =>
        (origin.line[key] ?? null) === (source.line[key] ?? null))) independent.set(receipt.demandId, receipt.sourceVersion)
  }
  // Show all verified comparison outcomes for plain independent demands.
  // Resolving a choice only succeeds for a positive, same-model increment.
  function alternateComparison(selection) {
    if (!independent.size || source.occurrence || prior.originalSource.occurrence) return null
    const result = resolveSelectedRuntimeComparison(input, selection)
    if (!result.ok) return null
    function independentVersion(candidate) {
      return candidate.references.some(ref => ref.recordId === hold.detail.recordId)
        ? undefined
        : independent.get(candidate.demandId)
    }
    if (selection !== undefined) return result.selected && independentVersion(result.selected) ? result : null
    return { candidates: result.candidates.flatMap(candidate => {
      const version = independentVersion(candidate)
      return version ? [{ ...candidate, basisLabel: '第 ' + version + ' 批独立需求' }] : []
    }) }
  }
  return {
    ...joined, target: ctx.action.target, alternateComparison, originalBasisLabel,
    coveredByPreviousSupplement: await coveredByPreviousSupplement(joined, hold, ledger.links, captured, history),
  }
}

module.exports = { resolveSelectedRuntimeProof, readSelectedHistory, readSelectedHistorySources, createSelectedAdviceReader, readFirstArchiveReviews }

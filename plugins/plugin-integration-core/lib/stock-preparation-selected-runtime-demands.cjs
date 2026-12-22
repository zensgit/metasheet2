'use strict'

// Private locked read. The caller supplies complete, same-registration host reader results,
// canonical archived sources (including the original row's source) and the *full* current
// project read. No part of a request, including a demand id, belongs in this join.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { replaySelectedReductionHistory, selectedAppendLiveQuantity } = require('./stock-preparation-selected-reduction-history.cjs')
const { projectSelectedComparisonRows } = require('./stock-preparation-selected-comparison-rows.cjs')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { holdFingerprint, pathTokensOf, recordRefOf, isOrdinarySpecificationOnlyChange,
  __internals: { expectedKeyForTokens } } = require('./stock-preparation-continuation-pairing.cjs')
const { indexSelectedAppendReceipts, matchesSelectedChangeFields } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { resolveSelectedDemandCandidates } = require('./stock-preparation-selected-demand-candidates.cjs')
const { projectSelectedHolds } = require('./stock-preparation-selected-hold-projection.cjs')

const refuse = code => ({ ok: false, code })
const text = s => typeof s === 'string' && !!s && s.trim() === s && !s.includes('\0')
const scopeKeys = ['tenantId', 'projectNo', 'sheetId', 'registrationId']
const samePosition = (a, b) => a.line.pathKey === b.line.pathKey
  && a.occurrence?.sourceLineId === b.occurrence?.sourceLineId
  && a.occurrence?.sourceLineConfig === b.occurrence?.sourceLineConfig
const lineKey = (batch, line) => JSON.stringify([batch, line])

function assembleSelectedRuntimeDemands(input = {}, { allowSpecReview = false, allowRawReview = false } = {}) {
  if (!isPlainObject(input)) return refuse('INPUT_INVALID')
  const { scope, source, originalSource, existingRows, hold, appendReceipts, holdReceipts, sources,
    bomReviewReceipt, projection } = input
  const inScope = entry => isPlainObject(entry) && scopeKeys.every(k => entry[k] === scope[k])
  if (!scopeKeys.every(k => text(scope?.[k])) || !inScope(source) || !inScope(originalSource)
    || !source.line || !originalSource.line || !Array.isArray(existingRows) || !Array.isArray(sources)
    || !Array.isArray(holdReceipts) || appendReceipts?.ok !== true || !Array.isArray(appendReceipts.receipts)) {
    return refuse('INPUT_INVALID')
  }
  const replay = replaySelectedReductionHistory(input)
  if (!replay || (replay.reductions.length && !projectSelectedComparisonRows(input).ok)) return refuse('APPEND_RECEIPT_UNVERIFIED')
  const all = replay.receipts
  if (!all.every(inScope) || !holdReceipts.every(inScope) || all.length !== sources.length
    || all.length !== holdReceipts.length || !sources.every(s => inScope(s) && s.line)) return refuse('APPEND_RECEIPT_UNVERIFIED')
  const tokens = pathTokensOf({ path: source.occurrence?.path ?? source.line.pathKey })
  if (!tokens || tokens.length < 2 || new Set(tokens).size !== tokens.length || !samePosition(source, originalSource)
    || originalSource.snapshotBatchId === source.snapshotBatchId || !(originalSource.snapshotVersion < source.snapshotVersion)) {
    return refuse('POSITION_MISMATCH')
  }
  const key = source.occurrence?.idempotencyKey ?? expectedKeyForTokens(scope.projectNo, tokens)
  const detail = hold?.detail
  if (hold?.kind !== 'content_change' || !detail || detail.key !== key || !text(detail.recordId)
    || hold.subject?.recordId !== detail.recordId || holdFingerprint(hold) !== hold.fingerprint
    || scopeKeys.some(k => k in hold && hold[k] !== scope[k]) || ('status' in hold && hold.status !== 'open')) {
    return refuse('HOLD_UNBOUND')
  }
  if (projection) {
    if (!Array.isArray(projection.holds) || !(projection.sourceLineByFingerprint instanceof Map)
      || !text(projection.sourceContentDigest) || projection.sourceLineByFingerprint.get(hold.fingerprint) !== source.snapshotLineId
      || projection.holds.filter(h => h?.fingerprint === hold.fingerprint).length !== 1) return refuse('HOLD_UNBOUND')
    const { processed } = projectSelectedHolds({ ...projection, scope, snapshotBatchId: source.snapshotBatchId,
      snapshotVersion: source.snapshotVersion, holdReceipts, appendReceipts })
    if (processed.some(h => h.fingerprint === hold.fingerprint)) return refuse('HOLD_PROCESSED')
  }
  const archive = new Map(sources.map(s => [lineKey(s.snapshotBatchId, s.snapshotLineId), s]))
  const history = []
  const links = new Map(holdReceipts.map(link => [link.operationId, link]))
  for (const receipt of all) {
    const prior = archive.get(lineKey(receipt.sourceBatchId, receipt.sourceLineId))
    const link = links.get(receipt.operationId)
    if (!prior || !link || !text(receipt.priorDemandId) || !text(link.priorRecordId)
      || ['recordId', 'recordVersion', 'sourceVersion', 'sourceLineId', 'sourceBatchId'].some(k => link[k] !== receipt[k])) {
      return refuse('APPEND_RECEIPT_UNVERIFIED')
    }
    history.push({ ...prior, demandId: receipt.priorDemandId })
  }
  const proofs = indexSelectedAppendReceipts({ scope, registrationId: scope.registrationId, receipts: all, sources: history })
  if (proofs.size !== all.length || links.size !== all.length) return refuse('APPEND_RECEIPT_UNVERIFIED')
  const quantities = new Map(all.map(member => [member.recordId, selectedAppendLiveQuantity(member)]))
  const splits = new Map()
  let original
  for (const row of existingRows) {
    if (!isPlainObject(row) || row.projectNo !== scope.projectNo) return refuse('SCOPE_MISMATCH')
    const ref = recordRefOf(row)
    const proof = proofs.get(ref?.id)
    if (proof || (text(row.idempotencyKey) && row.idempotencyKey.startsWith('split:'))) {
      if (!proof || splits.has(ref.id) || row.active !== true || proof.recordKey !== row.idempotencyKey
        || proof.currentVersion !== ref.version || quantities.get(ref.id) !== row.totalQuantity
        || proof.operationId !== row.lastPlmRefreshRunId) return refuse('APPEND_RECEIPT_UNVERIFIED')
      splits.set(ref.id, row)
    } else if (row.idempotencyKey === key || ref?.id === detail.recordId) {
      if (original || row.idempotencyKey !== key || ref?.id !== detail.recordId || ref.version !== detail.recordVersion
        || row.active !== true) return refuse('RECORD_UNBOUND')
      original = row
    } else if (row.active !== false && row.path === JSON.stringify(tokens) && !source.occurrence) return refuse('RECORD_NOT_UNIQUE')
  }
  const initial = replay.initialRows.find(row => recordRefOf(row)?.id === detail.recordId)
  if (!original || splits.size !== all.length || initial?.totalQuantity !== originalSource.line.totalQuantity
    || original.componentSpec !== originalSource.line.spec || !isPlainObject(detail.fields)
    || (Object.hasOwn(detail.fields, 'rawQuantity') && original.rawQuantity !== originalSource.rawQuantity)) return refuse('RECORD_SET_INCOMPLETE')
  // A return to the original quantity leaves no quantity cell in the diff.
  // The page can still explain a decrease against a verified supplemented demand.
  const specReview = allowSpecReview && hold.status === 'open' && !hold.runbookOnly && !hold.continuationId
    && isOrdinarySpecificationOnlyChange(detail) && original.totalQuantity === source.line.totalQuantity
    && matchesSelectedChangeFields(detail.fields, { spec: original.componentSpec }, source)
  // A deduction deliberately left the raw usage untouched. When the
  // source returns to that reduced amount after an increment, raw usage
  // can be the only visible cell. This branch must never authorize a write.
  const rawReview = allowRawReview && hold.status === 'open' && hold.confirmable === false
    && hold.notConfirmableReason === 'needs_step5' && !hold.runbookOnly && !hold.continuationId
    && detail.reason === 'plm_system_refresh' && !detail.inContinuation
    && Object.keys(detail.fields).length === 1 && detail.fields.rawQuantity
    && original.totalQuantity === source.line.totalQuantity && original.componentSpec === source.line.spec
    && original.rawQuantity !== source.rawQuantity
    && matchesSelectedChangeFields(detail.fields, { rawQuantity: original.rawQuantity }, source)
    && replay.reductions.some(r => r.priorRecordId === detail.recordId
      && r.allocations.some(a => a.recordId === detail.recordId && a.reduceBy > 0 && a.afterQuantity === original.totalQuantity))
  if (!specReview && !rawReview && (detail.fields.totalQuantity?.before !== original.totalQuantity
    || detail.fields.totalQuantity.after !== source.line.totalQuantity)) return refuse('RECORD_SET_INCOMPLETE')
  const relevant = []
  for (const [i, prior] of history.entries()) {
    const receipt = all[i]
    if (samePosition(prior, source)) relevant.push({ prior, receipt })
    else if (prior.line.pathKey === source.line.pathKey || links.get(receipt.operationId).priorRecordId === detail.recordId
      || (splits.get(receipt.recordId).path === original.path && !source.occurrence)) return refuse('POSITION_MISMATCH')
  }
  relevant.sort((a, b) => a.receipt.sourceVersion - b.receipt.sourceVersion)
  // Original ids are registration/physical-row scoped, distinct from independent demand:v1: ids.
  // Retain pre-existing host ids only when the first linked operation proves this original.
  const digest = createHash('sha256').update(JSON.stringify([...scopeKeys.map(k => scope[k]), key, detail.recordId])).digest('hex')
  const demandId = relevant[0]?.receipt.priorDemandId ?? 'original:v1:' + digest
  if (demandId.startsWith('demand:v1:') || (demandId.startsWith('original:v1:') && demandId !== 'original:v1:' + digest)) {
    return refuse('DEMAND_UNBOUND')
  }
  const binding = { ...scope, demandId, recordId: detail.recordId, idempotencyKey: key,
    designUnit: originalSource.line.designUnit, row: original }
  if (source.occurrence) {
    if (bomReviewReceipt?.recordId !== detail.recordId || bomReviewReceipt.idempotencyKey !== key) return refuse('POSITION_MISMATCH')
    const { sourceLineId, sourceLineConfig, runId, writtenAt } = bomReviewReceipt
    Object.assign(binding, { sourceLineId, sourceLineConfig, runId, writtenAt })
  }
  const first = { demandId, rows: [binding], activeRecordCount: 1 }
  const baseline = resolveSelectedDemandCandidates({ scope, source: originalSource, demands: [first], receipts: [], sources: [] })
  if (!baseline.ok) return baseline
  const groups = new Map([[demandId, first]])
  const totals = new Map([[demandId, initial.totalQuantity]])
  const reductions = replay.reductions.filter(r => r.priorRecordId === detail.recordId)
  if (reductions.some(r => r.holdId === hold.id || r.sourceBatchId === source.snapshotBatchId
    || r.sourceBatchId === originalSource.snapshotBatchId || r.sourceVersion <= originalSource.snapshotVersion
    || r.sourceVersion >= source.snapshotVersion || r.designUnit !== originalSource.line.designUnit
    || r.demandId !== demandId)) return refuse('DEMAND_UNBOUND')
  // For a cross-group supplement only, the held row is outside the quantity
  // group. Re-prove the independent origin, every intermediate total, physical
  // versions and the common plain-path anchor before accepting this distinction.
  const hasAlternate = relevant.some(({ receipt }) => receipt.priorDemandId.startsWith('demand:v1:'))
  if (hasAlternate && (source.occurrence || originalSource.occurrence || !projectSelectedComparisonRows(input).ok)) {
    return refuse('APPEND_RECEIPT_UNVERIFIED')
  }
  let version = originalSource.snapshotVersion
  const events = [...relevant.map(r => r.receipt), ...reductions].sort((a, b) => a.sourceVersion - b.sourceVersion)
  for (const receipt of events) {
    if (receipt.allocations) {
      if (receipt.sourceVersion <= version || totals.get(receipt.demandId) !== receipt.basis) return refuse('QUANTITY_INVALID')
      totals.set(receipt.demandId, receipt.sourceQuantity)
      version = receipt.sourceVersion
      continue
    }
    const link = links.get(receipt.operationId)
    const prior = groups.get(receipt.priorDemandId)
    const alternate = prior && prior !== first && receipt.mode === 'supplement' && link.priorRecordId === detail.recordId
    const parent = alternate ? binding : prior?.rows.find(item => item.recordId === link.priorRecordId)
    if (!parent || !Number.isSafeInteger(link.priorRecordVersion) || link.priorRecordVersion < 1
      || link.priorRecordVersion > recordRefOf(parent.row).version || receipt.sourceVersion <= version
      || receipt.sourceVersion >= source.snapshotVersion || receipt.sourceBatchId === originalSource.snapshotBatchId) {
      return refuse('DEMAND_UNBOUND')
    }
    version = receipt.sourceVersion
    if (receipt.mode === 'independent') {
      if (groups.has(receipt.demandId)) return refuse('DEMAND_UNBOUND')
      groups.set(receipt.demandId, { demandId: receipt.demandId, rows: [], activeRecordCount: 0 })
    } else if (totals.get(receipt.demandId) + receipt.quantity !== receipt.sourceQuantity) return refuse('QUANTITY_INVALID')
    totals.set(receipt.demandId, receipt.sourceQuantity)
    const group = groups.get(receipt.demandId)
    group.rows.push({ ...scope, demandId: receipt.demandId, recordId: receipt.recordId, idempotencyKey: receipt.recordKey,
      designUnit: receipt.designUnit, row: splits.get(receipt.recordId) })
    group.activeRecordCount++
  }
  if (reductions.length && [...groups].some(([id, group]) =>
    group.rows.reduce((n, binding) => n + binding.row.totalQuantity, 0) !== totals.get(id))) return refuse('QUANTITY_INVALID')
  const evidence = { scope, source, demands: [...groups.values()], receipts: relevant.map(item => item.receipt),
    sources: relevant.map(item => item.prior) }
  const preview = resolveSelectedDemandCandidates(evidence)
  if (specReview || rawReview) {
    if (preview.selected?.effect !== 'review_reduction' || preview.selected.demandId !== demandId
      || !relevant.some(({ receipt }) => receipt.mode === 'supplement' && receipt.demandId === demandId
        && links.get(receipt.operationId).priorRecordId === detail.recordId)) return refuse('RECORD_SET_INCOMPLETE')
    return { ok: true, ...evidence, preview, reviewOnlyHold: hold }
  }
  return preview.ok ? { ok: true, ...evidence, preview } : preview
}

// Private comparison only. Rebuild from locked host evidence on every echo. Neither
// this descriptor nor the echoed selection is a write authorization. In particular
// the held original is not an extra term in an independent group's comparison.
function resolveSelectedRuntimeComparison(input, selection) {
  if (!isPlainObject(input)) return refuse('INPUT_INVALID')
  const { hold, source, scope, originalSource, sourceContentDigest, appendReceipts, holdReceipts } = input
  if (!text(sourceContentDigest) || !text(hold?.id) || hold.status !== 'open'
    || hold.confirmable !== false || hold.notConfirmableReason !== 'needs_step5' || (hold.runbookOnly !== undefined && hold.runbookOnly !== false)
    || !isPlainObject(hold.detail?.fields) || !isPlainObject(source?.line)
    || (source.sourceContentDigest !== undefined && source.sourceContentDigest !== sourceContentDigest)) return refuse('HOLD_UNBOUND')
  if (!Array.isArray(appendReceipts?.receipts) || !Array.isArray(holdReceipts)) return refuse('INPUT_INVALID')
  if (holdReceipts.some(link => link?.holdId === hold.id) || appendReceipts.receipts.some(receipt =>
    receipt?.sourceBatchId === source.snapshotBatchId && receipt?.sourceLineId === source.snapshotLineId)) return refuse('HOLD_PROCESSED')
  const joined = assembleSelectedRuntimeDemands(input)
  if (!joined.ok) return joined
  if (!input.sources.every(item => text(item.sourceContentDigest)) || !projectSelectedComparisonRows(input).ok) {
    return refuse('APPEND_RECEIPT_UNVERIFIED')
  }
  const { recordId, recordVersion, fields } = hold.detail
  if (!matchesSelectedChangeFields(fields, { spec: originalSource.line.spec, rawQuantity: originalSource.rawQuantity }, source)) {
    return refuse('HOLD_UNBOUND')
  }
  const holdAnchor = { holdId: hold.id, holdFingerprint: hold.fingerprint, recordId, recordVersion }
  const { snapshotBatchId, snapshotLineId, snapshotVersion } = source
  // Same one-use key as buildSelectedAppendData, deliberately independent of the
  // chosen group, quantity and operation. A different basis cannot spend it twice.
  const digest = createHash('sha256').update(JSON.stringify([
    ...scopeKeys.map(k => scope[k]), snapshotBatchId, snapshotLineId,
  ])).digest('hex')
  const occurrence = { snapshotBatchId, snapshotLineId, snapshotVersion, sourceContentDigest, recordKey: 'split:v1:' + digest }
  const links = new Map(holdReceipts.map(link => [link.operationId, link]))
  const history = joined.receipts.map(receipt => {
    const link = links.get(receipt.operationId)
    return [receipt.operationId, receipt.mode, receipt.priorDemandId, receipt.demandId, receipt.recordId,
      receipt.sourceBatchId, receipt.sourceLineId, receipt.sourceVersion, receipt.quantity, link.holdId,
      link.holdFingerprint, link.priorRecordId, link.priorRecordVersion, link.sourceContentDigest]
  })
  for (const r of input.reductions ?? []) {
    if (r.priorRecordId !== recordId) continue
    history.push([r.operationId, 'reduce', r.demandId, r.priorRecordId, r.priorRecordVersion, r.sourceBatchId, r.sourceLineId,
      r.sourceVersion, r.basis, r.sourceQuantity, r.holdId, r.holdFingerprint, r.sourceContentDigest,
      r.allocations.map(a => [a.recordId, a.recordVersion, a.reduceBy, a.afterQuantity, a.afterVersion])])
  }
  const comparisonFingerprint = createHash('sha256').update(JSON.stringify([
    'selected-comparison:v1', occurrence, holdAnchor, originalSource.snapshotBatchId, originalSource.snapshotLineId,
    originalSource.snapshotVersion, history, joined.preview.candidates[0].selection.candidateSetFingerprint,
  ])).digest('hex')
  const candidates = joined.preview.candidates.map(candidate => ({ ...candidate,
    selection: { ...candidate.selection, comparisonFingerprint },
  }))
  const selected = selection === undefined ? null : candidates.find(item => isDeepStrictEqual(item.selection, selection))
  if (selected === undefined) return refuse('DEMAND_SELECTION_STALE')
  let effect = null
  if (selected) {
    // A fresh source may change a sibling alone. An aggregate already at the
    // requested quantity is informational and cannot close or waive this hold.
    if (selected.effect === 'no_change') return refuse('NO_CHANGE')
    if (selected.effect !== 'supplement') return refuse('SUPPLEMENT_REQUIRED')
    if (selected.modelTreatmentRequired) return refuse('MODEL_TREATMENT_REQUIRED')
    const { demandId, references, basis, delta } = selected
    effect = { holdAnchor, occurrence, comparison: { demandId, references, basis, delta } }
  }
  return { ok: true, canApply: false, candidates, selected, effect }
}

module.exports = { assembleSelectedRuntimeDemands, resolveSelectedRuntimeComparison }

'use strict'

const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { indexSelectedAppendReceipts, planSelectedDispatch } = require('./stock-preparation-selected-dispatch-plan.cjs')

// Reduction receipts must include the original held record. Independent groups have their own rows.
function isIndependentDemand(demandId) {
  return typeof demandId === 'string' && demandId.startsWith('demand:v1:')
}

// The public fingerprint detects replaced determinations, including a withdrawal
// followed by a new check for the same amount. Only fresh server proofs confer a limit.
function reductionPreflight(candidate, evidence, detail) {
  if (isIndependentDemand(candidate.demandId) || evidence.reviewOnlyHold || !detail.ok
    || detail.maxReduction !== detail.requestedReduction || !detail.records.length || detail.requestedReduction < 1) return null
  const group = evidence.demands.find(d => d.demandId === candidate.demandId)
  const bindings = new Map(group.rows.map(row => [row.recordId, row]))
  const rows = detail.records.map(({ recordId, recordVersion, model, quantity, maxReduction }) =>
    ({ recordId, recordVersion, model, quantity, maxReduction }))
  const versions = rows.map(row => {
    const proof = bindings.get(row.recordId)?.completion
    return proof ? [proof.determinationId, proof.determinationVersion, proof.unexecutedQuantity] : null
  })
  if (rows.some((row, i) => row.maxReduction > 0 && !versions[i])) return null
  const fingerprint = createHash('sha256').update(JSON.stringify([
    'selected/reduction-review/v1', candidate.selection, detail.incomingModel, detail.designUnit,
    detail.requestedReduction, rows, versions,
  ])).digest('hex')
  return { fingerprint, rows }
}

// Full selection and explicit per-record amounts only. Zero retains a row, never retires it.
// Do not return the planner's private patches, capabilities, checks or signer identifiers.
function verifyReduction(disposition, candidates, evidence) {
  const { holdId, comparisonSelection, allocations, fingerprint, mode, treatment } = disposition
  if (mode !== 'reduce' || treatment !== 'keep' || !Array.isArray(allocations)) return null
  const candidate = candidates.find(item => isDeepStrictEqual(item.selection, comparisonSelection))
  const preview = candidate?.reduction?.preflight
  if (!preview || isIndependentDemand(candidate.demandId)
    || preview.fingerprint !== fingerprint || allocations.length !== preview.rows.length) return null
  const references = []
  for (const [index, row] of preview.rows.entries()) {
    const { recordId, recordVersion } = row
    const input = allocations[index]
    if (!isPlainObject(input) || Object.keys(input).length !== 3 || input.recordId !== recordId
      || input.recordVersion !== recordVersion || !Number.isSafeInteger(input.reduceBy)
      || input.reduceBy < 0 || input.reduceBy > row.maxReduction) return null
    references.push({ recordId, recordVersion, ...(input.reduceBy ? { reduceBy: input.reduceBy } : {}) })
  }
  const { scope, source, receipts, sources, demands } = evidence
  const { demandId } = candidate
  const group = demands.find(item => item.demandId === demandId)
  const proofs = indexSelectedAppendReceipts({ scope, registrationId: scope.registrationId, receipts, sources })
  const rows = group.rows.map(item => proofs.has(item.recordId) ? { ...item, appendReceipt: proofs.get(item.recordId) } : item)
  const plan = planSelectedDispatch({ scope, source: { ...source, demandId, activeRecordCount: group.activeRecordCount },
    rows, decision: { mode, treatment, references } })
  if (!plan.ok || plan.create || plan.delta !== -candidate.reduction.requestedReduction
    || !plan.reductions.length || plan.total !== source.line.totalQuantity) return null
  return { status: 'verified', canApply: false, holdId, demandId, fingerprint, requestedReduction: -plan.delta, allocations }
}

// The request has already passed the closed HTTP schema. Object key order is
// immaterial, but row order, the complete hold partition and read receipt are not.
function reductionRequestDigest(scope, request) {
  return createHash('sha256').update(JSON.stringify(['selected/reduce/v1', scope, request], (_key, value) =>
    isPlainObject(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)).digest('hex')
}

// Called only with the freshly verified, locked demand. The HTTP allocation
// carries no previous quantity, unit, completion proof or writable field id.
function reductionWriteInput(verified, evidence) {
  const { demandId, fingerprint, requestedReduction } = verified
  const { source, demands } = evidence
  const group = demands.find(item => item.demandId === demandId)
  const byId = new Map(group.rows.map(item => [item.recordId, item]))
  const allocations = verified.allocations.map(allocation => {
    const { row, completion } = byId.get(allocation.recordId)
    const { idempotencyKey, componentSpec, totalQuantity } = row
    const proof = completion && {
      determinationId: completion.determinationId, determinationVersion: completion.determinationVersion,
      unexecutedQuantity: completion.unexecutedQuantity,
    }
    return { ...allocation, idempotencyKey, componentSpec, totalQuantity, ...proof }
  })
  const { designUnit, totalQuantity: sourceQuantity } = source.line
  return { sourceLineId: source.snapshotLineId, demandId, designUnit, sourceQuantity,
    basis: sourceQuantity + requestedReduction, fingerprint, allocations }
}

function matchesReductionReceipt(receipt, scope, request, requestDigest) {
  const { disposition: { comparisonSelection: selection, holdId, fingerprint, allocations } } = request
  if (!isPlainObject(receipt) || Object.keys(scope).some(key => receipt[key] !== scope[key])
    || receipt.requestDigest !== requestDigest || receipt.operationId !== request.operationId
    || receipt.holdId !== holdId || receipt.fingerprint !== fingerprint || receipt.demandId !== selection.demandId
    || receipt.sourceBatchId !== selection.snapshotBatchId || receipt.sourceLineId !== selection.snapshotLineId
    || receipt.sourceVersion !== selection.snapshotVersion || receipt.decisionVersion !== request.decisionVersion
    || ['planFingerprint', 'sourceContentDigest', 'holdSetFingerprint'].some(k => receipt[k] !== request[k])
    || !Array.isArray(receipt.allocations) || receipt.allocations.length !== allocations.length
    || !Number.isSafeInteger(receipt.requestedReduction) || receipt.requestedReduction < 1) return false
  let basis = 0, reduced = 0
  for (const [index, input] of allocations.entries()) {
    const row = receipt.allocations[index]
    if (!row || row.recordId !== input.recordId || row.recordVersion !== input.recordVersion
      || row.reduceBy !== input.reduceBy || !Number.isSafeInteger(row.totalQuantity)
      || row.afterQuantity !== row.totalQuantity - row.reduceBy || row.afterQuantity < 1
      || row.afterVersion !== row.recordVersion + (row.reduceBy ? 1 : 0)) return false
    basis += row.totalQuantity
    reduced += row.reduceBy
  }
  return Number.isSafeInteger(basis) && basis === receipt.basis && reduced === receipt.requestedReduction
    && basis - reduced === receipt.sourceQuantity
}

function publicReductionReceipt(receipt, replayed) {
  const { operationId, holdId, demandId, requestedReduction } = receipt
  const allocations = receipt.allocations.map(({ recordId, recordVersion, reduceBy, afterQuantity, afterVersion }) =>
    ({ recordId, recordVersion, reduceBy, afterQuantity, afterVersion }))
  return { mode: 'reduce', operationId, holdId, demandId, requestedReduction, allocations, replayed }
}

// The write retry and the read-only recovery must produce the same response.
// Neither one can promote a partial match to an acknowledged operation.
function recoveredReduction(receipt, scope, request, digest) {
  if (!matchesReductionReceipt(receipt, scope, request, digest)) return null
  return { state: 'selection_applied', decisionVersion: receipt.decisionVersion + 1,
    selectedHoldIds: [receipt.holdId], deferredHoldIds: request.deferredHoldIds.slice().sort(),
    receipt: publicReductionReceipt(receipt, true) }
}

module.exports = {
  isIndependentDemand, recoveredReduction, reductionPreflight, verifyReduction, reductionRequestDigest,
  reductionWriteInput, matchesReductionReceipt, publicReductionReceipt,
}

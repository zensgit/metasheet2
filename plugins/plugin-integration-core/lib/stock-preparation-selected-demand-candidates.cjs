'use strict'

// Private read-only preview under the registration lock. Input { scope, source, demands,
// receipts, sources, selection? }. source is the one current snapshot (e.g. nextSource(6)).
// demands is a complete ledger join for that occurrence, one { demandId, activeRecordCount,
// rows } per demand. receipts and sources are its complete host receipts and history.
// Only selection may come from the caller. Echo a candidate's selection in full.
// Returns { ok: true, selectionRequired, candidates, selected } or { ok: false, code }.
// Each candidate supplies demandId, basis, delta, references and a selection snapshot.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { recordRefOf } = require('./stock-preparation-continuation-pairing.cjs')
const { parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')
const {
  planSelectedDispatch, indexSelectedAppendReceipts, selectedReductionLimits, reductionModelTreatmentRequired,
} = require('./stock-preparation-selected-dispatch-plan.cjs')

const refuse = code => ({ ok: false, code })
const text = value => typeof value === 'string' && value.length > 0 && value === value.trim()
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0

function resolveSelectedDemandCandidates(input) {
  if (!isPlainObject(input)) return refuse('INPUT_INVALID')
  const { scope, source, demands, receipts, sources, selection } = input
  if (!text(scope?.registrationId) || !isPlainObject(source) || !Array.isArray(demands) || !demands.length
    || !Array.isArray(receipts) || !Array.isArray(sources)) return refuse('INPUT_INVALID')
  const proofs = indexSelectedAppendReceipts({ scope, registrationId: scope.registrationId, receipts, sources })
  if (proofs.size !== receipts.length || receipts.length !== sources.length) return refuse('APPEND_RECEIPT_UNVERIFIED')
  const ids = new Set()
  const keys = new Set()
  const groups = new Set()
  const candidates = []
  for (const demand of demands) {
    if (!text(demand?.demandId) || groups.has(demand.demandId)) return refuse('DEMAND_UNBOUND')
    const { demandId, activeRecordCount } = demand
    groups.add(demandId)
    if (!Array.isArray(demand.rows) || !demand.rows.length || demand.rows.length !== activeRecordCount) {
      return refuse('RECORD_SET_INCOMPLETE')
    }
    const rows = []
    const references = []
    for (const binding of demand.rows) {
      const ref = recordRefOf(binding?.row)
      if (!ref || ref.id !== binding.recordId || !text(binding.row.idempotencyKey)) return refuse('RECORD_UNBOUND')
      if (ids.has(ref.id) || keys.has(binding.idempotencyKey)) return refuse('RECORD_NOT_UNIQUE')
      ids.add(ref.id)
      keys.add(binding.idempotencyKey)
      const proof = proofs.get(ref.id)
      if (proof) {
        if ('appendReceipt' in binding && !isDeepStrictEqual(binding.appendReceipt, proof)) return refuse('APPEND_RECEIPT_UNVERIFIED')
        proofs.delete(ref.id)
      } else if ('appendReceipt' in binding || binding.row.idempotencyKey.startsWith('split:')) {
        return refuse('APPEND_RECEIPT_UNVERIFIED')
      }
      rows.push(proof ? { ...binding, appendReceipt: proof } : binding)
      references.push({ recordId: ref.id, recordVersion: ref.version })
    }
    references.sort((a, b) => compare(a.recordId, b.recordId))
    const plan = planSelectedDispatch({ scope, source: { ...source, demandId, activeRecordCount }, rows,
      decision: { mode: 'supplement', references } })
    if (!plan.ok && !['NO_CHANGE', 'DIRECTION_MISMATCH', 'MODEL_TREATMENT_REQUIRED'].includes(plan.code)) return plan
    const basis = rows.reduce((sum, binding) => sum + binding.row.totalQuantity, 0)
    const delta = source.line.totalQuantity - basis
    const effect = delta < 0 ? 'review_reduction' : delta === 0 ? 'no_change' : 'supplement'
    const echo = { demandId, references, snapshotBatchId: source.snapshotBatchId,
      snapshotLineId: source.snapshotLineId, snapshotVersion: parseStrictVersion(source.snapshotVersion) }
    candidates.push({ demandId, basis, delta, effect, references, selection: echo,
      modelTreatmentRequired: plan.code === 'MODEL_TREATMENT_REQUIRED' })
  }
  if (proofs.size || receipts.some(receipt => !groups.has(receipt.priorDemandId))) return refuse('RECORD_SET_INCOMPLETE')
  candidates.sort((a, b) => a.basis - b.basis || compare(a.demandId, b.demandId))
  // Every choice expires if another eligible demand appears, disappears or changes.
  // This only detects stale previews. The caller must still re-read and authorize under lock.
  const fingerprint = createHash('sha256').update(JSON.stringify([
    scope.tenantId, scope.projectNo, scope.sheetId, scope.registrationId,
    source.snapshotBatchId, source.snapshotLineId, parseStrictVersion(source.snapshotVersion),
    source.line.sourceFingerprint, source.line.spec, source.line.designUnit, source.line.totalQuantity,
    candidates.map(c => [c.demandId, c.references, c.basis, c.delta, c.effect, c.modelTreatmentRequired]),
  ])).digest('hex')
  for (const candidate of candidates) candidate.selection.candidateSetFingerprint = fingerprint
  const selected = selection === undefined ? (candidates.length === 1 ? candidates[0] : null)
    : candidates.find(candidate => isDeepStrictEqual(selection, candidate.selection))
  if (selected === undefined) return refuse('DEMAND_SELECTION_STALE')
  return { ok: true, selectionRequired: !selected, candidates, selected }
}

// Publish only the kind of execution trace, never the underlying cell or
// a quantity inferred from a date. Malformed values still veto reduction.
const signalFields = [['issueConfirmDate', 'issue_confirmed'], ['actualArrivalDate', 'arrival_recorded']]
function collectExecutionSignals(group, row) {
  for (const [field, signal] of signalFields) {
    const value = row[field]
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) continue
    const date = new Date(value)
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) continue
    group.executionSignals ??= []
    if (!group.executionSignals.includes(signal)) group.executionSignals.push(signal)
  }
}

// Read-only explanation from the same locked, server-assembled evidence as the
// comparison. Only the full selection echo may come from a caller. No allocation,
// approval, patch, or change of model is inferred. Per-record and per-model caps
// are alternatives within the same requested reduction and cannot be added twice.
function explainSelectedReduction(input) {
  const preview = resolveSelectedDemandCandidates(input)
  if (!preview.ok) return preview
  const selected = preview.selected
  if (!selected) return refuse('DEMAND_SELECTION_REQUIRED')
  if (selected.effect !== 'review_reduction') return refuse('DIRECTION_MISMATCH')
  const { demandId, basis, references } = selected
  const requestedReduction = -selected.delta
  const { totalQuantity: incomingQuantity, spec: incomingModel, designUnit } = input.source.line
  const { rows } = input.demands.find(group => group.demandId === demandId)
  const bindings = new Map(rows.map(binding => [binding.recordId, binding]))
  const limits = selectedReductionLimits(rows, input.scope, input.source)
  const groups = new Map()
  const totals = () => ({ quantity: 0, protectedQuantity: 0, unknownQuantity: 0, maxReduction: 0 })
  const combined = totals()
  const records = references.map(({ recordId, recordVersion }) => {
    const binding = bindings.get(recordId)
    const { componentSpec: model, totalQuantity: quantity } = binding.row
    const { state, completionEvidence, reason, maxReduction, unknownQuantity = 0 } = limits.get(recordId)
    if (!groups.has(model)) groups.set(model, { model, ...totals() })
    const group = groups.get(model)
    if (state === 'unknown') collectExecutionSignals(group, binding.row)
    for (const aggregate of [combined, group]) {
      aggregate.quantity += quantity
      if (state === 'completed' || state === 'protected') aggregate.protectedQuantity += quantity
      aggregate.unknownQuantity += state === 'unknown' ? quantity : unknownQuantity
      aggregate.maxReduction = Math.min(requestedReduction, aggregate.maxReduction + maxReduction)
    }
    return { recordId, recordVersion, model, quantity, state, completionEvidence, reason,
      maxReduction: Math.min(requestedReduction, maxReduction) }
  })
  const { protectedQuantity, unknownQuantity, maxReduction } = combined
  return {
    ok: true, canApply: false, demandId, basis, incomingQuantity, incomingModel, designUnit, requestedReduction,
    protectedQuantity, unknownQuantity, maxReduction, unmetReduction: requestedReduction - maxReduction,
    modelTreatmentRequired: reductionModelTreatmentRequired(rows, incomingModel, limits),
    records, models: [...groups.values()].sort((a, b) => compare(a.model, b.model)),
  }
}

module.exports = { resolveSelectedDemandCandidates, explainSelectedReduction }

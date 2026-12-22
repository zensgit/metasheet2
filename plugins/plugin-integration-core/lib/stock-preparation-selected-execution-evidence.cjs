'use strict'

// Private, read-only. Only a server adapter reading current, authorized determinations
// in this checkout may supply facts. Never derive them from form values, a historical
// receipt, a handoff, or client JSON. An unconfigured project supplies no evidence.
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { recordRefOf } = require('./stock-preparation-continuation-pairing.cjs')

const issued = new WeakMap()
const scopeKeys = ['tenantId', 'projectNo', 'sheetId', 'registrationId']
const batchKeys = ['snapshotBatchId', 'snapshotLineId', 'snapshotVersion']
// One current determination per physical row. The adapter is responsible for
// excluding superseded or revoked revisions; reject unrecognized status fields.
const factKeys = [...scopeKeys, ...batchKeys, 'determinationId', 'determinationVersion', 'demandId',
  'recordId', 'recordVersion', 'componentSpec', 'designUnit', 'totalQuantity', 'state', 'unexecutedQuantity']
const text = value => typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0')
const positive = value => Number.isSafeInteger(value) && value > 0

function matches(fact, binding, scope, source) {
  const { row } = binding
  const ref = recordRefOf(row)
  return isPlainObject(fact) && ref && positive(ref.version) && row.active === true
    && scopeKeys.every(k => text(scope?.[k]) && scope[k] === binding[k] && scope[k] === source?.[k] && scope[k] === fact[k])
    && text(source.snapshotBatchId) && text(source.snapshotLineId) && positive(source.snapshotVersion)
    && batchKeys.every(k => fact[k] === source[k])
    && text(fact.determinationId) && positive(fact.determinationVersion)
    && text(fact.demandId) && fact.demandId === binding.demandId
    && text(fact.recordId) && fact.recordId === binding.recordId && fact.recordId === ref.id && fact.recordVersion === ref.version
    && text(fact.componentSpec) && fact.componentSpec === row.componentSpec
    && text(fact.designUnit) && fact.designUnit === binding.designUnit
    && positive(fact.totalQuantity) && fact.totalQuantity === row.totalQuantity
    && (fact.state === 'completed' ? fact.unexecutedQuantity === 0
      : fact.state === 'open' && positive(fact.unexecutedQuantity) && fact.unexecutedQuantity <= fact.totalQuantity)
}

// Reject ambiguous replies as a unit. Missing records receive no proof and stay
// unknown unless independently protected by an actual department completion.
function indexSelectedExecutionEvidence(scope, source, rows, facts) {
  if (!Array.isArray(facts) || facts.length > rows.length) return new Map()
  const byId = new Map(rows.map(binding => [binding.recordId, binding]))
  const ids = new Set()
  const proofs = new Map()
  if (byId.size !== rows.length) return proofs
  for (const fact of facts) {
    const binding = byId.get(fact?.recordId)
    if (!binding || !isPlainObject(fact) || Object.keys(fact).length !== factKeys.length
      || !factKeys.every(key => Object.hasOwn(fact, key)) || !matches(fact, binding, scope, source)
      || proofs.has(fact.recordId) || ids.has(fact.determinationId)) return new Map()
    ids.add(fact.determinationId)
    const proof = Object.freeze({ ...fact })
    issued.set(proof, binding.row)
    proofs.set(fact.recordId, proof)
  }
  return proofs
}

// Recheck the current binding. Neither a copy nor a proof from another read of
// the same physical version can authorize an advisory quantity.
function executionState(binding, scope, source) {
  const proof = binding.completion
  return issued.get(proof) === binding.row && matches(proof, binding, scope, source) ? proof.state : 'unknown'
}

// Called only by the locked advice reader after the complete ledger join.
// The adapter must use the supplied local transaction, not a nested host checkout.
async function withExecutionEvidence(joined, trx, actorId, readWithin) {
  if (!joined || !text(actorId) || typeof readWithin !== 'function') return joined
  const { scope, source, preview, demands } = joined
  const reducing = new Set(preview.candidates.filter(c => c.effect === 'review_reduction').map(c => c.demandId))
  if (!reducing.size) return joined
  const rows = demands.filter(d => reducing.has(d.demandId)).flatMap(d => d.rows)
  const { snapshotBatchId, snapshotLineId, snapshotVersion } = source
  const records = rows.map(({ demandId, recordId, row }) => ({ demandId, recordId, recordVersion: recordRefOf(row).version }))
  const facts = await readWithin(trx, { ...scope, actorId, snapshotBatchId, snapshotLineId, snapshotVersion, records })
  const proofs = indexSelectedExecutionEvidence(scope, source, rows, facts)
  if (!proofs.size) return joined
  return { ...joined, demands: demands.map(group => ({
    ...group, rows: group.rows.map(binding => proofs.has(binding.recordId)
      ? { ...binding, completion: proofs.get(binding.recordId) } : binding),
  })) }
}

module.exports = { indexSelectedExecutionEvidence, executionState, withExecutionEvidence }

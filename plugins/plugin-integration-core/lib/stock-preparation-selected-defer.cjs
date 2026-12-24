'use strict'

// A partition of a fully read proposal. This never grants an update or changes a hold.
// Keep the store's actual decision, registration, audit, recovery and generation checks.
const { isDeepStrictEqual } = require('node:util')
const pairing = require('./stock-preparation-continuation-pairing.cjs')
const { parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')

const DIRECT_FIELDS = new Set(pairing.contentTriggerFieldIds())

function handle(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

function sameScope(scope, row) {
  return ['tenantId', 'sheetId', 'projectNo'].every(key => handle(scope?.[key]) && scope[key] === row?.[key])
}

function scalar(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)
}

// Only ordinary direct changes with the original expander's exact key. A duplicate
// discriminator, configured relationship, continuation or unknown field needs the full plan.
function directPath(hold, projectNo) {
  const { detail } = hold
  if (hold.kind !== 'content_change' || hold.confirmable !== false || hold.notConfirmableReason !== 'needs_step5'
    || hold.runbookOnly !== false || hold.shapeToken !== null || hold.continuationId !== null
    || hold.evidenceFingerprint !== null || hold.comparisonFingerprint !== null || hold.pairingFingerprint !== null
    || !handle(detail?.recordId) || detail.recordId !== hold.subject?.recordId || detail.inContinuation !== null
    || !Number.isSafeInteger(detail.recordVersion) || detail.recordVersion < 1
    || !['component_identity_conflict', 'plm_system_refresh'].includes(detail.reason)) return null

  const cells = Object.entries(detail.fields ?? {})
  if (!cells.length || cells.some(([id, cell]) => !DIRECT_FIELDS.has(id)
    || !scalar(cell?.before) || !scalar(cell?.after) || cell.before === cell.after)) return null

  return directSourcePath(detail.key, projectNo)
}

function directSourcePath(key, projectNo) {
  const tokens = pairing.__internals.keyPathTokens(key)
  if (!tokens || !tokens.every(handle) || new Set(tokens).size !== tokens.length
    || pairing.__internals.expectedKeyForTokens(projectNo, tokens) !== key) return null
  return tokens
}

// Index all changed components first: the parent may come later or be on another
// page. One representative per source links every reuse without a pairwise scan.
// Siblings sharing only an unchanged ancestor have no link.
function* linkedHoldPairs(paths) {
  const changedSources = new Map()
  for (const [id, path] of paths) changedSources.set(path.at(-1), id)
  for (const [id, path] of paths) {
    for (const source of path) {
      const other = changedSources.get(source)
      if (other !== undefined && other !== id) yield [id, other]
    }
  }
}

// Advisory only. A missing path cannot establish that any one hold can stand alone.
function linkedSelectedHoldIds(holds, projectNo) {
  const paths = new Map()
  for (const hold of holds) {
    if (hold.kind !== 'content_change' || !handle(hold.id) || paths.has(hold.id)) return null
    const path = directSourcePath(hold.detail?.key, projectNo)
    if (!path) return null
    paths.set(hold.id, path)
  }
  const linked = new Set()
  for (const [id, other] of linkedHoldPairs(paths)) {
    linked.add(id)
    linked.add(other)
  }
  return linked
}

function refused(code, reason) {
  return Object.freeze({ ok: false, code, reason })
}

// named is normalizeNamedHolds' Map built by the server AFTER it has verified the
// actor's complete read receipt for every item. holds and state are rowToHold /
// rowToState projections re-read under the project state and registration locks.
function checkSelectedDefer(input) {
  return partitionSelectedHolds(input, false)
}

function partitionSelectedHolds(input, execution) {
  // Resolve these here so the owning store can use this check during confirmChangePlan.
  const { holdSetFingerprintOf, CHANGE_PLAN_RECORD_CEILING, REFRESH_STORE_ERROR_CODES: codes } = require('./stock-preparation-continuation-store.cjs')
  const { scope, state, holds, named, echo, decisionVersion, deferredHoldIds } = input ?? {}
  const stale = reason => refused(codes.CHANGE_PLAN_STALE, reason)
  const blocked = reason => refused(codes.CHANGE_PLAN_NOT_ALLOWED, reason)
  if (!sameScope(scope, state) || state.lastComputationSuspended !== true) return stale('state_moved')
  if (!Number.isSafeInteger(decisionVersion) || decisionVersion < 0 || decisionVersion !== state.decisionVersion) {
    return refused(codes.STATE_MOVED, 'decision_version')
  }
  if (!handle(echo?.sourceContentDigest) || echo.sourceContentDigest !== state.lastComputationSourceContentDigest) return stale('source_moved')
  if (!handle(echo.holdSetFingerprint) || echo.holdSetFingerprint !== state.holdSetFingerprint) return stale('hold_set_moved')
  if (!Array.isArray(holds) || !(named instanceof Map) || named.size !== holds.length) return stale('hold_set_incomplete')
  if (holds.length > CHANGE_PLAN_RECORD_CEILING) return blocked('too_many_records')
  if (!Array.isArray(deferredHoldIds) || deferredHoldIds.length > holds.length) return blocked('defer_selection')
  // Only a private execution binding can consume the sole remaining open hold.
  if (!deferredHoldIds.length) {
    if (!execution) return blocked('defer_selection')
    if (holds.length !== 1) return blocked('selection_effect_count')
  }
  const deferred = new Set(deferredHoldIds)
  if (deferred.size !== deferredHoldIds.length) return blocked('defer_selection')
  for (const id of deferred) if (!handle(id) || !named.has(id)) return stale('deferred_hold_moved')
  if (deferred.size === holds.length) return blocked('no_selected_hold')

  const paths = new Map()
  const records = new Set()
  const keys = new Set()
  for (const hold of holds) {
    if (!sameScope(scope, hold) || hold.status !== 'open' || !handle(hold.id)
      || paths.has(hold.id) || !named.has(hold.id)) return stale('hold_set_incomplete')
    if (hold.runbookOnly === true) return blocked('runbook_only_hold_open')
    if (pairing.isStructureClassHold(hold)) return refused(codes.CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT, 'structure_change_present')
    const path = directPath(hold, scope.projectNo)
    if (!path) return blocked('whole_plan_required')
    if (hold.fingerprint !== named.get(hold.id) || pairing.holdFingerprint(hold) !== hold.fingerprint) return stale('hold_fingerprint')
    const { recordId, key } = hold.detail
    if (records.has(recordId) || keys.has(key)) return blocked('record_conflict')
    records.add(recordId)
    keys.add(key)

    paths.set(hold.id, path)
  }

  for (const [id, other] of linkedHoldPairs(paths)) {
    if (deferred.has(id) !== deferred.has(other)) return blocked('dependent_holds')
  }

  if (holdSetFingerprintOf(holds.map(hold => hold.fingerprint)) !== echo.holdSetFingerprint) return stale('hold_set_moved')
  const fingerprint = pairing.changePlanFingerprintOf({
    projectNo: scope.projectNo,
    records: pairing.changePlanRecordsFromHolds(holds),
    sourceContentDigest: echo.sourceContentDigest,
  })
  if (fingerprint !== echo.planFingerprint) return stale('plan_fingerprint')
  return Object.freeze({
    ok: true,
    selectedHoldIds: Object.freeze([...paths.keys()].filter(id => !deferred.has(id)).sort()),
    deferredHoldIds: Object.freeze([...deferred].sort()),
  })
}

// Server-private evidence only. The two id lists are the explicit choice. Everything else
// comes from the verified receipt, locked project registration, source batch and store.
// Keep actor and registration out of the response. Never accept a binding from the client.
function freezeSelectedDefer(input) {
  const partition = partitionSelectedHolds(input, true)
  if (!partition.ok) return partition
  const { REFRESH_STORE_ERROR_CODES: codes } = require('./stock-preparation-continuation-store.cjs')
  const { actorId, registrationId, snapshotBatchId, selectedHoldIds, state, echo } = input
  const selected = Array.isArray(selectedHoldIds) && selectedHoldIds.length === partition.selectedHoldIds.length
    ? new Set(selectedHoldIds) : null
  if (!selected || partition.selectedHoldIds.some(id => !selected.has(id))) {
    return refused(codes.CHANGE_PLAN_NOT_ALLOWED, 'selected_set')
  }
  const snapshotVersion = parseStrictVersion(input.snapshotVersion)
  if (!handle(actorId) || !handle(registrationId) || !handle(snapshotBatchId) || !snapshotVersion
    || !handle(state.id) || !Number.isSafeInteger(state.version) || state.version < 1
    || !handle(state.lastComputationGenerationToken)) return refused(codes.CHANGE_PLAN_STALE, 'binding_incomplete')

  // The business fingerprints exclude record versions. An unchanged receipt can be read
  // again after a human edit, but a previously frozen choice must be checked anew.
  const byId = new Map(input.holds.map(hold => [hold.id, hold]))
  const holds = [...byId.keys()].sort().map(id => {
    const { fingerprint, detail } = byId.get(id)
    return Object.freeze({ id, fingerprint, recordId: detail.recordId, recordVersion: detail.recordVersion })
  })
  const binding = Object.freeze({
    tenantId: state.tenantId, sheetId: state.sheetId, projectNo: state.projectNo,
    actorId, registrationId, snapshotBatchId, snapshotVersion,
    stateId: state.id, stateVersion: state.version, decisionVersion: state.decisionVersion,
    generationToken: state.lastComputationGenerationToken, sourceContentDigest: echo.sourceContentDigest,
    planFingerprint: echo.planFingerprint, holdSetFingerprint: echo.holdSetFingerprint,
    selectedHoldIds: partition.selectedHoldIds, deferredHoldIds: partition.deferredHoldIds,
    holds: Object.freeze(holds),
  })
  return Object.freeze({ ok: true, binding })
}

// Re-read the WHOLE proposal under the same locks and compare a fresh, complete planner
// observation before any effect. Reconciliation advances state.version, so a separate pull
// needs a fresh binding. This does not replace rechecking access, recovery or the write fence.
function recheckSelectedDefer(binding, current) {
  const fresh = freezeSelectedDefer(current)
  if (!fresh.ok) return fresh
  const { REFRESH_STORE_ERROR_CODES: codes } = require('./stock-preparation-continuation-store.cjs')
  const stale = reason => refused(codes.CHANGE_PLAN_STALE, reason)
  if (!isDeepStrictEqual(binding, fresh.binding)) return stale('binding_moved')
  const { observed } = current
  const plan = observed?.plan
  if (observed?.complete !== true || observed.generationToken !== binding.generationToken
    || observed.sourceContentDigest !== binding.sourceContentDigest || plan?.suspended !== true
    || plan.continuation?.suspended !== true || plan.continuation.changePlan != null
    || !Array.isArray(plan.holds) || plan.holds.length !== binding.holds.length
    || plan.continuation.holds?.count !== binding.holds.length) return stale('computation_moved')

  // The planner emits no lifetime ids. Pair it one-to-one with the locked rows by
  // recomputed fingerprint, rejecting substitutions, repetitions and stale versions.
  const pending = new Map(binding.holds.map(hold => [hold.fingerprint, hold]))
  for (const hold of plan.holds) {
    const locked = pending.get(hold?.fingerprint)
    if (!locked || hold.confirmable !== false || (hold.runbookOnly !== undefined && hold.runbookOnly !== false)
      || hold.detail?.recordId !== locked.recordId || hold.detail.recordVersion !== locked.recordVersion
      || pairing.holdFingerprint(hold) !== locked.fingerprint) return stale('observation_moved')
    pending.delete(locked.fingerprint)
  }
  return fresh
}

module.exports = { checkSelectedDefer, freezeSelectedDefer, recheckSelectedDefer, linkedSelectedHoldIds }

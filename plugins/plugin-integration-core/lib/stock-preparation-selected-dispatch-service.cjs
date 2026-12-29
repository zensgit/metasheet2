'use strict'

const { isIndependentDemand, reductionPreflight, verifyReduction, reductionRequestDigest, reductionWriteInput,
  matchesReductionReceipt, publicReductionReceipt, recoveredReduction } = require('./stock-preparation-selected-reduction.cjs')
const { randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const decisions = require('./stock-preparation-refresh-decisions.cjs')
const { linkedSelectedHoldIds } = require('./stock-preparation-selected-defer.cjs')
const { resolveSelectedDemandCandidates, explainSelectedReduction } = require('./stock-preparation-selected-demand-candidates.cjs')
const { indexSelectedAppendReceipts, matchesSelectedChangeFields } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { buildSelectedAppendData } = require('./stock-preparation-selected-append-data.cjs')
const { sheetWriteScopeKey } = require('./stock-preparation-project-write-lock.cjs')

const codes = decisions.REFRESH_DECISION_ERROR_CODES
function fail(reason, status = 409) {
  const code = status === 409 ? codes.CHANGE_PLAN_STALE : status === 400 ? codes.REQUEST_INVALID : codes.STORE_UNAVAILABLE
  throw new decisions.StockPreparationRefreshDecisionError(status, code, 'selected dispatch refused', { reason, partial: false })
}

function withSelectedDispatchWriteFence(projectWriteLock, resolveWriteFence) {
  if (typeof projectWriteLock?.withProjectWriteLease !== 'function' || typeof resolveWriteFence !== 'function') return null
  return ({ ctx, operationId }, effect) => projectWriteLock.withProjectWriteLease(
    sheetWriteScopeKey(ctx.scope.sheetId),
    { purpose: 'small_apply', runId: operationId, tenantId: ctx.scope.tenantId },
    async guard => {
      const fence = resolveWriteFence(guard.hostWriteFence())
      if (!fence) fail('selection_write_fence', 501)
      return effect(fence)
    },
  )
}

function matchesHold(candidate, hold, source, demands) {
  const { recordId, recordVersion, key, fields } = hold.detail
  const row = demands.find(group => group.demandId === candidate.demandId)?.rows.find(item => item.recordId === recordId)?.row
  return row && candidate.references.some(ref => ref.recordId === recordId && ref.recordVersion === recordVersion)
    && row.idempotencyKey === key && fields.totalQuantity?.before === row.totalQuantity
    && fields.totalQuantity?.after === source.line.totalQuantity
    && matchesSelectedChangeFields(fields, { spec: row.componentSpec, rawQuantity: row.rawQuantity }, source)
}

function modelLabel(value) {
  return typeof value === 'string' && value !== '' && value.trim() === value && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)
}

function modelChangeFor(candidate, hold, demands) {
  if (!candidate.modelTreatmentRequired || candidate.effect !== 'supplement') return undefined
  const { before: priorModel, after: receivedModel } = hold.detail.fields.componentSpec ?? {}
  if (!modelLabel(priorModel) || !modelLabel(receivedModel) || priorModel === receivedModel) return undefined
  const basis = demands.find(group => group.demandId === candidate.demandId)?.rows
  if (!basis?.length) return undefined
  // The prior model belongs to the held row. A proven demand can also own
  // older supplements with other models. Retain every model in that basis.
  const mixedBasis = basis.some(binding => binding.row.componentSpec !== priorModel)
  return { priorModel, receivedModel, ...(mixedBasis ? { mixedBasis: true } : {}) }
}

function selectedDispatchOffer({ scope, source, demands, receipts, sources, hold, coveredByPreviousSupplement, reviewOnlyHold }) {
  const preview = resolveSelectedDemandCandidates({ scope, source, demands, receipts, sources })
  if (!preview.ok || hold?.kind !== 'content_change' || !hold.detail?.fields) return null
  if (reviewOnlyHold) {
    if (reviewOnlyHold !== hold || preview.selected?.effect !== 'review_reduction') return null
    return { holdId: hold.id, sourceQuantity: source.line.totalQuantity, allowedModes: [], candidates: [preview.selected] }
  }
  const candidates = preview.candidates.filter(candidate => matchesHold(candidate, hold, source, demands)).map(candidate => {
    const modelChange = modelChangeFor(candidate, hold, demands)
    return modelChange ? { ...candidate, modelChange } : candidate
  })
  if (!candidates.length) return null
  const allowedModes = coveredByPreviousSupplement ? ['supplement'] : ['supplement', 'independent']
  return { holdId: hold.id, sourceQuantity: source.line.totalQuantity, allowedModes, candidates }
}

function reductionSummary(candidate, evidence) {
  if (candidate.effect !== 'review_reduction') return candidate
  const { comparisonFingerprint: _alternate, ...selection } = candidate.selection
  const result = explainSelectedReduction({ ...evidence, selection })
  if (!result.ok) return candidate
  const { incomingModel, requestedReduction, protectedQuantity, unknownQuantity, maxReduction, designUnit, models } = result
  const reduction = { requestedReduction, protectedQuantity, unknownQuantity, maxReduction, designUnit, models }
  if (modelLabel(incomingModel)) reduction.incomingModel = incomingModel
  const preflight = reductionPreflight(candidate, evidence, result)
  if (preflight) reduction.preflight = preflight
  const review = { ...candidate, reduction }
  // Older pages discard the error message but reread this label after a refused submission.
  if (isIndependentDemand(candidate.demandId) && review.basisLabel && maxReduction === requestedReduction) {
    review.basisLabel += '（不能在此扣减，请联系发起人）'
  }
  return review
}

function reductionHold(ctx, { holdId, comparisonSelection }) {
  if (isIndependentDemand(comparisonSelection.demandId)) {
    throw new decisions.StockPreparationRefreshDecisionError(409, codes.CHANGE_PLAN_NOT_ALLOWED,
      '独立需求单独下发，不能在这里扣减。请保留为待确认，与发起人核对减量安排。',
      { reason: 'independent_reduction', partial: false })
  }
  const hold = ctx.consult.holds.find(h => h.id === holdId)
  if (!hold || hold.kind !== 'content_change' || !hold.detail?.fields?.totalQuantity) fail('selected_hold')
  return hold
}

function alternateSelectionFor(evidence, selection, locked, binding, hold) {
  const proof = evidence.alternateComparison?.(selection)
  const { holdAnchor, occurrence, comparison } = proof?.effect ?? {}
  if (!holdAnchor || !occurrence || !comparison
    || holdAnchor.holdId !== locked.id || holdAnchor.holdFingerprint !== locked.fingerprint
    || holdAnchor.recordId !== locked.recordId || holdAnchor.recordVersion !== locked.recordVersion
    || hold.fingerprint !== locked.fingerprint || occurrence.sourceContentDigest !== binding.sourceContentDigest
    || occurrence.snapshotBatchId !== binding.snapshotBatchId || occurrence.snapshotVersion !== binding.snapshotVersion
    || occurrence.snapshotLineId !== selection.snapshotLineId) return null
  return proof
}

// readProof(ctx, hold) supplies trusted preflight evidence. resolveWithin must independently
// reread the complete archive and joined demand ledger under the decision transaction.
function createSelectedDispatchService({ host, withWriteFence, observeWithin, resolveWithin, readProof, readAdvice, readReductionWithin, findReduction } = {}) {
  async function describe(ctx, page) {
    if (typeof readProof !== 'function') return null
    // holdIds covers the entire plan. Only the current record slice needs advisory
    // proofs. Execution still rechecks the full hold set and the selected evidence.
    const { holdIds, records } = page?.proposal ?? {}
    if (!Array.isArray(holdIds) || !Array.isArray(records)) return { holds: [] }
    const allowed = new Set(holdIds)
    const recordIds = new Set(records.map(record => record?.recordId).filter(id => typeof id === 'string' && id.trim()))
    if (!allowed.size || allowed.size !== holdIds.length || !recordIds.size) return { holds: [] }
    const proposed = ctx.consult.holds.filter(hold => allowed.has(hold.id))
    if (proposed.length !== allowed.size) return { holds: [] }
    const linked = linkedSelectedHoldIds(proposed, ctx.scope.projectNo)
    if (!linked) return { holds: [] }
    const visible = []
    const linkedHoldIds = []
    for (const hold of proposed) {
      if (!recordIds.has(hold.detail.recordId)) continue
      if (linked.has(hold.id)) linkedHoldIds.push(hold.id)
      else visible.push(hold)
    }
    const advice = { holds: [], ...(linkedHoldIds.length ? { linkedHoldIds } : {}) }
    if (!visible.length) return advice
    const collect = (items, lookup) => collectOffers(ctx, items, lookup)
    const { proposal, current } = page
    const state = ctx.consult.state
    const firstPage = proposal.recordPage?.index === 0 && proposal.blocked === null
      && !proposal.structureHoldOpen && !proposal.runbookHoldOpen && !current?.confirmed && !current?.written
      && state?.lastComputationSuspended === true && proposal.sourceContentDigest === state.lastComputationSourceContentDigest
      && proposal.holdSetFingerprint === state.holdSetFingerprint
    const acceptRestored = firstPage ? rows => { advice.restoredQuantityReviews = rows } : undefined
    advice.holds = readAdvice ? await readAdvice(ctx, visible, collect, acceptRestored) : await collect(visible, hold => readProof(ctx, hold))
    return advice
  }

  async function collectOffers(ctx, items, lookup) {
    const holds = []
    for (const hold of items) {
      const evidence = await lookup(hold)
      const offer = evidence && selectedDispatchOffer({ ...evidence, scope: { ...ctx.scope, registrationId: ctx.registrationId }, hold })
      if (!offer) continue
      const alternates = evidence.alternateComparison?.()?.candidates ?? []
      const originals = offer.candidates.map(candidate =>
        evidence.originalBasisLabel && (alternates.length || candidate.effect === 'review_reduction')
          ? { ...candidate, basisLabel: evidence.originalBasisLabel } : candidate)
      const proof = { ...evidence, scope: { ...ctx.scope, registrationId: ctx.registrationId } }
      holds.push({ ...offer, candidates: [...originals, ...alternates].map(candidate => reductionSummary(candidate, proof)) })
    }
    return holds
  }

  async function preflightReduction(ctx, raw, recheckAccess) {
    if (![readReductionWithin, observeWithin, recheckAccess].every(fn => typeof fn === 'function')) fail('reduction_reader', 501)
    const { disposition, ...body } = structuredClone(raw)
    if (!isPlainObject(disposition) || disposition.mode !== 'reduce' || disposition.treatment !== 'keep'
      || !isPlainObject(disposition.comparisonSelection) || !Array.isArray(disposition.allocations)
      || body.confirmProjectNo !== ctx.scope.projectNo) fail('reduction_request', 400)
    const { holdId, comparisonSelection } = disposition
    const hold = reductionHold(ctx, disposition)
    let summary
    const checked = await decisions.preflightSelectedReduction(ctx, body, recheckAccess, {
      holdId, snapshotBatchId: comparisonSelection.snapshotBatchId, snapshotVersion: comparisonSelection.snapshotVersion,
      observeWithin: (trx, binding) => observeWithin(trx, binding, ctx),
      async verifyWithin(trx, binding) {
        summary = (await verifyLockedReduction(trx, binding, ctx, hold, disposition)).verified
      },
    })
    if (!summary || checked.selectedHoldIds.length !== 1 || checked.selectedHoldIds[0] !== holdId) fail('reduction_check')
    return summary
  }

  async function verifyLockedReduction(trx, binding, ctx, hold, disposition) {
    const locked = binding.holds.find(h => h.id === hold.id)
    if (!locked || binding.selectedHoldIds.length !== 1 || binding.selectedHoldIds[0] !== hold.id
      || locked.fingerprint !== hold.fingerprint || locked.recordId !== hold.detail.recordId
      || locked.recordVersion !== hold.detail.recordVersion || binding.actorId !== ctx.actorId
      || binding.registrationId !== ctx.registrationId
      || ['tenantId', 'projectNo', 'sheetId'].some(k => binding[k] !== ctx.scope[k])) fail('selected_hold')
    const evidence = await readReductionWithin(trx, ctx, hold, binding)
    if (!evidence || evidence.reviewOnlyHold || evidence.source.snapshotBatchId !== binding.snapshotBatchId
      || evidence.source.snapshotVersion !== binding.snapshotVersion
      || evidence.source.snapshotLineId !== disposition.comparisonSelection.snapshotLineId) fail('reduction_source')
    const [offer] = await collectOffers(ctx, [hold], () => evidence)
    const verified = offer && verifyReduction(disposition, offer.candidates, evidence)
    if (!verified) fail('reduction_moved')
    return { verified, evidence }
  }

  async function applyReduction(ctx, raw, recheckAccess) {
    if (![host?.lockWriteLeaseWithin, host?.reduceWithin, host?.findReductionWithin, findReduction, withWriteFence,
      observeWithin, readReductionWithin, recheckAccess].every(fn => typeof fn === 'function')) fail('reduction_writer', 501)
    const request = structuredClone(raw)
    const { disposition, operationId, confirmReduction, ...body } = request
    if (confirmReduction !== true || !isPlainObject(disposition) || disposition.mode !== 'reduce'
      || disposition.treatment !== 'keep' || !isPlainObject(disposition.comparisonSelection)
      || !Array.isArray(disposition.allocations) || body.confirmProjectNo !== ctx.scope.projectNo) fail('reduction_request', 400)
    const { comparisonSelection: selection } = disposition
    const { tenantId, projectNo, sheetId } = ctx.scope
    const scope = { tenantId, projectNo, sheetId, actorId: ctx.actorId, registrationId: ctx.registrationId }
    const digest = reductionRequestDigest(scope, request)
    const lookup = { ...scope, operationId, requestDigest: digest }
    // A lost response is recoverable even after the hold has closed. Replaying
    // does not acquire a new lease, advance a decision or emit another audit.
    await recheckAccess()
    const previous = await findReduction(lookup)
    if (previous) {
      const recovered = recoveredReduction(previous, scope, request, digest)
      if (!recovered) fail('reduction_conflict')
      await recheckAccess()
      return recovered
    }
    const hold = reductionHold(ctx, disposition)
    return withWriteFence({ ctx, operationId }, async writeFence => {
      let summary
      const result = await decisions.executeSelectedChangePlan(ctx, body, recheckAccess, {
        reduction: true, snapshotBatchId: selection.snapshotBatchId, snapshotVersion: selection.snapshotVersion,
        lockWriteLeaseWithin: trx => host.lockWriteLeaseWithin(trx, { sheetId, writeFence }),
        observeWithin: (trx, binding) => observeWithin(trx, binding, ctx),
        async effectWithin(trx, binding) {
          const { verified, evidence } = await verifyLockedReduction(trx, binding, ctx, hold, disposition)
          const input = reductionWriteInput(verified, evidence)
          const receipt = await host.reduceWithin(trx, { ...input, writeFence, binding, operationId, requestDigest: digest })
          if (receipt?.replayed !== false || !matchesReductionReceipt(receipt, scope, request, digest)
            || receipt.requestedReduction !== verified.requestedReduction || receipt.sourceQuantity !== input.sourceQuantity
            || receipt.designUnit !== input.designUnit || receipt.allocations.some((row, i) =>
              ['idempotencyKey', 'componentSpec', 'totalQuantity'].some(k => row[k] !== input.allocations[i][k]))) fail('reduction_receipt')
          return receipt
        },
        async verifyEffectWithin(trx, binding, receipt) {
          const persisted = await host.findReductionWithin(trx, lookup)
          if (!matchesReductionReceipt(persisted, scope, request, digest)
            || !isDeepStrictEqual({ ...persisted, replayed: false }, receipt)) fail('reduction_receipt')
          summary = publicReductionReceipt(persisted, false)
          return persisted
        },
      })
      if (!summary) fail('reduction_receipt')
      return { ...result, receipt: summary }
    })
  }

  async function execute(ctx, raw, recheckAccess) {
    if (![host?.lockWriteLeaseWithin, host?.appendAndLink, host?.verifyLinkWithin, withWriteFence, observeWithin, resolveWithin,
      recheckAccess].every(fn => typeof fn === 'function')) fail('selection_execution', 501)
    if (!isPlainObject(raw) || !isPlainObject(raw.disposition)) fail('disposition', 400)
    const { disposition, ...body } = structuredClone(raw)
    const { holdId, mode, comparisonSelection, treatment } = disposition
    if (Object.keys(body).some(k => !['confirmProjectNo', 'holdIds', 'deferredHoldIds', 'readReceipt', 'decisionVersion',
      'holdSetFingerprint', 'planFingerprint', 'sourceContentDigest'].includes(k))
      || Object.keys(disposition).some(k => !['holdId', 'mode', 'comparisonSelection', 'treatment'].includes(k))
      || !Array.isArray(body.holdIds) || !Array.isArray(body.deferredHoldIds)
      || body.holdIds.filter(id => !body.deferredHoldIds.includes(id)).length !== 1
      || !body.holdIds.includes(holdId) || body.deferredHoldIds.includes(holdId)
      || (mode === 'supplement' ? !isPlainObject(comparisonSelection) || (treatment !== undefined && treatment !== 'increment')
        : mode !== 'independent' || comparisonSelection !== undefined || treatment !== undefined)) fail('disposition', 400)
    const hold = ctx.consult.holds.find(h => h.id === holdId)
    if (!hold || hold.kind !== 'content_change' || !hold.detail?.fields) fail('selected_hold')
    const scope = { ...ctx.scope, registrationId: ctx.registrationId }
    let selection = comparisonSelection
    if (!selection) {
      if (typeof readProof !== 'function') fail('selection_source', 501)
      const proof = await readProof(ctx, hold)
      const offer = proof && selectedDispatchOffer({ ...proof, scope, hold })
      if (offer?.candidates.length !== 1 || !offer.allowedModes.includes(mode)) fail('selection_source')
      selection = offer.candidates[0].selection
    }
    const operationId = randomUUID()
    return withWriteFence({ ctx, operationId }, async writeFence => {
      let summary, observedHold
      const result = await decisions.executeSelectedChangePlan(ctx, body, recheckAccess, {
        snapshotBatchId: selection.snapshotBatchId, snapshotVersion: selection.snapshotVersion,
        lockWriteLeaseWithin: trx => host.lockWriteLeaseWithin(trx, { sheetId: scope.sheetId, writeFence }),
        async observeWithin(trx, binding) {
          const observed = await observeWithin(trx, binding, ctx)
          const locked = binding.holds.find(h => h.id === holdId)
          observedHold = observed?.plan?.holds?.find(h => h.fingerprint === locked?.fingerprint)
          return observed
        },
        async effectWithin(trx, binding) {
          const locked = binding.holds.find(h => h.id === holdId)
          if (!locked || binding.selectedHoldIds.length !== 1 || binding.selectedHoldIds[0] !== holdId
            || observedHold?.detail?.recordId !== locked.recordId || observedHold.detail.recordVersion !== locked.recordVersion
            || binding.actorId !== ctx.actorId || ['tenantId', 'projectNo', 'sheetId', 'registrationId'].some(k => scope[k] !== binding[k])) fail('selected_hold')
          const evidence = await resolveWithin(trx, binding, ctx)
          if (!evidence || (mode === 'independent' && evidence.coveredByPreviousSupplement)) fail('selection_source')
          const { source, demands, receipts, sources, target } = evidence
          const alternate = selection.comparisonFingerprint !== undefined
          const proof = alternate
            ? alternateSelectionFor(evidence, selection, locked, binding, observedHold)
            : resolveSelectedDemandCandidates({ scope, source, demands, receipts, sources, selection })
          const candidate = proof?.selected
          if (proof?.ok !== true || !candidate
            || (alternate ? mode !== 'supplement' || treatment !== undefined : !matchesHold(candidate, observedHold, source, demands))
            || source.snapshotBatchId !== binding.snapshotBatchId || selection.snapshotVersion !== binding.snapshotVersion
            || (mode === 'supplement' && candidate.modelTreatmentRequired !== (treatment === 'increment'))) fail('selection_moved')
          const group = demands.find(item => item.demandId === candidate.demandId)
          const proofs = indexSelectedAppendReceipts({ scope, registrationId: scope.registrationId, receipts, sources })
          const rows = group.rows.map(item => proofs.has(item.recordId) ? { ...item, appendReceipt: proofs.get(item.recordId) } : item)
          const built = buildSelectedAppendData({ scope, target, rows, registrationId: scope.registrationId, actorId: ctx.actorId,
            operationId, plannedAt: new Date().toISOString(), source: { ...source, demandId: group.demandId, activeRecordCount: group.activeRecordCount },
            decision: { mode, references: mode === 'independent' ? [] : candidate.references, treatment } })
          if (!built.ok || (alternate && (built.append.recordKey !== proof.effect.occurrence.recordKey
            || built.append.priorDemandId !== proof.effect.comparison.demandId
            || built.append.quantity !== proof.effect.comparison.delta))) fail('append_refused')
          const receipt = await host.appendAndLink(trx, { ...built.append, writeFence }, binding)
          if (receipt?.quantity !== built.append.quantity || receipt.recordKey !== built.append.recordKey
            || receipt.demandId !== built.append.demandId || receipt.operationId !== operationId) fail('selection_receipt')
          return receipt
        },
        async verifyEffectWithin(trx, binding, receipt) {
          const link = await host.verifyLinkWithin(trx, binding, receipt)
          if (link?.sourceLineId !== selection.snapshotLineId) fail('selection_link')
          const { recordId, recordVersion, quantity, replayed } = receipt
          summary = { mode, operationId, recordId, recordVersion, quantity, replayed }
          return link
        },
      })
      if (!summary) fail('selection_link')
      return { ...result, receipt: summary }
    })
  }
  return { execute, describe, preflightReduction, applyReduction }
}

module.exports = { createSelectedDispatchService, selectedDispatchOffer, withSelectedDispatchWriteFence }

'use strict'

const { createSelectedDispatchService, withSelectedDispatchWriteFence } = require('./stock-preparation-selected-dispatch-service.cjs')
const { resolveSelectedRuntimeProof, readSelectedHistory, createSelectedAdviceReader,
  readFirstArchiveReviews } = require('./stock-preparation-selected-runtime-proof.cjs')
const { projectSelectedComparisonRows } = require('./stock-preparation-selected-comparison-rows.cjs')
const { projectSelectedHolds } = require('./stock-preparation-selected-hold-projection.cjs')
const { recordRefOf, holdFingerprint } = require('./stock-preparation-continuation-pairing.cjs')
const { observeSelectedDispatchFromArchive, __internals: { readSelectedProjectRows } } = require('./stock-preparation-table-actions.cjs')

// Every hold still needs a physical original archive replay. Bound that work
// under a single state lock even on the largest (200-record) preview page.
const ADVICE_GROUP_SIZE = 8

function indexVersions(rows, { requireVersion = false } = {}) {
  const refs = new Map()
  for (const row of rows) {
    const ref = recordRefOf(row)
    if (!ref || refs.has(ref.id) || (requireVersion && (!Number.isSafeInteger(ref.version) || ref.version < 1))) return null
    refs.set(ref.id, ref.version)
  }
  return refs
}

function compareVersions(rows, refs) {
  const seen = new Set()
  return refs?.size === rows.length && rows.every(row => {
    const ref = recordRefOf(row)
    if (!ref || seen.has(ref.id) || refs.get(ref.id) !== ref.version) return false
    seen.add(ref.id)
    return true
  })
}

function projectObservedHolds(scope, captured, ledger, holds) {
  const sourceLineByFingerprint = new Map()
  for (const hold of holds) {
    const source = captured.sourcesByKey.get(hold.detail?.key)
    if (source) sourceLineByFingerprint.set(hold.fingerprint, source.snapshotLineId)
  }
  const { snapshotBatchId, snapshotVersion } = captured.snapshotBatch
  const partition = projectSelectedHolds({
    scope, snapshotBatchId, snapshotVersion, sourceContentDigest: captured.sourceContentDigest,
    holds, sourceLineByFingerprint, appendReceipts: { ok: true, receipts: ledger.receipts }, holdReceipts: ledger.links,
  })
  if (!ledger.reductions?.length) return partition
  // An original-row deduction may remove the totalQuantity diff entirely,
  // while raw usage or the previous model is deliberately retained. Verify
  // the sole changed field against the receipt, then re-derive the complete
  // original hold fingerprint. Never hide another change at this position.
  const { processed } = partition
  const pending = []
  const seen = new Set(), ambiguous = new Set()
  for (const hold of holds) {
    for (const id of ['record:' + hold.detail?.recordId, 'line:' + sourceLineByFingerprint.get(hold.fingerprint)]) {
      if (seen.has(id)) ambiguous.add(id)
      seen.add(id)
    }
  }
  for (const hold of partition.pending) {
    const { detail } = hold
    const line = sourceLineByFingerprint.get(hold.fingerprint)
    const matches = ledger.reductions.filter(r => r.sourceBatchId === snapshotBatchId && r.sourceVersion === snapshotVersion
      && r.sourceLineId === line && r.priorRecordId === detail?.recordId && r.sourceContentDigest === captured.sourceContentDigest)
    const [receipt] = matches
    const part = receipt?.allocations.find(a => a.recordId === detail.recordId)
    const total = detail?.fields?.totalQuantity
    const before = part?.totalQuantity
    const after = part?.afterQuantity
    if (matches.length !== 1 || !part || hold.kind !== 'content_change' || hold.confirmable !== false || hold.runbookOnly
      || hold.notConfirmableReason !== 'needs_step5' || holdFingerprint(hold) !== hold.fingerprint
      || ambiguous.has('record:' + detail.recordId) || ambiguous.has('line:' + line)
      || ('id' in hold && hold.id !== receipt.holdId) || ('status' in hold && hold.status !== 'open')
      || ['tenantId', 'projectNo', 'sheetId', 'registrationId'].some(k => k in hold && hold[k] !== scope[k])
      || hold.subject?.recordId !== receipt.priorRecordId || !Number.isSafeInteger(detail.recordVersion)
      || detail.recordVersion < part.afterVersion
      || (after === receipt.sourceQuantity ? total !== undefined : !total || total.before !== after || total.after !== receipt.sourceQuantity)
      || holdFingerprint({ ...hold, detail: { ...detail, fields: { ...detail.fields,
        totalQuantity: { before, after: receipt.sourceQuantity } } } }) !== receipt.holdFingerprint) {
      pending.push(hold)
    } else processed.push(hold)
  }
  return { processed, pending }
}

function createSelectedRuntimeDispatch({ db, host, currentArchive, originalArchive, provisioning, readExecutionEvidenceWithin } = {}) {
  if (![db?.transaction, host?.resolveWriteFence, host?.readProjectWithin, host?.readScopes,
    currentArchive?.readWithin, currentArchive?.readHistoryWithin, originalArchive?.readWithin].every(fn => typeof fn === 'function')) return null

  function readBinding(ctx) {
    const state = ctx.consult?.state
    return state?.lastComputationSuspended === true
      ? { stateId: state.id, stateVersion: state.version, generationToken: state.lastComputationGenerationToken,
          sourceContentDigest: state.lastComputationSourceContentDigest, holdSetFingerprint: state.holdSetFingerprint }
      : null
  }

  async function readCaptureWithin(trx, ctx, expected) {
    const scope = { ...ctx.scope, registrationId: ctx.registrationId, actorId: ctx.actorId }
    if (!expected || !scope.registrationId || ctx.action.projectTarget?.status !== 'active'
      || ctx.action.extensionFieldIds?.length) return null
    const captured = await currentArchive.readWithin(trx, { ...scope, ...expected }, ctx.action)
    return captured && { scope, captured }
  }

  async function readReceiptRules(ctx, page) {
    const expected = readBinding(ctx)
    const { proposal, refresh } = page
    const state = ctx.consult.state
    if (!expected || !ctx.registrationId || !ctx.actorId || ctx.action.extensionFieldIds?.length
      || proposal.blocked !== null || page.current.confirmed || page.current.written
      || expected.sourceContentDigest !== proposal.sourceContentDigest || expected.holdSetFingerprint !== proposal.holdSetFingerprint
      || !expected.holdSetFingerprint || state.decisionVersion !== refresh.decisionVersion) return null
    const ids = new Set(proposal.holdIds)
    if (!ids.size || ids.size !== proposal.holdIds.length || ids.size !== ctx.consult.holds.length
      || !ctx.consult.holds.every(h => h.status === 'open' && h.kind === 'content_change' && ids.has(h.id))) return null
    const binding = { ...ctx.scope, registrationId: ctx.registrationId, actorId: ctx.actorId, ...expected, decisionVersion: state.decisionVersion }
    return db.transaction(async trx => {
      const bundle = await currentArchive.readWithin(trx, binding, ctx.action, { includeReceiptRules: true })
      return bundle?.materialRulesAtReceipt ?? null
    })
  }

  async function readEvidenceWithin(trx, ctx, expected) {
    const capture = await readCaptureWithin(trx, ctx, expected)
    if (!capture) return null
    const { scope, captured } = capture
    const existingRows = await host.readProjectWithin(trx, scope, reader =>
      readSelectedProjectRows(reader, provisioning, scope, ctx.action.target))
    const ledger = await host.readScopes(trx, scope)
    if (!Array.isArray(ledger?.receipts) || !Array.isArray(ledger.links)) return null
    return { scope, captured, existingRows, ledger }
  }

  async function proofWithin(trx, ctx, hold, expected) {
    const evidence = await readEvidenceWithin(trx, ctx, expected)
    return evidence && resolveSelectedRuntimeProof({ trx, ctx, hold, ...evidence, currentArchive, originalArchive })
  }

  async function readAdvice(ctx, visible, collect, acceptRestored) {
    const expected = readBinding(ctx)
    if (!expected) return []
    expected.decisionVersion = ctx.consult.state.decisionVersion
    const offers = []
    let versions
    for (let offset = 0; offset < visible.length; offset += ADVICE_GROUP_SIZE) {
      const group = visible.slice(offset, offset + ADVICE_GROUP_SIZE)
      const result = await db.transaction(async trx => {
        if (typeof trx?.setTransactionIsolationLevel !== 'function') return null
        await trx.setTransactionIsolationLevel('read committed')
        const capture = await readCaptureWithin(trx, ctx, expected)
        if (!capture) return null
        const { scope, captured } = capture
        const { snapshotBatchId, snapshotVersion } = captured.snapshotBatch ?? {}
        if (!snapshotBatchId || !Number.isSafeInteger(snapshotVersion) || snapshotVersion < 1) return null
        if (!offset) Object.assign(expected, { snapshotBatchId, snapshotVersion })
        else if (expected.snapshotBatchId !== snapshotBatchId || expected.snapshotVersion !== snapshotVersion) return null
        // The host disallows nested operations. Read the ledger first, so the
        // project reader's final live authorization also covers the last proof.
        const ledger = await host.readScopes(trx, scope)
        if (!Array.isArray(ledger?.receipts) || !Array.isArray(ledger.links)) return null
        return host.readProjectWithin(trx, scope, async reader => {
          const existingRows = await readSelectedProjectRows(reader, provisioning, scope, ctx.action.target)
          // A normal row edit can leave the refresh state unchanged. Keep only
          // physical identities and versions between checkouts, never row data.
          if (visible.length > ADVICE_GROUP_SIZE) {
            if (!offset) {
              versions = indexVersions(existingRows, { requireVersion: true })
              if (!versions) return null
            } else if (!compareVersions(existingRows, versions)) return null
          }
          const readChecks = typeof reader.readExecutionEvidence === 'function'
            ? (_trx, request) => reader.readExecutionEvidence(request) : readExecutionEvidenceWithin
          const lookup = await createSelectedAdviceReader({
            trx, ctx, captured, ledger, existingRows, currentArchive, originalArchive, readExecutionEvidenceWithin: readChecks,
          }, !!acceptRestored && offset + group.length === visible.length)
          if (!lookup) return null
          return { holds: await collect(group, lookup), reviews: lookup.restoredQuantityReviews }
        })
      })
      // A stale binding or missing shared evidence invalidates the whole page.
      if (!Array.isArray(result?.holds)) return []
      offers.push(...result.holds)
      if (result.reviews?.length) acceptRestored(result.reviews)
    }
    return offers
  }

  async function withRestoredQuantityReviews(ctx, intake) {
    const { consult, action, actorId, registrationId, materialRulesBinding: pinned } = ctx
    const state = consult?.state
    const expected = readBinding(ctx)
    if (!expected || !actorId || !registrationId || consult.governed !== true || consult.pilot?.enabled !== true
      || !Array.isArray(consult.holds) || consult.holds.length || state.holdSetFingerprint !== null
      || state.lastComputationLane !== 'small_preview' || state.settledAt !== null || state.settledSheetMachineDigest !== null
      || !state.lastComputationGenerationToken || consult.lock?.generation?.generationToken !== state.lastComputationGenerationToken
      || pinned?.status !== 'active' || pinned.targetId !== registrationId || pinned.sheetId !== ctx.scope.sheetId
      || !Number.isSafeInteger(pinned.version) || pinned.version < 0 || action.extensionFieldIds?.length
      || action.projectTarget?.status !== 'active' || action.projectTarget.projectNo !== ctx.scope.projectNo
      || typeof currentArchive.verifyEmptyPreviewWithin !== 'function' || typeof ctx.readPilotWithin !== 'function') return []
    const scope = { ...ctx.scope, registrationId }
    const hostScope = { ...scope, actorId }
    const binding = { ...hostScope, ...expected, decisionVersion: state.decisionVersion }
    return db.transaction(async trx => {
      if (typeof trx?.setTransactionIsolationLevel !== 'function') return []
      await trx.setTransactionIsolationLevel('read committed')
      if (await currentArchive.verifyEmptyPreviewWithin(trx, binding, action, state, pinned.version) !== true
        || (await ctx.readPilotWithin(trx))?.enabled !== true) return []
      const ledger = await host.readScopes(trx, hostScope)
      if (!Array.isArray(ledger?.receipts) || (!ledger.receipts.length && !ledger.reductions?.length) || !Array.isArray(ledger.links)) return []
      const unchangedSincePreview = () => host.readProjectWithin(trx, hostScope, async reader => {
        const rows = await readSelectedProjectRows(reader, provisioning, scope, action.target)
        return compareVersions(intake.existingRows, indexVersions(rows, { requireVersion: true }))
      })
      // projectReview already verified the complete closed partition. A manual
      // edit can move the physical rows before reconciliation without advancing
      // the refresh state. Recheck under its new lock and never start an intake.
      if (intake?.coveredByDispatch === true) {
        const { previous, result } = intake
        const links = [...ledger.links, ...(ledger.reductions ?? [])].filter(link =>
          link.stateId === state.id && link.decisionVersion === state.decisionVersion - 1)
        if (links.length !== 1 || ledger.receipts.length !== ledger.links.length
          || links[0].sourceContentDigest !== state.lastComputationSourceContentDigest
          || links[0].generationToken !== state.lastComputationGenerationToken
          || previous.state.id !== state.id || previous.state.version + 1 !== state.version
          || previous.state.decisionVersion !== state.decisionVersion || previous.holds.length
          || previous.state.lastComputationSourceContentDigest !== state.lastComputationSourceContentDigest
          || previous.state.lastComputationGenerationToken !== state.lastComputationGenerationToken
          || result.holds?.open !== 0 || result.holds.opened !== 0 || result.holds.superseded !== 0
          || await unchangedSincePreview() !== true) return null
        return { alreadyCoveredByDispatch: true }
      }
      const reviews = await host.readProjectWithin(trx, hostScope, async reader => {
        const existingRows = await readSelectedProjectRows(reader, provisioning, scope, action.target)
        if (intake && !compareVersions(intake.existingRows, indexVersions(existingRows, { requireVersion: true }))) return []
        return readFirstArchiveReviews({ trx, ctx, scope, ledger, existingRows, currentArchive, originalArchive,
          allowIndependentReview: !intake })
      })
      if (!intake) return reviews
      // A return to a known deducted amount is an explanation only.
      if (ledger.reductions?.some(r => r.sourceContentDigest === state.lastComputationSourceContentDigest)) return null
      if (reviews?.length !== 1 || ledger.receipts.length !== 1 || ledger.links.length !== 1
        || typeof currentArchive.captureReturnWithin !== 'function') return null
      // Host readers cannot be nested inside the archive operation. Both use
      // the same checkout, after locking the state and active registration.
      const bundle = await currentArchive.captureReturnWithin(trx, {
        ...intake, scope: hostScope, action, state, link: ledger.links[0], review: reviews[0],
      })
      if (!bundle) return null
      // A manual edit need not move the refresh state. If it landed during
      // archive persistence, roll back the entire draft and private receipt.
      if (await unchangedSincePreview() !== true || (await ctx.readPilotWithin(trx))?.enabled !== true) {
        throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
      }
      await intake.recheckAccess()
      return bundle
    })
  }

  const dispatch = createSelectedDispatchService({
    findReduction: scope => db.transaction(trx => host.findReductionWithin(trx, scope)),
    host,
    readAdvice,
    withWriteFence: (input, effect) => withSelectedDispatchWriteFence(input.ctx.projectWriteLock, host.resolveWriteFence)(input, effect),
    readProof: (ctx, hold) => db.transaction(trx => proofWithin(trx, ctx, hold, readBinding(ctx))),
    async readReductionWithin(trx, ctx, hold, binding) {
      const capture = await readCaptureWithin(trx, ctx, binding)
      if (!capture) return null
      const { scope, captured } = capture
      const ledger = await host.readScopes(trx, scope)
      if (!Array.isArray(ledger?.receipts) || !Array.isArray(ledger.links)) return null
      return host.readProjectWithin(trx, scope, async reader => {
        if (typeof reader.readExecutionEvidence !== 'function') return null
        const existingRows = await readSelectedProjectRows(reader, provisioning, scope, ctx.action.target)
        const lookup = await createSelectedAdviceReader({
          trx, ctx, captured, ledger, existingRows, currentArchive, originalArchive,
          readExecutionEvidenceWithin: (_tx, request) => reader.readExecutionEvidence({ ...request, lockForReview: true }),
        })
        return lookup ? lookup(hold) : null
      })
    },
    async resolveWithin(trx, binding, ctx) {
      const hold = ctx.consult.holds.find(item => item.id === binding.selectedHoldIds[0])
      return hold ? proofWithin(trx, ctx, hold, binding) : null
    },
    async observeWithin(trx, binding, ctx) {
      const evidence = await readEvidenceWithin(trx, ctx, binding)
      if (!evidence) return null
      const { scope, captured, existingRows, ledger } = evidence
      const history = await readSelectedHistory({ trx, scope, action: ctx.action, captured, ledger, currentArchive, existingRows })
      if (!history) return null
      const comparison = projectSelectedComparisonRows({ scope, existingRows, ...history })
      if (!comparison.ok) return null
      const observed = observeSelectedDispatchFromArchive({
        action: ctx.action, consult: ctx.consult, parameters: captured.parameters, expansion: captured.expansionResult,
        existingRows: comparison.comparisonRows, generationToken: binding.generationToken,
        sourceContentDigest: binding.sourceContentDigest,
      })
      if (!observed || !Array.isArray(observed.plan.holds)) return null
      const { pending } = projectObservedHolds(scope, captured, ledger, observed.plan.holds)
      const plan = observed.plan
      return { ...observed, plan: { ...plan, holds: pending,
        continuation: { ...plan.continuation, holds: { ...plan.continuation?.holds, count: pending.length } } } }
    },
  })
  async function projectReview({ action, actorId, scope, consult, existingRows, sourceContentDigest }) {
    if (!scope?.registrationId || !actorId || consult?.governed !== true || action.extensionFieldIds?.length) return null
    return db.transaction(async trx => {
      // Only an exact, still-current archive may suppress a previously dispatched hold.
      // Obtain its state lock before asking the host to share-lock the project target.
      const sameComputation = consult.state?.lastComputationSourceContentDigest === sourceContentDigest
      const expected = sameComputation ? readBinding({ consult }) : null
      const captured = expected && await currentArchive.readWithin(
        trx, { ...scope, ...expected, actorId }, action, { allowCompleted: true },
      )
      const freshRows = await host.readProjectWithin(trx, { ...scope, actorId }, reader =>
        readSelectedProjectRows(reader, provisioning, scope, action.target))
      if (!compareVersions(existingRows, indexVersions(freshRows))) return null
      const ledger = await host.readScopes(trx, { ...scope, actorId })
      if (!Array.isArray(ledger?.receipts) || !Array.isArray(ledger.links) || !Array.isArray(ledger.reductions ?? [])
        || (!ledger.receipts.length && !ledger.reductions?.length)) return null
      if (sameComputation && !captured && [...ledger.links, ...(ledger.reductions ?? [])]
        .some(link => link.sourceContentDigest === sourceContentDigest)) {
        // A repeated return can equal an older deduction while the last
        // decision was a later supplement. It has no live member pointer.
        // Keep every fresh hold and never treat this as a closed partition.
        const state = consult.state
        if (!expected || consult.holds?.length !== 0 || state.holdSetFingerprint !== null
          || !ledger.reductions?.some(r => r.sourceContentDigest === sourceContentDigest
            && r.stateId === state.id && r.generationToken === state.lastComputationGenerationToken
            && ledger.links.some(link => link.priorRecordId === r.priorRecordId && link.stateId === state.id
              && link.generationToken === r.generationToken && link.sourceContentDigest !== sourceContentDigest
              && link.sourceVersion > r.sourceVersion && link.decisionVersion > r.decisionVersion
              && link.decisionVersion === state.decisionVersion - 1 && link.stateVersion < state.version
              && ledger.receipts.some(m => m.operationId === link.operationId && m.mode === 'supplement'
                && m.demandId === r.demandId && m.sourceQuantity === r.sourceQuantity + m.quantity)))) return null
      }
      const history = await readSelectedHistory({ trx, scope, action, captured, ledger, currentArchive, existingRows })
      if (!history) return null
      const comparison = projectSelectedComparisonRows({ scope, existingRows, ...history })
      if (!comparison.ok) return null
      if (!captured) return comparison
      const exactReductionReplay = history.reductions.some(r => r.sourceBatchId === captured.snapshotBatch.snapshotBatchId
        && r.sourceVersion === captured.snapshotBatch.snapshotVersion && r.sourceContentDigest === sourceContentDigest)
      return { ...comparison, ...(exactReductionReplay ? { exactReductionReplay } : {}),
        projectHolds: async ({ holds }) => projectObservedHolds(scope, captured, ledger, holds) }
    })
  }
  return { ...dispatch, projectReview, readReceiptRules,
    readRestoredQuantityReviews: ctx => withRestoredQuantityReviews(ctx),
    captureRestoredPreview: (ctx, intake) => withRestoredQuantityReviews(ctx, intake),
  }
}

module.exports = { createSelectedRuntimeDispatch }

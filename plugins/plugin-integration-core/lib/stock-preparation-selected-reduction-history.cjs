'use strict'

// Reconstruct each affected demand in receipt order. The host verifies the
// revision pair of every allocation. Here we prove membership at that instant,
// source identity, totals, chronology and the final physical join. Creation
// receipts and physical rows are never edited or written back.
const { createHash } = require('node:crypto')
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { recordRefOf, holdFingerprint, pathTokensOf, __internals: { expectedKeyForTokens } } = require('./stock-preparation-continuation-pairing.cjs')
const { __internals: { isForeignExistingRow } } = require('./stock-preparation-conflict-planner.cjs')

const text = x => typeof x === 'string' && !!x && x.trim() === x && !x.includes('\0')
const positive = x => Number.isSafeInteger(x) && x > 0
const scopeKeys = ['tenantId', 'projectNo', 'sheetId', 'registrationId']
const sourceKey = item => JSON.stringify([item.sourceBatchId, item.sourceLineId])
const quantities = new WeakMap()

// Only an in-memory receipt returned by a complete replay can override a
// creation quantity. A copied receipt or a client-supplied field has no effect.
function selectedAppendLiveQuantity(receipt) {
  return quantities.get(receipt) ?? receipt.quantity
}

function initialRow(row, totalQuantity) {
  if (row.totalQuantity === totalQuantity) return row
  const fields = Object.getOwnPropertyDescriptors(row)
  fields.totalQuantity = { ...fields.totalQuantity, value: totalQuantity }
  return Object.defineProperties({}, fields)
}

function replaySelectedReductionHistory(input) {
  const { scope, existingRows, appendReceipts, holdReceipts, reductions = [], reductionSources = [] } = input
  const receipts = appendReceipts?.receipts
  if (!Array.isArray(reductions) || !Array.isArray(reductionSources) || reductions.length !== reductionSources.length
    || !Array.isArray(receipts) || !Array.isArray(holdReceipts) || !Array.isArray(existingRows)) return null
  if (!reductions.length) return { initialRows: existingRows, receipts, reductions }
  const inScope = item => isPlainObject(item) && scopeKeys.every(k => text(scope?.[k]) && item[k] === scope[k])
  if (!receipts.every(inScope) || !holdReceipts.every(inScope) || !reductions.every(inScope)) return null
  const rows = new Map(existingRows.map(row => [recordRefOf(row)?.id, row]))
  const keys = new Set()
  const duplicates = new Set()
  for (const row of existingRows) {
    if (keys.has(row?.idempotencyKey)) duplicates.add(row?.idempotencyKey)
    keys.add(row?.idempotencyKey)
  }
  const byRecord = new Map(receipts.map(r => [r.recordId, r]))
  const links = new Map(holdReceipts.map(r => [r.operationId, r]))
  const used = [...receipts, ...reductions]
  if (rows.has(undefined) || rows.size !== existingRows.length || links.size !== receipts.length
    || byRecord.size !== receipts.length || new Set(used.map(r => r.operationId)).size !== used.length
    || new Set(used.map(sourceKey)).size !== used.length
    || new Set([...holdReceipts, ...reductions].map(r => r.holdId)).size !== used.length) return null
  const archives = new Map(reductionSources.map(s => [JSON.stringify([s?.snapshotBatchId, s?.snapshotLineId]), s]))
  const anchors = new Map()
  for (const member of [...receipts].sort((a, b) => a.sourceVersion - b.sourceVersion)) {
    const link = links.get(member.operationId)
    if (!link) return null
    if (!anchors.has(link.priorRecordId)) anchors.set(link.priorRecordId, member)
  }
  const groups = new Map()
  const first = new Map()
  const live = new Map()
  for (const receipt of [...reductions].sort((a, b) => a.sourceVersion - b.sourceVersion)) {
    const { priorRecordId, priorRecordVersion, sourceBatchId, sourceVersion, sourceQuantity, designUnit,
      demandId, allocations, requestedReduction, basis } = receipt
    const source = archives.get(sourceKey(receipt))
    const line = source?.line
    const hold = source?.resolvedHold
    const original = rows.get(priorRecordId)
    const tokens = pathTokensOf(original)
    const key = source?.occurrence?.idempotencyKey ?? (tokens && expectedKeyForTokens(scope.projectNo, tokens))
    if (!inScope(source) || !line || source.matchCount !== 1 || line.snapshotBatchId !== sourceBatchId
      || line.snapshotLineId !== receipt.sourceLineId || !positive(sourceVersion) || source.snapshotVersion !== sourceVersion
      || !text(receipt.sourceContentDigest) || source.sourceContentDigest !== receipt.sourceContentDigest
      || !text(receipt.operationId) || !text(receipt.holdId) || !text(demandId) || !text(designUnit)
      || !positive(basis) || !positive(sourceQuantity) || !positive(requestedReduction)
      || sourceQuantity + requestedReduction !== basis || line.totalQuantity !== sourceQuantity || line.designUnit !== designUnit
      || !original || !tokens || tokens.length < 2 || new Set(tokens).size !== tokens.length
      || original.path !== JSON.stringify(tokens) || original.active !== true || isForeignExistingRow(original)
      || original.componentSourceId !== tokens.at(-1) || original.parentSourceId !== tokens.at(-2)
      || original.projectNo !== scope.projectNo || original.idempotencyKey !== key || duplicates.has(key)
      || original.path !== (source.occurrence?.path ?? line.pathKey)
      || !positive(priorRecordVersion) || recordRefOf(original).version < priorRecordVersion
      || !Array.isArray(allocations) || !allocations.length
      || hold?.id !== receipt.holdId || hold.status !== 'resolved' || hold.resolution !== 'selected_reduction_applied'
      || hold.kind !== 'content_change' || hold.confirmable !== false || hold.notConfirmableReason !== 'needs_step5'
      || hold.runbookOnly || hold.continuationId || hold.detail?.inContinuation || hold.detail?.reason !== 'plm_system_refresh'
      || hold.detail.key !== key || hold.subject?.recordId !== priorRecordId || hold.detail.recordId !== priorRecordId
      || hold.detail.recordVersion !== priorRecordVersion || hold.detail.fields?.totalQuantity?.after !== sourceQuantity
      || hold.fingerprint !== receipt.holdFingerprint || holdFingerprint(hold) !== receipt.holdFingerprint) return null
    const digest = createHash('sha256').update(JSON.stringify([...scopeKeys.map(k => scope[k]), key, priorRecordId])).digest('hex')
    // The writer only accepts the demand containing the held original.
    // A pre-existing host id must be attested by an earlier append.
    const anchor = anchors.get(priorRecordId)
    if (demandId.startsWith('demand:v1:') || (anchor && anchor.priorDemandId !== demandId)
      || (demandId !== 'original:v1:' + digest && (!anchor || anchor.sourceVersion >= sourceVersion
        || demandId.startsWith('original:v1:')))) return null
    const prior = groups.get(demandId)
    if (prior && (prior.sourceVersion >= sourceVersion || prior.priorRecordId !== priorRecordId
      || prior.priorRecordVersion > priorRecordVersion || prior.designUnit !== designUnit
      || prior.stateId !== receipt.stateId || prior.decisionVersion >= receipt.decisionVersion
      || prior.stateVersion >= receipt.stateVersion)) return null
    const expected = new Set([priorRecordId])
    for (const member of receipts) {
      const link = links.get(member.operationId)
      if (link.priorRecordId === priorRecordId && member.sourceVersion === sourceVersion) return null
      if (member.demandId !== demandId || member.sourceVersion >= sourceVersion) continue
      if (member.designUnit !== designUnit || link.priorRecordId !== priorRecordId
        || link.priorRecordVersion > priorRecordVersion) return null
      expected.add(member.recordId)
    }
    let total = 0, removed = 0
    for (const part of allocations) {
      if (!part || !expected.delete(part.recordId)) return null
      const row = rows.get(part.recordId)
      const member = byRecord.get(part.recordId)
      const last = live.get(part.recordId)
      if (!row || row.active !== true || isForeignExistingRow(row) || row.projectNo !== scope.projectNo
        || row.path !== original.path || row.idempotencyKey !== part.idempotencyKey || row.componentSpec !== part.componentSpec
        || row.componentCode !== line.childDrawingNo || row.sourceVersion !== line.childVersion
        || (row.componentName ?? null) !== (line.childName ?? null) || (row.material ?? null) !== (line.material ?? null)
        || !positive(part.recordVersion) || !positive(part.totalQuantity) || !positive(part.afterQuantity)
        || !Number.isSafeInteger(part.reduceBy) || part.reduceBy < 0 || part.totalQuantity - part.reduceBy !== part.afterQuantity
        || part.afterVersion !== part.recordVersion + (part.reduceBy > 0 ? 1 : 0)
        || part.afterVersion > recordRefOf(row).version || (last && (last.afterVersion > part.recordVersion
          || last.afterQuantity !== part.totalQuantity)) || (!last && member && part.totalQuantity !== member.quantity)
        || (row === original && part.recordVersion !== priorRecordVersion)) return null
      if (!last) first.set(part.recordId, part.totalQuantity)
      live.set(part.recordId, part)
      total += part.totalQuantity
      removed += part.reduceBy
    }
    const anchorQuantity = live.get(priorRecordId)?.totalQuantity
    if (expected.size || total !== basis || removed !== requestedReduction
      || hold.detail.fields.totalQuantity.before !== anchorQuantity) return null
    groups.set(demandId, receipt)
  }
  for (const [id, allocation] of live) {
    if (rows.get(id).totalQuantity !== allocation.afterQuantity) return null
  }
  const initialRows = existingRows.map(row => {
    const id = recordRefOf(row).id
    return first.has(id) ? initialRow(row, first.get(id)) : row
  })
  // Check every increment and reduction of each affected demand, including
  // increments after the last deduction. A missing intermediate step is fatal.
  for (const [id, last] of groups) {
    let total = first.get(last.priorRecordId)
    let version = 0, anchorVersion = 0, previous
    for (const event of used.filter(e => e.demandId === id).sort((a, b) => a.sourceVersion - b.sourceVersion)) {
      const link = event.allocations ? event : links.get(event.operationId)
      if (event.sourceVersion <= version || event.designUnit !== last.designUnit || link.priorRecordId !== last.priorRecordId
        || !positive(link.priorRecordVersion) || link.priorRecordVersion < anchorVersion
        || (previous && (previous.stateVersion >= link.stateVersion || previous.decisionVersion >= link.decisionVersion))) return null
      anchorVersion = link.priorRecordVersion
      if (event.allocations) {
        if (event.basis !== total) return null
        anchorVersion = event.allocations.find(a => a.recordId === last.priorRecordId).afterVersion
      } else if (total + event.quantity !== event.sourceQuantity || event.mode !== 'supplement') return null
      previous = link
      version = event.sourceVersion
      total = event.sourceQuantity
    }
    if (!positive(total)) return null
  }
  const checked = receipts.map(receipt => {
    const allocation = live.get(receipt.recordId)
    if (!allocation) return receipt
    const copy = Object.freeze({ ...receipt })
    quantities.set(copy, allocation.afterQuantity)
    return copy
  })
  return { initialRows, receipts: checked, reductions }
}

module.exports = { replaySelectedReductionHistory, selectedAppendLiveQuantity }

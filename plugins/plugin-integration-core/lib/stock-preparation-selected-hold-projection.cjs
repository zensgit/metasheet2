'use strict'

const { holdFingerprint } = require('./stock-preparation-continuation-pairing.cjs')

const text = value => typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0')
const positive = value => Number.isSafeInteger(value) && value > 0
const scopeKeys = ['tenantId', 'sheetId', 'projectNo', 'registrationId']

// Keep ambiguous observations visible even if one happens to match a receipt.
function uniqueBy(rows, keyOf) {
  const index = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    if (text(key)) index.set(key, index.has(key) ? null : row)
  }
  return index
}

// Host-private read projection only. Supply the complete current observation, independently
// bound snapshot line ids and both unmodified reader results under the same locks. Historical
// links alone cannot prove the split still exists. Never use this partition to waive a hold,
// authorize a write, or infer completion. Fresh planner holds have no lifetime id.
function projectSelectedHolds(input) {
  const { scope, snapshotBatchId, snapshotVersion, sourceContentDigest, holds,
    sourceLineByFingerprint, holdReceipts, appendReceipts } = input
  if (!Array.isArray(holds)) throw new TypeError('Expected observed holds')
  const unchanged = () => ({ pending: [...holds], processed: [] })
  if (!scopeKeys.every(key => text(scope?.[key])) || !text(snapshotBatchId) || !positive(snapshotVersion)
    || !text(sourceContentDigest) || !(sourceLineByFingerprint instanceof Map) || !Array.isArray(holdReceipts)
    || appendReceipts?.ok !== true || !Array.isArray(appendReceipts.receipts)) return unchanged()

  const inScope = row => scopeKeys.every(key => row?.[key] === scope[key])
  const members = appendReceipts.receipts
  if (!members.every(inScope) || !holdReceipts.every(inScope)) return unchanged()
  const links = holdReceipts.filter(row => row.sourceBatchId === snapshotBatchId)
  const byLine = uniqueBy(links, row => row.sourceLineId)
  const byOperation = uniqueBy(members, row => row.operationId)
  const byRecord = uniqueBy(members, row => row.recordId)
  const observed = uniqueBy(holds, hold => hold?.detail?.recordId)
  const bySource = uniqueBy(holds, hold => sourceLineByFingerprint.get(hold?.fingerprint))
  const pending = [], processed = []
  for (const hold of holds) {
    const lineId = sourceLineByFingerprint.get(hold?.fingerprint)
    const link = byLine.get(lineId)
    const live = byOperation.get(link?.operationId)
    const detail = hold?.detail
    const matched = link && live && bySource.get(lineId) === hold && observed.get(detail?.recordId) === hold
      && hold.kind === 'content_change' && hold.confirmable === false && hold.notConfirmableReason === 'needs_step5'
      && (hold.runbookOnly === undefined || hold.runbookOnly === false)
      && scopeKeys.every(key => !(key in hold) || hold[key] === scope[key])
      && text(link.holdId) && (!('id' in hold) || hold.id === link.holdId) && (!('status' in hold) || hold.status === 'open')
      && detail.recordId === hold.subject?.recordId && detail.recordId === link.priorRecordId
      && positive(detail.recordVersion) && detail.recordVersion === link.priorRecordVersion
      && link.sourceVersion === snapshotVersion && link.sourceContentDigest === sourceContentDigest
      && live.sourceBatchId === snapshotBatchId && live.sourceVersion === snapshotVersion && live.sourceLineId === lineId
      && byRecord.get(link.recordId) === live && live.recordId !== detail.recordId
      && link.recordVersion === 1 && live.recordVersion === 1 && positive(live.currentVersion)
      && hold.fingerprint === link.holdFingerprint && holdFingerprint(hold) === hold.fingerprint
    if (matched) processed.push(hold)
    else pending.push(hold)
  }
  return { pending, processed }
}

module.exports = { projectSelectedHolds }

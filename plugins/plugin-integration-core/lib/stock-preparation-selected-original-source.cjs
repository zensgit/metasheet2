'use strict'

// Private, read-only. Resolve the *write* that supplied the original row, then its
// canonical archived source. The caller reads all evidence under one active registration
// and action. A newer unchanged/skip receipt can reuse BOTH stamps of a previous write.
// Only a matching successful execution journal entry can distinguish those cases.
const { isPlainObject } = require('./stock-preparation-common.cjs')
const { holdFingerprint, recordRefOf } = require('./stock-preparation-continuation-pairing.cjs')
const { assertExecutionIntent, classifyExecutionIntent, intentKeyDigest } = require('./stock-preparation-execution-intent.cjs')
const { resolveSelectedDemandCandidates } = require('./stock-preparation-selected-demand-candidates.cjs')
const { isOriginalBomReviewKey } = require('./stock-preparation-bom-review-receipts.cjs')

const refuse = code => ({ ok: false, code })
const text = value => typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0')
const digest = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const fields = ['tenantId', 'projectNo', 'sheetId', 'registrationId']
const scoped = (scope, source) => isPlainObject(source) && fields.every(k => source[k] === scope[k])

// executions: complete scoped small_apply/succeeded DB rows, each joined to its
// reconstructed execution.intent using the same read as readExecutionForRecovery.
// Never select only the most recent batch or accept a receipt from a caller.
function resolveSelectedOriginalReceipt(input = {}) {
  const { scope, existingRows, hold, externalSystemId, executions, template } = input ?? {}
  if (!fields.every(k => text(scope?.[k])) || !text(externalSystemId) || !Array.isArray(existingRows)
    || !Array.isArray(executions) || !isPlainObject(hold?.detail)) return refuse('INPUT_INVALID')
  const { recordId, recordVersion, key } = hold.detail
  if (!isPlainObject(hold) || !text(key) || key.startsWith('split:') || key.startsWith('manual:') || !text(recordId)
    || !Number.isSafeInteger(recordVersion) || recordVersion < 1 || hold.kind !== 'content_change'
    || hold.subject?.recordId !== recordId || hold.fingerprint !== holdFingerprint(hold)
    || fields.some(k => k in hold && hold[k] !== scope[k])) return refuse('HOLD_UNBOUND')
  const rows = existingRows.filter(row => recordRefOf(row)?.id === recordId || row?.idempotencyKey === key)
  const row = rows[0]
  const ref = recordRefOf(row)
  if (rows.length !== 1 || ref?.id !== recordId || ref.version !== recordVersion || row.idempotencyKey !== key
    || row.projectNo !== scope.projectNo || row.active !== true || !text(row.lastPlmRefreshRunId)
    || !text(row.lastPlmRefreshAt)) return refuse('RECORD_UNBOUND')
  const id = intentKeyDigest(key)
  let receipt
  for (const execution of executions) {
    if (!isPlainObject(execution) || !text(execution.id) || execution.tenant_id !== scope.tenantId || execution.project_no !== scope.projectNo
      || execution.sheet_id !== scope.sheetId || ('registration_id' in execution && execution.registration_id !== scope.registrationId)
      || execution.status !== 'succeeded' || execution.lane !== 'small_apply'
      || !isPlainObject(execution.bom_review_receipts)) return refuse('EXECUTION_UNVERIFIED')
    for (const [ruleKey, candidate] of Object.entries(execution.bom_review_receipts)) {
      if (candidate?.recordId !== recordId || candidate.runId !== row.lastPlmRefreshRunId
        || candidate.writtenAt !== row.lastPlmRefreshAt) continue
      const { intent } = execution
      if (!isOriginalBomReviewKey(ruleKey, key) || !isPlainObject(candidate) || candidate.externalSystemId !== externalSystemId
        || !digest(candidate.sourceContentDigest)
        || !text(execution.plan_digest) || !intent || intent.digest !== execution.intent_digest
        || intent.version !== execution.intent_version || intent.entryCount !== execution.intent_entry_count) {
        return refuse('EXECUTION_UNVERIFIED')
      }
      try {
        assertExecutionIntent(intent, { planDigest: execution.plan_digest })
        const entries = intent.chunks.flatMap(chunk => chunk.entries.filter(entry => entry.k === id))
        if (!entries.length) continue // unchanged/skip has no write entry
        const [entry] = entries
        if (receipt || entries.length !== 1 || !['a', 'u'].includes(entry.d) || (entry.d === 'u'
          && (entry.r !== recordId || entry.v >= recordVersion))) return refuse('EXECUTION_UNVERIFIED')
        const observation = classifyExecutionIntent({ chunks: intent.chunks, rows, template })
        const matches = observation.classes.filter(item => item.i === entry.i)
        if (matches.length !== 1 || matches[0].cls !== 'landed') return refuse('EXECUTION_UNVERIFIED')
        receipt = candidate
      } catch { return refuse('EXECUTION_UNVERIFIED') }
    }
  }
  return receipt ? { ok: true, bomReviewReceipt: receipt } : refuse('ORIGINAL_RECEIPT_MISSING')
}

// archives are verified readWithin outputs for this registration, using the same action.
function resolveSelectedOriginalSource(input = {}) {
  const result = resolveSelectedOriginalReceipt(input)
  if (!result.ok) return result
  const { scope, existingRows, hold, archives, source } = input
  const { bomReviewReceipt: receipt } = result
  const { key, recordId } = hold.detail
  if (!Array.isArray(archives) || !scoped(scope, source) || !source.line) return refuse('INPUT_INVALID')
  const matches = archives.filter(archive => archive?.sourceContentDigest === receipt.sourceContentDigest)
  const archive = matches[0]
  if (matches.length !== 1 || !(archive.sourcesByKey instanceof Map) || !(archive.sourcesByLineId instanceof Map)
    || ('registrationId' in archive && archive.registrationId !== scope.registrationId)) return refuse('ORIGINAL_ARCHIVE_UNVERIFIED')
  const prior = archive.sourcesByKey.get(key)
  if (!scoped(scope, prior) || !prior.line || !text(prior.snapshotBatchId) || !text(prior.snapshotLineId)
    || !Number.isSafeInteger(source.snapshotVersion) || archive.sourcesByLineId.get(prior.snapshotLineId) !== prior
    || archive.snapshotBatch?.snapshotBatchId !== prior.snapshotBatchId || archive.snapshotBatch.snapshotVersion !== prior.snapshotVersion
    || prior.snapshotBatchId === source.snapshotBatchId || !(prior.snapshotVersion < source.snapshotVersion)
    || prior.line.pathKey !== source.line.pathKey || prior.occurrence?.sourceLineId !== source.occurrence?.sourceLineId
    || prior.occurrence?.sourceLineConfig !== source.occurrence?.sourceLineConfig) return refuse('ORIGINAL_ARCHIVE_UNVERIFIED')
  const row = existingRows.find(item => recordRefOf(item)?.id === recordId)
  if (row.totalQuantity !== prior.line.totalQuantity || row.componentSpec !== prior.line.spec
    || receipt.sourceLineId !== prior.occurrence?.sourceLineId || receipt.sourceLineConfig !== prior.occurrence?.sourceLineConfig
    || receipt.idempotencyKey !== prior.occurrence?.idempotencyKey) return refuse('ORIGINAL_ARCHIVE_UNVERIFIED')
  const originalSource = prior
  // Validate prior occurrence, design unit and material identity with the same planner
  // as the subsequent demand assembly. This local label never establishes a demand id.
  const demandId = 'original-proof'
  const binding = { ...scope, recordId, row, idempotencyKey: key, demandId, designUnit: prior.line.designUnit }
  if (prior.occurrence) {
    const { sourceLineId, sourceLineConfig, runId, writtenAt } = receipt
    Object.assign(binding, { sourceLineId, sourceLineConfig, runId, writtenAt })
  }
  const proof = resolveSelectedDemandCandidates({ scope, source: originalSource, receipts: [], sources: [],
    demands: [{ demandId, activeRecordCount: 1, rows: [binding] }] })
  return proof.ok ? { ...result, originalSource } : proof
}

module.exports = { resolveSelectedOriginalReceipt, resolveSelectedOriginalSource }

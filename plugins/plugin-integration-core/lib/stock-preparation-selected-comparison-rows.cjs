'use strict'

// projectSelectedComparisonRows({ scope, existingRows, appendReceipts, holdReceipts, sources })
// Inputs mirror assembleSelectedRuntimeDemands: complete registered project read, native
// {ok:true, receipts} and links, and one verified historical source per receipt. Supply the
// historical source's sourceContentDigest (bundle.sourceContentDigest) when available.
// Returns {ok:true, comparisonRows, canApply:false} or {ok:false, code}. Compare only.
// Run projectSelectedHolds on the resulting fresh planner holds using the CURRENT physical
// snapshot identity, exact sourceContentDigest and sourceLineByFingerprint, never stale links.

const { createHash } = require('node:crypto')
const { isPlainObject, isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { __internals: { isForeignExistingRow } } = require('./stock-preparation-conflict-planner.cjs')
const { recordRefOf, pathTokensOf, __internals: { expectedKeyForTokens } } = require('./stock-preparation-continuation-pairing.cjs')
const { replaySelectedReductionHistory } = require('./stock-preparation-selected-reduction-history.cjs')
const { indexSelectedAppendReceipts } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { EXISTING_ROWS_MANUAL_PREFIX } = require('./stock-preparation-manual-rows.cjs')

const ambiguous = Symbol.for('metasheet.stock-preparation.existingRow.ambiguousFields')
const scopeKeys = ['tenantId', 'projectNo', 'sheetId', 'registrationId']
const present = value => typeof value === 'string' && !!value && value === value.trim() && !value.includes('\0')
const positive = value => Number.isSafeInteger(value) && value > 0
const sourceKey = (batch, line) => JSON.stringify([batch, line])
const reject = () => ({ ok: false, code: 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED' })

function positionOf(projectNo, source) {
  const path = source.occurrence?.path ?? source.line.pathKey
  const tokens = pathTokensOf({ path })
  if (!tokens || tokens.length < 2 || JSON.stringify(tokens) !== path || !tokens.every(present)
    || new Set(tokens).size !== tokens.length) return null
  return { path, tokens, key: source.occurrence?.idempotencyKey ?? expectedKeyForTokens(projectNo, tokens) }
}

// The host has already matched the creation revision against the current physical row.
// Rejoin that exact version to the planner read. A manual fill may have advanced it.
function matchesSplit(row, proof, source, position) {
  const { line } = source
  const { path, tokens } = position
  return !isForeignExistingRow(row) && row.active === true && row.idempotencyKey === proof.recordKey
    && row.lastPlmRefreshRunId === proof.operationId && row.totalQuantity === proof.quantity
    && row.path === path && row.componentSourceId === tokens.at(-1) && row.parentSourceId === tokens.at(-2)
    && (row.depth === undefined || row.depth === tokens.length - 1)
    && row.componentCode === line.childDrawingNo && row.sourceVersion === line.childVersion && row.componentSpec === line.spec
    && (row.componentName ?? null) === (line.childName ?? null) && (row.material ?? null) === (line.material ?? null)
    && (row.designUnit === undefined || row.designUnit === proof.designUnit)
}

function projectSelectedComparisonRows(input = {}) {
  if (!isPlainObject(input)) return reject()
  const { scope, existingRows, appendReceipts, holdReceipts, sources } = input
  const members = appendReceipts?.receipts
  const inScope = item => isPlainObject(item) && scopeKeys.every(key => item[key] === scope[key])
  if (!scopeKeys.every(key => present(scope?.[key])) || !isValidStockPrepProjectNo(scope.projectNo)
    || !Array.isArray(existingRows) || !Array.isArray(holdReceipts) || !Array.isArray(sources)
    || appendReceipts?.ok !== true || !Array.isArray(members) || members.length !== sources.length
    || members.length !== holdReceipts.length || !members.every(inScope) || !holdReceipts.every(inScope)
    || !sources.every(inScope)) return reject()

  const replay = replaySelectedReductionHistory(input)
  if (!replay) return reject()
  const initial = new Map(replay.initialRows.map(row => [recordRefOf(row)?.id, row]))
  const archives = new Map(sources.map(source => [sourceKey(source.snapshotBatchId, source.snapshotLineId), source]))
  const links = new Map(holdReceipts.map(link => [link.operationId, link]))
  if (links.size !== members.length || archives.size !== members.length
    || new Set(holdReceipts.map(link => link.holdId)).size !== members.length) return reject()
  const history = []
  for (const member of members) {
    const source = archives.get(sourceKey(member.sourceBatchId, member.sourceLineId))
    const link = links.get(member.operationId)
    if (!source || !link || !present(member.priorDemandId) || !present(link.holdId) || !present(link.priorRecordId) || !positive(link.priorRecordVersion)
      || !present(link.holdFingerprint) || !present(link.sourceContentDigest)
      || (source.sourceContentDigest !== undefined && source.sourceContentDigest !== link.sourceContentDigest)
      || ['recordId', 'recordVersion', 'sourceBatchId', 'sourceVersion', 'sourceLineId'].some(k => link[k] !== member[k])) return reject()
    history.push({ ...source, demandId: member.priorDemandId })
  }
  const proofs = indexSelectedAppendReceipts({ scope, registrationId: scope.registrationId, receipts: members, sources: history })
  if (proofs.size !== members.length) return reject()

  const comparisonRows = []
  const rows = new Map()
  for (const row of existingRows) {
    const ref = recordRefOf(row)
    if (!isPlainObject(row) || row.projectNo !== scope.projectNo || row[ambiguous]
      || !present(ref?.id) || !positive(ref.version) || rows.has(ref.id)) return reject()
    rows.set(ref.id, row)
    const proof = proofs.get(ref.id)
    if (proof) {
      if (proof.currentVersion !== ref.version) return reject()
    } else {
      if (typeof row.idempotencyKey === 'string' && row.idempotencyKey.trimStart().startsWith('split:')) return reject()
      comparisonRows.push(row)
    }
  }
  // The hold always names the original stock row. An independent group's
  // quantities come exclusively from its own immutable create and supplements.
  // Process receipt versions, never the incidental order of the query or rows.
  const independent = new Map()
  const originals = new Map()
  const byKey = new Map()
  for (const row of comparisonRows) {
    byKey.set(row.idempotencyKey, byKey.has(row.idempotencyKey) ? null : row)
  }
  for (const proof of [...proofs.values()].sort((a, b) => a.sourceVersion - b.sourceVersion)) {
    const row = rows.get(proof.recordId)
    const source = archives.get(sourceKey(proof.sourceBatchId, proof.sourceLineId))
    const position = positionOf(scope.projectNo, source)
    if (!row || !position || !matchesSplit(initial.get(proof.recordId), proof, source, position)) return reject()
    const link = links.get(proof.operationId)
    const parent = rows.get(link.priorRecordId)
    if (!parent || parent.active !== true || isForeignExistingRow(parent) || parent.path !== position.path
      || recordRefOf(parent).version < link.priorRecordVersion) return reject()
    const previous = proofs.get(link.priorRecordId)
    if (previous) {
      if (previous.sourceVersion >= proof.sourceVersion || previous.demandId !== proof.priorDemandId) return reject()
      const origin = archives.get(sourceKey(previous.sourceBatchId, previous.sourceLineId))
      if (origin.line.pathKey !== source.line.pathKey || origin.occurrence?.sourceLineId !== source.occurrence?.sourceLineId
        || origin.occurrence?.sourceLineConfig !== source.occurrence?.sourceLineConfig) return reject()
    } else if (parent.idempotencyKey !== position.key || byKey.get(position.key) !== parent) return reject()

    const alternate = proof.priorDemandId.startsWith('demand:v1:')
    if (alternate) {
      const prior = independent.get(proof.priorDemandId)
      if (!prior || previous || proof.mode !== 'supplement' || proof.demandId !== proof.priorDemandId
        || source.occurrence || prior.source.occurrence || parent !== prior.parent
        || !present(source.sourceContentDigest) || !present(prior.source.sourceContentDigest)
        || prior.source.line.pathKey !== source.line.pathKey || prior.source.line.spec !== source.line.spec
        || ['childDrawingNo', 'childName', 'childVersion', 'material', 'designUnit'].some(key =>
          (prior.source.line[key] ?? null) !== (source.line[key] ?? null))
        || prior.total + proof.quantity !== proof.sourceQuantity
        || parent.componentSourceId !== position.tokens.at(-1) || parent.parentSourceId !== position.tokens.at(-2)
        || parent.componentCode !== row.componentCode || parent.sourceVersion !== row.sourceVersion
        || (parent.depth !== undefined && parent.depth !== position.tokens.length - 1)) return reject()
      prior.total = proof.sourceQuantity
    }
    if (!previous) {
      const last = originals.get(position.key)
      if (last && (last.sourceVersion >= proof.sourceVersion || last.anchorVersion > link.priorRecordVersion
        || last.batches.has(proof.sourceBatchId) || (!alternate && last.demandId !== proof.priorDemandId))) return reject()
      if (!last && proof.priorDemandId.startsWith('original:v1:')) {
        const digest = createHash('sha256').update(JSON.stringify([
          ...scopeKeys.map(k => scope[k]), position.key, link.priorRecordId,
        ])).digest('hex')
        if (proof.priorDemandId !== 'original:v1:' + digest) return reject()
      }
      const batches = last?.batches ?? new Set()
      batches.add(proof.sourceBatchId)
      originals.set(position.key, { demandId: last?.demandId ?? proof.priorDemandId,
        sourceVersion: proof.sourceVersion, anchorVersion: link.priorRecordVersion, batches })
      if (proof.mode === 'independent') {
        if (independent.has(proof.demandId)) return reject()
        independent.set(proof.demandId, { source, parent, total: proof.quantity })
      }
    }
  }
  // Preserve the collector's non-enumerable side channel and every original row by reference.
  const manual = Object.getOwnPropertyDescriptor(existingRows, EXISTING_ROWS_MANUAL_PREFIX)
  if (manual) Object.defineProperty(comparisonRows, EXISTING_ROWS_MANUAL_PREFIX, manual)
  return { ok: true, comparisonRows, canApply: false }
}

module.exports = { projectSelectedComparisonRows }

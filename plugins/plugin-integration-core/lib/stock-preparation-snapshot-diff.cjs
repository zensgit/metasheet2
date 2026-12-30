'use strict'

const crypto = require('node:crypto')
const { __internals: { makeIdempotencyKey, makePath } } = require('./stock-preparation-bom-expansion.cjs')
const { onlyTotalInFingerprintChanged } = require('./stock-preparation-expansion-snapshot-mapper.cjs')
const { isRounding, isRoundedTotal } = require('./stock-preparation-quantity.cjs')

const DIFF_TYPES = Object.freeze({
  ADDED: 'added',
  REMOVED: 'removed',
  CHANGED: 'changed',
  UNCHANGED: 'unchanged',
  HELD: 'held',
})

const CHANGE_TYPES = Object.freeze({
  ADDED: 'added',
  REMOVED: 'removed',
  QUANTITY_CHANGED: 'quantity_changed',
  UNIT_CHANGED: 'unit_changed',
  VERSION_CHANGED: 'version_changed',
  PATH_CHANGED: 'path_changed',
  PARENT_CHANGED: 'parent_changed',
  // Fingerprint decomposition (docs/development/platform-overall-design/stock-prep-change-adjudication-
  // 20260901.md): an in-place material substitution / component-code swap at unchanged
  // path/parent/version used to surface only as the opaque source_fingerprint_changed. For 备料 those
  // are exactly the changes a reviewer must see by name.
  MATERIAL_CHANGED: 'material_changed',
  COMPONENT_CODE_CHANGED: 'component_code_changed',
  SPEC_CHANGED: 'spec_changed', // Read-only annotation with no effect on sync holds.
  SOURCE_FINGERPRINT_CHANGED: 'source_fingerprint_changed',
  INVALID_QTY: 'invalid_qty',
  MISSING_CHILD_BOM: 'missing_child_bom',
  DUPLICATE_PATH_KEY: 'duplicate_path_key',
  MISSING_PATH_KEY: 'missing_path_key',
})

const REVIEW_STATUSES = Object.freeze({
  READY: 'ready',
  HELD: 'held',
})

const BLOCKING_CHANGE_TYPES = Object.freeze([
  CHANGE_TYPES.ADDED,
  CHANGE_TYPES.REMOVED,
  CHANGE_TYPES.QUANTITY_CHANGED,
  CHANGE_TYPES.UNIT_CHANGED,
  CHANGE_TYPES.VERSION_CHANGED,
  CHANGE_TYPES.PATH_CHANGED,
  CHANGE_TYPES.PARENT_CHANGED,
  CHANGE_TYPES.MATERIAL_CHANGED,
  CHANGE_TYPES.COMPONENT_CODE_CHANGED,
  CHANGE_TYPES.SOURCE_FINGERPRINT_CHANGED,
  CHANGE_TYPES.INVALID_QTY,
  CHANGE_TYPES.MISSING_CHILD_BOM,
  CHANGE_TYPES.DUPLICATE_PATH_KEY,
  CHANGE_TYPES.MISSING_PATH_KEY,
])

class StockPreparationSnapshotDiffError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StockPreparationSnapshotDiffError'
    this.details = details
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requiredString(value, field) {
  const normalized = optionalString(value)
  if (!normalized) {
    throw new StockPreparationSnapshotDiffError(`${field} is required`, { field })
  }
  return normalized
}

function asArray(value, field) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new StockPreparationSnapshotDiffError(`${field} must be an array`, { field })
  }
  return value
}

function stableHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
}

function stableDiffId(previousSnapshotBatchId, currentSnapshotBatchId, key) {
  return `stockprep_diff_${stableHash(`${previousSnapshotBatchId}|${currentSnapshotBatchId}|${key}`)}`
}

function stableFingerprint(value) {
  return `sha16:${stableHash(value)}`
}

function numberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function normalizedComparable(value) {
  if (value === undefined) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
  }
  return value
}

function sameText(left, right) {
  const a = optionalString(left)
  const b = optionalString(right)
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.toLowerCase() === b.toLowerCase()
}

function sameValue(left, right) {
  return normalizedComparable(left) === normalizedComparable(right)
}

function quantityChanged(previous, current) {
  const left = numberOrNull(previous && previous.designQty)
  const right = numberOrNull(current && current.designQty)
  if (left === null && right === null) return false
  return left !== right
}

// BACKWARD COMPATIBILITY: `material` only became a persisted snapshot-line field with the fingerprint
// decomposition — batches persisted earlier carry NO material field. Compare ONLY when BOTH sides carry
// a value; a one-sided material must never surface as a spurious substitution, and that dimension keeps
// today's sourceFingerprint fallback (material stays inside the hash either way).
function materialChanged(previous, current) {
  const left = optionalString(previous && previous.material)
  const right = optionalString(current && current.material)
  if (left === null || right === null) return false
  return left.toLowerCase() !== right.toLowerCase()
}

function currentHasInvalidQty(current) {
  const qty = numberOrNull(current && current.designQty)
  return qty === null || qty <= 0
}

function currentHasMissingChildBom(current) {
  return current && (current.missingChildBom === true || current.lineStatus === CHANGE_TYPES.MISSING_CHILD_BOM)
}

function snapshotPathKey(row) {
  return optionalString(row && row.pathKey)
}

function snapshotLineId(row) {
  return optionalString(row && row.snapshotLineId)
}

function identityKey(row) {
  const childDrawingNo = optionalString(row && row.childDrawingNo)
  const childVersion = optionalString(row && row.childVersion) || ''
  if (!childDrawingNo) return null
  return `${childDrawingNo.toLowerCase()}|${childVersion.toLowerCase()}`
}

function normalizeRows(rows, field) {
  return asArray(rows, field).map((row, index) => {
    if (!isPlainObject(row)) {
      throw new StockPreparationSnapshotDiffError(`${field}[${index}] must be an object`, { field: `${field}[${index}]` })
    }
    return { ...row }
  })
}

function groupBy(rows, picker) {
  const keyed = new Map()
  const missing = []
  for (const row of rows) {
    const key = picker(row)
    if (!key) {
      missing.push(row)
      continue
    }
    const group = keyed.get(key) || []
    group.push(row)
    keyed.set(key, group)
  }
  return { keyed, missing }
}

function singletons(grouped) {
  const out = new Map()
  for (const [key, rows] of grouped.entries()) {
    if (rows.length === 1) out.set(key, rows[0])
  }
  return out
}

function duplicateKeys(grouped) {
  return Array.from(grouped.entries()).filter(([, rows]) => rows.length > 1)
}

function increment(out, key) {
  out[key] = (out[key] || 0) + 1
}

function compareMatchedRows(previous, current) {
  const changeTypes = []
  if (quantityChanged(previous, current)) changeTypes.push(CHANGE_TYPES.QUANTITY_CHANGED)
  if (!sameText(previous.designUnit, current.designUnit)) changeTypes.push(CHANGE_TYPES.UNIT_CHANGED)
  if (!sameText(previous.childVersion, current.childVersion)) changeTypes.push(CHANGE_TYPES.VERSION_CHANGED)
  if (!sameText(previous.pathKey, current.pathKey)) changeTypes.push(CHANGE_TYPES.PATH_CHANGED)
  if (!sameText(previous.parentDrawingNo, current.parentDrawingNo) || !sameText(previous.parentVersion, current.parentVersion)) {
    changeTypes.push(CHANGE_TYPES.PARENT_CHANGED)
  }
  // childDrawingNo has been persisted on snapshot lines all along (expansion-snapshot-mapper
  // toSnapshotLine) but was never compared first-class — a same-position component-code swap hid
  // inside the fingerprint. Identity-matched rows share childDrawingNo by construction, so this only
  // fires on path-matched rows, which is exactly the in-place swap.
  if (!sameText(previous.childDrawingNo, current.childDrawingNo)) {
    changeTypes.push(CHANGE_TYPES.COMPONENT_CODE_CHANGED)
  }
  if (materialChanged(previous, current)) changeTypes.push(CHANGE_TYPES.MATERIAL_CHANGED)
  if (!sameValue(previous.sourceFingerprint, current.sourceFingerprint)) {
    changeTypes.push(CHANGE_TYPES.SOURCE_FINGERPRINT_CHANGED)
  }
  if (currentHasInvalidQty(current)) changeTypes.push(CHANGE_TYPES.INVALID_QTY)
  if (currentHasMissingChildBom(current)) changeTypes.push(CHANGE_TYPES.MISSING_CHILD_BOM)
  return Array.from(new Set(changeTypes))
}

function reviewStatusForChangeTypes(changeTypes) {
  return changeTypes.some((changeType) => BLOCKING_CHANGE_TYPES.includes(changeType))
    ? REVIEW_STATUSES.HELD
    : REVIEW_STATUSES.READY
}

function makeDiff({
  previousSnapshotBatchId,
  currentSnapshotBatchId,
  key,
  diffType,
  previousLine,
  currentLine,
  changeTypes,
  reason,
  rowCount,
}) {
  const uniqueChangeTypes = Array.from(new Set(changeTypes))
  const reviewStatus = reviewStatusForChangeTypes(uniqueChangeTypes)
  return {
    diffId: stableDiffId(previousSnapshotBatchId, currentSnapshotBatchId, key),
    diffType,
    reviewStatus,
    changeTypes: uniqueChangeTypes,
    previousSnapshotLineId: snapshotLineId(previousLine),
    currentSnapshotLineId: snapshotLineId(currentLine),
    keyFingerprint: stableFingerprint(key),
    previousPathKeyFingerprint: previousLine && snapshotPathKey(previousLine) ? stableFingerprint(snapshotPathKey(previousLine)) : undefined,
    currentPathKeyFingerprint: currentLine && snapshotPathKey(currentLine) ? stableFingerprint(snapshotPathKey(currentLine)) : undefined,
    reason,
    rowCount,
  }
}

function addMissingKeyDiffs({
  diffs,
  rows,
  previousSnapshotBatchId,
  currentSnapshotBatchId,
  side,
}) {
  for (const [index, row] of rows.entries()) {
    diffs.push(makeDiff({
      previousSnapshotBatchId,
      currentSnapshotBatchId,
      key: `${side}|missing-path-key|${index}|${snapshotLineId(row) || 'unknown'}`,
      diffType: DIFF_TYPES.HELD,
      previousLine: side === 'previous' ? row : undefined,
      currentLine: side === 'current' ? row : undefined,
      changeTypes: [CHANGE_TYPES.MISSING_PATH_KEY],
      reason: `${side}_missing_path_key`,
      rowCount: 1,
    }))
  }
}

function addDuplicateKeyDiffs({
  diffs,
  groups,
  previousSnapshotBatchId,
  currentSnapshotBatchId,
  side,
}) {
  for (const [key, rows] of groups) {
    diffs.push(makeDiff({
      previousSnapshotBatchId,
      currentSnapshotBatchId,
      key: `${side}|duplicate-path-key|${key}`,
      diffType: DIFF_TYPES.HELD,
      changeTypes: [CHANGE_TYPES.DUPLICATE_PATH_KEY],
      reason: `${side}_duplicate_path_key`,
      rowCount: rows.length,
    }))
  }
}

function summarizeBy(rows, field) {
  const out = {}
  for (const row of rows) {
    const key = optionalString(row && row[field]) || 'unknown'
    increment(out, key)
  }
  return out
}

function summarizeChangeTypes(rows) {
  const out = {}
  for (const row of rows) {
    for (const changeType of row.changeTypes || []) increment(out, changeType)
  }
  return out
}

function buildValuesFreeEvidence(input, diffs) {
  return {
    input: {
      previousLines: input.previousLines.length,
      currentLines: input.currentLines.length,
      previousSnapshotBatchIdPresent: Boolean(input.previousSnapshotBatchId),
      currentSnapshotBatchIdPresent: Boolean(input.currentSnapshotBatchId),
    },
    result: {
      diffs: diffs.length,
      byDiffType: summarizeBy(diffs, 'diffType'),
      byReviewStatus: summarizeBy(diffs, 'reviewStatus'),
      byChangeType: summarizeChangeTypes(diffs),
      heldCount: diffs.filter((diff) => diff.reviewStatus === REVIEW_STATUSES.HELD).length,
      readyCount: diffs.filter((diff) => diff.reviewStatus === REVIEW_STATUSES.READY).length,
    },
    valuesFree: true,
  }
}

function normalizeInput(input = {}) {
  return {
    previousSnapshotBatchId: requiredString(input.previousSnapshotBatchId, 'previousSnapshotBatchId'),
    currentSnapshotBatchId: requiredString(input.currentSnapshotBatchId, 'currentSnapshotBatchId'),
    runId: optionalString(input.runId) || null,
    previousLines: normalizeRows(input.previousLines, 'previousLines'),
    currentLines: normalizeRows(input.currentLines, 'currentLines'),
  }
}

function storedTextChanged(left, right) {
  const before = optionalString(left)
  const after = optionalString(right)
  return before !== null && after !== null && before !== after
}

// The sync run freezes byChangeType in resultShape for exact replay. Only the read views
// reconcile a binary rollup, and only on a unique path with the same factors in both batches.
function previousForReview(previous, current, previousByPath, currentByPath) {
  const before = numberOrNull(previous.totalQuantity)
  const after = numberOrNull(current.totalQuantity)
  if (before === null || after === null || before === after || !isRounding(before, after)) return previous
  let key
  try { key = JSON.parse(current.pathKey) } catch { return previous }
  const tokens = isPlainObject(key) ? key.path : key
  if (!Array.isArray(tokens) || tokens.length < 2 || !tokens.every(part => typeof part === 'string' && part)) return previous
  const configs = key.relationshipConfigs
  if (isPlainObject(key) && (typeof key.projectNo !== 'string' || !Array.isArray(configs) || configs.length !== tokens.length - 1
    || !configs.every(config => typeof config === 'string' && config))) return previous
  const factors = []
  for (let i = 0; i < tokens.length; i++) {
    const path = tokens.slice(0, i + 1)
    // Even in a relationship batch the root is an ordinary part path.
    const position = configs && i > 0
      ? makeIdempotencyKey(key.projectNo, tokens[i], tokens[i - 1], path, configs.slice(0, i))
      : makePath(path)
    if (i === tokens.length - 1 && position !== current.pathKey) return previous
    const factor = numberOrNull(previousByPath.get(position)?.designQty)
    if (factor === null || factor !== numberOrNull(currentByPath.get(position)?.designQty)) return previous
    factors.push(factor)
  }
  if (!isRoundedTotal(before, after, factors)) return previous
  const adjusted = { ...previous, totalQuantity: current.totalQuantity }
  if (!configs && onlyTotalInFingerprintChanged(previous, current, tokens)) adjusted.sourceFingerprint = current.sourceFingerprint
  return adjusted
}

// Add the read-only labels after makeDiff has fixed the held/ready verdict.
function makeReviewDiff(input, compareSpecs) {
  const diff = makeDiff(input)
  // Keep legacy clients on their original row and rollup counts. Only the negotiated
  // read projection distinguishes case-sensitive units (mg vs Mg) missed by sync.
  if (compareSpecs && !input.ambiguousMove) {
    const { previousLine, currentLine } = input
    if (!diff.changeTypes.includes(CHANGE_TYPES.UNIT_CHANGED) && storedTextChanged(previousLine.designUnit, currentLine.designUnit)) {
      diff.changeTypes.push(CHANGE_TYPES.UNIT_CHANGED)
    }
    // A path can also match a replacement component. Compare specs only for the same known drawing.
    if (optionalString(previousLine.childDrawingNo) && sameText(previousLine.childDrawingNo, currentLine.childDrawingNo)
      && storedTextChanged(previousLine.spec, currentLine.spec)) {
      diff.changeTypes.push(CHANGE_TYPES.SPEC_CHANGED)
    }
    if (diff.diffType === DIFF_TYPES.UNCHANGED && diff.changeTypes.length) {
      diff.diffType = DIFF_TYPES.CHANGED
      diff.reason = 'matched_path_changed'
    }
  }
  // A rollup alone still cannot promote an unchanged pair. Include it alongside other changes.
  if (diff.diffType !== DIFF_TYPES.CHANGED || diff.changeTypes.includes(CHANGE_TYPES.QUANTITY_CHANGED)) return diff
  const previousTotal = numberOrNull(input.previousLine.totalQuantity)
  const currentTotal = numberOrNull(input.currentLine.totalQuantity)
  if (previousTotal !== null && currentTotal !== null && previousTotal !== currentTotal) {
    diff.changeTypes.unshift(CHANGE_TYPES.QUANTITY_CHANGED)
  }
  return diff
}

function addMatchedByPathDiffs({
  diffs,
  makeMatchedDiff,
  forReview,
  previousByPath,
  currentByPath,
  consumedPrevious,
  consumedCurrent,
  previousSnapshotBatchId,
  currentSnapshotBatchId,
}) {
  for (const [key, previous] of previousByPath.entries()) {
    const currentLine = currentByPath.get(key)
    if (!currentLine) continue
    consumedPrevious.add(previous)
    consumedCurrent.add(currentLine)
    const previousLine = forReview ? previousForReview(previous, currentLine, previousByPath, currentByPath) : previous
    const changeTypes = compareMatchedRows(previousLine, currentLine)
    diffs.push(makeMatchedDiff({
      previousSnapshotBatchId,
      currentSnapshotBatchId,
      key: `path|${key}`,
      diffType: changeTypes.length ? DIFF_TYPES.CHANGED : DIFF_TYPES.UNCHANGED,
      previousLine,
      currentLine,
      changeTypes,
      reason: changeTypes.length ? 'matched_path_changed' : 'matched_path_unchanged',
      rowCount: 1,
    }))
  }
}

// Both parts can remain under the same drawing across revisions, including
// occurrences already paired by path. Other drawings can reuse their path tokens.
function distinctReviewParts({ previousLines, currentLines }) {
  const { pathTokensOf } = require('./stock-preparation-continuation-pairing.cjs')
  const partOf = line => {
    const path = snapshotPathKey(line)
    if (!path || (path[0] !== '[' && path[0] !== '{')) return null
    let key
    try { key = JSON.parse(path) } catch { return null }
    const tokens = pathTokensOf({ path: isPlainObject(key) ? key.path : key })
    const part = tokens?.at(-1)
    const drawing = optionalString(line.childDrawingNo)?.toLowerCase()
    return drawing && part && part.trim() === part ? JSON.stringify([drawing, part]) : null
  }
  let before, after
  return (previousLine, currentLine) => {
    const from = partOf(previousLine)
    const to = partOf(currentLine)
    if (!from || !to || from === to) return false
    before ??= new Set(previousLines.map(partOf))
    after ??= new Set(currentLines.map(partOf))
    return after.has(from) && before.has(to)
  }
}

function addMovedIdentityDiffs({
  diffs,
  makeMatchedDiff,
  ambiguousMoveKeys,
  distinctParts,
  unmatchedPrevious,
  unmatchedCurrent,
  consumedPrevious,
  consumedCurrent,
  previousSnapshotBatchId,
  currentSnapshotBatchId,
}) {
  const previousByIdentity = groupBy(unmatchedPrevious, identityKey)
  const currentByIdentity = groupBy(unmatchedCurrent, identityKey)
  const previousSingles = singletons(previousByIdentity.keyed)
  const currentSingles = singletons(currentByIdentity.keyed)
  for (const [key, previousLine] of previousSingles.entries()) {
    const currentLine = currentSingles.get(key)
    if (!currentLine) continue
    if (distinctParts && (ambiguousMoveKeys.has(key) || distinctParts(previousLine, currentLine))) continue
    consumedPrevious.add(previousLine)
    consumedCurrent.add(currentLine)
    const changeTypes = compareMatchedRows(previousLine, currentLine)
    if (!changeTypes.includes(CHANGE_TYPES.PATH_CHANGED)) changeTypes.push(CHANGE_TYPES.PATH_CHANGED)
    diffs.push(makeMatchedDiff({
      previousSnapshotBatchId,
      currentSnapshotBatchId,
      key: `identity|${key}`,
      diffType: DIFF_TYPES.CHANGED,
      ambiguousMove: ambiguousMoveKeys?.has(key),
      previousLine,
      currentLine,
      changeTypes,
      reason: 'matched_identity_path_or_parent_changed',
      rowCount: 1,
    }))
  }
}

function addAddedRemovedDiffs({
  diffs,
  previousLines,
  currentLines,
  consumedPrevious,
  consumedCurrent,
  previousSnapshotBatchId,
  currentSnapshotBatchId,
}) {
  for (const previousLine of previousLines) {
    if (consumedPrevious.has(previousLine)) continue
    const key = snapshotPathKey(previousLine) || snapshotLineId(previousLine) || stableHash(JSON.stringify(previousLine))
    diffs.push(makeDiff({
      previousSnapshotBatchId,
      currentSnapshotBatchId,
      key: `removed|${key}`,
      diffType: DIFF_TYPES.REMOVED,
      previousLine,
      changeTypes: [CHANGE_TYPES.REMOVED],
      reason: 'missing_from_current_snapshot',
      rowCount: 1,
    }))
  }
  for (const currentLine of currentLines) {
    if (consumedCurrent.has(currentLine)) continue
    const changeTypes = [CHANGE_TYPES.ADDED]
    if (currentHasInvalidQty(currentLine)) changeTypes.push(CHANGE_TYPES.INVALID_QTY)
    if (currentHasMissingChildBom(currentLine)) changeTypes.push(CHANGE_TYPES.MISSING_CHILD_BOM)
    const key = snapshotPathKey(currentLine) || snapshotLineId(currentLine) || stableHash(JSON.stringify(currentLine))
    diffs.push(makeDiff({
      previousSnapshotBatchId,
      currentSnapshotBatchId,
      key: `added|${key}`,
      diffType: DIFF_TYPES.ADDED,
      currentLine,
      changeTypes,
      reason: 'new_in_current_snapshot',
      rowCount: 1,
    }))
  }
}

function planBomSnapshotDiff(input = {}) {
  return buildSnapshotDiff(input)
}

function planBomSnapshotDiffForReview(input = {}, { compareSpecs = true } = {}) {
  return buildSnapshotDiff(input, { reviewTarget: 'admin', compareSpecs })
}

// The project page's compatibility counts still hold a possible move as one row.
function planProjectSnapshotDiffForReview(input = {}) {
  return buildSnapshotDiff(input, { reviewTarget: 'project', compareSpecs: true })
}

function buildSnapshotDiff(input, { reviewTarget, compareSpecs = false } = {}) {
  const makeMatchedDiff = reviewTarget ? pair => makeReviewDiff(pair, compareSpecs) : makeDiff
  const normalized = normalizeInput(input)
  const previousPathGroups = groupBy(normalized.previousLines, snapshotPathKey)
  const currentPathGroups = groupBy(normalized.currentLines, snapshotPathKey)
  const duplicatePreviousPathKeys = new Set(duplicateKeys(previousPathGroups.keyed).map(([key]) => key))
  const duplicateCurrentPathKeys = new Set(duplicateKeys(currentPathGroups.keyed).map(([key]) => key))
  const previousSingles = singletons(previousPathGroups.keyed)
  const currentSingles = singletons(currentPathGroups.keyed)
  const diffs = []
  const consumedPrevious = new Set()
  const consumedCurrent = new Set()

  addMissingKeyDiffs({
    diffs,
    rows: previousPathGroups.missing,
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
    side: 'previous',
  })
  addMissingKeyDiffs({
    diffs,
    rows: currentPathGroups.missing,
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
    side: 'current',
  })
  addDuplicateKeyDiffs({
    diffs,
    groups: duplicateKeys(previousPathGroups.keyed),
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
    side: 'previous',
  })
  addDuplicateKeyDiffs({
    diffs,
    groups: duplicateKeys(currentPathGroups.keyed),
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
    side: 'current',
  })

  for (const key of duplicatePreviousPathKeys) {
    for (const row of previousPathGroups.keyed.get(key) || []) consumedPrevious.add(row)
  }
  for (const key of duplicateCurrentPathKeys) {
    for (const row of currentPathGroups.keyed.get(key) || []) consumedCurrent.add(row)
  }
  for (const row of previousPathGroups.missing) consumedPrevious.add(row)
  for (const row of currentPathGroups.missing) consumedCurrent.add(row)

  // A missing or duplicate path can hide a second candidate for the same move.
  // The admin comparison keeps the remaining rows separate in both spec modes.
  const ambiguousMoveKeys = reviewTarget
    ? new Set([...consumedPrevious, ...consumedCurrent].map(identityKey))
    : undefined

  addMatchedByPathDiffs({
    diffs,
    makeMatchedDiff,
    forReview: Boolean(reviewTarget),
    previousByPath: previousSingles,
    currentByPath: currentSingles,
    consumedPrevious,
    consumedCurrent,
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
  })

  addMovedIdentityDiffs({
    diffs,
    makeMatchedDiff,
    ambiguousMoveKeys,
    distinctParts: reviewTarget === 'admin' ? distinctReviewParts(normalized) : undefined,
    unmatchedPrevious: normalized.previousLines.filter((row) => !consumedPrevious.has(row)),
    unmatchedCurrent: normalized.currentLines.filter((row) => !consumedCurrent.has(row)),
    consumedPrevious,
    consumedCurrent,
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
  })

  addAddedRemovedDiffs({
    diffs,
    previousLines: normalized.previousLines,
    currentLines: normalized.currentLines,
    consumedPrevious,
    consumedCurrent,
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
  })

  diffs.sort((left, right) => left.diffId.localeCompare(right.diffId))

  return {
    valid: diffs.every((diff) => diff.reviewStatus === REVIEW_STATUSES.READY),
    status: diffs.some((diff) => diff.reviewStatus === REVIEW_STATUSES.HELD) ? 'held' : 'ready',
    runId: normalized.runId,
    previousSnapshotBatchId: normalized.previousSnapshotBatchId,
    currentSnapshotBatchId: normalized.currentSnapshotBatchId,
    diffs,
    evidence: buildValuesFreeEvidence(normalized, diffs),
  }
}

function summarizeSnapshotDiffForEvidence(plan = {}) {
  if (!isPlainObject(plan.evidence)) {
    return buildValuesFreeEvidence({ previousLines: [], currentLines: [] }, [])
  }
  return JSON.parse(JSON.stringify(plan.evidence))
}

module.exports = {
  DIFF_TYPES,
  CHANGE_TYPES,
  // The single held/ready policy for the sync plan. Read-only annotations never recompute it.
  BLOCKING_CHANGE_TYPES,
  REVIEW_STATUSES,
  StockPreparationSnapshotDiffError,
  planBomSnapshotDiff,
  planBomSnapshotDiffForReview,
  planProjectSnapshotDiffForReview,
  summarizeSnapshotDiffForEvidence,
  __internals: {
    compareMatchedRows,
    currentHasInvalidQty,
    currentHasMissingChildBom,
    identityKey,
    materialChanged,
    quantityChanged,
    snapshotPathKey,
    stableDiffId,
    stableFingerprint,
  },
}

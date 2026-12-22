'use strict'

// Pure, private planning only. A plan is neither an authorization nor a records API payload.
// The caller must resolve the active tenant/project/sheet registration, re-read under its
// write guard and re-plan before committing. Only decision may originate in a request.
//
// source: the server's confirmed demand binding and its immutable MVP snapshot line.
// matchCount counts candidates for that binding in the complete source read. activeRecordCount
// comes from the demand ledger, independently of the joined target rows. Neither a BOM path,
// a material number, a batch label nor a client selection establishes a demandId.
// For ordinary paths pass source.declaredUnit from the raw expansion. Only if absent may
// source.defaultDesignUnit be supported by a verified source.confirmedUnit (scope, exact
// snapshotBatchId, snapshotVersion and designUnit). Named positions check this at indexing.
//
// rows: one server-held binding per active record of this demand, joined to the original
// readExistingStockPreparationRows row. The binding supplies the exact key, unit and record id.
// For named positions, join the previous verified bomReviewReceipts entry to this binding
// (sourceLineId, sourceLineConfig, idempotencyKey, recordId, runId, writtenAt) and pass the
// current index entry as source.occurrence. The two pulls may have different quantities.
// Only the current server evidence index can attest a completed row or an exact
// unexecuted quantity. An open lifecycle, a cell or a handoff cannot do that.

const { selectedAppendLiveQuantity } = require('./stock-preparation-selected-reduction-history.cjs')
const { executionState } = require('./stock-preparation-selected-execution-evidence.cjs')
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isPlainObject, isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')
const { LINE_STATUSES, mapExpansionRowsToSnapshotLines } = require('./stock-preparation-expansion-snapshot-mapper.cjs')
const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')
const { __internals: { isForeignExistingRow, valuesEqualForTemplateField } } = require('./stock-preparation-conflict-planner.cjs')
const { pathTokensOf, recordRefOf, __internals: { expectedKeyForTokens } } = require('./stock-preparation-continuation-pairing.cjs')

const AMBIGUOUS_FIELDS = Symbol.for('metasheet.stock-preparation.existingRow.ambiguousFields')
const scopeKeys = ['tenantId', 'projectNo', 'sheetId']
const present = value => typeof value === 'string' && value.length > 0 && value === value.trim()
const positive = value => Number.isSafeInteger(value) && value > 0
const scoped = (value, scope) => isPlainObject(value) && scopeKeys.every(key => value[key] === scope[key])
const only = (value, fields) => isPlainObject(value) && Object.keys(value).every(key => fields.includes(key))
const refuse = code => ({ ok: false, code })

// Only the in-memory server index issues this evidence. Rebuild from the locked read on
// every attempt. A JSON copy (including an old/request-supplied occurrence) is not proof.
const OCCURRENCE_PROOF = Symbol('selectedDispatchOccurrenceProof')

function canonicalPath(path) {
  const tokens = pathTokensOf({ path })
  return tokens && tokens.every(present) && JSON.stringify(tokens) === path ? tokens : null
}

// Snapshot mapping normalizes units and can fill a missing unit from a template. Keep
// the actual source declarations separate. A conflicting/malformed declaration can never
// be overridden by a default. confirmedUnit is the server's project configuration read
// under the guard for this batch, not a generic fallback or a client confirmation flag.
function verifiedUnit(scope, batch, unit, declared, defaultDesignUnit, confirmedUnit) {
  if (!present(unit)) return false
  if (declared.length) return declared.every(value => value === unit)
  return defaultDesignUnit === unit && scoped(confirmedUnit, scope) && confirmedUnit.designUnit === unit
    && confirmedUnit.snapshotBatchId === batch.snapshotBatchId
    && parseStrictVersion(confirmedUnit.snapshotVersion) === parseStrictVersion(batch.snapshotVersion)
}

// A named position is identified by the ENTIRE config chain. The relationship id is in
// the mapper fingerprint, not the key. Replaying the producer binds both to the same line
// and batch, without changing any persisted fields. Missing/ambiguous reads issue no proof.
// This index is not a demand ledger. The caller still has to prove the unique demand join.
function indexSelectedDispatchOccurrences(input = {}) {
  if (!isPlainObject(input)) return new Map()
  const { scope, expansionResult: expansion, snapshotBatch, snapshotLines, defaultDesignUnit } = input
  const snapshotBatchId = snapshotBatch?.snapshotBatchId
  const snapshotVersion = parseStrictVersion(snapshotBatch?.snapshotVersion)
  if (!isPlainObject(scope) || !scopeKeys.every(key => present(scope[key])) || !isValidStockPrepProjectNo(scope.projectNo)
    || !present(snapshotBatchId) || !snapshotVersion || !Array.isArray(snapshotLines)
    || expansion?.valid !== true || expansion.status !== 'expanded' || !Array.isArray(expansion.rows)
    || expansion.rows.length !== snapshotLines.length || expansion.summary?.rowsExpanded !== expansion.rows.length
    || expansion.summary.duplicateSiblingsCollapsed || expansion.summary.rowErrorsTruncated
    || !Array.isArray(expansion.errors) || expansion.errors.length
    || !Array.isArray(expansion.rowErrors) || expansion.rowErrors.length) return new Map()

  const byLine = new Map()
  for (const line of snapshotLines) {
    if (!isPlainObject(line) || !present(line.snapshotLineId) || byLine.has(line.snapshotLineId)) return new Map()
    byLine.set(line.snapshotLineId, line)
  }
  const keys = new Set()
  const ids = new Set()
  const configs = new Set()
  for (const row of expansion.rows) {
    if (!isPlainObject(row) || row.projectNo !== scope.projectNo || row.active !== true
      || 'sourceFingerprint' in row || 'snapshotLineId' in row || !present(row.idempotencyKey)
      || keys.has(row.idempotencyKey)) return new Map()
    keys.add(row.idempotencyKey)
    const path = canonicalPath(row.path)
    if (!path || row.componentSourceId !== path.at(-1) || row.parentSourceId !== (path.at(-2) ?? null)
      || row.depth !== path.length - 1 || new Set(path).size !== path.length) return new Map()
    if (path.length === 1) {
      if (row.sourceRelationship || row.parentOccurrenceKey
        || row.idempotencyKey !== expectedKeyForTokens(scope.projectNo, path)) return new Map()
      continue
    }
    const relation = row.sourceRelationship
    if (!only(relation, ['id', 'config']) || !present(relation.id) || !present(relation.config)) return new Map()
    let chain
    try { chain = JSON.parse(row.idempotencyKey)?.relationshipConfigs } catch { return new Map() }
    if (!Array.isArray(chain) || chain.length !== path.length - 1 || !chain.every(present)
      || chain.at(-1) !== relation.config
      || makeIdempotencyKey(scope.projectNo, path.at(-1), path.at(-2), path, chain) !== row.idempotencyKey
      || makeIdempotencyKey(scope.projectNo, path.at(-2), path.at(-3), path.slice(0, -1),
        chain.length > 1 ? chain.slice(0, -1) : undefined) !== row.parentOccurrenceKey) return new Map()
    const id = JSON.stringify([row.parentOccurrenceKey, relation.id])
    const config = JSON.stringify([row.parentOccurrenceKey, relation.config])
    if (ids.has(id) || configs.has(config)) return new Map()
    ids.add(id)
    configs.add(config)
  }

  const mapped = mapExpansionRowsToSnapshotLines(expansion, { snapshotBatchId, defaultDesignUnit })
  const index = new Map()
  for (const [i, line] of mapped.lines.entries()) {
    const row = expansion.rows[i]
    if (!isDeepStrictEqual(line, byLine.get(line.snapshotLineId))) return new Map()
    if (!row.sourceRelationship) continue
    if (!keys.has(row.parentOccurrenceKey)) return new Map()
    const occurrence = {
      tenantId: scope.tenantId, projectNo: scope.projectNo, sheetId: scope.sheetId,
      snapshotBatchId, snapshotVersion, snapshotLineId: line.snapshotLineId,
      path: row.path, idempotencyKey: row.idempotencyKey,
      sourceLineId: row.sourceRelationship.id, sourceLineConfig: row.sourceRelationship.config,
    }
    const declared = ['designUnit', 'unit'].filter(key => Object.hasOwn(row, key)).map(key => row[key])
    const unitVerified = verifiedUnit(scope, snapshotBatch, line.designUnit, declared, defaultDesignUnit, input.confirmedUnit)
    Object.defineProperty(occurrence, OCCURRENCE_PROOF, { value: Object.freeze({ line: Object.freeze(line), unitVerified }) })
    index.set(line.snapshotLineId, Object.freeze(occurrence))
  }
  return index
}

// The snapshot's design quantity can fall back to the project total. Only
// a raw relationship quantity from the verified expansion proves a usage change.
function provenRawQuantity(raw, line) {
  const quantity = raw?.rawQuantity
  return Number.isFinite(quantity) && quantity > 0 && line.designQty === quantity ? quantity : undefined
}

function matchesSelectedChangeFields(fields, prior, source) {
  return Object.keys(fields).every(name => {
    if (name === 'totalQuantity') return true
    if (name === 'componentSpec') return fields[name]?.before === prior.spec && fields[name]?.after === source.line.spec
    return name === 'rawQuantity' && Number.isFinite(prior.rawQuantity) && prior.rawQuantity > 0
      && Number.isFinite(source.rawQuantity) && source.rawQuantity > 0
      && fields[name]?.before === prior.rawQuantity && fields[name]?.after === source.rawQuantity
  })
}

function checkSource(scope, source) {
  if (!isPlainObject(scope) || !scopeKeys.every(key => present(scope[key]))
    || !isValidStockPrepProjectNo(scope.projectNo) || !scoped(source, scope)) return 'SCOPE_MISMATCH'
  if (!present(source.demandId)) return 'DEMAND_UNBOUND'
  if (source.matchCount !== 1) return 'SOURCE_NOT_UNIQUE'
  const { line } = source
  if (!isPlainObject(line) || !present(source.snapshotBatchId) || !present(source.snapshotLineId)
    || source.snapshotBatchId !== line.snapshotBatchId || source.snapshotLineId !== line.snapshotLineId
    || !parseStrictVersion(source.snapshotVersion) || line.lineStatus !== LINE_STATUSES.ACTIVE
    || line.missingChildBom === true || !present(line.childDrawingNo) || !present(line.childVersion)) return 'SOURCE_INVALID'
  // No automatic move, root-quantity rewrite, or relationship conversion in this planner.
  const { occurrence } = source
  if (occurrence !== undefined) {
    if (!scoped(occurrence, scope) || occurrence.snapshotBatchId !== source.snapshotBatchId
      || occurrence.snapshotVersion !== parseStrictVersion(source.snapshotVersion)
      || occurrence.snapshotLineId !== source.snapshotLineId || occurrence.idempotencyKey !== line.pathKey
      || !isDeepStrictEqual(occurrence[OCCURRENCE_PROOF]?.line, line)) return 'SOURCE_OCCURRENCE_UNVERIFIED'
    if (!occurrence[OCCURRENCE_PROOF].unitVerified) return 'UNIT_UNVERIFIED'
  } else {
    const path = canonicalPath(line.pathKey)
    if (!path || path.length < 2) return 'SOURCE_POSITION_UNSUPPORTED'
    const declared = Object.hasOwn(source, 'declaredUnit') ? [source.declaredUnit] : []
    if (!verifiedUnit(scope, source, line.designUnit, declared, source.defaultDesignUnit, source.confirmedUnit)) return 'UNIT_UNVERIFIED'
  }
  if (!present(line.spec)) return 'MODEL_UNVERIFIED'
  if (!Number.isSafeInteger(line.totalQuantity) || line.totalQuantity < 0) return 'QUANTITY_INVALID'
  return null
}

// Private server join, never a request decoder. The host reads committed receipts under
// the registration lock and verifies the unchanged machine fields at currentVersion.
// sources are the corresponding historical demand bindings, not the incoming decision.
// A receipt authenticates a split row only. The complete demand ledger is still required.
const appendOrigins = new WeakMap()
function indexSelectedAppendReceipts(input = {}) {
  if (!isPlainObject(input)) return new Map()
  const { scope, registrationId, receipts, sources } = input
  if (!isPlainObject(scope) || !present(registrationId) || !Array.isArray(receipts) || !Array.isArray(sources)
    || (scope.registrationId !== undefined && scope.registrationId !== registrationId)) return new Map()
  const historical = new Map()
  for (const source of sources) {
    if (checkSource(scope, source)) return new Map()
    const key = JSON.stringify([source.snapshotBatchId, source.snapshotLineId])
    if (historical.has(key)) return new Map()
    historical.set(key, source)
  }
  const index = new Map()
  const operations = new Set()
  for (const receipt of receipts) {
    if (!scoped(receipt, scope) || receipt.registrationId !== registrationId) return new Map()
    const { tenantId, projectNo, sheetId, operationId, sourceBatchId, sourceLineId, sourceVersion,
      recordId, recordVersion, currentVersion, recordKey, designUnit, priorDemandId, demandId,
      sourceQuantity, quantity, mode } = receipt
    const key = JSON.stringify([sourceBatchId, sourceLineId])
    const origin = historical.get(key)
    if (!origin || index.has(recordId) || operations.has(operationId) || !present(recordId)
      || !present(operationId) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operationId)
      || recordVersion !== 1 || !positive(currentVersion) || sourceVersion !== parseStrictVersion(origin.snapshotVersion)
      || origin.demandId !== priorDemandId || origin.line.designUnit !== designUnit
      || origin.line.totalQuantity !== sourceQuantity || !positive(quantity)) return new Map()
    const digest = createHash('sha256').update(JSON.stringify([
      tenantId, projectNo, sheetId, registrationId, sourceBatchId, sourceLineId,
    ])).digest('hex')
    if (recordKey !== 'split:v1:' + digest || !(mode === 'supplement' && demandId === priorDemandId && quantity < sourceQuantity
      || mode === 'independent' && demandId === 'demand:v1:' + digest && demandId !== priorDemandId && quantity === sourceQuantity)) return new Map()
    historical.delete(key)
    operations.add(operationId)
    const proof = Object.freeze({ ...receipt })
    appendOrigins.set(proof, { line: { ...origin.line }, occurrence: origin.occurrence, quantity: selectedAppendLiveQuantity(receipt) })
    index.set(recordId, proof)
  }
  return index
}

function verifiedAppend(scope, source, binding, ref) {
  const { appendReceipt: proof, row } = binding
  const origin = appendOrigins.get(proof)
  if (!origin || !scoped(proof, scope) || scope.registrationId !== proof.registrationId
    || proof.recordId !== ref.id || proof.currentVersion !== ref.version || proof.recordKey !== row.idempotencyKey
    || proof.demandId !== binding.demandId || proof.designUnit !== binding.designUnit
    || proof.operationId !== row.lastPlmRefreshRunId || origin.quantity !== row.totalQuantity
    || proof.sourceBatchId === source.snapshotBatchId || proof.sourceVersion >= parseStrictVersion(source.snapshotVersion)
    || 'sourceLineId' in binding || 'sourceLineConfig' in binding) return false
  const { line, occurrence } = origin
  return line.pathKey === source.line.pathKey && line.spec === row.componentSpec
    && occurrence?.sourceLineId === source.occurrence?.sourceLineId
    && occurrence?.sourceLineConfig === source.occurrence?.sourceLineConfig
    && ['childDrawingNo', 'childName', 'childVersion', 'material'].every(key => (line[key] ?? null) === (source.line[key] ?? null))
}

function checkBinding(scope, source, binding, ref) {
  if (!scoped(binding, scope) || binding.row?.projectNo !== scope.projectNo) return 'SCOPE_MISMATCH'
  if (binding.demandId !== source.demandId) return 'DEMAND_MISMATCH'
  const { row } = binding
  if (!ref || !present(ref.id) || ref.id !== binding.recordId || !positive(ref.version)
    || row.active !== true || row[AMBIGUOUS_FIELDS] || isForeignExistingRow(row)
    || !present(row.idempotencyKey) || binding.idempotencyKey !== row.idempotencyKey) return 'RECORD_UNBOUND'
  const { line, occurrence } = source
  const path = pathTokensOf(row)
  if (!path || row.path !== (occurrence?.path ?? line.pathKey) || row.componentSourceId !== path.at(-1)
    || row.parentSourceId !== path.at(-2)) return 'POSITION_MISMATCH'
  if (row.idempotencyKey.startsWith('split:') || 'appendReceipt' in binding) {
    if (!verifiedAppend(scope, source, binding, ref)) return 'APPEND_RECEIPT_UNVERIFIED'
  } else if (occurrence) {
    if (row.idempotencyKey !== occurrence.idempotencyKey || binding.sourceLineId !== occurrence.sourceLineId
      || binding.sourceLineConfig !== occurrence.sourceLineConfig || !present(binding.runId) || !present(binding.writtenAt)
      || row.lastPlmRefreshRunId !== binding.runId || row.lastPlmRefreshAt !== binding.writtenAt) return 'POSITION_MISMATCH'
  } else {
    // Legacy duplicate keys remain exact binding checks. Never strip or mint a discriminator,
    // reinterpret a named position as unnamed, or reuse this suffix for a future split row.
    if ('sourceLineId' in binding || 'sourceLineConfig' in binding) return 'POSITION_MISMATCH'
    const base = expectedKeyForTokens(scope.projectNo, path)
    if (row.idempotencyKey !== base && !(row.idempotencyKey.startsWith(base)
      && /^::duplicate:sourceDetail:sha16:[a-f0-9]{16}$/.test(row.idempotencyKey.slice(base.length)))) return 'POSITION_MISMATCH'
  }
  if (row.componentCode !== line.childDrawingNo || (row.componentName ?? null) !== (line.childName ?? null)
    || row.sourceVersion !== line.childVersion
    || (row.material ?? null) !== (line.material ?? null)) return 'IDENTITY_MISMATCH'
  if (binding.designUnit !== line.designUnit) return 'UNIT_UNVERIFIED'
  if (!present(row.componentSpec)) return 'MODEL_UNVERIFIED'
  if (!positive(row.totalQuantity)) return 'QUANTITY_INVALID'
  return null
}

function hasCompletedDepartment(row) {
  return row.procurementDone === true || row.warehouseDone === true
}

function changesProtectedStockPreparationSpec(row, nextSpec) {
  return hasCompletedDepartment(row)
    && !valuesEqualForTemplateField(row.componentSpec, nextSpec, { type: 'string' })
}

// Called only after validating the complete ledger and live row bindings. A
// department's positive response is a veto, never an authority to reduce. A
// separate server determination must cover this exact physical id and version.
function selectedReductionLimit(binding, scope, source) {
  const { row, completion } = binding
  const state = executionState(binding, scope, source)
  const responses = [row.procurementDone, row.warehouseDone]
  if (state === 'completed' || hasCompletedDepartment(row)) {
    // A department response protects the whole row but says nothing about the
    // other department or the overall lifecycle. Do not label it completed.
    return state === 'completed'
      ? { state, completionEvidence: 'server', maxReduction: 0, reason: 'RECORD_COMPLETED' }
      : { state: 'protected', completionEvidence: 'department', maxReduction: 0, reason: 'RECORD_COMPLETED' }
  }
  // Even a verified open determination cannot override execution traces.
  if (state !== 'open' || responses.some(value => value != null && value !== false)
    || row.issueConfirmDate != null || row.actualArrivalDate != null) {
    return { state: 'unknown', completionEvidence: 'unverified', maxReduction: 0, reason: 'COMPLETION_UNVERIFIED' }
  }
  // Retiring a row is a separate decision. An active record must stay positive.
  return { state: 'open', completionEvidence: 'server',
    maxReduction: Math.min(completion.unexecutedQuantity, row.totalQuantity - 1),
    unknownQuantity: row.totalQuantity - completion.unexecutedQuantity,
    reason: row.totalQuantity === 1 ? 'ROW_RETIREMENT_REQUIRED' : null }
}

// A model cannot be selected around an unresolved sibling in the same demand.
// Compute the same group limits for the read-only explanation and the private plan.
function selectedReductionLimits(rows, scope, source) {
  const registered = present(scope?.registrationId) && source.registrationId === scope.registrationId
    && rows.every(binding => binding.registrationId === scope.registrationId)
  const limits = new Map(rows.map(binding => [binding.recordId, selectedReductionLimit(binding, registered ? scope : null, source)]))
  if ([...limits.values()].some(limit => limit.state === 'unknown')) {
    for (const limit of limits.values()) {
      if (limit.state !== 'open') continue
      limit.maxReduction = 0
      limit.reason = 'COMPLETION_UNVERIFIED'
    }
  }
  return limits
}

function reductionModelTreatmentRequired(rows, incomingModel, limits) {
  const differs = binding => binding.row.componentSpec !== incomingModel
  return rows.every(differs) || rows.some(binding => differs(binding)
    && limits.get(binding.recordId).state !== 'completed')
}

function planSelectedDispatch(input = {}) {
  if (!isPlainObject(input)) return refuse('INPUT_INVALID')
  const { scope, source, rows, decision } = input
  if (!only(decision, ['mode', 'references', 'treatment']) || !Array.isArray(decision.references)
    || !['supplement', 'independent', 'reduce'].includes(decision.mode)) return refuse('DECISION_INVALID')
  const { mode, references, treatment } = decision
  const independent = mode === 'independent'
  if (independent && references.length) return refuse('INDEPENDENT_HAS_REFERENCES')
  if (!independent && !references.length) return refuse('REFERENCES_REQUIRED')
  if (treatment !== undefined && (independent || treatment !== (mode === 'reduce' ? 'keep' : 'increment'))) {
    return refuse('MODEL_TREATMENT_INVALID')
  }
  const sourceError = checkSource(scope, source)
  if (sourceError) return refuse(sourceError)
  if (!Array.isArray(rows) || source.activeRecordCount !== rows.length) return refuse('RECORD_SET_INCOMPLETE')

  const records = new Map()
  const keys = new Set()
  const checks = []
  let existing = 0
  for (const binding of rows) {
    const ref = recordRefOf(binding?.row)
    const error = checkBinding(scope, source, binding, ref)
    if (error) return refuse(error)
    if (records.has(ref.id) || keys.has(binding.idempotencyKey)) return refuse('RECORD_NOT_UNIQUE')
    records.set(ref.id, { binding, version: ref.version })
    keys.add(binding.idempotencyKey)
    checks.push({ recordId: ref.id, recordVersion: ref.version, idempotencyKey: binding.idempotencyKey })
    existing += binding.row.totalQuantity
    if (!Number.isSafeInteger(existing)) return refuse('QUANTITY_INVALID')
  }

  // A partial client list can never make the same demand appear smaller. Independent additions
  // use no comparison basis, even when the server returns prior quantities for the total.
  const basis = independent ? 0 : existing
  const delta = source.line.totalQuantity - basis
  const total = existing + delta
  const selected = new Set()
  const reductions = []
  const limits = mode === 'reduce' ? selectedReductionLimits(rows, scope, source) : null
  let deducted = 0
  for (const reference of references) {
    if (!only(reference, ['recordId', 'recordVersion', 'reduceBy']) || !present(reference.recordId)
      || !positive(reference.recordVersion)) return refuse('REFERENCE_INVALID')
    const { recordId, recordVersion, reduceBy } = reference
    if (selected.has(recordId)) return refuse('REFERENCE_DUPLICATE')
    selected.add(recordId)
    const current = records.get(recordId)
    if (!current) return refuse('REFERENCE_UNBOUND')
    if (recordVersion !== current.version) return refuse('REFERENCE_STALE')
    if (!Object.hasOwn(reference, 'reduceBy')) continue
    if (mode !== 'reduce' || !positive(reduceBy) || reduceBy > current.binding.row.totalQuantity) return refuse('REDUCTION_INVALID')
    const limit = limits.get(recordId)
    if (limit.reason) return refuse(limit.reason)
    if (reduceBy > limit.maxReduction) return refuse(reduceBy === current.binding.row.totalQuantity
      ? 'ROW_RETIREMENT_REQUIRED' : 'REDUCTION_EXCEEDS_UNEXECUTED')
    deducted += reduceBy
    reductions.push({ recordId, recordVersion, patch: { totalQuantity: current.binding.row.totalQuantity - reduceBy } })
  }
  if (!independent && selected.size !== records.size) return refuse('REFERENCES_INCOMPLETE')
  if (!Number.isSafeInteger(total)) return refuse('QUANTITY_INVALID')
  if (delta === 0) return refuse('NO_CHANGE')
  if ((mode === 'reduce') !== (delta < 0)) return refuse('DIRECTION_MISMATCH')
  if (mode === 'reduce' && deducted !== -delta) return refuse('REDUCTION_INCOMPLETE')
  // Same explicit choice as quantityTrial.ts. Completed older models may coexist with a
  // matching retained model. No operation in this planner converts a previous model.
  const differs = entry => entry.row.componentSpec !== source.line.spec
  if (!treatment && mode === 'supplement' && rows.some(differs)) return refuse('MODEL_TREATMENT_REQUIRED')
  if (!treatment && mode === 'reduce' && reductionModelTreatmentRequired(rows, source.line.spec, limits)) {
    return refuse('MODEL_TREATMENT_REQUIRED')
  }

  // The source identifies the decision, never the identity of a new row. In particular an
  // independent addition needs a new demand association assigned by the future writer.
  return {
    ok: true, mode, basis, delta, total,
    source: {
      tenantId: scope.tenantId, projectNo: scope.projectNo, sheetId: scope.sheetId,
      demandId: source.demandId, snapshotBatchId: source.snapshotBatchId, snapshotLineId: source.snapshotLineId,
      snapshotVersion: parseStrictVersion(source.snapshotVersion),
    },
    checks,
    create: delta > 0 ? { kind: mode, fields: { totalQuantity: delta, componentSpec: source.line.spec } } : null,
    reductions,
  }
}

module.exports = {
  indexSelectedAppendReceipts, indexSelectedDispatchOccurrences, planSelectedDispatch, selectedSourceError: checkSource,
  changesProtectedStockPreparationSpec, selectedReductionLimit, selectedReductionLimits, reductionModelTreatmentRequired, provenRawQuantity, matchesSelectedChangeFields,
}

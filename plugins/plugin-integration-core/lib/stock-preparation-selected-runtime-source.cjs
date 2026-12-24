'use strict'

// createSelectedRuntimeSource({db, recordsApi, provisioning, permission: 'admin', runArchiveWithin, readScopes})
// capture({scope:{tenantId,projectNo,sheetId,registrationId}, action, parameters, generationToken,
//          sourceContentDigest, holdSetFingerprint, holds, expansion, actorId, stateId, stateVersion, decisionVersion, openedCount,
//          supersededCount, previousPreview?, restorationTargets? })
// readWithin(trx, binding, action) looks up by registration + stateId + stateVersion + digest.
// readHistoryWithin(trx, scope, receipt, action) by verified host sourceBatchId/sourceVersion/sourceLineId.
// Each returns null or {snapshotBatch, snapshotLines, expansionResult, sourceContentDigest, parameters,
// sourcesByKey:Map<idempotencyKey,source>, sourcesByLineId:Map<snapshotLineId, source>}.
// A repeated preview of the same open hold lifetimes reuses its receipt.
// The MVP writer updates lastSyncRunId for a draft. Only supply permission after real admin checks + MVP switch.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isPlainObject, isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { refreshSourceIdentity } = require('./stock-preparation-refresh-lanes.cjs')
const { planBomSnapshotSyncRun, parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')
const { indexSelectedDispatchOccurrences, provenRawQuantity, changesProtectedStockPreparationSpec } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { linkedSelectedHoldIds } = require('./stock-preparation-selected-defer.cjs')
const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')

const { persistStockPreparationSyncRun, BATCH_OBJECT_ID, LINE_OBJECT_ID, RUN_OBJECT_ID, PROJECT_OBJECT_ID } = require('./stock-preparation-sync-run-persist.cjs')
const { mintStockPreparationBatchIdentity, readStockPreparationBatchIdentityMode } = require('./stock-preparation-batch-identity.cjs')
const { holdSetFingerprintOf, REFRESH_STORE_TABLES, __internals: { rowToHold, rowToChangePlan, rowToState, reviewWriteSet } } = require('./stock-preparation-continuation-store.cjs')
const { holdFingerprint, canonicalChangeValue, isOrdinaryProtectedSpecificationChange, isOrdinarySpecificationOnlyChange } = require('./stock-preparation-continuation-pairing.cjs')
const { sheetWriteScopeKey, PROJECT_WRITE_LOCK_TABLE } = require('./stock-preparation-project-write-lock.cjs')
const { __internals: { queryAllRecords, recordData, READ_MAX_PAGES } } = require('./stock-preparation-snapshot-reads.cjs')
const { createTargetScopedRecordsApi } = require('./stock-preparation-table-actions.cjs')
const { originalArchivePayloadDigest } = require('./stock-preparation-selected-original-archive.cjs')
const { rulesAtReceipt, parseRulesAtReceipt } = require('./stock-preparation-material-change-rules.cjs')

const TABLE = 'integration_stock_prep_selected_source'
const MEMBERS = 'integration_stock_prep_selected_source_member'
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024
const RETURN_INTAKE = 'restored-quantity/v1'
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const text = value => typeof value === 'string' && value.length > 0 && value === value.trim()
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
function where(scope) {
  const { tenantId, projectNo, sheetId, registrationId } = scope || {}
  if (![tenantId, projectNo, sheetId, registrationId].every(text) || !isValidStockPrepProjectNo(projectNo)) return null
  return { tenant_id: tenantId, project_no: projectNo, sheet_id: sheetId, registration_id: registrationId }
}
function holdMember(hold) {
  let detail = hold?.detail
  if (typeof detail === 'string') {
    try { detail = JSON.parse(detail) } catch { return null }
  }
  if (!text(hold?.id) || !text(hold.fingerprint) || !text(detail?.key) || !text(detail.recordId)
    || !Number.isSafeInteger(detail.recordVersion) || detail.recordVersion < 1) return null
  return { id: hold.id, fingerprint: hold.fingerprint, key: detail.key, recordId: detail.recordId, recordVersion: detail.recordVersion }
}
// Reconciliation commits before the archive checkout. A rolled-back checkout
// can be retried only by the next identical preview. The closed row will no
// longer appear in the new hold set, so bind both live target rows again.
function immediateRestorationRetry({ state, query, anchor }, input, live, withdrawn) {
  const { previousPreview: prior, restorationTargets: targets } = input
  if (prior?.stateId !== state.id || !Number.isSafeInteger(prior.stateVersion) || prior.stateVersion < 1
    || prior.stateVersion + 1 !== anchor.stateVersion || prior.decisionVersion !== anchor.decisionVersion
    || prior.generationToken !== anchor.generationToken || prior.sourceContentDigest !== query.source_content_digest
    || prior.holdSetFingerprint !== state.hold_set_fingerprint || prior.lastComputationAt !== withdrawn.resolvedAt
    || !(withdrawn.openedAt < withdrawn.resolvedAt && withdrawn.resolvedAt < live.lastSeenAt)
    || anchor.members.length !== 1 || !isDeepStrictEqual(prior.member, anchor.members[0])
    || !Array.isArray(targets) || !Array.isArray(input.expansion?.rows)) return false
  return [live, withdrawn].every(hold => {
    const { key, recordId, recordVersion, fields } = hold.detail
    const matches = targets.filter(row => row?.recordId === recordId || row?.key === key)
    const [target] = matches
    const sources = input.expansion.rows.filter(row => row?.idempotencyKey === key)
    return matches.length === 1 && target.key === key && target.recordId === recordId && target.recordVersion === recordVersion
      && target.active === true && target.ambiguous === false && target.projectNo === query.project_no
      && sources.length === 1 && text(target.parentSourceId) && target.parentSourceId === sources[0].parentSourceId
      && (target.componentSpec ?? null) === fields.componentSpec.before
      && changesProtectedStockPreparationSpec(target, fields.componentSpec.after) === (hold === withdrawn)
  })
}
// A note edit can advance a physical version without changing the business hold.
// Decisions advance both counters. A changed version needs an additional recompute
// by the time of this observation (the append itself for a resolved member).
function matchesHeldMember(archived, observed, anchor, at) {
  if (!Number.isSafeInteger(archived?.recordVersion) || archived.recordVersion < 1
    || !Number.isSafeInteger(observed?.recordVersion) || observed.recordVersion < archived.recordVersion) return false
  if (observed.recordVersion === archived.recordVersion) return isDeepStrictEqual(archived, observed)
  return at.stateVersion - anchor.stateVersion > at.decisionVersion - anchor.decisionVersion
    && isDeepStrictEqual({ ...archived, recordVersion: observed.recordVersion }, observed)
}
function identity(scope, action) {
  if (!text(action?.actionId) || !text(action.source?.kind) || !text(action.source.externalSystemId)
    || !isPlainObject(action.source.readPlan) || action.extensionFieldIds?.length || action.target?.sheetId !== scope.sheetId
    || action.projectTarget?.status !== 'active' || action.projectTarget.projectNo !== scope.projectNo) return null
  const { sourceScopeDigest, readPlanDigest } = refreshSourceIdentity({ action, tenantId: scope.tenantId })
  return digest([action.actionId, action.source.kind, sourceScopeDigest, readPlanDigest])
}
function content(scope, action, expansion) {
  const { stockPreparationSourceContentDigest, __internals: { buildSourceContentRevision } } = require('./stock-preparation-table-actions.cjs')
  return stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters: { projectNo: scope.projectNo }, expansion }))
}
// The standard MVP writer owns monotonic snapshot versions. Use the same project and
// material-hour policy as mvp-persist. Under source-revision policy, a hold's persisted
// lifetime distinguishes A -> B -> A but a retry of the same preview is idempotent.
function identifiers(scope, action, row, expansion, domain = 'selected/v1') {
  const stable = [scope.tenantId, action.actionId, scope.projectNo].join('\n')
  const projectId = 'stockprep_' + createHash('sha256').update(stable).digest('hex').slice(0, 32)
  const id = digest([domain, where(scope), row.state_id, row.occurrence_digest, row.source_binding, row.source_content_digest]).slice(0, 32)
  const batch = mintStockPreparationBatchIdentity({ mode: readStockPreparationBatchIdentityMode(action.source.readPlan),
    projectNo: scope.projectNo, rows: expansion.rows, legacyBatchId: 'snapshot_' + id })
  if (batch.degraded) return null
  return { projectId, snapshotBatchId: batch.batchId, syncRunId: 'sync_' + id }
}
function payloadDigest(keys, version, row) {
  return digest([keys, version, row.state_id, row.occurrence_digest, row.source_content_digest, row.source_binding, row.payload])
}
// An observation has a predecessor, never a member set. Separate all three
// identities from held and original-write receipts, even for identical BOMs.
function returnOccurrence(predecessor) {
  return digest([RETURN_INTAKE, predecessor.batchId, predecessor.version, predecessor.holdId, predecessor.stateVersion,
    predecessor.decisionVersion, predecessor.generationToken])
}
function returnDigest(keys, version, row) {
  return digest([RETURN_INTAKE, payloadDigest(keys, version, row), row.source_batch_id])
}
function membershipOf({ registration_id, state_id, source_content_digest, occurrence_digest }) {
  return { registration_id, state_id, source_content_digest, occurrence_digest }
}
function returnReceipt(keys, version, row) {
  if (!version || typeof row?.payload !== 'string' || Buffer.byteLength(row.payload) > MAX_PAYLOAD_BYTES
    || row.payload_digest !== returnDigest(keys, version, row)) return false
  let data
  try { data = JSON.parse(row.payload) } catch { return false }
  const prior = data?.predecessor
  return data?.kind === RETURN_INTAKE && !Object.hasOwn(data, 'anchor') && !Object.hasOwn(data, 'members')
    && data.expansion?.valid === true && data.expansion.status === 'expanded' && Array.isArray(data.expansion.rows)
    && data.expansion.rows.length > 0 && data.expansion.summary?.rowsExpanded === data.expansion.rows.length
    && text(prior?.batchId) && prior.batchId !== row.source_batch_id && text(prior.holdId) && text(prior.generationToken)
    && Number.isSafeInteger(prior.version) && prior.version > 0 && prior.version + 1 === version
    && Number.isSafeInteger(prior.stateVersion) && prior.stateVersion > 0 && Number.isSafeInteger(prior.decisionVersion)
    && prior.decisionVersion > 0 && parseStrictVersion(row.verified_preview_state_version) > prior.stateVersion
    && returnOccurrence(prior) === row.occurrence_digest
}
function previewPayload(action, expansion) {
  return { sourceSystem: action.source.kind, expansion: { valid: expansion?.valid,
    status: expansion?.status, rows: expansion?.rows, errors: expansion?.errors,
    rowErrors: expansion?.rowErrors, summary: expansion?.summary, demandEvidence: expansion?.demandEvidence } }
}
function materialize(scope, row, action, returnOnly = false) {
  const keys = where(scope)
  const version = parseStrictVersion(row?.source_version)
  if (!keys || !version || Object.entries(keys).some(([k, v]) => row[k] !== v)
    || !validDigest(row.source_content_digest) || !text(row.state_id) || !text(row.occurrence_digest)
    || !action || typeof row.payload !== 'string' || Buffer.byteLength(row.payload) > MAX_PAYLOAD_BYTES
    || (returnOnly && readStockPreparationBatchIdentityMode(action.source.readPlan) !== 'source_revision')
    || (returnOnly ? !returnReceipt(keys, version, row) : row.payload_digest !== payloadDigest(keys, version, row))) return null
  const { expansion, sourceSystem, anchor } = JSON.parse(row.payload)
  const ids = identifiers(scope, action, row, expansion, returnOnly ? RETURN_INTAKE : undefined)
  if (!ids || row.source_batch_id !== ids.snapshotBatchId) return null
  const { snapshotBatchId } = ids
  if (!text(sourceSystem) || expansion?.valid !== true || expansion.status !== 'expanded'
    || !Array.isArray(expansion.rows) || !expansion.rows.length || expansion.summary?.rowsExpanded !== expansion.rows.length
    || expansion.summary.duplicateSiblingsCollapsed || expansion.summary.rowErrorsTruncated || !Array.isArray(expansion.errors)
    || expansion.errors.length || !Array.isArray(expansion.rowErrors) || expansion.rowErrors.length) return null
  if (action && (identity(scope, action) !== row.source_binding || action.source.kind !== sourceSystem
    || content(scope, action, expansion) !== row.source_content_digest)) return null
  const { snapshotBatch, snapshotLines, syncRun } = planBomSnapshotSyncRun({ permission: 'admin',
    ...ids, snapshotVersion: version, sourceSystem, expansionResult: expansion, readPlan: action.source.readPlan })
  if (snapshotBatch.snapshotStatus !== 'draft' || syncRun.status !== 'succeeded' || snapshotLines.length !== expansion.rows.length) return null
  const occurrences = indexSelectedDispatchOccurrences({ scope, expansionResult: expansion, snapshotBatch, snapshotLines })
  const sourcesByKey = new Map(), sourcesByLineId = new Map()
  for (const [i, raw] of expansion.rows.entries()) {
    const line = snapshotLines[i]
    if (raw.projectNo !== scope.projectNo || raw.active !== true || !text(raw.idempotencyKey)
      || 'snapshotLineId' in raw || 'sourceFingerprint' in raw || 'pathKey' in raw
      || sourcesByKey.has(raw.idempotencyKey) || sourcesByLineId.has(line.snapshotLineId)) return null
    const path = JSON.parse(raw.path)
    if (!Array.isArray(path) || !path.length || !path.every(text) || JSON.stringify(path) !== raw.path
      || new Set(path).size !== path.length || raw.componentSourceId !== path.at(-1)
      || raw.parentSourceId !== (path.at(-2) ?? null) || raw.depth !== path.length - 1) return null
    const occurrence = occurrences.get(line.snapshotLineId)
    if (raw.sourceRelationship ? !occurrence : raw.idempotencyKey !== makeIdempotencyKey(scope.projectNo, path.at(-1), path.at(-2), path)) return null
    const units = ['designUnit', 'unit'].filter(k => Object.hasOwn(raw, k)).map(k => raw[k])
    if (units.some(unit => !text(unit) || unit !== line.designUnit)) return null
    const rawQuantity = provenRawQuantity(raw, line)
    const source = { registrationId: scope.registrationId, tenantId: scope.tenantId, projectNo: scope.projectNo, sheetId: scope.sheetId,
      snapshotBatchId, snapshotVersion: version, snapshotLineId: line.snapshotLineId, line, matchCount: 1,
      ...(rawQuantity === undefined ? {} : { rawQuantity }),
      ...(occurrence ? { occurrence } : {}), ...(units.length ? { declaredUnit: units[0] } : {}) }
    sourcesByKey.set(raw.idempotencyKey, source)
    sourcesByLineId.set(line.snapshotLineId, source)
  }
  for (const raw of expansion.rows) {
    if (!raw.depth || raw.sourceRelationship) continue
    const path = JSON.parse(raw.path).slice(0, -1)
    if (!sourcesByKey.has(makeIdempotencyKey(scope.projectNo, path.at(-1), path.at(-2), path))) return null
  }
  const members = anchor?.members
  if (!returnOnly && (!Array.isArray(members) || !members.length || members.some(m => !text(m?.id) || !sourcesByKey.has(m.key))
    || new Set(members.map(m => m.key)).size !== members.length || new Set(members.map(m => m.id)).size !== members.length
    || digest(members.map(m => m.id).sort()) !== row.occurrence_digest)) return null
  return { snapshotBatch, snapshotLines, syncRun, expansionResult: expansion, sourceContentDigest: row.source_content_digest,
    sourcesByKey, sourcesByLineId, parameters: { projectNo: scope.projectNo } }
}
function decode(scope, row, action) {
  try { return materialize(scope, row, action) } catch { return null }
}

function observedPreviewLifetime(hold, current) {
  return hold.status === 'open' && hold.kind === 'content_change' && !hold.continuationId && !hold.runbookOnly
    && holdFingerprint(hold) === hold.fingerprint
    && hold.openedAt && hold.lastSeenAt && hold.openedAt <= hold.lastSeenAt && hold.lastSeenAt === current.lastComputationAt
    && hold.openedLane === current.lastComputationLane && hold.openedGenerationToken === current.lastComputationGenerationToken
}

function observedPreviewHold(hold, current) {
  return hold.detail?.reason === 'plm_system_refresh' && observedPreviewLifetime(hold, current)
}

function ordinaryDeferredLine(hold, source) {
  const { detail } = hold
  return source?.line && !source.occurrence && hold.kind === 'content_change' && !hold.confirmable
    && hold.notConfirmableReason === 'needs_step5' && !hold.runbookOnly && hold.shapeToken === null
    && hold.continuationId === null && hold.evidenceFingerprint === null && hold.comparisonFingerprint === null
    && hold.pairingFingerprint === null && detail?.inContinuation === null
    && text(detail.recordId) && hold.subject?.recordId === detail.recordId
}

// An identity conflict may be deferred even though it cannot be dispatched.
// Its archive key, never its label, selects the physically verified line.
function matchesDeferredRevision(hold, source) {
  if (hold.detail?.reason !== 'component_identity_conflict' || !ordinaryDeferredLine(hold, source)) return false
  const changes = Object.entries(hold.detail.fields ?? {})
  return changes.length > 0 && changes.every(([key, cell]) =>
    (key === 'componentName' || key === 'sourceVersion') && text(cell?.before) && text(cell.after)
    && cell.before !== cell.after && cell.after === (key === 'componentName' ? source.line.childName : source.line.childVersion))
}

function matchesRefreshSibling(hold, source) {
  if (hold.detail?.reason !== 'plm_system_refresh' || !ordinaryDeferredLine(hold, source)) return false
  const changes = Object.entries(hold.detail.fields ?? {})
  return changes.length > 0 && changes.every(([key, cell]) => {
    if (!cell || cell.before === cell.after) return false
    if (key === 'componentSpec') return text(cell.before) && text(cell.after) && cell.after === source.line.spec
    return Number.isFinite(cell.before) && cell.before > 0 && Number.isFinite(cell.after) && cell.after > 0
      && ((key === 'rawQuantity' && cell.after === source.rawQuantity)
        || (key === 'totalQuantity' && cell.after === source.line.totalQuantity))
  })
}

// Standalone revision keeps require their own uninterrupted preview witness.
// Never reinterpret a legacy intake or a sibling's partial dispatch as one.
function matchesStandaloneRevision(hold, bundle, source, anchor, member) {
  const witness = parseStrictVersion(source.verified_preview_state_version)
  return hold.detail?.reason === 'component_identity_conflict' && !anchor.reviewOnly
    && Number.isSafeInteger(anchor.stateVersion) && anchor.stateVersion > 0 && witness >= anchor.stateVersion
    && hold.openedLane === 'small_preview' && text(anchor.generationToken) && hold.openedGenerationToken === anchor.generationToken
    && isDeepStrictEqual(member, holdMember(hold))
    && matchesDeferredRevision(hold, bundle.sourcesByKey.get(hold.detail.key))
}

// The callback must identify the exact reconciliation that produced the private
// expansion. A later state with the same public digests cannot stand in for it.
function witnessedPreview({ state, holds, anchor }, input, first, bundle) {
  if (input.stateId !== state.id || input.stateVersion !== anchor.stateVersion || input.decisionVersion !== anchor.decisionVersion
    || input.openedCount !== (first ? holds.length : 0) || !text(state.write_scope_key)) return false
  const current = rowToState(state)
  const supplied = new Map(input.holds.map(hold => [hold.fingerprint, hold]))
  const observed = holds.map(rowToHold)
  // A revision can share a witness only with independent, verified siblings.
  // Keep ordinary refresh-only intake and its existing evidence rules unchanged.
  const revisions = observed.some(hold => hold.detail?.reason === 'component_identity_conflict')
  if (revisions && holds.length > 1 && (new Set(anchor.members.map(m => m.recordId)).size !== holds.length
    || linkedSelectedHoldIds(observed, state.project_no)?.size !== 0)) return false
  return observed.every((hold, index) => {
    const row = holds[index]
    const source = bundle.sourcesByKey.get(hold.detail?.key)
    const supported = revisions
      ? observedPreviewLifetime(hold, current) && (matchesDeferredRevision(hold, source) || matchesRefreshSibling(hold, source))
      : observedPreviewHold(hold, current)
    return row.write_scope_key === state.write_scope_key && supported
      && isDeepStrictEqual(holdMember({ id: row.id, ...supplied.get(row.fingerprint) }), anchor.members[index])
      && (!first || hold.openedAt === hold.lastSeenAt)
  })
}

// Called only under the keep transaction's state and active registration locks.
// A hold fingerprint can survive later intakes. Bind its first observation or
// require an unbroken chain of verified captures through the current state.
async function readStandaloneKeepOriginWithin(trx, { scope, action, state, row, observed }) {
  const keys = where(scope)
  if (!keys || !text(scope.writeScopeKey) || !text(state?.id) || !text(row?.id)
    || state.write_scope_key !== scope.writeScopeKey || row.write_scope_key !== scope.writeScopeKey) return null
  const { registration_id, ...target } = keys
  if (Object.entries(target).some(([k, v]) => state[k] !== v || row[k] !== v)) return null
  const current = rowToState(state)
  const hold = rowToHold(row)
  const revision = hold.detail?.reason === 'component_identity_conflict'
  if (!isDeepStrictEqual(current, observed) || current.lastComputationLane !== 'small_preview'
    || !Number.isSafeInteger(current.version) || current.version < 1
    || !Number.isSafeInteger(current.decisionVersion) || current.decisionVersion < 0
    || current.lastComputationSuspended !== true || !validDigest(current.lastComputationSourceContentDigest)
    || !text(current.lastComputationGenerationToken) || !text(current.holdSetFingerprint)
    || !(revision ? observedPreviewLifetime(hold, current) : observedPreviewHold(hold, current))) return null

  // Deliberately omit the digest from the lookup. A second binding for this
  // lifetime makes the caller's echo ambiguous even if one digest is current.
  const key = { registration_id, state_id: state.id, hold_id: hold.id }
  const result = await trx.select(MEMBERS, { where: key, limit: 2 })
  const pointers = Array.isArray(result) ? result : result?.rows
  if (!Array.isArray(pointers) || pointers.length !== 1) return null
  const [pointer] = pointers
  if (Object.entries(key).some(([k, v]) => pointer?.[k] !== v) || !text(pointer.occurrence_digest)
    || pointer.source_content_digest !== current.lastComputationSourceContentDigest) return null
  const query = { ...keys, state_id: state.id, occurrence_digest: pointer.occurrence_digest,
    source_content_digest: pointer.source_content_digest }
  const source = await trx.selectOne(TABLE, query)
  if (!source || Object.entries(query).some(([k, v]) => source[k] !== v)) return null
  const bundle = decode(scope, source, action)
  if (!bundle) return null
  const { anchor } = JSON.parse(source.payload)
  const member = anchor.members.find(m => m.id === hold.id)
  if (anchor.reviewOnly || (revision && !matchesStandaloneRevision(hold, bundle, source, anchor, member))) return null
  // Null belongs to pre-witness receipts only. Zero explicitly records that a
  // new intake was not proven, even when two computations share a timestamp.
  const witness = parseStrictVersion(source.verified_preview_state_version)
  const first = anchor.stateVersion === current.version && hold.openedAt === hold.lastSeenAt
    && (source.verified_preview_state_version == null || witness === current.version)
  const repeated = Number.isSafeInteger(anchor.stateVersion) && anchor.stateVersion > 0 && anchor.stateVersion < current.version
    && witness === current.version
  if ((!first && !repeated) || anchor.decisionVersion !== current.decisionVersion
    || anchor.generationToken !== current.lastComputationGenerationToken
    || holdSetFingerprintOf(anchor.members.map(m => m.fingerprint)) !== current.holdSetFingerprint
    || !isDeepStrictEqual(member, holdMember(row))) return null
  return { registrationId: registration_id, snapshotVersion: bundle.snapshotBatch.snapshotVersion }
}

// Shared by the locked capture and the read-only prior deferral projection.
function dualSpecEvidence({ state, registry, query }, row, records, archive, pointers, originals) {
  const { tenant_id, sheet_id, project_no, registration_id, state_id, source_content_digest } = query
  const target = { tenant_id, sheet_id, project_no }
  const writeScope = sheetWriteScopeKey(sheet_id)
  const plan = rowToChangePlan(row)
  if (!text(plan?.id) || !text(plan.confirmedBy) || !plan.confirmedAt || plan.confirmedAt !== plan.createdAt
    || !Array.isArray(records) || records.length !== 2 || plan.holdIds.length !== 2 || !plan.holdIds.every(text)
    || plan.holdIds[0] >= plan.holdIds[1] || plan.sourceContentDigest !== source_content_digest
    || row.execution_id != null || row.written_at != null || row.recovered_from_change_plan_id != null
    || !isDeepStrictEqual(row.continuation_ids, []) || !isDeepStrictEqual(row.absorbed_change_plan_ids, [])
    || row.write_scope_key !== writeScope || state?.write_scope_key !== writeScope || state.id !== state_id
    || registry?.id !== registration_id || registry.status !== 'active'
    || Object.entries(target).some(([k, v]) => row[k] !== v || state[k] !== v || registry[k] !== v)) return null
  const registeredAt = Math.max(new Date(registry.created_at).getTime(), new Date(registry.restored_at ?? registry.created_at).getTime())
  const writes = reviewWriteSet(row, 'unwritten')
  const byRecord = new Map(records.map(record => [record.recordId, record]))
  if (!registry.created_at || !Number.isFinite(registeredAt) || writes?.size !== 2 || byRecord.size !== 2) return null
  const original = { ...target, registration_id, state_id, source_content_digest, occurrence_digest: digest(plan.holdIds) }
  if (!archive || Object.entries(original).some(([k, v]) => archive[k] !== v)) return null
  const membership = { registration_id, state_id, source_content_digest, occurrence_digest: original.occurrence_digest }
  if (!Array.isArray(pointers) || pointers.length !== 2
    || pointers.some(pointer => Object.entries(membership).some(([k, v]) => pointer?.[k] !== v))
    || !isDeepStrictEqual(pointers.map(pointer => pointer.hold_id).sort(), plan.holdIds)) return null
  const prior = []
  for (const id of plan.holdIds) {
    const closed = { ...target, write_scope_key: writeScope, id, status: 'resolved', kind: 'content_change',
      resolution: 'change_plan_confirmed', resolved_by: plan.confirmedBy }
    const old = originals.find(item => item?.id === id)
    const member = holdMember(old)
    const hold = rowToHold(old)
    if (!member || Object.entries(closed).some(([k, v]) => old[k] !== v)
      || !hold.openedAt || Date.parse(hold.openedAt) < registeredAt || !hold.lastSeenAt
      || hold.openedAt > hold.lastSeenAt || hold.lastSeenAt > plan.confirmedAt || hold.resolvedAt !== plan.confirmedAt
      || hold.continuationId || hold.runbookOnly || hold.confirmable || hold.notConfirmableReason !== 'needs_step5'
      || !isOrdinarySpecificationOnlyChange(hold.detail) || hold.subject?.recordId !== member.recordId
      || holdFingerprint(hold) !== member.fingerprint) return null
    const live = byRecord.get(member.recordId)
    const write = writes.get(member.recordId)
    const cell = write?.fields.componentSpec
    const { before, after } = hold.detail.fields.componentSpec
    if (!live || live.key !== member.key || !Number.isSafeInteger(live.recordVersion) || live.recordVersion < member.recordVersion
      || !isDeepStrictEqual(live.fields, hold.detail.fields) || (live.fingerprint !== undefined && live.fingerprint !== member.fingerprint)
      || !cell || write.key !== member.key || write.root !== false || write.inContinuation !== null
      || Object.keys(write.fields).length !== 1 || cell.before !== before || cell.after !== after
      || cell.afterCanonical !== canonicalChangeValue(after, { type: 'string' })) return null
    byRecord.delete(member.recordId)
    prior.push({ member, after })
  }
  if (holdSetFingerprintOf(prior.map(p => p.member.fingerprint)) !== plan.holdSetFingerprint) return null
  const current = rowToState(state)
  return { archive, pair: prior, at: { stateVersion: current.version, decisionVersion: current.decisionVersion } }
}

function matchDualSpec(bundle, { archive, pair, at }) {
  if (!bundle) return null
  const { anchor } = JSON.parse(archive.payload)
  if (anchor.members.length !== 2 || !text(anchor.generationToken)
    || !Number.isSafeInteger(anchor.stateVersion) || anchor.stateVersion < 1 || at.stateVersion <= anchor.stateVersion
    || !Number.isSafeInteger(anchor.decisionVersion) || anchor.decisionVersion < 0
    || at.decisionVersion !== anchor.decisionVersion + 1) return null
  for (const { member, after } of pair) {
    const line = bundle.sourcesByKey.get(member.key)?.line
    if (line?.lineStatus !== 'active' || !(line.bomLevel > 0) || line.spec !== after
      || !matchesHeldMember(anchor.members.find(m => m.id === member.id), member, anchor, at)) return null
  }
  return bundle
}

// One statement supplies both complete archive partitions and all five lifetimes:
// two confirmed, two reopened, and the new successor of the one that was kept.
// This hint never assigns a receipt to that superseded predecessor.
function verifiedDualSpecDeferral(scope, currentId, evidence) {
  const keys = where(scope)
  const { state, registry, plan, original, current, holds, pointers, priorId } = evidence || {}
  const decision = rowToChangePlan(plan)
  const observed = rowToState(state)
  if (!keys || !scope.action || !text(priorId) || !text(currentId) || !text(observed?.id)
    || decision?.status !== 'invalidated' || decision.invalidatedReason !== 'protected_spec_change'
    || !decision.invalidatedAt || decision.confirmedAt > decision.invalidatedAt
    || observed.lastComputationLane !== 'small_preview' || !observed.lastComputationSuspended
    || !observed.lastComputationAt || !Array.isArray(holds) || holds.length !== 5
    || !Array.isArray(pointers) || pointers.length !== 4 || !original || !current
    || current.state_id !== state.id || current.source_content_digest !== observed.lastComputationSourceContentDigest
    || current.source_content_digest === original.source_content_digest || current.source_binding !== original.source_binding
    || parseStrictVersion(current.source_version) !== parseStrictVersion(original.source_version) + 1) return false
  const { registration_id, ...target } = keys
  if (new Set(holds.map(h => h?.id)).size !== 5 || holds.some(h => !holdMember(h) || h.write_scope_key !== state.write_scope_key
    || Object.entries(target).some(([k, v]) => h[k] !== v))) return false
  const all = holds.map(rowToHold)
  const reopened = all.filter(h => h.openedAt === decision.invalidatedAt)
  const live = all.filter(h => h.status === 'open')
  const prior = reopened.find(h => h.id === priorId)
  const sibling = reopened.find(h => h.id !== priorId)
  const next = live.find(h => h.id === currentId)
  if (reopened.length !== 2 || live.length !== 2 || !next || next === sibling || sibling?.status !== 'open'
    || prior?.status !== 'superseded' || prior.resolution !== 'superseded_by_computation'
    || prior.resolvedAt !== next.openedAt || !(next.openedAt > decision.invalidatedAt)
    || prior.openedLane !== sibling.openedLane || !['small_apply', 'small_preview'].includes(prior.openedLane)
    || !text(prior.openedGenerationToken) || prior.openedGenerationToken !== sibling.openedGenerationToken
    || next.openedLane !== 'small_preview' || live.some(h => h.lastSeenAt !== observed.lastComputationAt)
    || holdSetFingerprintOf(live.map(h => h.fingerprint)) !== observed.holdSetFingerprint
    || [prior, sibling, next].some(h => decision.holdIds.includes(h.id) || h.kind !== 'content_change'
      || h.continuationId || h.confirmable || h.runbookOnly || h.notConfirmableReason !== 'needs_step5'
      || !isOrdinarySpecificationOnlyChange(h.detail) || h.subject?.recordId !== h.detail.recordId
      || holdFingerprint(h) !== h.fingerprint)) return false
  const oldCell = prior.detail.fields.componentSpec
  const cell = next.detail.fields.componentSpec
  if (next.detail.recordId !== prior.detail.recordId || next.detail.key !== prior.detail.key
    || next.detail.recordVersion < prior.detail.recordVersion || cell.before !== oldCell.before || cell.after === oldCell.after) return false
  const query = { ...keys, state_id: state.id, source_content_digest: decision.sourceContentDigest }
  const receipt = dualSpecEvidence({ state, registry, query }, plan, reopened.map(h => ({ ...h.detail, fingerprint: h.fingerprint })),
    original, pointers.filter(p => p.source_content_digest === decision.sourceContentDigest), holds)
  const before = receipt && matchDualSpec(decode(scope, original, scope.action), receipt)
  if (!before) return false
  const after = decode(scope, current, scope.action)
  if (!after || after.snapshotLines.length !== before.snapshotLines.length) return false
  const { anchor } = JSON.parse(current.payload)
  const at = { stateVersion: observed.version, decisionVersion: observed.decisionVersion }
  if (anchor.members.length !== 2 || anchor.decisionVersion !== at.decisionVersion
    || !Number.isSafeInteger(anchor.stateVersion) || anchor.stateVersion > at.stateVersion
    || anchor.stateVersion <= JSON.parse(original.payload).anchor.stateVersion
    || !text(anchor.generationToken) || anchor.generationToken !== observed.lastComputationGenerationToken
    || next.openedGenerationToken !== anchor.generationToken) return false
  for (const hold of live) {
    const line = after.sourcesByKey.get(hold.detail.key)?.line
    if (line?.lineStatus !== 'active' || !(line.bomLevel > 0) || line.spec !== hold.detail.fields.componentSpec.after
      || !matchesHeldMember(anchor.members.find(m => m.id === hold.id), holdMember(hold), anchor, at)
      || !pointers.some(p => p.hold_id === hold.id && p.registration_id === registration_id && p.state_id === state.id
        && p.source_content_digest === current.source_content_digest && p.occurrence_digest === current.occurrence_digest)) return false
  }
  return onlySpecificationChanged(before, after, next.detail.key, oldCell.after, cell.after)
}

function onlySpecificationChanged(before, after, key, from, to) {
  // The changed line must explain the whole new PLM intake. Compare by the
  // authenticated occurrence key, including every unheld line and the sibling.
  if (!before || !after || before.snapshotLines.length !== after.snapshotLines.length
    || before.sourcesByKey.get(key)?.line.spec !== from || after.sourcesByKey.get(key)?.line.spec !== to) return false
  const rows = new Map(before.expansionResult.rows.map(raw => [raw.idempotencyKey, raw]))
  return after.expansionResult.rows.every(raw => {
    const old = rows.get(raw.idempotencyKey)
    if (raw.idempotencyKey !== key) return isDeepStrictEqual(raw, old)
    return old?.spec === from && raw.spec === to && (!Object.hasOwn(old, 'componentSpec') || old.componentSpec === from)
      && isDeepStrictEqual(raw, { ...old, spec: to, ...(Object.hasOwn(old, 'componentSpec') ? { componentSpec: to } : {}) })
  })
}

// Re-read every stored line, the sync record and its project, through physical
// field translation. Fail closed on ambiguity or partial writes in either store.
function createSelectedRuntimeSource({ db, recordsApi, provisioning, permission, runArchiveWithin, readScopes } = {}) {
  async function readMvp(api, scope, objectId, filters) {
    const projectId = `${scope.tenantId}:integration-core`
    const sheet = await provisioning.findObjectSheet({ projectId, objectId })
    if (!text(sheet?.id)) return []
    const scoped = await createTargetScopedRecordsApi(api, { sheetId: sheet.id, objectId }, { provisioning, projectId, readOnly: true })
    return (await queryAllRecords({ id: sheet.id, scoped }, filters)).map(recordData)
  }
  async function verified(scope, row, action, api = recordsApi, returnOnly = false) {
    const bundle = returnOnly ? materialize(scope, row, action, true) : decode(scope, row, action)
    if (!bundle) return null
    const { snapshotBatch, snapshotLines, syncRun } = bundle
    const { projectId, snapshotBatchId, syncRunId, sourceSystem } = snapshotBatch
    const projects = await readMvp(api, scope, PROJECT_OBJECT_ID, { projectId })
    if (projects.length !== 1 || projects[0].projectId !== projectId || projects[0].projectStatus !== 'active'
      || projects[0].sourceProjectNo !== scope.projectNo || projects[0].sourceSystem !== sourceSystem) return null
    const batches = await readMvp(api, scope, BATCH_OBJECT_ID, { snapshotBatchId })
    if (batches.length !== 1 || !['draft', 'active', 'superseded'].includes(batches[0].snapshotStatus)
      || batches[0].sourceSystem !== sourceSystem || batches[0].projectId !== projectId
      || batches[0].syncRunId !== syncRunId || batches[0].snapshotBatchId !== snapshotBatchId
      || parseStrictVersion(batches[0].snapshotVersion) !== snapshotBatch.snapshotVersion) return null
    if (returnOnly && (batches[0].snapshotStatus !== 'draft' || projects[0].lastSyncRunId !== syncRunId)) return null
    const runs = await readMvp(api, scope, RUN_OBJECT_ID, { runId: syncRunId })
    if (runs.length !== 1 || !isDeepStrictEqual(runs[0], syncRun)) return null
    const lines = await readMvp(api, scope, LINE_OBJECT_ID, { snapshotBatchId })
    const indexed = new Map(lines.map(line => [line.snapshotLineId, line]))
    if (lines.length !== snapshotLines.length || indexed.size !== lines.length
      || snapshotLines.some(line => !isDeepStrictEqual(indexed.get(line.snapshotLineId), line))) return null
    return bundle
  }
  async function current(trx, scope, expected, allowCompleted = false) {
    const keys = where(scope)
    if (permission !== 'admin' || !keys || !validDigest(expected?.sourceContentDigest)) return null
    const { registration_id, ...target } = keys
    const state = await trx.selectOneForUpdate(REFRESH_STORE_TABLES.state, target)
    if (!text(state?.id) || Object.entries(target).some(([k, v]) => state[k] !== v)
      || state.last_computation_lane !== 'small_preview' || state.last_computation_suspended !== true
      || !text(expected.generationToken) || state.last_computation_generation_token !== expected.generationToken
      || state.hold_set_fingerprint !== expected.holdSetFingerprint
      || (!text(expected.holdSetFingerprint) && !(allowCompleted && expected.holdSetFingerprint === null))
      || state.last_computation_source_content_digest !== expected.sourceContentDigest
      || (expected.stateId !== undefined && state.id !== expected.stateId)
      || (expected.stateVersion !== undefined && parseStrictVersion(state.version) !== expected.stateVersion)) return null
    const registry = await trx.selectOneForUpdate('integration_stock_prep_project_target', target)
    if (registry?.id !== registration_id || registry.status !== 'active' || Object.entries(target).some(([k, v]) => registry[k] !== v)) return null
    const result = await trx.select(REFRESH_STORE_TABLES.hold, { where: { ...target, status: 'open' }, orderBy: ['id', 'ASC'], limit: 1000, offset: 0 })
    const holds = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(holds) || (!allowCompleted && !holds.length) || holds.length >= 1000
      || new Set(holds.map(h => h.id)).size !== holds.length
      || holds.some(h => !text(h.id) || h.status !== 'open' || h.kind !== 'content_change' || !text(h.fingerprint)
        || Object.entries(target).some(([k, v]) => h[k] !== v))
      || holdSetFingerprintOf(holds.map(h => h.fingerprint)) !== expected.holdSetFingerprint) return null
    const members = holds.map(holdMember)
    const stateVersion = parseStrictVersion(state.version)
    const decisionVersion = state.decision_version === 0 || state.decision_version === '0' ? 0 : parseStrictVersion(state.decision_version)
    if (!stateVersion || decisionVersion === null || members.some(m => !m)
      || new Set(members.map(m => m.fingerprint)).size !== members.length
      || (expected.decisionVersion !== undefined && decisionVersion !== expected.decisionVersion)) return null
    const lookup = { registration_id, state_id: state.id, source_content_digest: expected.sourceContentDigest }
    const query = { ...target, ...lookup, occurrence_digest: digest(members.map(m => m.id).sort()) }
    return { query, lookup, holds, state, registry, anchor: { stateVersion, decisionVersion, generationToken: expected.generationToken, members } }
  }

  // The two rows must have been confirmed from ONE complete receipt. The state
  // and registration are already locked. Read the saved IDs, never search for
  // an archive by drawing, specification or source content alone.
  async function dualSpecReceipt(trx, locked, row, records) {
    const plan = rowToChangePlan(row)
    if (plan?.holdIds.length !== 2 || !plan.holdIds.every(text)) return null
    const { registration_id, state_id, source_content_digest, tenant_id, project_no, sheet_id } = locked.query
    const target = { tenant_id, project_no, sheet_id }
    const membership = { registration_id, state_id, source_content_digest, occurrence_digest: digest(plan.holdIds) }
    const archive = await trx.selectOne(TABLE, { ...target, ...membership })
    if (!archive) return null
    const result = await trx.select(MEMBERS, { where: membership, limit: 3 })
    const pointers = Array.isArray(result) ? result : result?.rows
    const originals = []
    for (const id of plan.holdIds) originals.push(await trx.selectOne(REFRESH_STORE_TABLES.hold, { ...target, id }))
    return dualSpecEvidence(locked, row, records, archive, pointers, originals)
  }

  async function verifiedDualSpec(scope, action, receipt, api) {
    return matchDualSpec(await verified(scope, receipt.archive, action, api), receipt)
  }

  // The immutable MVP read is also available while an apply holds its lease.
  // No capture, generation change or dispatch capability is needed here.
  async function verifyProtectedSpecArchiveWithin(trx, { scope, action, records, proof }) {
    const keys = where(scope)
    if (permission !== 'admin' || !keys || !text(proof?.stateId) || !text(proof.planId)
      || !validDigest(proof.sourceContentDigest) || !recordsApi || !provisioning) return false
    const { registration_id, ...target } = keys
    const query = { ...keys, state_id: proof.stateId, source_content_digest: proof.sourceContentDigest }
    const state = await trx.selectOne(REFRESH_STORE_TABLES.state, { ...target, id: proof.stateId })
    const registry = await trx.selectOne('integration_stock_prep_project_target', { ...target, id: registration_id })
    const row = await trx.selectOne(REFRESH_STORE_TABLES.changePlan, { ...target, id: proof.planId, status: 'confirmed' })
    if (state?.last_computation_source_content_digest !== proof.sourceContentDigest
      || row?.status !== 'confirmed' || row.id !== proof.planId || row.invalidated_at != null || row.invalidated_reason != null
      || !isDeepStrictEqual(rowToChangePlan(row).holdIds, proof.holdIds)) return false
    const receipt = await dualSpecReceipt(trx, { state, registry, query }, row, records)
    return !!receipt && !!await verifiedDualSpec(scope, action, receipt, recordsApi)
  }

  // Both replacements originally belonged to one protected decision. One may
  // leave the open set without a new hold on the withdrawal or its immediate retry.
  // The old physical draft and the complete new expansion are checked together
  // in the host checkout before the remaining row gets a review-only receipt.
  async function restoredSpecification(trx, locked, input, row, plan, live) {
    const { state, query, anchor } = locked
    const { tenant_id, sheet_id, project_no, registration_id, state_id } = query
    const observed = rowToState(state)
    if (plan.sourceContentDigest === query.source_content_digest || plan.confirmedAt > plan.invalidatedAt
      || input.stateId !== state_id || input.stateVersion !== anchor.stateVersion || input.decisionVersion !== anchor.decisionVersion
      || input.openedCount !== 0 || input.holds.length !== 1 || live.lastSeenAt !== observed.lastComputationAt
      || !(live.lastSeenAt > plan.invalidatedAt) || !isDeepStrictEqual(holdMember({ ...input.holds[0], id: live.id }), anchor.members[0])
      || !isDeepStrictEqual(input.holds[0].detail?.fields, live.detail.fields)) return null
    const result = await trx.select(REFRESH_STORE_TABLES.hold, {
      where: { tenant_id, sheet_id, project_no, opened_at: row.invalidated_at }, limit: 3,
    })
    const rows = Array.isArray(result) ? result : result?.rows
    if (!Array.isArray(rows) || rows.length !== 2) return null
    const reopened = rows.map(rowToHold)
    const withdrawn = reopened.find(h => h.id !== live.id)
    if (!isDeepStrictEqual(reopened.find(h => h.id === live.id), live)
      || withdrawn?.status !== 'superseded' || withdrawn.resolution !== 'superseded_by_computation'
      || !withdrawn.resolvedAt || !withdrawn.lastSeenAt
      || withdrawn.lastSeenAt < plan.invalidatedAt || withdrawn.lastSeenAt > withdrawn.resolvedAt
      || reopened.some((h, i) => !holdMember(h) || h.kind !== 'content_change' || h.continuationId || h.confirmable
        || h.runbookOnly || h.notConfirmableReason !== 'needs_step5' || h.openedAt !== plan.invalidatedAt
        || h.openedLane !== live.openedLane || !['small_preview', 'small_apply'].includes(h.openedLane)
        || !text(h.openedGenerationToken) || h.openedGenerationToken !== live.openedGenerationToken
        || rows[i].write_scope_key !== state.write_scope_key || plan.holdIds.includes(h.id)
        || !isOrdinarySpecificationOnlyChange(h.detail) || h.subject?.recordId !== h.detail.recordId
        || holdFingerprint(h) !== h.fingerprint)) return null
    // Two computations can share a millisecond. Only a reconciliation that
    // actually closed one hold can use its own timestamp as the withdrawal.
    if (input.supersededCount === 1) {
      if (withdrawn.resolvedAt !== observed.lastComputationAt || input.previousPreview || input.restorationTargets) return null
    } else if (input.supersededCount !== 0 || !immediateRestorationRetry(locked, input, live, withdrawn)) return null
    const { before, after } = withdrawn.detail.fields.componentSpec
    if (!text(before)) return null
    for (const hold of reopened) {
      if (await trx.selectOne(MEMBERS, { registration_id, state_id, hold_id: hold.id })) return null
    }
    const old = { ...locked, query: { ...query, source_content_digest: plan.sourceContentDigest } }
    const receipt = await dualSpecReceipt(trx, old, row, reopened.map(h => ({ ...h.detail, fingerprint: h.fingerprint })))
    if (!receipt) return null
    const latest = await trx.select(TABLE, { where: { registration_id }, orderBy: ['source_version', 'DESC'], limit: 1 })
    const versions = Array.isArray(latest) ? latest : latest?.rows
    if (versions?.length !== 1 || versions[0].source_batch_id !== receipt.archive.source_batch_id
      || versions[0].source_version !== receipt.archive.source_version) return null
    return { restoration: { receipt, key: withdrawn.detail.key, from: after, to: before } }
  }

  // A protected specification opens a NEW decision lifetime for the SAME intake.
  // Only that atomic transition can reuse an earlier draft. Repeated content alone
  // (e.g. M2 -> M3 -> M2) is a new intake. Never point the new hold at the old receipt.
  async function protectedSpecArchive(trx, locked, input) {
    const { query, holds, anchor } = locked
    if (holds.length > 2) return { fresh: true }
    const open = holds.map(rowToHold)
    const [live] = open
    const { tenant_id, sheet_id, project_no, source_content_digest } = query
    const target = { tenant_id, sheet_id, project_no }
    const filter = { ...target, status: 'invalidated', invalidated_reason: 'protected_spec_change' }
    // Check both lifetimes before treating a damaged pair as a new preview.
    // In particular, a lost member changes the set fingerprint.
    const dates = new Map(open.flatMap((hold, i) => hold.openedAt ? [[hold.openedAt, holds[i].opened_at]] : []))
    const plans = []
    for (const invalidated_at of dates.values()) {
      const result = await trx.select(REFRESH_STORE_TABLES.changePlan, { where: { ...filter, invalidated_at }, limit: 2 })
      const rows = Array.isArray(result) ? result : result?.rows
      if (!Array.isArray(rows) || rows.length + plans.length > 1) return null
      plans.push(...rows)
    }
    if (!plans.length) return { fresh: true }
    const [row] = plans
    const plan = rowToChangePlan(row)
    if (Object.entries(filter).some(([k, v]) => row[k] !== v) || !plan.invalidatedAt) return null
    if (plan.holdIds.length === 2 || plan.recordCount === 2) {
      if (open.length === 1) return restoredSpecification(trx, locked, input, row, plan, live)
      // A later intake can retain one unchanged sibling. Both source and hold
      // set must have changed, with a genuinely later lifetime for the other row.
      if (open.length === 2 && plan.sourceContentDigest !== source_content_digest
        && plan.holdSetFingerprint !== holdSetFingerprintOf(open.map(hold => hold.fingerprint))
        && open.some(hold => hold.openedAt > plan.invalidatedAt)) return { fresh: true }
      if (open.length !== 2 || plan.confirmedAt > plan.invalidatedAt
        || open.some((hold, i) => hold.openedAt !== plan.invalidatedAt || hold.openedLane !== live.openedLane
          || !['small_preview', 'small_apply'].includes(hold.openedLane) || !text(hold.openedGenerationToken)
          || hold.openedGenerationToken !== live.openedGenerationToken || holds[i].write_scope_key !== locked.state.write_scope_key
          || hold.continuationId || hold.runbookOnly || plan.holdIds.includes(hold.id)
          || !isOrdinarySpecificationOnlyChange(hold.detail) || holdFingerprint(hold) !== hold.fingerprint)) return null
      return dualSpecReceipt(trx, locked, row, open.map(hold => ({ ...hold.detail, fingerprint: hold.fingerprint })))
    }
    if (holds.length !== 1 || !isOrdinaryProtectedSpecificationChange(live.detail)
      || plan.sourceContentDigest !== source_content_digest || plan.holdSetFingerprint !== holdSetFingerprintOf([live.fingerprint])) return { fresh: true }
    if (plan.invalidatedAt !== live.openedAt
      || plan.executionId || plan.writtenAt || plan.continuationIds.length || plan.holdIds.length !== 1
      || !text(plan.holdIds[0]) || plan.holdIds[0] === live.id || !plan.confirmedAt || !text(plan.confirmedBy)
      || holdFingerprint(live) !== live.fingerprint) return null
    const closed = { ...target, id: plan.holdIds[0], status: 'resolved', kind: 'content_change',
      fingerprint: live.fingerprint, resolution: 'change_plan_confirmed', resolved_by: plan.confirmedBy }
    const old = await trx.selectOne(REFRESH_STORE_TABLES.hold, closed)
    const prior = holdMember(old)
    const archivedHold = rowToHold(old)
    const [now] = anchor.members
    if (!prior || Object.entries(closed).some(([k, v]) => old[k] !== v) || archivedHold.resolvedAt !== plan.confirmedAt
      || holdFingerprint(archivedHold) !== live.fingerprint || archivedHold.detail.reason !== live.detail.reason
      || !isDeepStrictEqual(archivedHold.detail.fields, live.detail.fields) || prior.recordId !== now.recordId
      || prior.key !== now.key || prior.recordVersion > now.recordVersion) return null
    const original = { ...query, occurrence_digest: digest([prior.id]) }
    const archive = await trx.selectOne(TABLE, original)
    // Capture may have been unavailable when this project was first previewed.
    if (!archive) return { fresh: true, protectedReopen: true }
    if (Object.entries(original).some(([k, v]) => archive[k] !== v) || !await hasMember(trx, archive, prior.id)) return null
    return { archive, prior }
  }

  // A lost pointer after a partial dispatch leaves a shorter set of open holds.
  // Its digest differs from the original partition, so an exact digest miss alone
  // cannot prove a new intake. Check only this registration/state/content under
  // the state lock. Read one bounded payload at a time, newest version first.
  async function disjointPartition(trx, query, members, { scope, action }) {
    // A changed external source can have identical content. Look across held
    // bindings before treating the remaining lifetimes as a new partition.
    if (await trx.selectOne(TABLE, query)) return false
    const { occurrence_digest: requested, ...partition } = query
    const { tenant_id, project_no, sheet_id, registration_id } = partition
    const keys = { tenant_id, project_no, sheet_id, registration_id }
    const ids = new Set(members.map(m => m.id))
    let lastVersion = Infinity
    let budget = 2 * MAX_PAYLOAD_BYTES
    for (let pageNo = 0; pageNo < READ_MAX_PAGES; pageNo++) {
      const range = pageNo ? { source_version: { lte: lastVersion - 1 } } : undefined
      const page = await trx.select(TABLE, { where: partition, orderBy: ['source_version', 'DESC'], limit: 1, range })
      const rows = Array.isArray(page) ? page : page?.rows
      if (!Array.isArray(rows) || rows.length > 1) return false
      if (!rows.length) return true
      const [row] = rows
      const version = parseStrictVersion(row?.source_version)
      if (!version || version >= lastVersion || Object.entries(partition).some(([k, v]) => row[k] !== v)
        || row.occurrence_digest === requested || typeof row.payload !== 'string') return false
      const bytes = Buffer.byteLength(row.payload)
      if (bytes > MAX_PAYLOAD_BYTES || bytes > budget) return false
      budget -= bytes
      lastVersion = version
      if (row.payload_digest !== payloadDigest(keys, version, row)) {
        // Original and return receipts carry no hold lifetime. Only skip a
        // return after validating its own domain, action and complete BOM.
        if (row.payload_digest !== originalArchivePayloadDigest(row, version)) {
          try {
            if (!materialize(scope, row, action, true) || await trx.selectOne(MEMBERS, membershipOf(row))) return false
          } catch { return false }
        }
        continue
      }
      let prior
      try { prior = JSON.parse(row.payload) } catch { return false }
      const previous = prior?.anchor?.members
      if (!Array.isArray(previous) || !previous.length || previous.some(m => !text(m?.id) || ids.has(m.id))
        || digest(previous.map(m => m.id).sort()) !== row.occurrence_digest) return false
      if (version === 1) return true
    }
    return false // Never assume disjointness after a truncated archive scan.
  }

  async function hasMember(trx, row, holdId) {
    const key = { registration_id: row.registration_id, state_id: row.state_id, hold_id: holdId,
      source_content_digest: row.source_content_digest, occurrence_digest: row.occurrence_digest }
    const pointer = await trx.selectOne(MEMBERS, key)
    return pointer && Object.entries(key).every(([k, v]) => pointer[k] === v)
  }

  // Only a locked current read can trace a reopened hold back through intervening
  // previews. A missing version, new lifetime or truncated scan proves nothing.
  // Keep one verified archive at a time and return only the requested physical lines.
  async function interveningLines(trx, scope, action, currentRow, live, hold, link) {
    const member = holdMember(hold)
    const end = parseStrictVersion(currentRow.source_version)
    const start = link.sourceVersion
    if (!member || !live.members.some(m => isDeepStrictEqual(m, member))
      || link.stateId !== currentRow.state_id || link.generationToken !== live.generationToken
      || !Number.isSafeInteger(link.stateVersion) || link.stateVersion < 1
      || !Number.isSafeInteger(link.decisionVersion) || link.decisionVersion < 0
      || !Number.isSafeInteger(start) || start < 1 || !end || end - start < 2 || end - start - 1 > READ_MAX_PAGES) return null
    let previous = link
    function follows(anchor) {
      // Every intervening batch required a fresh computation beyond any decisions.
      return !anchor.reviewOnly && anchor.generationToken === live.generationToken && Number.isSafeInteger(anchor.stateVersion)
        && Number.isSafeInteger(anchor.decisionVersion) && anchor.decisionVersion > link.decisionVersion
        && anchor.decisionVersion >= previous.decisionVersion
        && anchor.stateVersion - previous.stateVersion > anchor.decisionVersion - previous.decisionVersion
        && anchor.members.some(m => isDeepStrictEqual(m, member))
    }
    const lines = []
    let budget = 2 * MAX_PAYLOAD_BYTES
    const partition = { ...where(scope), state_id: currentRow.state_id, source_binding: currentRow.source_binding }
    for (let version = start + 1; version < end; version++) {
      const page = await trx.select(TABLE, { where: { ...partition, source_version: version }, limit: 2 })
      const rows = Array.isArray(page) ? page : page?.rows
      if (!Array.isArray(rows) || rows.length !== 1) return null
      const [row] = rows
      if (parseStrictVersion(row?.source_version) !== version || Object.entries(partition).some(([k, v]) => row[k] !== v)
        || typeof row.payload !== 'string') return null
      budget -= Buffer.byteLength(row.payload)
      if (budget < 0) return null
      const bundle = await verified(scope, row, action)
      if (!bundle) return null
      const { anchor } = JSON.parse(row.payload)
      if (!follows(anchor) || !await hasMember(trx, row, member.id)) return null
      lines.push(bundle.sourcesByKey.get(member.key))
      previous = anchor
    }
    return follows(JSON.parse(currentRow.payload).anchor) ? lines : null
  }

  // Retain the physical verification for this checkout only. Every line still
  // has to point back to a hold in the archived partition.
  function withHeldLineReader(trx, row, bundle, members) {
    const holdByLine = new Map(members.map(member => [bundle.sourcesByKey.get(member.key).snapshotLineId, member.id]))
    return { ...bundle, async readHeldLine(lineId) {
      const holdId = holdByLine.get(lineId)
      return holdId && await hasMember(trx, row, holdId) ? bundle.sourcesByLineId.get(lineId) : null
    } }
  }

  // Only a wholly new set of hold lifetimes may create a receipt. Partial overlap,
  // a missing member or conflicting pointers must never mint another physical batch.
  async function locate(trx, { query, lookup, anchor }, capture = null) {
    const pointers = new Set()
    for (const member of anchor.members) {
      const key = { ...lookup, hold_id: member.id }
      const pointer = await trx.selectOne(MEMBERS, key)
      if (pointer && (!text(pointer.occurrence_digest) || Object.entries(key).some(([k, v]) => pointer[k] !== v))) return null
      pointers.add(pointer?.occurrence_digest)
      if (pointers.size > 1) return null
    }
    const [original] = pointers
    if (!original) return capture && await disjointPartition(trx, query, anchor.members, capture) ? { fresh: true } : null
    const match = { ...query, occurrence_digest: original }
    const row = await trx.selectOne(TABLE, match)
    if (!row || Object.entries(match).some(([k, v]) => row[k] !== v)) return null
    return { row }
  }

  // Read the host's durable join of append and hold receipts on this checkout.
  // Replay successive decisions from the frozen original partition.
  async function readLinks(trx, scope, actorId) {
    if (!text(actorId) || typeof readScopes !== 'function') return null
    const { tenantId, sheetId, projectNo, registrationId } = scope
    const result = await readScopes(trx, { tenantId, sheetId, projectNo, registrationId, actorId })
    if (!Array.isArray(result?.links) || !Array.isArray(result.reductions ?? [])) return null
    return [...result.links, ...(result.reductions ?? []).map(r => ({ ...r, reduction: true }))]
  }
  async function priorLinks(trx, scope, actorId, locked, row) {
    if (!row || locked.query.occurrence_digest === row.occurrence_digest) return []
    return readLinks(trx, scope, actorId)
  }
  async function resume(trx, scope, prior, live, row, action, api, captureInput) {
    const bundle = await verified(scope, row, action, api)
    if (!bundle) return null
    const { anchor } = JSON.parse(row.payload)
    if (!Array.isArray(anchor?.members) || anchor.generationToken !== live.generationToken
      || !parseStrictVersion(anchor.stateVersion) || live.stateVersion < anchor.stateVersion
      || !Number.isSafeInteger(anchor.decisionVersion) || anchor.decisionVersion < 0
      || anchor.members.length !== live.members.length + live.decisionVersion - anchor.decisionVersion) return null
    const remaining = new Map(anchor.members.map(m => [m.id, m]))
    if (remaining.size !== anchor.members.length || digest([...remaining.keys()].sort()) !== row.occurrence_digest
      || live.members.some(member => !matchesHeldMember(remaining.get(member.id), member, anchor, live))) return null
    if (anchor.reviewOnly) {
      if (!captureInput || remaining.size !== 1 || live.members.length !== 1 || captureInput.openedCount !== 0
        || captureInput.stateId !== row.state_id || captureInput.stateVersion !== live.stateVersion
        || captureInput.decisionVersion !== live.decisionVersion
        || content(scope, action, captureInput.expansion) !== row.source_content_digest) return null
      return bundle
    }
    if (remaining.size === live.members.length) return withHeldLineReader(trx, row, bundle, anchor.members)
    if (!prior) return null
    const { tenantId, sheetId, projectNo, registrationId } = scope
    const target = { tenantId, sheetId, projectNo, registrationId }
    const links = prior.filter(link => remaining.has(link.holdId) || link.sourceBatchId === row.source_batch_id)
    if (links.length !== remaining.size - live.members.length || new Set(links.map(l => l.operationId)).size !== links.length) return null
    let version = anchor.stateVersion, decision = anchor.decisionVersion
    for (const link of links.sort((a, b) => a.decisionVersion - b.decisionVersion)) {
      const member = remaining.get(link.holdId)
      if (!member || !await hasMember(trx, row, member.id) || Object.entries(target).some(([k, v]) => link[k] !== v)
        || !text(link.operationId) || (link.reduction
          ? !Array.isArray(link.allocations) || !link.allocations.length
          : !text(link.recordId) || link.recordVersion !== 1)
        || link.stateId !== row.state_id || link.generationToken !== anchor.generationToken
        || !Number.isSafeInteger(link.stateVersion) || link.stateVersion < version || link.stateVersion >= live.stateVersion
        || link.decisionVersion !== decision || link.sourceContentDigest !== row.source_content_digest
        || link.sourceBatchId !== row.source_batch_id || link.sourceVersion !== bundle.snapshotBatch.snapshotVersion
        || !text(link.sourceLineId) || link.sourceLineId !== bundle.sourcesByKey.get(member.key)?.snapshotLineId
        || link.holdFingerprint !== member.fingerprint || link.priorRecordId !== member.recordId
        || link.holdSetFingerprint !== holdSetFingerprintOf([...remaining.values()].map(m => m.fingerprint))) return null
      const filter = { tenant_id: tenantId, sheet_id: sheetId, project_no: projectNo, id: member.id, status: 'resolved',
        kind: 'content_change', resolution: link.reduction ? 'selected_reduction_applied' : 'selected_append_applied' }
      const resolved = await trx.selectOne(REFRESH_STORE_TABLES.hold, filter)
      if (!resolved || Object.entries(filter).some(([k, v]) => resolved[k] !== v)) return null
      const resolvedMember = holdMember(resolved)
      if (!resolvedMember || link.priorRecordVersion !== resolvedMember.recordVersion
        || !matchesHeldMember(member, resolvedMember, anchor, link)) return null
      remaining.delete(member.id)
      version = link.stateVersion + 1
      decision++
    }
    return live.members.every(m => remaining.has(m.id)) ? withHeldLineReader(trx, row, bundle, anchor.members) : null
  }
  function archivePayload(preview, anchor) {
    return JSON.stringify({ ...JSON.parse(preview), anchor })
  }

  // The state lock serializes captures. Only a physically verified, exact repeat
  // may move the witness by one. Preserve the immutable payload and all original
  // members, even when normal dispatch replay tolerates later record versions.
  async function advancePreviewWitness(trx, locked, input, row, preview, bundle) {
    const previous = parseStrictVersion(row.verified_preview_state_version)
    const { query, anchor } = locked
    if (!previous || anchor.stateVersion !== previous + 1 || row.occurrence_digest !== query.occurrence_digest
      || !witnessedPreview(locked, input, false, bundle)) return
    const original = JSON.parse(row.payload).anchor
    if (!Number.isSafeInteger(original.stateVersion) || original.stateVersion > previous
      || archivePayload(preview, { ...anchor, stateVersion: original.stateVersion }) !== row.payload) return
    const result = await trx.updateRow(TABLE, { verified_preview_state_version: anchor.stateVersion }, {
      ...query, source_version: row.source_version, payload_digest: row.payload_digest,
      verified_preview_state_version: row.verified_preview_state_version,
    })
    const updated = Array.isArray(result) ? result : result?.rows
    if (updated?.length !== 1 || parseStrictVersion(updated[0]?.verified_preview_state_version) !== anchor.stateVersion) {
      throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
    }
  }

  async function capture(input) {
    const { scope, action, parameters, sourceContentDigest, holdSetFingerprint, expansion, holds } = input || {}
    const keys = where(scope)
    if (permission !== 'admin' || !keys || !isDeepStrictEqual(parameters, { projectNo: scope.projectNo })
      || !validDigest(sourceContentDigest) || !Array.isArray(holds) || !holds.length
      || holds.some(h => h?.kind !== 'content_change' || !text(h.fingerprint))
      || holdSetFingerprintOf(holds.map(h => h.fingerprint)) !== holdSetFingerprint) return null
    const sourceBinding = identity(scope, action)
    if (!sourceBinding || !text(input.actorId) || typeof runArchiveWithin !== 'function') return null
    const preview = JSON.stringify(previewPayload(action, expansion))
    if (Buffer.byteLength(preview) > MAX_PAYLOAD_BYTES) return null
    return db.transaction(async trx => {
      await trx.setLocalLockTimeout(3000)
      const locked = await current(trx, scope, input)
      if (!locked) return null
      const { query, lookup, anchor } = locked
      const located = await locate(trx, locked, { scope, action })
      const found = located?.fresh ? await protectedSpecArchive(trx, locked, input) : located
      if (!found) return null
      // Host operations on the same checkout must run sequentially, never nested.
      const prior = await priorLinks(trx, scope, input.actorId, locked, found.row)
      if (!prior) return null
      // Lock state and registry before the host locks the write generation. Keep the
      // physical draft, its readback and the private receipt on this checkout.
      const archiveScope = { ...scope, actorId: input.actorId, actionId: action.actionId, generationToken: input.generationToken }
      return runArchiveWithin(trx, archiveScope, async api => {
        if (!api) return null
        if (found.archive) {
          if (content(scope, action, expansion) !== sourceContentDigest) return null
          if (found.pair) return verifiedDualSpec(scope, action, found, api)
          const bundle = await verified(scope, found.archive, action, api)
          if (!bundle) return null
          const original = JSON.parse(found.archive.payload).anchor
          if (original.members.length !== 1 || !matchesHeldMember(original.members[0], found.prior, original, anchor)) return null
          return bundle
        }
        if (!found.fresh && !found.restoration) {
          const bundle = await resume(trx, scope, prior, anchor, found.row, action, api, input)
          if (bundle) await advancePreviewWitness(trx, locked, input, found.row, preview, bundle)
          return bundle
        }
        const payload = archivePayload(preview, found.restoration ? { ...anchor, reviewOnly: true } : anchor)
        if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return null
        const row = { ...query, source_binding: sourceBinding, payload }
        const ids = identifiers(scope, action, row, expansion)
        if (!ids) return null
        const versioned = version => ({ ...row, source_batch_id: ids.snapshotBatchId, source_version: version,
          payload_digest: payloadDigest(keys, version, row) })
        const draft = decode(scope, versioned(1), action)
        if (!draft) return null
        if (found.restoration) {
          const { receipt, key, from, to } = found.restoration
          const before = await verifiedDualSpec(scope, action, receipt, api)
          if (!onlySpecificationChanged(before, draft, key, from, to)) return null
        }
        const persisted = await persistStockPreparationSyncRun({ permission, recordsApi: api, provisioning,
          targetProjectId: `${scope.tenantId}:integration-core`, lockTenantId: scope.tenantId,
          ...ids, allocateSnapshotVersion: true, sourceSystem: action.source.kind,
          sourceProjectNo: scope.projectNo, expansionResult: draft.expansionResult, readPlan: action.source.readPlan })
        const batches = await readMvp(api, scope, BATCH_OBJECT_ID, { snapshotBatchId: ids.snapshotBatchId })
        const version = batches.length === 1 && parseStrictVersion(batches[0].snapshotVersion)
        if (!version || (found.restoration && version !== parseStrictVersion(found.restoration.receipt.archive.source_version) + 1)) {
          throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
        }
        const stored = versioned(version)
        const bundle = await verified(scope, stored, action, api)
        if (!bundle) throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
        stored.verified_preview_state_version = !found.protectedReopen && !found.restoration
          && witnessedPreview(locked, input, true, bundle) ? anchor.stateVersion : 0
        await trx.insertOne(TABLE, { ...stored, material_rules_at_receipt:
          persisted?.persisted === true && persisted.mode === 'created' ? rulesAtReceipt(locked.registry) : null })
        for (const member of anchor.members) {
          await trx.insertOne(MEMBERS, { ...lookup, hold_id: member.id, occurrence_digest: stored.occurrence_digest })
        }
        return bundle
      })
    })
  }
  // Lock the empty review without resolving it as a previously dispatched
  // batch or creating a new member pointer.
  async function verifyEmptyPreviewWithin(trx, binding, action, state, rulesVersion) {
    if (!identity(binding, action) || binding.holdSetFingerprint !== null || !text(binding.stateId)
      || !Number.isSafeInteger(binding.stateVersion) || !Number.isSafeInteger(binding.decisionVersion)) return false
    const locked = await current(trx, binding, binding, true)
    if (!locked || locked.holds.length || !isDeepStrictEqual(rowToState(locked.state), state)
      || locked.registry.material_change_rules_version !== rulesVersion) return false
    const scopeKey = sheetWriteScopeKey(binding.sheetId)
    if (locked.state.write_scope_key !== scopeKey) return false
    const generation = await trx.selectOne(PROJECT_WRITE_LOCK_TABLE, { scope_key: scopeKey })
    return generation?.scope_key === scopeKey && generation.generation_token === binding.generationToken && generation.lease_id === null
  }

  // Called on the checkout that proved the current empty computation and the
  // original + supplement pair. The predecessor must be the latest real intake,
  // or immediately precede this same receipt on an uninterrupted replay.
  async function captureReturnWithin(trx, { scope, action, state, previous, result, expansion, link, review, onArchiveAttempt }) {
    const keys = where(scope)
    const sourceBinding = identity(scope, action)
    const before = previous.state
    const generationToken = state.lastComputationGenerationToken
    const sourceContentDigest = state.lastComputationSourceContentDigest
    if (permission !== 'admin' || !keys || !sourceBinding || !text(scope.actorId) || typeof runArchiveWithin !== 'function'
      || readStockPreparationBatchIdentityMode(action.source.readPlan) !== 'source_revision'
      || !validDigest(sourceContentDigest) || content(scope, action, expansion) !== sourceContentDigest
      || !before || before.id !== state.id || before.version + 1 !== state.version || before.decisionVersion !== state.decisionVersion
      || before.lastComputationGenerationToken !== generationToken || before.lastComputationLane !== 'small_preview'
      || before.lastComputationSuspended !== true || result.stateId !== state.id || result.version !== state.version
      || result.decisionVersion !== state.decisionVersion || result.holdSetFingerprint !== null || result.settled !== false
      || result.holds?.open !== 0 || result.holds.opened !== 0 || result.holds.kept !== 0 || !Array.isArray(previous.holds)) return null
    const page = await trx.select(TABLE, { where: { registration_id: keys.registration_id }, orderBy: ['source_version', 'DESC'], limit: 2 })
    const rows = Array.isArray(page) ? page : page?.rows
    if (!Array.isArray(rows) || !rows.length || rows.length > 2) return null
    const latest = rows[0]
    const replay = returnReceipt(keys, parseStrictVersion(latest.source_version), latest)
    const prior = rows[replay ? 1 : 0]
    const version = parseStrictVersion(prior?.source_version)
    if (!version || version <= link.sourceVersion || prior.state_id !== state.id || prior.source_binding !== sourceBinding
      || prior.source_content_digest === sourceContentDigest || !decode(scope, prior, action)) return null
    const { anchor } = JSON.parse(prior.payload)
    const priorStateVersion = parseStrictVersion(prior.verified_preview_state_version)
    const [member] = anchor.members
    if (!priorStateVersion || !Number.isSafeInteger(anchor.stateVersion) || anchor.stateVersion < 1 || anchor.stateVersion > priorStateVersion
      || anchor.reviewOnly || anchor.members.length !== 1 || anchor.generationToken !== generationToken
      || anchor.decisionVersion !== state.decisionVersion || member.recordId !== link.priorRecordId
      || member.recordVersion !== link.priorRecordVersion) return null
    const pointers = await trx.select(MEMBERS, { where: membershipOf(prior), limit: 2 })
    const members = Array.isArray(pointers) ? pointers : pointers?.rows
    if (members?.length !== 1 || !isDeepStrictEqual(members[0], { ...membershipOf(prior), hold_id: member.id })) return null
    const filter = { tenant_id: keys.tenant_id, sheet_id: keys.sheet_id, project_no: keys.project_no,
      id: member.id, status: 'superseded', resolution: 'superseded_by_computation',
      kind: 'content_change', write_scope_key: sheetWriteScopeKey(scope.sheetId) }
    const closed = await trx.selectOne(REFRESH_STORE_TABLES.hold, filter)
    if (!closed || Object.entries(filter).some(([k, v]) => closed[k] !== v)) return null
    const hold = rowToHold(closed)
    if (!isDeepStrictEqual(holdMember(hold), member) || holdFingerprint(hold) !== member.fingerprint
      || hold.openedGenerationToken !== generationToken || hold.openedLane !== 'small_preview' || hold.runbookOnly
      || hold.continuationId || hold.confirmable || hold.notConfirmableReason !== 'needs_step5'
      || hold.detail?.reason !== 'plm_system_refresh' || hold.subject?.recordId !== member.recordId
      || hold.detail.fields?.componentSpec?.before !== review.model || !hold.resolvedAt || !hold.lastSeenAt
      || hold.lastSeenAt > hold.resolvedAt || !hold.openedAt || hold.openedAt > hold.lastSeenAt) return null
    if (result.holds.superseded === 1) {
      if (replay || previous.holds.length !== 1 || before.version !== priorStateVersion
        || before.lastComputationSourceContentDigest !== prior.source_content_digest
        || before.holdSetFingerprint !== holdSetFingerprintOf([member.fingerprint])
        || !observedPreviewHold(previous.holds[0], before) || !isDeepStrictEqual(holdMember(previous.holds[0]), member)
        || hold.lastSeenAt !== before.lastComputationAt || hold.resolvedAt !== state.lastComputationAt) return null
    } else {
      if (result.holds.superseded !== 0 || previous.holds.length || before.holdSetFingerprint !== null
        || before.lastComputationSourceContentDigest !== sourceContentDigest || !(hold.resolvedAt <= before.lastComputationAt)) return null
      // Without a committed receipt only the very next computation can prove
      // the rolled-back withdrawal. A changed source cannot bridge a gap.
      if (replay ? parseStrictVersion(latest.verified_preview_state_version) !== before.version
        : before.version !== priorStateVersion + 1 || before.lastComputationAt !== hold.resolvedAt) return null
    }
    const predecessor = { batchId: prior.source_batch_id, version, holdId: member.id, stateVersion: priorStateVersion,
      decisionVersion: state.decisionVersion, generationToken }
    const payload = JSON.stringify({ kind: RETURN_INTAKE, predecessor, ...previewPayload(action, expansion) })
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return null
    const row = { ...keys, state_id: state.id, source_content_digest: sourceContentDigest,
      occurrence_digest: returnOccurrence(predecessor), source_binding: sourceBinding, payload }
    const ids = identifiers(scope, action, row, expansion, RETURN_INTAKE)
    if (!ids) return null
    const stored = { ...row, source_batch_id: ids.snapshotBatchId, source_version: version + 1, verified_preview_state_version: state.version }
    stored.payload_digest = returnDigest(keys, version + 1, stored)
    if (await trx.selectOne(MEMBERS, membershipOf(stored))) return null
    if (replay && (latest.payload_digest !== stored.payload_digest || latest.payload !== payload
      || latest.source_batch_id !== ids.snapshotBatchId || parseStrictVersion(latest.source_version) !== version + 1)) return null
    const draft = materialize(scope, stored, action, true)
    const source = draft?.sourcesByKey.get(member.key)
    if (!source || source.occurrence || source.line.childDrawingNo !== review.componentCode || source.line.spec !== review.model
      || source.line.totalQuantity !== review.receivedQuantity || source.line.designUnit !== review.designUnit) return null
    return runArchiveWithin(trx, { ...scope, actionId: action.actionId, generationToken }, async api => {
      const previousBundle = await verified(scope, prior, action, api)
      const old = previousBundle?.sourcesByKey.get(member.key)
      if (!old || old.occurrence || old.line.spec !== hold.detail.fields.componentSpec.after
        || old.line.designUnit !== review.designUnit || old.line.childDrawingNo !== review.componentCode) return null
      onArchiveAttempt()
      if (replay) {
        const bundle = await verified(scope, latest, action, api, true)
        if (!bundle) return null
        // Only the continuity witness advances. No receipt payload, physical
        // batch, line, run or project pointer is rewritten on a repeat.
        const updated = await trx.updateRow(TABLE, { verified_preview_state_version: state.version }, {
          ...membershipOf(stored), source_version: latest.source_version, payload_digest: stored.payload_digest,
          verified_preview_state_version: latest.verified_preview_state_version,
        })
        const changed = Array.isArray(updated) ? updated : updated?.rows
        if (changed?.length !== 1 || parseStrictVersion(changed[0].verified_preview_state_version) !== state.version) {
          throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
        }
        return bundle
      }
      const persisted = await persistStockPreparationSyncRun({ permission, recordsApi: api, provisioning,
        targetProjectId: scope.tenantId + ':integration-core', lockTenantId: scope.tenantId, ...ids,
        allocateSnapshotVersion: true, sourceSystem: action.source.kind, sourceProjectNo: scope.projectNo,
        expansionResult: draft.expansionResult, readPlan: action.source.readPlan })
      if (persisted?.persisted !== true || persisted.mode !== 'created') throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
      const bundle = await verified(scope, stored, action, api, true)
      if (!bundle) throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
      const { registration_id, ...target } = keys
      const registry = await trx.selectOneForUpdate('integration_stock_prep_project_target', target)
      if (registry?.id !== registration_id || registry.status !== 'active' || Object.entries(target).some(([k, v]) => registry[k] !== v)) {
        throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
      }
      await trx.insertOne(TABLE, { ...stored, material_rules_at_receipt: rulesAtReceipt(registry) })
      const retained = await trx.selectOne(TABLE, membershipOf(stored))
      if (!retained || Object.entries(stored).some(([key, expected]) =>
        (key === 'source_version' || key === 'verified_preview_state_version' ? parseStrictVersion(retained[key]) : retained[key]) !== expected)) {
        throw new Error('STOCK_PREP_SELECTED_ARCHIVE_CONFLICT')
      }
      return bundle
    })
  }

  async function readCompleted(trx, binding, locked, action) {
    const links = await readLinks(trx, binding, binding.actorId)
    if (!links) return null
    // An empty set has no current member pointer. Follow the last exact selected
    // decision, then require the full original partition to replay to empty.
    const last = links.filter(link => link.stateId === locked.lookup.state_id
      && link.sourceContentDigest === locked.lookup.source_content_digest
      && link.generationToken === locked.anchor.generationToken
      && link.decisionVersion === locked.anchor.decisionVersion - 1)
    if (last.length !== 1) return null
    const link = last[0]
    const { occurrence_digest: _empty, ...partition } = locked.query
    const row = await trx.selectOne(TABLE, { ...partition, source_batch_id: link.sourceBatchId })
    if (!row || row.source_batch_id !== link.sourceBatchId || parseStrictVersion(row.source_version) !== link.sourceVersion
      || (binding.snapshotBatchId !== undefined && binding.snapshotBatchId !== link.sourceBatchId)
      || (binding.snapshotVersion !== undefined && binding.snapshotVersion !== link.sourceVersion)) return null
    return resume(trx, binding, links, locked.anchor, row, action)
  }
  async function readWithin(trx, binding, action = binding?.action, { allowCompleted = false, includeReceiptRules = false } = {}) {
    const locked = await current(trx, binding, binding, allowCompleted)
    if (!locked || !action) return null
    if (!locked.anchor.members.length) return readCompleted(trx, binding, locked, action)
    const row = (await locate(trx, locked))?.row
    if (!row
      || (binding.snapshotBatchId !== undefined && row.source_batch_id !== binding.snapshotBatchId)
      || (binding.snapshotVersion !== undefined && parseStrictVersion(row.source_version) !== binding.snapshotVersion)) return null
    const prior = await priorLinks(trx, binding, binding.actorId, locked, row)
    const bundle = prior && await resume(trx, binding, prior, locked.anchor, row, action, recordsApi)
    return bundle && { ...bundle, ...(includeReceiptRules ? { materialRulesAtReceipt: parseRulesAtReceipt(row.material_rules_at_receipt) } : {}),
      readInterveningHeldLines: (hold, link) =>
      interveningLines(trx, binding, action, row, locked.anchor, hold, link) }
  }
  async function readHistoryWithin(trx, scope, receipt, action = scope?.action) {
    const keys = where(scope)
    if (permission !== 'admin' || !keys || !action || !text(receipt?.sourceBatchId) || !text(receipt.sourceLineId) || !parseStrictVersion(receipt.sourceVersion)) return null
    const row = await trx.selectOne(TABLE, { ...keys, source_batch_id: receipt.sourceBatchId })
    if (row?.source_batch_id !== receipt.sourceBatchId || parseStrictVersion(row.source_version) !== receipt.sourceVersion) return null
    const bundle = await verified(scope, row, action)
    if (!bundle?.sourcesByLineId.has(receipt.sourceLineId)) return null
    const { anchor } = JSON.parse(row.payload)
    if (anchor.reviewOnly) return null
    const history = withHeldLineReader(trx, row, bundle, anchor.members)
    if (!await history.readHeldLine(receipt.sourceLineId)) return null
    // A restored source has no live hold. Only its actual historical selection
    // can anchor the original write. A line pointer alone does not prove which
    // decision closed that hold, or the version against which it was applied.
    return { ...history, async readSelectedHold(link, { reduction = false } = {}) {
      const member = anchor.members.find(item => item.id === link.holdId)
      if (!member || ['tenantId', 'projectNo', 'registrationId', 'sheetId'].some(key => link[key] !== scope[key])
        || member.fingerprint !== link.holdFingerprint || member.recordId !== link.priorRecordId
        || (!reduction && member.recordVersion !== link.priorRecordVersion) || row.state_id !== link.stateId
        || row.source_content_digest !== link.sourceContentDigest || row.source_batch_id !== link.sourceBatchId
        || bundle.snapshotBatch.snapshotVersion !== link.sourceVersion || anchor.generationToken !== link.generationToken
        || !(anchor.stateVersion <= link.stateVersion && anchor.decisionVersion <= link.decisionVersion)
        || bundle.sourcesByKey.get(member.key)?.snapshotLineId !== link.sourceLineId
        || !await hasMember(trx, row, member.id)) return null
      const filter = { tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo, id: member.id,
        kind: 'content_change', status: 'resolved', resolution: reduction ? 'selected_reduction_applied' : 'selected_append_applied' }
      const resolved = await trx.selectOne(REFRESH_STORE_TABLES.hold, filter)
      const observed = holdMember(resolved)
      if (!observed || observed.recordVersion !== link.priorRecordVersion
        || Object.entries(filter).some(([key, value]) => resolved[key] !== value)
        || !matchesHeldMember(member, observed, anchor, link)) return null
      const hold = rowToHold(resolved)
      return holdFingerprint(hold) === member.fingerprint ? hold : null
    } }
  }
  return Object.freeze({ capture, readWithin, readHistoryWithin, captureReturnWithin, verifyEmptyPreviewWithin, verifyProtectedSpecArchiveWithin })
}

module.exports = { createSelectedRuntimeSource, readStandaloneKeepOriginWithin, verifiedDualSpecDeferral,
  __internals: { decode, matchesDeferredRevision, matchesStandaloneRevision } }

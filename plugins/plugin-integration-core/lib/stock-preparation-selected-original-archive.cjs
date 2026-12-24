'use strict'
const { rulesAtReceipt } = require('./stock-preparation-material-change-rules.cjs')

// Private bridge between two independently authorized operations. This module never
// persists an MVP batch or updates a stock row. Bind the exact archive of a committed
// small write only after checking its journal, receipt and parity.
const { createHash } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { isPlainObject, isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { REFRESH_STORE_TABLES } = require('./stock-preparation-continuation-store.cjs')
const { recordRefOf, pathTokensOf, __internals: { expectedKeyForTokens } } = require('./stock-preparation-continuation-pairing.cjs')
const { assertExecutionIntent, classifyExecutionIntent, intentKeyDigest } = require('./stock-preparation-execution-intent.cjs')
const { refreshSourceIdentity } = require('./stock-preparation-refresh-lanes.cjs')
const { planBomSnapshotSyncRun, parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')
const { mintStockPreparationBatchIdentity, readStockPreparationBatchIdentityMode } = require('./stock-preparation-batch-identity.cjs')
const { BATCH_OBJECT_ID, LINE_OBJECT_ID, RUN_OBJECT_ID, PROJECT_OBJECT_ID } = require('./stock-preparation-sync-run-persist.cjs')
const { __internals: { queryAllRecords, recordData } } = require('./stock-preparation-snapshot-reads.cjs')
const { createTargetScopedRecordsApi, stockPreparationSourceContentDigest,
  __internals: { buildSourceContentRevision, readSelectedProjectRows } } = require('./stock-preparation-table-actions.cjs')
const { indexSelectedDispatchOccurrences, provenRawQuantity } = require('./stock-preparation-selected-dispatch-plan.cjs')
const { resolveSelectedOriginalReceipt, resolveSelectedOriginalSource } = require('./stock-preparation-selected-original-source.cjs')
const { isOriginalBomReviewKey } = require('./stock-preparation-bom-review-receipts.cjs')

const TABLE = 'integration_stock_prep_selected_source'
const DOMAIN = 'selected/original-mvp/v1'
const hash = text => createHash('sha256').update(text).digest('hex')
const digest = values => hash(JSON.stringify([DOMAIN, ...values]))
const text = value => typeof value === 'string' && value.trim() === value && !!value && !value.includes('\0')
const refused = () => ({ ok: false, code: 'ORIGINAL_ARCHIVE_UNVERIFIED' })
const matches = (row, fields) => Object.entries(fields).every(([k, v]) => row?.[k] === v)

function sourceBinding(scope, action) {
  if (![scope?.tenantId, scope?.projectNo, scope?.registrationId, scope?.sheetId, action?.actionId,
    action?.source?.kind, action?.source?.externalSystemId].every(text) || !isValidStockPrepProjectNo(scope.projectNo)
    || !isPlainObject(action.source.readPlan) || action.target?.sheetId !== scope.sheetId
    || action.projectTarget?.projectNo !== scope.projectNo || action.projectTarget.status !== 'active') return null
  const { sourceScopeDigest, readPlanDigest } = refreshSourceIdentity({ action, tenantId: scope.tenantId })
  return digest([action.actionId, action.source.kind, sourceScopeDigest, readPlanDigest])
}

// Keep the same project / revision / material-hour identity as tableActionMvpPersist.
function standardBatch(scope, action, archiveRevision, expansion, expectedDigest) {
  if (!text(archiveRevision) || !/^[a-f0-9]{64}$/.test(archiveRevision) || expansion?.valid !== true
    || expansion.status !== 'expanded' || !Array.isArray(expansion.rows) || !expansion.rows.length
    || expansion.summary?.rowsExpanded !== expansion.rows.length || expansion.summary.duplicateSiblingsCollapsed
    || expansion.summary.rowErrorsTruncated || !Array.isArray(expansion.errors) || expansion.errors.length
    || !Array.isArray(expansion.rowErrors) || expansion.rowErrors.length
    || expansion.rows.some(r => !isPlainObject(r) || r.projectNo !== scope.projectNo || r.active !== true
      || !text(r.idempotencyKey) || 'snapshotLineId' in r || 'sourceFingerprint' in r || 'pathKey' in r)
    || new Set(expansion.rows.map(r => r.idempotencyKey)).size !== expansion.rows.length) return null
  const parameters = { projectNo: scope.projectNo }
  if (stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters, expansion })) !== expectedDigest) return null
  const stable = [scope.tenantId, action.actionId, scope.projectNo].join('\n')
  const revision = hash(stable + '\n' + archiveRevision).slice(0, 32)
  const batch = mintStockPreparationBatchIdentity({ mode: readStockPreparationBatchIdentityMode(action.source.readPlan),
    projectNo: scope.projectNo, rows: expansion.rows, legacyBatchId: 'snapshot_' + revision })
  return batch.degraded ? null : { projectId: 'stockprep_' + hash(stable).slice(0, 32),
    snapshotBatchId: batch.batchId, syncRunId: 'sync_' + revision, sourceSystem: action.source.kind }
}

// An unchanged skip may have a receipt with a prior run stamp. Require a real write
// entry for a receipted physical row, plus its landed postimage. The per-hold reader
// independently proves each selected row, including its archived occurrence and units.
function hasWrittenReceipt(execution, rows, action, expansion, contentDigest) {
  const { intent, bom_review_receipts: receipts } = execution
  if (!isPlainObject(receipts) || !intent || intent.digest !== execution.intent_digest || !text(execution.plan_digest)
    || intent.version !== execution.intent_version || intent.entryCount !== execution.intent_entry_count) return false
  try { assertExecutionIntent(intent, { planDigest: execution.plan_digest }) } catch { return false }
  const landed = classifyExecutionIntent({ chunks: intent.chunks, rows, template: action.template })
  if (landed.result !== 'landed') return false
  const byKey = new Map()
  for (const { entries } of intent.chunks) {
    for (const e of entries) byKey.set(e.k, byKey.has(e.k) ? null : e)
  }
  const active = new Map()
  for (const row of rows) {
    const ref = recordRefOf(row)
    if (ref) active.set(ref.id, active.has(ref.id) ? null : row)
  }
  const expanded = new Map(expansion.rows.map(r => [r.idempotencyKey, r]))
  return Object.entries(receipts).some(([key, receipt]) => {
    const row = active.get(receipt?.recordId)
    const raw = expanded.get(row?.idempotencyKey)
    if (!raw || !row || row.active !== true || receipt?.runId !== execution.lease_run_id
      || !isOriginalBomReviewKey(key, raw.idempotencyKey)
      || !text(receipt.runId) || !text(receipt.writtenAt) || receipt.runId !== row.lastPlmRefreshRunId
      || receipt.writtenAt !== row.lastPlmRefreshAt || receipt.sourceContentDigest !== contentDigest
      || receipt.externalSystemId !== action.source.externalSystemId || receipt.sourceLineId !== raw.sourceRelationship?.id
      || receipt.sourceLineConfig !== raw.sourceRelationship?.config || (raw.sourceRelationship && receipt.idempotencyKey !== raw.idempotencyKey)) return false
    const e = byKey.get(intentKeyDigest(raw.idempotencyKey))
    return e?.d === 'a' || (e?.d === 'u' && e.r === receipt.recordId && e.v < recordRefOf(row).version)
  })
}

function receiptKey(scope, state, execution, sourceContentDigest) {
  return { tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo,
    registration_id: scope.registrationId, state_id: state.id, occurrence_digest: digest([execution.id, execution.intent_digest]),
    source_content_digest: sourceContentDigest }
}

function originalArchivePayloadDigest(row, version) {
  const { tenant_id, sheet_id, project_no, registration_id, state_id, occurrence_digest, source_content_digest } = row
  const key = { tenant_id, sheet_id, project_no, registration_id, state_id, occurrence_digest, source_content_digest }
  return digest([key, row.source_binding, row.source_batch_id, version, row.payload])
}

function verifiedOriginalPersistOutcome(result, lineCount) {
  if (!Number.isSafeInteger(lineCount) || lineCount < 1 || result?.evidence?.runStatus !== 'succeeded') return false
  if (result.persisted === true && result.mode === 'created') {
    return matches(result.created, { batch: 1, lines: lineCount, run: 1 })
  }
  // The standard committer reports a no-op only after exact replay under the
  // same physical batch and run. Re-read the archive again before binding it.
  return result.persisted === false && result.mode === 'skipped_existing'
    && result.evidence.existingBatchMatched === true && result.evidence.plannedLineCount === lineCount
    && matches(result.created, { batch: 0, lines: 0, run: 0 })
}

function eligibleOriginalArchiveState(state, executionId, contentDigest, { firstWriteParity, generationToken } = {}) {
  if (!state) return false
  if (!firstWriteParity) return state.settled_execution_id === executionId && state.settled_source_content_digest === contentDigest
  return text(generationToken) && state.settled_at === null && state.settled_execution_id === null
    && state.last_computation_lane === 'small_apply' && state.last_computation_suspended === false
    && state.last_computation_generation_token === generationToken
    && state.last_computation_source_content_digest === contentDigest && state.hold_set_fingerprint === null
}

function createSelectedOriginalArchive({ recordsApi, provisioning, permission } = {}) {
  async function lock(trx, scope) {
    const target = { tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo }
    const state = await trx.selectOneForUpdate(REFRESH_STORE_TABLES.state, target)
    const registry = await trx.selectOneForUpdate('integration_stock_prep_project_target', target)
    return text(state?.id) && matches(state, target) && matches(registry, { ...target, id: scope.registrationId, status: 'active' }) ? { state, registry } : null
  }

  async function verify(scope, action, ids, expansion, capture = false) {
    const projectId = scope.tenantId + ':integration-core'
    async function read(objectId, filters) {
      const sheet = await provisioning.findObjectSheet({ projectId, objectId })
      if (!text(sheet?.id)) return []
      const scoped = await createTargetScopedRecordsApi(recordsApi, { sheetId: sheet.id, objectId }, { provisioning, projectId, readOnly: true })
      return (await queryAllRecords({ id: sheet.id, scoped }, filters)).map(recordData)
    }
    const projects = await read(PROJECT_OBJECT_ID, { projectId: ids.projectId })
    const batches = await read(BATCH_OBJECT_ID, { snapshotBatchId: ids.snapshotBatchId })
    const version = parseStrictVersion(batches[0]?.snapshotVersion)
    if (projects.length !== 1 || !matches(projects[0], { projectId: ids.projectId, projectStatus: 'active',
      sourceProjectNo: scope.projectNo, sourceSystem: ids.sourceSystem }) || (capture && projects[0].lastSyncRunId !== ids.syncRunId)
      || batches.length !== 1 || !matches(batches[0], ids) || !version
      || !['draft', 'active', 'superseded'].includes(batches[0].snapshotStatus)) return null
    const plan = planBomSnapshotSyncRun({ ...ids, permission, snapshotVersion: version, expansionResult: expansion, readPlan: action.source.readPlan })
    const runs = await read(RUN_OBJECT_ID, { runId: ids.syncRunId })
    if (plan.syncRun.status !== 'succeeded' || runs.length !== 1 || !isDeepStrictEqual(plan.syncRun, runs[0])) return null
    const lines = await read(LINE_OBJECT_ID, { snapshotBatchId: ids.snapshotBatchId })
    const index = new Map(lines.map(line => [line.snapshotLineId, line]))
    if (lines.length !== expansion.rows.length || plan.snapshotLines.length !== lines.length || index.size !== lines.length
      || plan.snapshotLines.some(line => !isDeepStrictEqual(line, index.get(line.snapshotLineId)))) return null
    return plan
  }

  async function captureWithin(trx, input) {
    const { scope, action, parameters, archiveRevision, expansion, writtenSourceContentDigest: contentDigest,
      persistInput, result, execution } = input ?? {}
    const binding = permission === 'admin' && sourceBinding(scope, action)
    if (!binding || !isDeepStrictEqual(parameters, { projectNo: scope.projectNo }) || !text(contentDigest)
      || !/^[a-f0-9]{32}$/.test(contentDigest) || !text(execution?.id)
      || !verifiedOriginalPersistOutcome(result, expansion?.rows?.length)) return refused()
    const ids = standardBatch(scope, action, archiveRevision, expansion, contentDigest)
    if (!ids || !matches(persistInput, { ...ids, permission, lockTenantId: scope.tenantId, targetProjectId: scope.tenantId + ':integration-core',
      sourceProjectNo: scope.projectNo, allocateSnapshotVersion: true }) || !isDeepStrictEqual(persistInput.expansionResult, expansion.rows)
      || !isDeepStrictEqual(persistInput.readPlan, action.source.readPlan)) return refused()
    const locked = await lock(trx, scope)
    const state = locked?.state
    if (!text(execution.lease_run_id) || !eligibleOriginalArchiveState(state, execution.id, contentDigest, input)
      || !matches(execution, { tenant_id: scope.tenantId, project_no: scope.projectNo, sheet_id: scope.sheetId,
        lane: 'small_apply', status: 'succeeded' })) return refused()
    if (input.firstWriteParity === true) {
      const writes = await trx.select(REFRESH_STORE_TABLES.execution, {
        where: { tenant_id: scope.tenantId, project_no: scope.projectNo, sheet_id: scope.sheetId }, limit: 2,
      })
      if (!Array.isArray(writes) || writes.length !== 1 || writes[0].id !== execution.id
        || !matches(writes[0], { generation_token: input.generationToken, lease_run_id: execution.lease_run_id,
          status: 'succeeded', intent_digest: execution.intent_digest })
        || execution.generation_token !== input.generationToken || !(execution.written > 0)) return refused()
    }
    const rows = input.existingRows ?? await readSelectedProjectRows(recordsApi, provisioning, scope, action.target)
    if (!Array.isArray(rows) || !hasWrittenReceipt(execution, rows, action, expansion, contentDigest)) return refused()
    const key = receiptKey(scope, state, execution, contentDigest)
    if (await trx.selectOne(TABLE, key)) return refused()
    const plan = await verify(scope, action, ids, expansion, true)
    if (!plan) return refused()
    const payload = JSON.stringify({ archiveRevision, expansion: { valid: expansion.valid, status: expansion.status,
      rows: expansion.rows, errors: expansion.errors, rowErrors: expansion.rowErrors, summary: expansion.summary } })
    if (Buffer.byteLength(payload) > 16777216) return refused()
    const version = plan.snapshotBatch.snapshotVersion
    const record = { ...key, source_binding: binding, source_batch_id: ids.snapshotBatchId, source_version: version, payload }
    // An exact replay may repair a missing receipt for an older physical batch.
    const snapshot = result.mode === 'created' ? rulesAtReceipt(locked.registry) : null
    await trx.insertOne(TABLE, { ...record, material_rules_at_receipt: snapshot, payload_digest: originalArchivePayloadDigest(record, version) })
    return { ok: true }
  }

  async function readWithin(trx, input) {
    const { scope, action, hold, executions } = input ?? {}
    const binding = permission === 'admin' && sourceBinding(scope, action)
    if (!binding) return refused()
    const evidence = { ...input, externalSystemId: action.source.externalSystemId, template: action.template }
    const proof = resolveSelectedOriginalReceipt(evidence)
    if (!proof.ok) return proof
    const { bomReviewReceipt: receipt } = proof
    if (input.restoredSourceContentDigest !== undefined && input.restoredSourceContentDigest !== receipt.sourceContentDigest) return refused()
    const execution = executions.find(e => Object.values(e.bom_review_receipts).includes(receipt))
    const state = (await lock(trx, scope))?.state
    if (!state || !execution || execution.lease_run_id !== receipt.runId) return refused()
    const key = receiptKey(scope, state, execution, receipt.sourceContentDigest)
    const row = await trx.selectOne(TABLE, key)
    const version = parseStrictVersion(row?.source_version)
    if (!version || !matches(row, key) || row.source_binding !== binding || typeof row.payload !== 'string'
      || Buffer.byteLength(row.payload) > 16777216 || row.payload_digest !== originalArchivePayloadDigest(row, version)) return refused()
    let data
    try { data = JSON.parse(row.payload) } catch { return refused() }
    const expansion = data?.expansion
    const ids = standardBatch(scope, action, data?.archiveRevision, expansion, receipt.sourceContentDigest)
    if (!ids || ids.snapshotBatchId !== row.source_batch_id) return refused()
    const plan = await verify(scope, action, ids, expansion)
    if (!plan || plan.snapshotBatch.snapshotVersion !== version) return refused()
    const rawIndex = expansion.rows.findIndex(r => r.idempotencyKey === hold.detail.key)
    const raw = expansion.rows[rawIndex]
    const line = plan.snapshotLines[rawIndex]
    if (!line || !text(line.designUnit)) return refused()
    if (input.restoredSourceContentDigest !== undefined && (version !== 1 || raw.sourceRelationship
      || plan.snapshotLines.filter(item => item.childDrawingNo === line.childDrawingNo && item.spec === line.spec).length !== 1)) return refused()
    const units = ['designUnit', 'unit'].filter(k => Object.hasOwn(raw, k)).map(k => raw[k])
    if (!units.length || units.some(unit => unit !== line.designUnit)) return refused()
    const { tenantId, projectNo, sheetId, registrationId } = scope
    const rawQuantity = provenRawQuantity(raw, line)
    const prior = { tenantId, projectNo, sheetId, registrationId, snapshotBatchId: ids.snapshotBatchId, snapshotLineId: line.snapshotLineId,
      snapshotVersion: version, line, matchCount: 1, declaredUnit: line.designUnit,
      ...(rawQuantity === undefined ? {} : { rawQuantity }) }
    if (raw.sourceRelationship) {
      const occurrences = indexSelectedDispatchOccurrences({ scope, snapshotBatch: plan.snapshotBatch, snapshotLines: plan.snapshotLines, expansionResult: expansion })
      prior.occurrence = occurrences.get(line.snapshotLineId)
      if (!prior.occurrence) return refused()
    } else {
      const tokens = pathTokensOf(raw)
      if (!tokens || tokens.length < 2 || new Set(tokens).size !== tokens.length || raw.path !== JSON.stringify(tokens)
        || raw.componentSourceId !== tokens.at(-1) || raw.parentSourceId !== tokens.at(-2) || raw.depth !== tokens.length - 1
        || raw.path !== line.pathKey || raw.idempotencyKey !== expectedKeyForTokens(scope.projectNo, tokens)
        || expansion.rows.some(r => r.sourceRelationship)) return refused()
    }
    const archive = { snapshotBatch: plan.snapshotBatch, sourceContentDigest: receipt.sourceContentDigest,
      sourcesByKey: new Map([[raw.idempotencyKey, prior]]), sourcesByLineId: new Map([[line.snapshotLineId, prior]]) }
    return resolveSelectedOriginalSource({ ...evidence, archives: [archive] })
  }
  return Object.freeze({ captureWithin, readWithin })
}

module.exports = {
  createSelectedOriginalArchive, eligibleOriginalArchiveState, originalArchivePayloadDigest, verifiedOriginalPersistOutcome,
}

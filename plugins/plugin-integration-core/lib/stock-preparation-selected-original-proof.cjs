'use strict'

// Host-private. The caller owns the checkout, authorization, physical sheet
// ownership and record locks. Never open a second transaction or perform a pull.
// The reference is a lookup only. All business values come from a replay of
// the write journal, both physical archives and the current scoped demand.
const { createDb } = require('./db.cjs')
const { isValidStockPrepProjectNo } = require('./stock-preparation-common.cjs')
const { createStockPreparationContinuationStore, REFRESH_STORE_TABLES,
  __internals: { rowToHold, rowToState } } = require('./stock-preparation-continuation-store.cjs')
const { holdFingerprint, recordRefOf } = require('./stock-preparation-continuation-pairing.cjs')
const { PROJECT_WRITE_LOCK_TABLE, sheetWriteScopeKey } = require('./stock-preparation-project-write-lock.cjs')
const { buildProjectTargetBinding, deriveProjectSheetObjectId } = require('./stock-preparation-project-targets.cjs')
const { createStockPreparationSourceBindingStore } = require('./stock-preparation-source-binding-store.cjs')
const { sourceBindingDisagreementOf } = require('./stock-preparation-refresh-lanes.cjs')
const { createStockPreparationTableActionRegistry,
  __internals: { readSelectedProjectRows } } = require('./stock-preparation-table-actions.cjs')
const { createSelectedRuntimeSource } = require('./stock-preparation-selected-runtime-source.cjs')
const { createSelectedOriginalArchive } = require('./stock-preparation-selected-original-archive.cjs')
const { readSelectedHistory } = require('./stock-preparation-selected-runtime-proof.cjs')
const { projectSelectedComparisonRows } = require('./stock-preparation-selected-comparison-rows.cjs')
const { assembleSelectedRuntimeDemands } = require('./stock-preparation-selected-runtime-demands.cjs')
const { selectedDispatchOffer } = require('./stock-preparation-selected-dispatch-service.cjs')

const text = value => typeof value === 'string' && !!value && value.trim() === value && !value.includes('\0')
const positive = n => Number.isSafeInteger(n) && n > 0

// Reuse the plugin's parameterized structured SELECTs on the host's query
// function. In a read-only repeatable snapshot PostgreSQL forbids row locks.
// A signing checkout instead takes the same locks as the runtime proof.
function scopedReader(query, lock) {
  const rows = async (sql, params) => {
    if (!sql.startsWith('SELECT * FROM "integration_stock_prep_')) throw new Error('STOCK_PREP_PROOF_READ_ONLY')
    return (await query(sql, params)).rows
  }
  const db = createDb({ database: { query: rows, transaction: work => work({ query: rows }) } })
  return {
    db,
    within: work => db.transaction(tx => work(lock ? tx : { ...tx, selectOneForUpdate: tx.selectOne })),
  }
}

async function resolveAction(db, scope, registry, actions, provisioning) {
  const { tenantId, projectNo, sheetId } = scope
  const sourceBindingStore = createStockPreparationSourceBindingStore({ db })
  const target = { sheetId, objectId: registry.object_id }
  const table = createStockPreparationTableActionRegistry({
    actions,
    resolveSourceBinding: async input => (await sourceBindingStore.get(input))?.externalSystemId,
    resolveProjectTarget: async ({ extensionFieldIds }) => ({
      status: registry.status, projectNo,
      target: await buildProjectTargetBinding({ provisioning, projectId: tenantId + ':integration-core', target, extensionFieldIds }),
    }),
  })
  const action = await table.getTableAction({ tenantId, projectNo, targetPurpose: 'read' })
  if (action.projectTarget?.projectNo !== projectNo || action.projectTarget.status !== 'active'
    || action.target.sheetId !== sheetId || action.target.objectId !== registry.object_id
    || action.extensionFieldIds?.length || await sourceBindingDisagreementOf({
    sourceBindingStore, tenantId, actionId: action.actionId, externalSystemId: action.source.externalSystemId,
  })) return null
  return action
}

async function readSelectedOriginalProofWithin(input = {}) {
  const { query, lock, actions, recordsApi, provisioning, readScopes } = input
  const { tenantId, projectNo, sheetId, registrationId, actorId } = input.scope ?? {}
  const { recordId, recordVersion } = input.ref ?? {}
  if (![tenantId, projectNo, sheetId, registrationId, actorId, recordId].every(text)
    || !isValidStockPrepProjectNo(projectNo) || !positive(recordVersion) || typeof lock !== 'boolean'
    || !Array.isArray(actions) || !actions.length
    || ![query, recordsApi?.queryRecords, provisioning?.findObjectSheet, provisioning?.resolveFieldIds, readScopes]
      .every(fn => typeof fn === 'function')) return null

  const scope = { tenantId, projectNo, sheetId, registrationId }
  const target = { tenant_id: tenantId, sheet_id: sheetId, project_no: projectNo }
  const writeScopeKey = sheetWriteScopeKey(sheetId)
  const { db, within } = scopedReader(query, lock)
  return within(async trx => {
    const raw = await trx.selectOneForUpdate(REFRESH_STORE_TABLES.state, target)
    const state = rowToState(raw)
    if (!state || raw.write_scope_key !== writeScopeKey || !positive(state.version)
      || state.lastComputationLane !== 'small_preview' || state.lastComputationSuspended !== true
      || !text(state.holdSetFingerprint) || !text(state.lastComputationGenerationToken)) return null
    const registry = await trx.selectOneForUpdate('integration_stock_prep_project_target', target)
    if (registry?.id !== registrationId || registry.status !== 'active'
      || registry.object_id !== deriveProjectSheetObjectId(tenantId, projectNo)) return null
    const generation = await trx.selectOne(PROJECT_WRITE_LOCK_TABLE, { scope_key: writeScopeKey })
    // Only the host checkout holding the validated write fence supplies this id.
    // Signing and idle preflight still require an unleased generation.
    const expectedLease = input.lockedLeaseId ?? null
    if ((expectedLease !== null && !text(expectedLease)) || generation?.generation_token !== state.lastComputationGenerationToken
      || generation.lease_id !== expectedLease) return null

    const open = await trx.select(REFRESH_STORE_TABLES.hold, { where: { ...target, status: 'open' }, limit: 1000 })
    if (!Array.isArray(open) || open.length >= 1000 || open.some(h => h.write_scope_key !== writeScopeKey)) return null
    const holds = open.map(rowToHold).filter(h => h.detail?.recordId === recordId || h.subject?.recordId === recordId)
    const [hold] = holds
    if (holds.length !== 1 || hold.kind !== 'content_change' || hold.confirmable || hold.notConfirmableReason !== 'needs_step5'
      || hold.runbookOnly || hold.continuationId || hold.detail?.recordVersion !== recordVersion
      || hold.detail.reason !== 'plm_system_refresh' || hold.detail.inContinuation != null
      || hold.subject?.recordId !== recordId || hold.detail.recordId !== recordId || holdFingerprint(hold) !== hold.fingerprint) return null

    const action = await resolveAction(db, scope, registry, actions, provisioning)
    if (!action) return null
    const ledger = await readScopes({ ...scope, actorId })
    if (!Array.isArray(ledger?.receipts) || !Array.isArray(ledger.links) || ledger.links.some(link => link.holdId === hold.id)) return null
    const archive = { recordsApi, provisioning, permission: 'admin' }
    const currentArchive = createSelectedRuntimeSource({ ...archive, readScopes: async () => ledger })
    const captured = await currentArchive.readWithin(trx, {
      ...scope, actorId, stateId: state.id, stateVersion: state.version, decisionVersion: state.decisionVersion,
      generationToken: state.lastComputationGenerationToken, sourceContentDigest: state.lastComputationSourceContentDigest,
      holdSetFingerprint: state.holdSetFingerprint,
    }, action)
    const source = captured?.sourcesByKey.get(hold.detail.key)
    if (!source || ledger.receipts.some(r => r.sourceBatchId === source.snapshotBatchId && r.sourceLineId === source.snapshotLineId)) return null

    const existingRows = await readSelectedProjectRows(recordsApi, provisioning, scope, action.target)
    const row = existingRows.find(item => recordRefOf(item)?.id === recordId)
    if (!text(row?.lastPlmRefreshRunId) || recordRefOf(row).version !== recordVersion) return null
    const store = createStockPreparationContinuationStore({ db })
    const execution = await store.readSelectedOriginalExecutionWithin(trx, { ...scope, leaseRunId: row.lastPlmRefreshRunId })
    if (!positive(execution?.written)) return null
    const history = await readSelectedHistory({ trx, scope, action, captured, ledger, currentArchive, existingRows })
    if (!history) return null
    const prior = await createSelectedOriginalArchive(archive).readWithin(trx, {
      scope, action, existingRows: history.initialRows, hold, source, executions: [execution],
    })
    if (!prior.ok) return null

    const evidence = { ...history, scope, source, existingRows, hold, originalSource: prior.originalSource,
      bomReviewReceipt: prior.bomReviewReceipt }
    if (!projectSelectedComparisonRows(evidence).ok) return null
    const joined = assembleSelectedRuntimeDemands(evidence, { allowSpecReview: true })
    if (!joined.ok) return null
    // Only the group which owns this physical original can receive the proof.
    // A decreasing independent sibling must never make this original eligible.
    const offer = selectedDispatchOffer({ ...joined, hold })
    const candidate = offer?.candidates.find(c => c.effect === 'review_reduction'
      && c.references.some(ref => ref.recordId === recordId && ref.recordVersion === recordVersion))
    if (!candidate || candidate.basis <= source.line.totalQuantity) return null
    const original = prior.originalSource
    return {
      ...scope, recordId, recordVersion, demandId: candidate.demandId,
      designUnit: original.line.designUnit, totalQuantity: row.totalQuantity, componentSpec: original.line.spec,
      snapshotBatchId: source.snapshotBatchId, snapshotVersion: source.snapshotVersion, snapshotLineId: source.snapshotLineId,
      originalBatchId: original.snapshotBatchId, originalVersion: original.snapshotVersion, originalLineId: original.snapshotLineId,
      comparisonQuantity: candidate.basis, incomingQuantity: source.line.totalQuantity,
      holdId: hold.id, holdFingerprint: hold.fingerprint, sourceContentDigest: captured.sourceContentDigest,
    }
  })
}

module.exports = { readSelectedOriginalProofWithin }

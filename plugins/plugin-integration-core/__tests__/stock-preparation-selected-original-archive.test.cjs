'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createSelectedOriginalArchive } = require('../lib/stock-preparation-selected-original-archive.cjs')
const { REFRESH_STORE_TABLES } = require('../lib/stock-preparation-continuation-store.cjs')
const { __internals: { makeIdempotencyKey }, PLM_STOCK_PREPARATION_BOM_READ_PLAN } = require('../lib/stock-preparation-bom-expansion.cjs')
const { stockPreparationSourceContentDigest, __internals: { buildSourceContentRevision } } = require('../lib/stock-preparation-table-actions.cjs')
const { persistStockPreparationSyncRun, BATCH_OBJECT_ID, LINE_OBJECT_ID, RUN_OBJECT_ID, PROJECT_OBJECT_ID,
  __internals: { MVP_OBJECT_ID_SET } } = require('../lib/stock-preparation-sync-run-persist.cjs')
const { makeFakeProvisioning, makeStrictRecordsApi, physicalFieldId } = require('./fixtures/stock-preparation-multitable-fakes.cjs')
const { buildExecutionIntent } = require('../lib/stock-preparation-execution-intent.cjs')
const { bomReviewReceipts } = require('../lib/stock-preparation-bom-review-receipts.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
const { holdFingerprint, recordRefOf } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
const { indexSelectedDispatchOccurrences } = require('../lib/stock-preparation-selected-dispatch-plan.cjs')
const { assembleSelectedRuntimeDemands } = require('../lib/stock-preparation-selected-runtime-demands.cjs')

const hash = s => createHash('sha256').update(s).digest('hex').slice(0, 32)
const ruleKey = 'a'.repeat(32)
async function fixture(named = false) {
  const scope = { tenantId: 'tenant_x', projectNo: 'SYN-1', registrationId: 'reg', sheetId: 'target' }
  const { projectNo, tenantId, sheetId } = scope
  const action = { actionId: 'test', target: { sheetId }, projectTarget: { status: 'active', projectNo },
    source: { externalSystemId: 'fixture', kind: 'fixture', readPlan: PLM_STOCK_PREPARATION_BOM_READ_PLAN } }
  const root = { projectNo, componentSourceId: 'r', parentSourceId: null, active: true, depth: 0,
    componentCode: 'ROOT', path: '["r"]', rawQuantity: 1, totalQuantity: 1, designUnit: 'pc',
    idempotencyKey: makeIdempotencyKey(projectNo, 'r', null, ['r']) }
  const key = makeIdempotencyKey(projectNo, 'c', 'r', ['r', 'c'], named ? ['pos'] : undefined)
  const part = { projectNo, active: true, componentSourceId: 'c', parentSourceId: 'r', componentCode: 'PART',
    path: '["r","c"]', depth: 1, idempotencyKey: key, sourceVersion: 'v1', material: 'Test', spec: 'M1',
    rawQuantity: 2, totalQuantity: 2, designUnit: 'pc',
    ...(named ? { parentOccurrenceKey: root.idempotencyKey, sourceRelationship: { id: 'edge', config: 'pos' } } : {}) }
  const expansion = { valid: true, status: 'expanded', rows: [root, part], summary: { rowsExpanded: 2 }, errors: [], rowErrors: [] }
  const parameters = { projectNo }
  const content = stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters, expansion }))
  const target = { tenant_id: tenantId, sheet_id: sheetId, project_no: projectNo }
  const registry = { ...target, id: scope.registrationId, status: 'active' }
  const state = { ...target, id: 'state', settled_execution_id: 'written', settled_source_content_digest: content }
  const rows = []
  const trx = {
    async selectOneForUpdate(table) { return table === REFRESH_STORE_TABLES.state ? state : registry },
    async select(table) { return table === REFRESH_STORE_TABLES.execution ? executions : [] },
    async selectOne(table, filter) { return rows.find(row => Object.entries(filter).every(([k, v]) => row[k] === v)) },
    async insertOne(table, row) { rows.push(structuredClone(row)) },
  }
  const stagingProjectId = tenantId + ':integration-core'
  const sheetIdByObjectId = Object.fromEntries([...MVP_OBJECT_ID_SET].map(id => [id, 'sheet_' + id]))
  const objectIdBySheetId = Object.fromEntries(Object.entries(sheetIdByObjectId).map(([k, v]) => [v, k]))
  const recordsApi = makeStrictRecordsApi({ objectIdBySheetId, stagingProjectId })
  const provisioning = makeFakeProvisioning({ sheetIdByObjectId, stagingProjectId })
  const archiveRevision = 'b'.repeat(64)
  const stable = [tenantId, action.actionId, projectNo].join('\n')
  const suffix = hash(stable + '\n' + archiveRevision)
  const persistInput = { permission: 'admin', recordsApi, provisioning, lockTenantId: tenantId,
    targetProjectId: stagingProjectId, projectId: 'stockprep_' + hash(stable), syncRunId: 'sync_' + suffix,
    snapshotBatchId: 'snapshot_' + suffix, allocateSnapshotVersion: true, sourceSystem: action.source.kind,
    sourceProjectNo: projectNo, expansionResult: expansion.rows, readPlan: action.source.readPlan }
  const result = await persistStockPreparationSyncRun(persistInput)
  const row = { ...part, componentSpec: part.spec, lastPlmRefreshRunId: 'run', lastPlmRefreshAt: '2026-12-19T08:00:00Z',
    [REF]: { id: 'old', version: 2 }, notes: 'private-operator' }
  const existingRows = [row]
  const plan = { decisions: [{ decision: 'add', idempotencyKey: key, record: row }] }
  const planDigest = 'plan'
  const intent = buildExecutionIntent({ plan, planDigest })
  const rule = { ...part, key: ruleKey, sourceContentDigest: content, externalSystemId: action.source.externalSystemId,
    ...(named ? { sourceLineId: 'edge', sourceLineConfig: 'pos' } : {}) }
  const receipts = bomReviewReceipts({ rules: [rule], dryRun: { expansion, existingRows: [], plan, refresh: { complete: true } },
    applyResult: { status: 'succeeded', results: [{ decision: 'add', index: 0, status: 'created', recordId: 'old', idempotencyKey: key }] }, recordRef: recordRefOf })
  assert.ok(receipts?.[ruleKey])
  const execution = { ...target, id: 'written', lease_run_id: 'run', status: 'succeeded', lane: 'small_apply', plan_digest: planDigest,
    bom_review_receipts: receipts, intent, intent_version: intent.version, intent_digest: intent.digest, intent_entry_count: intent.entryCount }
  const executions = [execution]
  const input = { scope, action, parameters, archiveRevision, expansion, writtenSourceContentDigest: content,
    persistInput, result, execution, existingRows }
  const hold = { kind: 'content_change', confirmable: false, notConfirmableReason: 'needs_step5', subject: { recordId: 'old' },
    detail: { recordId: 'old', recordVersion: 2, key, fields: { totalQuantity: { before: 2, after: 5 } } } }
  hold.fingerprint = holdFingerprint(hold)
  const next = { ...expansion, rows: [root, { ...part, rawQuantity: 5, totalQuantity: 5 }] }
  const { snapshotBatch, snapshotLines } = planBomSnapshotSyncRun({ permission: 'admin', projectId: persistInput.projectId,
    snapshotBatchId: 'next', snapshotVersion: 2, syncRunId: 'next-run', sourceSystem: action.source.kind, expansionResult: next })
  const line = snapshotLines[1]
  const source = { ...scope, line, matchCount: 1, snapshotBatchId: 'next', snapshotVersion: 2, snapshotLineId: line.snapshotLineId, declaredUnit: 'pc' }
  if (named) source.occurrence = indexSelectedDispatchOccurrences({ scope, snapshotBatch, snapshotLines, expansionResult: next }).get(line.snapshotLineId)
  const readInput = { scope, action, source, existingRows, hold, executions: [execution] }
  const runtime = createSelectedOriginalArchive({ recordsApi, provisioning, permission: 'admin' })
  const stored = id => recordsApi.store.get(sheetIdByObjectId[id])
  const field = (id, k) => physicalFieldId(stagingProjectId, id, k)
  return { input, readInput, stored, field, registry, state, rows, executions, capture: () => runtime.captureWithin(trx, input),
    read: () => runtime.readWithin(trx, readInput) }
}

for (const named of [false, true]) test(`only a verified standard MVP persist anchors the original write (named=${named})`, async () => {
  const f = await fixture(named)
  Object.assign(f.registry, { material_change_rules_version: 0, material_change_rules: null })
  assert.equal((await f.read()).ok, false)
  assert.deepEqual(await f.capture(), { ok: true })
  assert.equal(f.rows.length, 1)
  assert.deepEqual(f.rows[0].material_rules_at_receipt, { version: 0, active: { preset: 'std', name: '标准设备', overrides: {} } })
  assert.equal(f.rows[0].payload.includes('private-operator'), false)
  assert.equal((await f.capture()).ok, false)
  f.state.settled_execution_id = 'newer'
  f.stored(PROJECT_OBJECT_ID)[0].data[f.field(PROJECT_OBJECT_ID, 'lastSyncRunId')] = 'newer'
  const prior = await f.read()
  assert.equal(prior.ok, true, prior.code)
  assert.equal(prior.originalSource.snapshotBatchId, f.input.persistInput.snapshotBatchId)
  assert.equal(prior.originalSource.occurrence?.sourceLineId, named ? 'edge' : undefined)
  const assembled = assembleSelectedRuntimeDemands({ ...f.readInput, ...prior, appendReceipts: { ok: true, receipts: [] }, holdReceipts: [], sources: [] })
  assert.equal(assembled.ok, true, assembled.code)
  assert.equal(assembled.preview.selected.delta, 3)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
})

test('an empty preview must identify the whole original content and the exact physical line', async () => {
  const f = await fixture()
  assert.deepEqual(await f.capture(), { ok: true })
  f.readInput.restoredSourceContentDigest = '0'.repeat(32)
  assert.equal((await f.read()).ok, false)
  f.readInput.restoredSourceContentDigest = f.input.writtenSourceContentDigest
  assert.equal((await f.read()).originalSource.snapshotVersion, 1)
  f.stored(LINE_OBJECT_ID)[0].data[f.field(LINE_OBJECT_ID, 'designUnit')] = 'other'
  assert.equal((await f.read()).ok, false)
  const named = await fixture(true)
  assert.deepEqual(await named.capture(), { ok: true })
  named.readInput.restoredSourceContentDigest = named.input.writtenSourceContentDigest
  assert.equal((await named.read()).ok, false)
})

test('the first committed write can anchor its standard archive by current parity and still leave settlement empty', async () => {
  const gen = 'fixture-generation'
  async function first() {
    const f = await fixture()
    const key = f.readInput.hold.detail.key
    const { createHash } = require('node:crypto')
    const receiptKey = 'selected:v1:' + createHash('sha256').update(key).digest('hex')
    const oldReceipt = f.input.execution.bom_review_receipts[ruleKey]
    f.input.execution.bom_review_receipts = { [receiptKey]: oldReceipt }
    Object.assign(f.state, { settled_at: null, settled_execution_id: null, settled_source_content_digest: null,
      last_computation_lane: 'small_apply', last_computation_suspended: false, hold_set_fingerprint: null,
      last_computation_generation_token: gen, last_computation_source_content_digest: f.input.writtenSourceContentDigest })
    Object.assign(f.input, { firstWriteParity: true, generationToken: gen })
    Object.assign(f.input.execution, { generation_token: gen, written: 1 })
    return f
  }
  const written = await first()
  assert.deepEqual(await written.capture(), { ok: true })
  assert.equal(written.state.settled_at, null)
  assert.equal((await written.read()).originalSource.line.totalQuantity, 2)
  for (const mutate of [
    f => { f.executions.push({ id: 'other' }) }, f => { f.input.execution.written = 0 },
    f => { f.state.last_computation_generation_token = 'different' }, f => { f.state.hold_set_fingerprint = 'open' },
    f => { f.state.last_computation_suspended = true }, f => { f.state.last_computation_lane = 'small_preview' },
    f => { f.state.last_computation_source_content_digest = 'different' },
  ]) {
    const unverified = await first()
    mutate(unverified)
    assert.deepEqual(await unverified.capture(), { ok: false, code: 'ORIGINAL_ARCHIVE_UNVERIFIED' })
    assert.equal(unverified.rows.length, 0)
  }
})

test('an exact standard replay repairs a missing receipt without writing a second physical batch', async () => {
  const f = await fixture()
  Object.assign(f.registry, { material_change_rules_version: 0, material_change_rules: null })
  assert.equal((await f.read()).ok, false)
  f.input.result = await persistStockPreparationSyncRun(f.input.persistInput)
  assert.deepEqual({ persisted: f.input.result.persisted, mode: f.input.result.mode, created: f.input.result.created }, {
    persisted: false, mode: 'skipped_existing', created: { batch: 0, lines: 0, run: 0 },
  })
  assert.deepEqual(await f.capture(), { ok: true })
  assert.equal(f.rows[0].material_rules_at_receipt, null)
  assert.equal(f.rows.length, 1)
  assert.equal((await f.read()).originalSource.snapshotBatchId, f.input.persistInput.snapshotBatchId)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
  assert.equal(f.stored(RUN_OBJECT_ID).length, 1)
  assert.equal((await f.capture()).ok, false)
  assert.equal(f.rows.length, 1)
})

test('a replay without exact evidence or with different live archive contents cannot repair a receipt', async () => {
  for (const forceMismatch of [
    f => { f.input.result.evidence.existingBatchMatched = false },
    f => { f.input.result.evidence.plannedLineCount++ },
    f => { f.input.result.created.run++ },
    f => { f.input.persistInput.syncRunId = 'different-run' },
    f => { f.stored(PROJECT_OBJECT_ID)[0].data[f.field(PROJECT_OBJECT_ID, 'lastSyncRunId')] = 'different-run' },
    f => { f.stored(LINE_OBJECT_ID)[1].data[f.field(LINE_OBJECT_ID, 'totalQuantity')]++ },
  ]) {
    const f = await fixture()
    f.input.result = await persistStockPreparationSyncRun(f.input.persistInput)
    forceMismatch(f)
    assert.deepEqual(await f.capture(), { ok: false, code: 'ORIGINAL_ARCHIVE_UNVERIFIED' })
    assert.equal(f.rows.length, 0)
  }
})

test('missing settlement, skipped writes, direct archives and mismatched inputs save nothing', async () => {
  for (const mutate of [
    f => { f.input.writtenSourceContentDigest = null }, f => { f.input.result.persisted = false },
    f => { f.state.settled_execution_id = 'other' }, f => { f.state.settled_source_content_digest = 'other' },
    f => { f.input.execution.lease_run_id = 'unrelated' }, f => { f.input.execution.bom_review_receipts = null }, f => { f.input.execution.intent_digest = 'other' },
    f => { f.input.execution.bom_review_receipts[ruleKey].runId = 'other' }, f => { f.input.existingRows[0].totalQuantity++ },
    f => { f.input.archiveRevision = 'c'.repeat(64) }, f => { f.input.expansion.rowErrors.push({ type: 'missing' }) },
    f => { f.input.expansion.rows[0].totalQuantity++ }, f => { f.input.persistInput.syncRunId = 'other' },
    f => { f.input.persistInput.targetProjectId = 'other' }, f => { f.registry.id = 'other' },
    f => { f.input.action.source.externalSystemId = 'other' }, f => { f.input.result.created.lines++ },
  ]) {
    const f = await fixture()
    mutate(f)
    assert.deepEqual(await f.capture(), { ok: false, code: 'ORIGINAL_ARCHIVE_UNVERIFIED' }, String(mutate))
    assert.equal(f.rows.length, 0)
  }
})

test('a later read revalidates all archive lines, scope, receipt, source binding and journal', async () => {
  for (const mutate of [
    f => { f.rows[0].payload += ' ' }, f => { f.rows[0].source_version++ }, f => { f.registry.id = 'other' },
    f => { f.input.execution.intent_digest = 'other' }, f => { f.input.execution.id = 'replacement' },
    f => { f.input.execution.lease_run_id = 'replaced' },
    f => { f.input.execution.bom_review_receipts[ruleKey].recordId = 'other' },
    f => { f.stored(BATCH_OBJECT_ID).push(f.stored(BATCH_OBJECT_ID)[0]) }, f => { f.stored(LINE_OBJECT_ID).pop() },
    f => { f.stored(LINE_OBJECT_ID)[0].data[f.field(LINE_OBJECT_ID, 'totalQuantity')]++ },
    f => { f.stored(RUN_OBJECT_ID)[0].data[f.field(RUN_OBJECT_ID, 'status')] = 'partial' },
  ]) {
    const f = await fixture()
    assert.equal((await f.capture()).ok, true)
    mutate(f)
    const result = await f.read()
    assert.deepEqual(result, { ok: false, code: result.code }, String(mutate))
  }
})

test('a successful no-write execution with a carried-forward BOM receipt does not establish an original', async () => {
  const f = await fixture()
  const { execution } = f.input
  const intent = buildExecutionIntent({ plan: { decisions: [{ decision: 'skip', idempotencyKey: f.readInput.hold.detail.key }] },
    planDigest: execution.plan_digest })
  Object.assign(execution, { intent, intent_digest: intent.digest, intent_entry_count: intent.entryCount })
  assert.deepEqual(await f.capture(), { ok: false, code: 'ORIGINAL_ARCHIVE_UNVERIFIED' })
  assert.equal(f.rows.length, 0)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
})

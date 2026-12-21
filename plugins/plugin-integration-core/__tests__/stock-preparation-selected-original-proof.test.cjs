'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readSelectedOriginalProofWithin } = require('../lib/stock-preparation-selected-original-proof.cjs')
const { createSelectedOriginalArchive } = require('../lib/stock-preparation-selected-original-archive.cjs')
const { createSelectedRuntimeSource } = require('../lib/stock-preparation-selected-runtime-source.cjs')
const { REFRESH_STORE_TABLES: T, holdSetFingerprintOf, __internals: { rowToHold } } = require('../lib/stock-preparation-continuation-store.cjs')
const { PROJECT_WRITE_LOCK_TABLE, sheetWriteScopeKey } = require('../lib/stock-preparation-project-write-lock.cjs')
const { buildProjectTargetBinding, deriveProjectSheetObjectId } = require('../lib/stock-preparation-project-targets.cjs')
const { buildExecutionIntent } = require('../lib/stock-preparation-execution-intent.cjs')
const { bomReviewReceipts, sandboxOriginalReceiptRules } = require('../lib/stock-preparation-bom-review-receipts.cjs')
const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
const { holdFingerprint, recordRefOf } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { createStockPreparationTableActionRegistry, stockPreparationSourceContentDigest,
  __internals: { buildSourceContentRevision } } = require('../lib/stock-preparation-table-actions.cjs')
const { persistStockPreparationSyncRun, LINE_OBJECT_ID,
  __internals: { MVP_OBJECT_ID_SET } } = require('../lib/stock-preparation-sync-run-persist.cjs')
const { makeFakeProvisioning, makeStrictRecordsApi, physicalFieldId, derivedSheetId } = require('./fixtures/stock-preparation-multitable-fakes.cjs')

const archiveTable = 'integration_stock_prep_selected_source'
const memberTable = 'integration_stock_prep_selected_source_member'
const bindingTable = 'integration_stock_prep_source_binding'
const hash = value => createHash('sha256').update(value).digest('hex')

// Both archive builders write only to the in-memory fixture. The reader gets
// a QueryFn-shaped SELECT adapter and physical records, never those builders.
async function fixture({ mode, incoming = 2, model = 'M1' } = {}) {
  const tenantId = 'tenant_fixture', projectNo = 'SYN-1', registrationId = 'reg', actorId = 'operator'
  const projectId = tenantId + ':integration-core'
  const objectId = deriveProjectSheetObjectId(tenantId, projectNo)
  const sheetId = derivedSheetId(projectId, objectId)
  const scope = { tenantId, projectNo, sheetId, registrationId }
  const target = { tenant_id: tenantId, project_no: projectNo, sheet_id: sheetId }
  const scopeKey = sheetWriteScopeKey(sheetId)
  const state = { ...target, id: 'state', version: 1, decision_version: 0, write_scope_key: scopeKey, settled_execution_id: 'execution' }
  const registry = { ...target, id: registrationId, object_id: objectId, status: 'active' }
  const generation = { scope_key: scopeKey, generation_token: 'generation', lease_id: null }
  const tables = {
    [T.state]: [state], [T.hold]: [], [T.changePlan]: [], [T.execution]: [], [T.intent]: [],
    [PROJECT_WRITE_LOCK_TABLE]: [generation], integration_stock_prep_project_target: [registry],
    [archiveTable]: [], [memberTable]: [], [bindingTable]: [],
  }
  const select = (table, where) => tables[table].filter(r => Object.entries(where).every(([k, v]) => r[k] === v))
  const first = (table, where) => select(table, where)[0]
  const trx = {
    setLocalLockTimeout() {}, selectOne: first, selectOneForUpdate: first,
    select(table, { where, limit, range, orderBy }) {
      const rows = select(table, where).filter(r => !range || r.source_version <= range.source_version.lte)
      if (orderBy?.[0] === 'source_version') rows.sort((a, b) => b.source_version - a.source_version)
      return rows.slice(0, limit)
    },
    insertOne: (table, row) => tables[table].push(structuredClone(row)),
  }
  const sql = []
  async function query(statement, params) {
    sql.push(statement)
    const table = /^SELECT \* FROM "(\w+)"/.exec(statement)?.[1]
    assert.ok(tables[table], statement)
    const where = Object.fromEntries([...statement.matchAll(/"(\w+)" (?:= \$(\d+)|IS NULL)/g)]
      .map(([, name, i]) => [name, i ? params[Number(i) - 1] : null]))
    return { rows: structuredClone(select(table, where).slice(0, Number(/ LIMIT (\d+)/.exec(statement)[1]))) }
  }

  const sheetIdByObjectId = Object.fromEntries([...MVP_OBJECT_ID_SET].map(id => [id, derivedSheetId(projectId, id)]))
  const provisioning = makeFakeProvisioning({ sheetIdByObjectId, stagingProjectId: projectId })
  const recordsApi = makeStrictRecordsApi({ stagingProjectId: projectId,
    objectIdBySheetId: Object.fromEntries(Object.entries(sheetIdByObjectId).map(([id, sheet]) => [sheet, id])) })
  const actions = [{ source: { externalSystemId: 'fixture' }, target: { sheetId: 'deployment_sheet' } }]
  const binding = await buildProjectTargetBinding({ provisioning, projectId, target: { objectId, sheetId } })
  const action = await createStockPreparationTableActionRegistry({ actions,
    resolveProjectTarget: async () => ({ projectNo, status: 'active', target: binding }),
  }).getTableAction({ tenantId, projectNo })
  const physical = (id, version, row) => ({ id, version, sheetId, data: Object.fromEntries(
    Object.entries(row).filter(([k]) => binding.fieldIdMap[k]).map(([k, v]) => [binding.fieldIdMap[k], v])) })
  const parameters = { projectNo }
  const key = makeIdempotencyKey(projectNo, 'c', 'r', ['r', 'c'])
  const root = { projectNo, componentSourceId: 'r', parentSourceId: null, active: true, depth: 0,
    componentCode: 'ROOT', path: '["r"]', rawQuantity: 1, totalQuantity: 1, designUnit: 'pc',
    idempotencyKey: makeIdempotencyKey(projectNo, 'r', null, ['r']) }
  const part = { projectNo, active: true, componentSourceId: 'c', parentSourceId: 'r', componentCode: 'PART',
    path: '["r","c"]', depth: 1, idempotencyKey: key, sourceVersion: 'v1', material: 'Test', spec: 'M1',
    rawQuantity: 4, totalQuantity: 4, designUnit: 'pc' }
  const expand = (n, spec) => ({ valid: true, status: 'expanded', rows: [root, { ...part, spec, rawQuantity: n, totalQuantity: n }],
    summary: { rowsExpanded: 2 }, errors: [], rowErrors: [] })
  const content = expansion => stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters, expansion }))
  const expansion = expand(4, 'M1')
  const writtenSourceContentDigest = state.settled_source_content_digest = content(expansion)
  const row = { ...part, componentSpec: 'M1', lastPlmRefreshRunId: 'run', lastPlmRefreshAt: '2026-12-19T08:00:00Z',
    [REF]: { id: 'original', version: 2 }, notes: 'private' }
  const stock = [physical('original', 2, row)]
  const plan = { decisions: [{ decision: 'add', idempotencyKey: key, record: row }] }
  const intent = buildExecutionIntent({ plan, planDigest: 'plan', template: action.template })
  const dryRun = { expansion, existingRows: [], plan, refresh: { complete: true } }
  const rules = sandboxOriginalReceiptRules({ rules: [], dryRun, externalSystemId: action.source.externalSystemId,
    sourceContentDigest: writtenSourceContentDigest })
  const receipts = bomReviewReceipts({ rules, dryRun, recordRef: recordRefOf,
    applyResult: { status: 'succeeded', results: [{ decision: 'add', index: 0, status: 'created', recordId: 'original', idempotencyKey: key }] } })
  const execution = { ...target, id: 'execution', lease_run_id: 'run', lane: 'small_apply', status: 'succeeded', written: 1,
    plan_digest: 'plan', bom_review_receipts: receipts, intent_version: intent.version, intent_entry_count: intent.entryCount, intent_digest: intent.digest }
  tables[T.execution].push(execution)
  for (const chunk of structuredClone(intent.chunks)) tables[T.intent].push({ ...target, execution_id: execution.id,
    chunk_index: chunk.chunkIndex, entry_count: chunk.entryCount, entries: chunk.entries, fieldsets: chunk.fieldsets })
  const archiveRevision = 'b'.repeat(64)
  const stable = [tenantId, action.actionId, projectNo].join('\n')
  const suffix = hash(stable + '\n' + archiveRevision).slice(0, 32)
  const archive = { permission: 'admin', recordsApi, provisioning }
  const persistInput = { ...archive, targetProjectId: projectId, lockTenantId: tenantId,
    projectId: 'stockprep_' + hash(stable).slice(0, 32), syncRunId: 'sync_' + suffix, snapshotBatchId: 'snapshot_' + suffix,
    allocateSnapshotVersion: true, sourceSystem: action.source.kind, sourceProjectNo: projectNo,
    expansionResult: expansion.rows, readPlan: action.source.readPlan }
  const result = await persistStockPreparationSyncRun(persistInput)
  assert.deepEqual(await createSelectedOriginalArchive(archive).captureWithin(trx, {
    scope, action, parameters, archiveRevision, expansion, writtenSourceContentDigest,
    persistInput, result, execution: { ...execution, intent }, existingRows: [row],
  }), { ok: true })
  const runtime = createSelectedRuntimeSource({ ...archive, db: { transaction: work => work(trx) },
    runArchiveWithin: (_tx, _scope, work) => work(recordsApi) })
  async function preview(n, spec = 'M1') {
    const expansion = expand(n, spec)
    const fields = {}
    if (n !== 4) fields.totalQuantity = fields.rawQuantity = { before: 4, after: n }
    if (spec !== 'M1') fields.componentSpec = { before: 'M1', after: spec }
    const hold = { ...target, write_scope_key: scopeKey, id: 'hold-' + (++state.version), kind: 'content_change', status: 'open',
      confirmable: false, not_confirmable_reason: 'needs_step5', subject: { recordId: 'original' },
      detail: { key, recordId: 'original', recordVersion: 2, reason: 'plm_system_refresh', inContinuation: null, fields } }
    hold.fingerprint = holdFingerprint(rowToHold(hold))
    tables[T.hold].push(hold)
    const sourceContentDigest = content(expansion), holdSetFingerprint = holdSetFingerprintOf([hold.fingerprint])
    Object.assign(state, { last_computation_lane: 'small_preview', last_computation_suspended: true,
      last_computation_generation_token: 'generation', last_computation_source_content_digest: sourceContentDigest,
      hold_set_fingerprint: holdSetFingerprint })
    const saved = await runtime.capture({ scope, actorId, action, parameters, expansion, holds: [hold], generationToken: 'generation',
      sourceContentDigest, holdSetFingerprint })
    assert.ok(saved)
    return { hold, source: saved.sourcesByKey.get(key), sourceContentDigest }
  }
  const ledger = { receipts: [], links: [] }
  const demandId = 'original:v1:' + hash(JSON.stringify([tenantId, projectNo, sheetId, registrationId, key, 'original']))
  if (mode) {
    const prior = await preview(7)
    const { snapshotBatchId: sourceBatchId, snapshotLineId: sourceLineId, snapshotVersion: sourceVersion } = prior.source
    const digest = hash(JSON.stringify([tenantId, projectNo, sheetId, registrationId, sourceBatchId, sourceLineId]))
    const operationId = '10000000-0000-0000-0000-000000000001'
    const link = { ...scope, recordId: 'split', recordVersion: 1, operationId, sourceBatchId, sourceLineId, sourceVersion }
    const quantity = mode === 'supplement' ? 3 : 7
    const recordKey = 'split:v1:' + digest
    ledger.receipts.push({ ...link, mode, quantity, recordKey, currentVersion: 1, designUnit: 'pc', sourceQuantity: 7,
      priorDemandId: demandId, demandId: mode === 'supplement' ? demandId : 'demand:v1:' + digest })
    ledger.links.push({ ...link, holdId: prior.hold.id, holdFingerprint: prior.hold.fingerprint, priorRecordId: 'original',
      priorRecordVersion: 2, sourceContentDigest: prior.sourceContentDigest })
    Object.assign(prior.hold, { status: 'resolved', resolution: 'selected_append_applied' })
    stock.push(physical('split', 1, { ...row, totalQuantity: quantity, lastPlmRefreshRunId: operationId, idempotencyKey: recordKey }))
    state.decision_version++
  }
  const current = await preview(incoming, model)
  const calls = { create: recordsApi.createCalls.length, patch: recordsApi.patchCalls.length }
  const input = { query, scope: { ...scope, actorId }, actions, provisioning, ref: { recordId: 'original', recordVersion: 2 }, lock: false,
    recordsApi: { queryRecords: req => req.sheetId === sheetId ? structuredClone(stock) : recordsApi.queryRecords(req) },
    readScopes: async s => { assert.deepEqual(s, { ...scope, actorId }); return ledger } }
  const read = overrides => readSelectedOriginalProofWithin({ ...input, ...overrides })
  const physicalLines = recordsApi.store.get(sheetIdByObjectId[LINE_OBJECT_ID])
  return { read, input, scope, tables, sql, registry, state, generation, action, execution, stock, fields: binding.fieldIdMap,
    originalLineId: physicalLines[1].data[physicalFieldId(projectId, LINE_OBJECT_ID, 'snapshotLineId')],
    demandId, ledger, ...current, calls, recordsApi, physicalLines, unit: physicalFieldId(projectId, LINE_OBJECT_ID, 'designUnit') }
}

test('the host read and signing checkout derive the same proof from the physical archives and exact successful write', async () => {
  const f = await fixture()
  const result = await f.read({ ref: { ...f.input.ref, demandId: 'forged', totalQuantity: 99, designUnit: 'forged' } })
  assert.deepEqual(result, { ...f.scope, recordId: 'original', recordVersion: 2, demandId: f.demandId,
    totalQuantity: 4, componentSpec: 'M1', designUnit: 'pc', originalBatchId: f.tables[archiveTable][0].source_batch_id,
    originalLineId: f.originalLineId, originalVersion: 1, snapshotBatchId: f.source.snapshotBatchId,
    snapshotVersion: 2, snapshotLineId: f.source.snapshotLineId, holdId: f.hold.id, holdFingerprint: f.hold.fingerprint,
    sourceContentDigest: f.sourceContentDigest, comparisonQuantity: 4, incomingQuantity: 2 })
  assert.ok(result.originalLineId && result.originalLineId !== result.snapshotLineId)
  assert.equal(f.sql.some(s => s.endsWith('FOR UPDATE')), false)
  assert.deepEqual(await f.read({ lock: true }), result)
  assert.ok(f.sql.some(s => s.endsWith('FOR UPDATE')))
  assert.deepEqual({ create: f.recordsApi.createCalls.length, patch: f.recordsApi.patchCalls.length }, f.calls)
})

test('a proven supplement participates only in its own group, including a specification-only return', async () => {
  for (const [incoming, model] of [[5, 'M1'], [4, 'M2']]) {
    const f = await fixture({ mode: 'supplement', incoming, model })
    const proof = await f.read()
    assert.deepEqual([proof?.demandId, proof?.totalQuantity, proof?.comparisonQuantity, proof?.incomingQuantity, proof?.snapshotVersion],
      [f.demandId, 4, 7, incoming, 3])
    f.ledger.links[0].sourceContentDigest = '0'.repeat(32)
    assert.equal(await f.read(), null)
  }
  assert.equal(await (await fixture({ mode: 'independent', incoming: 5 })).read(), null)
  assert.equal(await (await fixture({ incoming: 5 })).read(), null)
  assert.equal(await (await fixture({ mode: 'supplement', incoming: 7 })).read(), null)
})

test('a missing or changed link in the proof never falls back to a stock cell or caller-provided receipt', async () => {
  for (const mutate of [
    f => { f.tables[archiveTable].shift() }, f => { f.tables[archiveTable].pop() }, f => { f.tables[memberTable].pop() },
    f => { f.tables[archiveTable][0].payload += ' ' }, f => { f.physicalLines[0].data[f.unit] = 'kg' },
    f => { f.physicalLines.at(-1).data[f.unit] = 'kg' }, f => { f.tables[T.intent][0].entries[0].post = '0'.repeat(64) },
    f => { f.execution.status = 'failed' }, f => { f.execution.written = 0 }, f => { f.execution.bom_review_receipts = {} },
    f => { f.tables[T.execution].push(structuredClone(f.execution)) }, f => { f.registry.id = 'replacement' },
    f => { f.registry.object_id = 'wrong' }, f => { f.hold.status = 'resolved' }, f => { f.hold.detail.fields.totalQuantity.after++ },
    f => { f.hold.write_scope_key = 'wrong' }, f => { f.state.last_computation_suspended = false },
    f => { f.generation.generation_token = 'newer' }, f => { f.generation.lease_id = 'busy' },
    f => { f.stock[0].version++ }, f => { f.stock[0].data[f.fields.totalQuantity]++ },
    f => { f.stock[0].data[f.fields.lastPlmRefreshRunId] = 'other' }, f => { f.stock[0].createdBy = 'user' },
    f => { f.stock.push(structuredClone(f.stock[0])) }, f => { f.input.actions[0].source.externalSystemId = 'other' },
    f => { f.tables[bindingTable].push({ tenant_id: f.scope.tenantId, workspace_id: null, action_id: f.action.actionId, external_system_id: 'other' }) },
  ]) {
    const f = await fixture()
    mutate(f)
    assert.equal(await f.read({ originalSource: f.source, receipt: f.execution, demandId: f.demandId }), null, String(mutate))
  }
})

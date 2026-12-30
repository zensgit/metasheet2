'use strict'

// #3751 stock-prep MVP view 2 — READONLY snapshot-batch LIST + DIFF read endpoints tests.
// Locks the queryRecords-only reads that back the FE "BOM Snapshot Batch & Diff" view. Covers:
//   - list returns the values-free contract shape with the correct lineCount per batch;
//   - empty / unprovisioned batch sheet => batchCount 0;
//   - diff picks the correct predecessor by snapshotVersion and maps byChangeType -> changeCounts;
//   - diff with no predecessor => baseSnapshotBatchId null + counts-vs-empty (all current = added);
//   - blockingExceptionCount = exception rows (linked to the batch) with severity 'blocking';
//   - PROJECT-SCOPE SPLIT: findObjectSheet uses the STAGING targetProjectId (business project => null),
//     so using the business project as the locator finds nothing (kills a revert of the split);
//   - COMPLETENESS: a batch with a row but zero lines OR a missing run row => incomplete:true;
//   - H-1 GATE (#4452 P4 round-1): diff + diff/rows refuse an incomplete CURRENT or BASE (explicit
//     AND auto-picked — no silent skip to an older complete batch) with 409
//     SNAPSHOT_DIFF_BATCH_INCOMPLETE and closed values-free details { target, reason };
//   - admin-denied => 403 before any read (fail closed);
//   - READONLY: createRecord/patchRecord/deleteRecord are NEVER called;
//   - values-free: a planted drawing number / quantity / exception message never reaches a summary.

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const path = require('node:path')

const {
  readSelectedDispatchSnapshotSource,
  readDispatchHistoryBatch,
  readSnapshotChangeBase,
  readSnapshotChangeComparison,
  projectSnapshotChanges,
  projectDispatchHistory,
  projectReceivedSnapshot,
  listSnapshotBatches,
  getSnapshotDiff,
  listSnapshotDiffRows,
  BATCH_OBJECT_ID,
  LINE_OBJECT_ID,
  RUN_OBJECT_ID,
  EXCEPTION_OBJECT_ID,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-snapshot-reads.cjs'))
const {
  StockPreparationTargetProvisioningError,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-target-provisioning.cjs'))
const { receivedBom, checkCompareCase } = require(path.join(__dirname, 'support', 'stock-preparation-batch-compare-kit.cjs'))
const {
  assertKnownFieldIds,
  physicalRow,
  resolveFieldIdsFor,
} = require(path.join(__dirname, 'fixtures', 'stock-preparation-multitable-fakes.cjs'))

const STAGING_PROJECT = 'tenant_1:integration-core'
const BUSINESS_PROJECT = 'PROJ-42'
const OTHER_PROJECT = 'PROJ-OTHER'

const SHEET_IDS = {
  plm_stock_preparation_project: 'sheet_project',
  [BATCH_OBJECT_ID]: 'sheet_batch',
  [LINE_OBJECT_ID]: 'sheet_line',
  [RUN_OBJECT_ID]: 'sheet_run',
  [EXCEPTION_OBJECT_ID]: 'sheet_exc',
}
const ALL_OBJECT_IDS = Object.keys(SHEET_IDS)

// A token planted into leaky VALUE fields (drawing number / unit / fingerprint / exception message)
// that MUST NEVER reach a returned summary (the summaries are values-free).
const SECRET = 'SECRET_XYZ_9d1f'

let passed = 0
let failed = 0
const failures = []

function run(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
    })
    .catch((error) => {
      failed += 1
      failures.push({ name, error })
      console.error(`FAIL: ${name}`)
      console.error(error && error.stack ? error.stack : error)
    })
}

// Records may be flat or { data: {...} }; the fake unwraps to mirror the module + a real records api.
function rowData(row) {
  if (row && typeof row.data === 'object' && row.data && !Array.isArray(row.data)) return row.data
  return row || {}
}

const OBJECT_ID_BY_SHEET_ID = Object.fromEntries(Object.entries(SHEET_IDS).map(([objectId, sheetId]) => [sheetId, objectId]))

// #4160 — STRICT records API. The fixtures below are written in LOGICAL keys because that is what a
// human can read, but the substrate STORES (and returns) PHYSICAL fieldIds, and it rejects any filter
// key that is not one — exactly as the real query-service does (`Unknown fieldId: X`). A read module
// that filters by a logical key therefore FAILS here instead of quietly returning nothing, and one
// that reads a physical-keyed row by logical key sees undefined instead of the value.
function makeRecordsApi(rowsBySheet = {}) {
  const calls = []
  const stored = {}
  for (const [sheetId, rows] of Object.entries(rowsBySheet)) {
    const objectId = OBJECT_ID_BY_SHEET_ID[sheetId]
    stored[sheetId] = rows.map((row, index) => physicalRow(STAGING_PROJECT, objectId, rowData(row), `rec_${sheetId}_${index}`))
  }
  return {
    calls,
    async queryRecords({ sheetId, filters = {}, limit, offset = 0 } = {}) {
      calls.push(['queryRecords', { sheetId, filters: { ...filters }, limit, offset }])
      assertKnownFieldIds(STAGING_PROJECT, OBJECT_ID_BY_SHEET_ID[sheetId], Object.keys(filters))
      const matched = (stored[sheetId] || []).filter((row) =>
        Object.entries(filters).every(([key, value]) => row.data[key] === value))
      const start = offset || 0
      const end = typeof limit === 'number' ? start + limit : matched.length
      return matched.slice(start, end).map((row) => ({ ...row, data: { ...row.data } }))
    },
    // Write methods exist only to PROVE they are never called (readonly): any call throws + is recorded.
    createRecord() { calls.push(['createRecord']); throw new Error('createRecord must never be called (readonly)') },
    patchRecord() { calls.push(['patchRecord']); throw new Error('patchRecord must never be called (readonly)') },
    deleteRecord() { calls.push(['deleteRecord']); throw new Error('deleteRecord must never be called (readonly)') },
  }
}

// KILLER for the project-scope split: sheets resolve ONLY under the STAGING project; the business
// project (or any non-staging id) returns null. A mutation that located sheets by the business project
// would get null here and the list/diff would go empty, failing the assertions below.
// resolveFieldIds (#4160) mirrors the platform derivation — and is scoped the same way.
function makeProvisioning({ staging = STAGING_PROJECT, present = ALL_OBJECT_IDS } = {}) {
  const calls = []
  return {
    calls,
    async findObjectSheet({ projectId, objectId } = {}) {
      calls.push(['findObjectSheet', { projectId, objectId }])
      if (projectId !== staging) return null
      if (!present.includes(objectId)) return null
      return { id: SHEET_IDS[objectId] }
    },
    async resolveFieldIds({ projectId, objectId, fieldIds } = {}) {
      calls.push(['resolveFieldIds', { projectId, objectId }])
      return resolveFieldIdsFor(projectId, objectId, fieldIds)
    },
  }
}

// A rich fixture: batches b1(v1)..b4(v4) for BUSINESS_PROJECT + one bX for OTHER_PROJECT.
//   b1: 2 lines + run  -> complete
//   b2: 2 lines + run  -> complete (diff target; predecessor = b1)
//   b3: 0 lines, no run -> incomplete (both signals fail)
//   b4: 1 line, no run  -> incomplete (run missing despite lines)
function fullFixture() {
  return {
    [SHEET_IDS[BATCH_OBJECT_ID]]: [
      { snapshotBatchId: 'b1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'superseded', syncRunId: 'run1', createdAt: '2026-07-01T00:00:00Z' },
      { snapshotBatchId: 'b2', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'active', syncRunId: 'run2', createdAt: '2026-07-02T00:00:00Z' },
      { snapshotBatchId: 'b3', projectId: BUSINESS_PROJECT, snapshotVersion: 3, snapshotStatus: 'draft', syncRunId: 'run3' },
      { snapshotBatchId: 'b4', projectId: BUSINESS_PROJECT, snapshotVersion: 4, snapshotStatus: 'draft', syncRunId: 'run4', createdAt: '2026-07-04T00:00:00Z' },
      { snapshotBatchId: 'bX', projectId: OTHER_PROJECT, snapshotVersion: 9, snapshotStatus: 'active', syncRunId: 'runX', createdAt: '2026-07-09T00:00:00Z' },
    ],
    [SHEET_IDS[LINE_OBJECT_ID]]: [
      // b1 lines
      { snapshotLineId: 'l1', snapshotBatchId: 'b1', childDrawingNo: 'DRW-A', childVersion: 'V1', pathKey: '/root/A', designQty: 2, designUnit: 'pcs', sourceFingerprint: 'fpA1' },
      { snapshotLineId: 'l2', snapshotBatchId: 'b1', childDrawingNo: 'DRW-B', childVersion: 'V1', pathKey: '/root/B', designQty: 5, designUnit: 'pcs', sourceFingerprint: 'fpB1' },
      // b2 lines: /root/A qty 2->4 (quantity_changed); /root/B removed; /root/C added
      { snapshotLineId: 'l3', snapshotBatchId: 'b2', childDrawingNo: 'DRW-A', childVersion: 'V1', pathKey: '/root/A', designQty: 4, designUnit: 'pcs', sourceFingerprint: 'fpA1' },
      { snapshotLineId: 'l4', snapshotBatchId: 'b2', childDrawingNo: 'DRW-C', childVersion: 'V1', pathKey: '/root/C', designQty: 7, designUnit: 'pcs', sourceFingerprint: 'fpC2' },
      // b4 has one line (but no run row => incomplete)
      { snapshotLineId: 'l5', snapshotBatchId: 'b4', childDrawingNo: 'DRW-D', childVersion: 'V1', pathKey: '/root/D', designQty: 1, designUnit: 'pcs', sourceFingerprint: 'fpD1' },
    ],
    [SHEET_IDS[RUN_OBJECT_ID]]: [
      { runId: 'run1', runType: 'plm_sync', status: 'succeeded', startedAt: '2026-07-01T00:00:00Z' },
      { runId: 'run2', runType: 'plm_sync', status: 'succeeded', startedAt: '2026-07-02T00:00:00Z' },
      // NO run3 / run4 rows on purpose -> b3, b4 incomplete.
    ],
    [SHEET_IDS[EXCEPTION_OBJECT_ID]]: [
      { exceptionId: 'e1', projectId: BUSINESS_PROJECT, snapshotBatchId: 'b2', exceptionType: 'unit_conflict', severity: 'blocking', status: 'open', message: 'blocked A' },
      { exceptionId: 'e2', projectId: BUSINESS_PROJECT, snapshotBatchId: 'b2', exceptionType: 'unit_conflict', severity: 'warning', status: 'open', message: 'warn A' },
      { exceptionId: 'e3', projectId: BUSINESS_PROJECT, snapshotBatchId: 'b2', exceptionType: 'mapping_missing', severity: 'blocking', status: 'resolved', message: 'blocked C' },
    ],
  }
}

function archivedFixture(named = false) {
  const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
  const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
  const scope = { tenantId: 'tenant_1', projectNo: 'SYN-1', registrationId: 'reg', sheetId: 'target' }
  const { projectNo } = scope
  const root = { projectNo, componentSourceId: 'r', parentSourceId: null, active: true, depth: 0,
    componentCode: 'ROOT', path: '["r"]', rawQuantity: 1, totalQuantity: 1, designUnit: 'pc',
    idempotencyKey: makeIdempotencyKey(projectNo, 'r', null, ['r']) }
  const idempotencyKey = makeIdempotencyKey(projectNo, 'c', 'r', ['r', 'c'], named ? ['pos'] : undefined)
  const part = { projectNo, active: true, componentSourceId: 'c', parentSourceId: 'r', componentCode: 'PART',
    path: '["r","c"]', depth: 1, idempotencyKey, sourceVersion: 'v1', material: 'Test', spec: 'M1',
    rawQuantity: 5, totalQuantity: 5, designUnit: 'pc',
    ...(named ? { parentOccurrenceKey: root.idempotencyKey, sourceRelationship: { id: 'edge', config: 'pos' } } : {}) }
  const expansionResult = { valid: true, status: 'expanded', rows: [root, part], summary: { rowsExpanded: 2 }, errors: [], rowErrors: [] }
  const project = { projectId: BUSINESS_PROJECT, sourceProjectNo: projectNo, sourceSystem: 'fixture', projectStatus: 'active', lastSyncRunId: 'run' }
  const plan = planBomSnapshotSyncRun({ ...project, permission: 'admin', snapshotBatchId: 'b', snapshotVersion: 2, syncRunId: 'run', expansionResult })
  const tables = { sheet_project: [project], sheet_batch: [plan.snapshotBatch], sheet_run: [plan.syncRun], sheet_line: plan.snapshotLines }
  const args = { permission: 'admin', scope, provisioning: makeProvisioning(), businessProjectId: BUSINESS_PROJECT,
    targetProjectId: STAGING_PROJECT, snapshotBatchId: 'b', snapshotVersion: 2, snapshotLineId: plan.snapshotLines[1].snapshotLineId,
    idempotencyKey, expansionResult }
  return { args, tables, read: () => readSelectedDispatchSnapshotSource({ ...args, recordsApi: makeRecordsApi(tables) }) }
}

async function main() {
  await run('private dispatch history pins a complete physical batch rather than the newest identical quantity', async () => {
    const { args, tables } = archivedFixture()
    tables.sheet_batch.push({ ...tables.sheet_batch[0], snapshotBatchId: 'later', snapshotVersion: 6, syncRunId: 'run-later' })
    tables.sheet_run.push({ ...tables.sheet_run[0], runId: 'run-later' })
    tables.sheet_line.push(...tables.sheet_line.map(line => ({ ...line, snapshotBatchId: 'later', snapshotLineId: `later-${line.snapshotLineId}` })))
    const input = { ...args, tenantId: args.scope.tenantId, recordsApi: makeRecordsApi(tables) }
    const original = await readDispatchHistoryBatch(input)
    const later = await readDispatchHistoryBatch({ ...input, snapshotBatchId: 'later' })
    assert.deepEqual([original.projectNo, original.snapshotVersion, original.lines.get(args.snapshotLineId).totalQuantity], ['SYN-1', 2, 5])
    assert.deepEqual([later.snapshotVersion, later.lines.get(`later-${args.snapshotLineId}`).totalQuantity], [6, 5])
    const receipt = { sourceBatchId: 'b', sourceVersion: 2, sourceLineId: args.snapshotLineId,
      designUnit: 'pc', mode: 'supplement', quantity: 3, sourceQuantity: 5, recordId: 'rec_new',
      actorId: 'should-not-escape', checkRefs: ['private'] }
    assert.deepEqual(projectDispatchHistory(original, [receipt]), {
      snapshotBatchId: 'b', snapshotVersion: 2, dispatchedCount: 1, rows: [{
        snapshotLineId: args.snapshotLineId, componentCode: 'PART', designUnit: 'pc', mode: 'supplement',
        recordId: 'rec_new', receivedQuantity: 5, comparisonQuantity: 2, dispatchedQuantity: 3,
      }],
    })
    assert.equal(projectDispatchHistory(later, [receipt]), null)
    assert.equal(projectDispatchHistory(original, [receipt, receipt]), null)
    assert.equal(projectDispatchHistory(original, [{ ...receipt, sourceQuantity: 7 }]), null)
    assert.equal(projectDispatchHistory(original, [{ ...receipt, designUnit: 'set' }]), null)
    const newModel = original.lines.get(args.snapshotLineId).spec
    const modelChange = { priorModel: 'older-model', receivedModel: newModel }
    assert.deepEqual(projectDispatchHistory(original, [{ ...receipt, modelChange }])?.rows[0]?.modelChange, modelChange)
    assert.equal(projectDispatchHistory(original, [{ ...receipt, modelChange: { ...modelChange, receivedModel: 'wrong' } }]), null)
    assert.equal(projectDispatchHistory(original, [{ ...receipt, modelChange, comparisonBasisBatchVersion: 1 }]), null)
    assert.equal(projectDispatchHistory(original, []).dispatchedCount, 0)
    assert.equal(await readDispatchHistoryBatch({ ...input, tenantId: 'tenant_other' }), null)
    assert.equal(await readDispatchHistoryBatch({ ...input, businessProjectId: OTHER_PROJECT }), null)
    tables.sheet_line = tables.sheet_line.filter(line => line.snapshotLineId !== args.snapshotLineId)
    assert.equal(await readDispatchHistoryBatch({ ...input, recordsApi: makeRecordsApi(tables) }), null)
  })

  await run('received snapshot exposes bounded business cells even for a material with no dispatch receipt', async () => {
    const { args, tables } = archivedFixture()
    const archived = tables.sheet_line[1]
    archived.childName = 'Synthetic guide'
    archived.childVersion = '  v1  '
    archived.spec = '  M1  '
    const batch = await readDispatchHistoryBatch({ ...args, tenantId: args.scope.tenantId, recordsApi: makeRecordsApi(tables) })
    assert.equal(projectDispatchHistory(batch, []).dispatchedCount, 0)
    const received = projectReceivedSnapshot(batch)
    assert.deepEqual({ ...received, rows: undefined }, { snapshotBatchId: 'b', snapshotVersion: 2, receivedCount: 2,
      page: { index: 0, count: 1, next: null }, rows: undefined })
    assert.deepEqual(received.rows[0], { snapshotLineId: args.snapshotLineId, componentCode: 'PART',
      componentName: 'Synthetic guide', sourceVersion: '  v1  ', specification: '  M1  ', designUnit: 'pc', receivedQuantity: 5 })
    assert.equal(projectReceivedSnapshot(batch, 1), null)
    assert.equal(projectReceivedSnapshot(batch, -1), null)
  })

  await run('received versions belong to the archived line even when two material codes match', async () => {
    const { args, tables } = archivedFixture()
    const [first, second] = tables.sheet_line
    Object.assign(first, { childDrawingNo: second.childDrawingNo, childVersion: 'A', sourceVersion: 'unrelated' })
    second.childVersion = 'B'
    const read = () => readDispatchHistoryBatch({ ...args, tenantId: args.scope.tenantId, recordsApi: makeRecordsApi(tables) })
    const versions = async () => new Map(projectReceivedSnapshot(await read()).rows.map(row => [row.snapshotLineId, row.sourceVersion]))
    assert.deepEqual(await versions(), new Map([[first.snapshotLineId, 'A'], [second.snapshotLineId, 'B']]))
    first.childVersion = null
    delete second.childVersion
    assert.deepEqual(await versions(), new Map([[first.snapshotLineId, null], [second.snapshotLineId, null]]))
    second.snapshotLineId = first.snapshotLineId
    assert.equal(await read(), null)
  })

  await run('received pages are stable and absent quantities stay absent', () => {
    const rows = Array.from({ length: 101 }, (_, i) => {
      const key = String(i).padStart(3, '0')
      return [key, { snapshotLineId: key, childDrawingNo: 'SYN-' + key, totalQuantity: i === 100 ? null : i, rawPrivateValue: 'never-project' }]
    }).reverse()
    const batch = { snapshotBatchId: 'received', snapshotVersion: 5, lines: new Map(rows) }
    const start = projectReceivedSnapshot(batch)
    const end = projectReceivedSnapshot(batch, 1)
    assert.deepEqual(start.page, { index: 0, count: 2, next: 1 })
    assert.equal(start.rows.length, 100)
    assert.equal(start.rows[0].componentCode, 'SYN-000')
    assert.equal(start.rows[0].receivedQuantity, 0)
    assert.deepEqual(end.page, { index: 1, count: 2, next: null })
    assert.deepEqual(end.rows, [{ snapshotLineId: '100', componentCode: 'SYN-100', componentName: null,
      sourceVersion: null, specification: null, designUnit: null, receivedQuantity: null }])
    assert.equal(projectReceivedSnapshot(batch, 2), null)
  })

  await run('registered change history proves a unique first archive or the exact complete physical predecessor', async () => {
    const { args, tables } = archivedFixture(true)
    let refusal
    const read = async (id = 'b') => {
      const archive = { ...args, snapshotBatchId: id, tenantId: args.scope.tenantId, recordsApi: makeRecordsApi(tables) }
      const batch = await readDispatchHistoryBatch(archive)
      const comparison = await readSnapshotChangeBase(archive, batch)
      assert.ok(archive.recordsApi.calls.every(([method]) => method === 'queryRecords'))
      refusal = (await readSnapshotChangeComparison(archive, batch)).refusal
      assert.equal(comparison === null, refusal !== undefined)
      if (!comparison) return null
      const { details, ...legacy } = projectSnapshotChanges(batch, comparison.base)
      assert.deepEqual([details.rows.length, details.reviewItems], [legacy.rows.length, []])
      return legacy
    }
    assert.equal(await read(), null, 'v2 alone is never a baseline')
    assert.deepEqual(refusal, { reason: 'base_missing', target: 'base' })
    tables.sheet_batch.push({ ...tables.sheet_batch[0], snapshotBatchId: 'first', snapshotVersion: 1, syncRunId: 'run-first' })
    tables.sheet_run.push({ ...tables.sheet_run[0], runId: 'run-first' })
    tables.sheet_line.push(...tables.sheet_line.map(row => ({
      ...row, snapshotBatchId: 'first', snapshotLineId: 'first-' + row.snapshotLineId,
      ...(row.childDrawingNo === 'PART' ? { totalQuantity: 2, spec: 'Older' } : {}),
    })))
    assert.deepEqual(await read('first'), {
      snapshotBatchId: 'first', snapshotVersion: 1, baseSnapshotVersion: null, reviewCount: 0,
      counts: { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 0 },
      page: { index: 0, count: 1, next: null }, rows: [],
    })
    const result = await read()
    assert.deepEqual(result, {
      snapshotBatchId: 'b', snapshotVersion: 2, baseSnapshotVersion: 1, reviewCount: 0,
      counts: { added: 0, removed: 0, increased: 1, decreased: 0, specChanged: 1 },
      page: { index: 0, count: 1, next: null }, rows: [{
        snapshotLineId: args.snapshotLineId, componentCode: 'PART', componentName: null, designUnit: 'pc',
        beforeQuantity: 2, afterQuantity: 5, beforeSpecification: 'Older', afterSpecification: 'M1',
        changes: ['increased', 'specChanged'],
      }],
    })
    for (const version of [1, 2, 'broken']) {
      tables.sheet_batch.push({ ...tables.sheet_batch[0], snapshotBatchId: 'extra', snapshotVersion: version })
      assert.equal(await read(), null)
      assert.deepEqual(refusal, version === 'broken' ? { reason: 'version_unclear' }
        : { reason: 'ambiguous', target: version === 1 ? 'base' : 'current' })
      if (version === 1) assert.equal(await read('first'), null)
      tables.sheet_batch.pop()
    }
    tables.sheet_batch[0].snapshotVersion = 3
    assert.equal(await read(), null, 'never skip a missing intermediate version')
    assert.deepEqual(refusal, { reason: 'base_missing', target: 'base' })
    tables.sheet_batch[0].snapshotVersion = 2
    tables.sheet_batch[1].projectId = OTHER_PROJECT
    assert.equal(await read(), null)
    tables.sheet_batch[1].projectId = BUSINESS_PROJECT
    tables.sheet_line.pop()
    assert.equal(await read(), null, 'the run count must match the prior physical archive')
    assert.deepEqual(refusal, { reason: 'incomplete', target: 'base' })
  })

  const changeBatch = (version, lines) => ({
    snapshotBatchId: 'archive-' + version, snapshotVersion: version,
    lines: new Map(lines.map(([code, quantity, extra = {}], i) => {
      const id = version + '-' + i
      return [id, { snapshotLineId: id, childDrawingNo: code, totalQuantity: quantity, designQty: 1, designUnit: 'pc',
        pathKey: 'private/' + code, spec: 'model', ...extra }]
    })),
  })
  await run('change counts use rollups, distinguish component replacements and hold unit changes separately', () => {
    const before = changeBatch(1, [['A', 4], ['B', 1], ['C', 3, { designUnit: 'mg' }], ['D', 7], ['E', 20], ['F', 10]])
    const after = changeBatch(2, [['A', 2], ['Y', 1], ['C', 8, { designUnit: 'Mg' }], ['Z', 9, { pathKey: 'private/D' }],
      ['E', 20, { designQty: 9 }], ['F', 10, { spec: 'model2' }]])
    const changes = projectSnapshotChanges(after, before)
    assert.deepEqual(changes.counts, { added: 2, removed: 2, increased: 0, decreased: 1, specChanged: 1 })
    assert.equal(changes.reviewCount, 1)
    assert.deepEqual(changes.rows.map(row => [row.componentCode, row.beforeQuantity, row.afterQuantity, row.changes]), [
      ['A', 4, 2, ['decreased']], ['B', 1, null, ['removed']],
      ['D', 7, null, ['removed']], ['F', 10, 10, ['specChanged']],
      ['Y', null, 1, ['added']], ['Z', null, 9, ['added']],
    ])
    assert.doesNotMatch(JSON.stringify(changes), /private|pathKey|dispatched|sourceFingerprint/)
  })
  await run('ambiguous positions or changed units do not hide unrelated reliable changes', () => {
    const before = changeBatch(1, [['A', 1], ['B', 3], ['C', 3], ['D', 5], ['E', 1]])
    const after = changeBatch(2, [['A', 3], ['B', 4, { pathKey: 'moved' }], ['C', 1, { designUnit: 'box' }],
      ['D', 5, { childDrawingNo: null }], ['E', 1], ['E', 3]])
    const result = projectSnapshotChanges(after, before)
    assert.equal(result.reviewCount, 5, 'three unverified pairs, one duplicate path group and its unmatched opposite')
    assert.deepEqual(result.rows.map(row => row.componentCode), ['A'])
    assert.deepEqual(result.counts, { added: 0, removed: 0, increased: 1, decreased: 0, specChanged: 0 })
  })
  await run('a retained drawing can gain a distinct additional occurrence without pairing two ambiguous moves', () => {
    const before = changeBatch(1, [['A', 1], ['B', 1], ['B', 2, { pathKey: 'old-2' }]])
    const after = changeBatch(2, [['A', 1], ['A', 3, { pathKey: 'additional' }],
      ['B', 4, { pathKey: 'new-1' }], ['B', 5, { pathKey: 'new-2' }]])
    const result = projectSnapshotChanges(after, before)
    assert.equal(result.reviewCount, 4)
    assert.deepEqual(result.rows.map(row => [row.componentCode, row.afterQuantity, row.changes]), [['A', 3, ['added']]])
  })
  await run('unproven changes are held while incomplete archive evidence still refuses comparison', () => {
    const before = changeBatch(1, [['A', 1]])
    for (const after of [changeBatch(2, [['A', 2], ['A', 3]]), changeBatch(2, [['A', 2, { pathKey: null }]]),
      changeBatch(2, [['A', 2, { pathKey: 'different' }]]), changeBatch(2, [['A', null]]),
      changeBatch(2, [['A', 2, { designUnit: null }]]), changeBatch(2, [['A', -2]])]) {
      const result = projectSnapshotChanges(after, before)
      assert.ok(result.reviewCount > 0)
      assert.deepEqual(result.rows, [])
    }
    for (const after of [changeBatch(2, [['A', 2, { missingChildBom: true }]]),
      changeBatch(2, [['A', 2, { lineStatus: 'incomplete' }]])]) {
      assert.throws(() => projectSnapshotChanges(after, before),
        { code: 'SNAPSHOT_DIFF_BATCH_INCOMPLETE', details: { target: 'current', reason: 'incomplete_lines' } })
    }
    assert.equal(projectSnapshotChanges(changeBatch(2, [['A', 2, { designUnit: null }]]),
      changeBatch(1, [['A', 1, { designUnit: null }]])).reviewCount, 1)
    assert.throws(() => projectSnapshotChanges(changeBatch(2, [['A', 2]]), null), { code: 'SNAPSHOT_DIFF_BATCH_INCOMPLETE' })
    assert.throws(() => projectSnapshotChanges(changeBatch(3, [['A', 2]]), before), { code: 'SNAPSHOT_DIFF_BATCH_INCOMPLETE' })
  })
  await run('change pagination is deterministic and counts the entire archive on both pages', () => {
    const lines = Array.from({ length: 101 }, (_, i) => ['P' + String(i).padStart(3, '0'), 2])
    const before = changeBatch(1, lines.map(([code]) => [code, 1]))
    const after = changeBatch(2, lines.reverse())
    const first = projectSnapshotChanges(after, before)
    const second = projectSnapshotChanges(after, before, 1)
    assert.deepEqual(first.page, { index: 0, count: 2, next: 1 })
    assert.deepEqual(second.page, { index: 1, count: 2, next: null })
    assert.deepEqual(first.counts, second.counts)
    assert.equal(first.counts.increased, 101)
    assert.equal(first.rows[0].componentCode, 'P000')
    assert.deepEqual(second.rows.map(row => row.componentCode), ['P100'])
    assert.equal(projectSnapshotChanges(after, before, 2), null)
    assert.equal(projectSnapshotChanges(after, before, -1), null)
  })

  await run('the order of a page does not depend on the system language of the server', () => {
    const codes = ['右-1', '中-1', '左-1', 'b-1', 'B-1', 'a-1', 'A-10', 'A-2']
    // Several places of one code that all moved: the code, the name and the specification set the review items apart.
    const unclear = side => [['Z-1', '箱体 右'], ['Z-1', '箱体 中'], ['Z-1', '箱体 左'], ['左-9', '盖'], ['中-9', '盖']]
      .flatMap(([code, childName]) => ['右', '左', '中'].map(spec =>
        [code, 1, { childName, spec, pathKey: JSON.stringify([side, code, childName, spec]) }]))
    const before = changeBatch(1, [...codes.map(code => [code, 1]), ...unclear('before')])
    const after = changeBatch(2, [...codes.map(code => [code, 2]), ...unclear('after')])
    const script = `
      const { projectReceivedSnapshot, projectSnapshotChanges } = require(${JSON.stringify(require.resolve('../lib/stock-preparation-snapshot-reads.cjs'))})
      const [before, after] = JSON.parse(require('node:fs').readFileSync(0, 'utf8')).map(batch => ({ ...batch, lines: new Map(batch.lines) }))
      const changes = projectSnapshotChanges(after, before)
      process.stdout.write(JSON.stringify({ language: Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2),
        received: projectReceivedSnapshot(after).rows, rows: changes.rows, details: changes.details.rows, reviewItems: changes.details.reviewItems }))`
    const input = JSON.stringify([before, after].map(batch => ({ ...batch, lines: [...batch.lines] })))
    const [chinese, english] = ['zh_CN.UTF-8', 'en_US.UTF-8'].map(locale => JSON.parse(execFileSync(process.execPath, ['-e', script],
      { env: { ...process.env, LC_ALL: locale, LC_MESSAGES: locale, LANG: locale }, encoding: 'utf8', input })))
    assert.deepEqual([chinese.language, english.language], ['zh', 'en'], 'control: the two processes really differ in language')
    const byCode = ['A-10', 'A-2', 'B-1', 'a-1', 'b-1', '中-1', '右-1', '左-1']
    for (const { received, rows, details, reviewItems } of [chinese, english]) {
      assert.deepEqual(received.map(row => row.componentCode).filter(code => codes.includes(code)), byCode)
      assert.deepEqual(rows.map(row => row.componentCode), byCode)
      assert.deepEqual(details.map(row => row.componentCode), byCode)
      assert.deepEqual(reviewItems.map(item => [item.componentCode, item.componentName, item.specification]),
        [['Z-1', '箱体 中'], ['Z-1', '箱体 右'], ['Z-1', '箱体 左'], ['中-9', '盖'], ['左-9', '盖']]
          .flatMap(names => ['中', '右', '左'].map(spec => [...names, spec])))
    }
    assert.deepEqual({ ...chinese, language: null }, { ...english, language: null })
  })

  const detailOf = (after, before, page) => projectSnapshotChanges(after, before, page).details
  const kindsOf = details => details.rows.map(row => [row.componentCode, row.changes])
  await run('details name version, material and other archived content that changed at an unchanged position', () => {
    const stored = { childVersion: 'A', material: 'Q235', childName: 'Guide', parentDrawingNo: 'TOP', parentVersion: '1',
      parentName: 'Frame', bomLevel: 1, lineStatus: 'active', sourceFingerprint: 'sha16:one' }
    const before = changeBatch(1, ['V', 'M', 'N', 'P', 'Q', 'S', 'X', 'Z'].map(code => [code, 4, stored]))
    const next = { ...stored, sourceFingerprint: 'sha16:two' }
    const after = changeBatch(2, [['V', 4, { ...next, childVersion: 'a' }], ['M', 4, { ...next, material: 'Q345' }],
      ['N', 4, { ...stored, childName: 'Rail' }], ['P', 4, { ...stored, parentVersion: '2' }], ['Q', 4, { ...next, designQty: 2 }],
      ['S', 4, { ...stored, lineStatus: 'inactive' }], ['X', 4, next], ['Z', 4, stored]])
    const result = projectSnapshotChanges(after, before)
    assert.deepEqual([result.rows, result.reviewCount], [[], 0], 'the older shape keeps its older meaning')
    assert.deepEqual(result.details.rows.map(row => [row.componentCode, row.changes, row.fields]), [
      ['M', ['materialChanged'], [{ field: 'material', before: 'Q235', after: 'Q345' }]],
      ['N', ['nameChanged'], [{ field: 'componentName', before: 'Guide', after: 'Rail' }]],
      ['P', ['parentChanged'], [{ field: 'parentVersion', before: '1', after: '2' }]],
      ['Q', ['perLevelChanged'], [{ field: 'perLevelQuantity', before: 1, after: 2 }]],
      ['S', ['statusChanged'], [{ field: 'lineStatus', before: 'active', after: 'inactive' }]],
      ['V', ['versionChanged'], [{ field: 'sourceVersion', before: 'A', after: 'a' }]],
      ['X', ['contentChanged'], []],
    ])
    assert.equal(result.details.counts.contentChanged, 1, 'a named change explains its own fingerprint')
    assert.deepEqual([result.details.reviewCount, result.details.notCompared], [0, {}])
    assert.doesNotMatch(JSON.stringify(result), /private\/|pathKey|sourceFingerprint|sha16/)
  })
  await run('details name a unit change and a provable move, and keep the older review count for older pages', () => {
    const below = parent => ({ parentDrawingNo: parent, pathKey: JSON.stringify(['m', parent, 'b']) })
    const parents = ['X', 'Y'].map(code => [code, 1, { pathKey: JSON.stringify(['m', code]) }])
    const before = changeBatch(1, [['U', 4, { designUnit: 'mg' }], ...parents, ['B', 3, { ...below('X'), bomLevel: 1, childVersion: '1' }],
      ['L', 2]])
    const after = changeBatch(2, [['U', 8, { designUnit: 'Mg', spec: 'model2' }], ...parents,
      ['B', 4, { ...below('Y'), bomLevel: 2, childVersion: '2' }], ['L', 2, { designUnit: null }]])
    const result = projectSnapshotChanges(after, before)
    assert.deepEqual([result.reviewCount, result.rows], [4, []])
    const [moved, blank, unit] = result.details.rows
    assert.deepEqual([moved.changes, moved.fields], [['increased', 'positionChanged', 'versionChanged'], [
      { field: 'sourceVersion', before: '1', after: '2' }, { field: 'parentCode', before: 'X', after: 'Y' },
      { field: 'bomLevel', before: 1, after: 2 }]])
    assert.deepEqual([blank.changes, blank.beforeUnit, blank.afterUnit], [['unitChanged'], 'pc', null])
    assert.deepEqual([unit.changes, unit.beforeUnit, unit.afterUnit, unit.beforeQuantity, unit.afterQuantity],
      [['specChanged', 'unitChanged'], 'mg', 'Mg', 4, 8], 'amounts in two units have no direction')
    assert.deepEqual([result.details.reviewCount, result.details.reviewItems], [0, []])
    // Without PLM part ids nothing shows that one line at two positions with two versions is one part.
    const unknown = detailOf(changeBatch(2, [['B', 4, { pathKey: 'moved', childVersion: '2' }]]), changeBatch(1, [['B', 3, { childVersion: '1' }]]))
    assert.deepEqual([unknown.rows, unknown.reviewItems.map(item => item.reason)], [[], ['part_unclear']])
  })
  await run('details list the material of every ambiguous occurrence without choosing one', () => {
    const before = changeBatch(1, [['A', 1], ['B', 1], ['B', 2, { pathKey: 'old-2' }], ['C', 1], ['D', 1], ['E', 1], ['G', 1], ['H', 1, { designUnit: null }]])
    const after = changeBatch(2, [['A', 3], ['B', 4, { pathKey: 'new-1' }], ['B', 5, { pathKey: 'new-2' }], ['C', 1], ['C', 2],
      ['D', 1, { pathKey: null }], ['E', null], ['G', 1, { childDrawingNo: null }], [null, 1, { pathKey: 'new-3', childName: 'Pin' }], ['H', 2, { designUnit: null }]])
    const details = detailOf(after, before)
    assert.deepEqual(kindsOf(details), [['A', ['increased']]])
    assert.deepEqual(details.reviewItems.map(item => [item.componentCode, item.componentName, item.reason, item.beforeLines, item.afterLines]), [
      [null, 'Pin', 'code_missing', 0, 1], ['B', null, 'position_ambiguous', 2, 2], ['C', null, 'position_duplicate', 1, 2],
      ['D', null, 'position_missing', 1, 1], ['E', null, 'quantity_unreadable', 1, 1], ['G', null, 'code_missing', 1, 1],
      ['H', null, 'unit_missing', 1, 1],
    ])
    assert.equal(details.reviewCount, 7)
  })
  await run('a value on one side only is a named change, and only an absent quantity or fingerprint is not compared', () => {
    const before = changeBatch(1, [['A', 1, { spec: null, sourceFingerprint: 'same' }], ['B', 1, { sourceFingerprint: 'one' }],
      ['C', null], ['D', 1]])
    const after = changeBatch(2, [['A', 1, { sourceFingerprint: 'same' }], ['B', 1, { material: 'M', sourceFingerprint: 'two' }],
      ['C', null], ['D', 1, { sourceFingerprint: 'new' }]])
    const details = detailOf(after, before)
    assert.deepEqual(details.notCompared, { quantity: 1, sourceContent: 1 })
    assert.deepEqual(kindsOf(details), [['A', ['specChanged']], ['B', ['materialChanged']]])
    assert.deepEqual([details.rows[0].beforeSpecification, details.rows[0].afterSpecification], [null, 'model'])
    assert.deepEqual(details.rows[1].fields, [{ field: 'material', before: null, after: 'M' }])
  })

  // The kit runs the real expansion and mapping, so position keys, parents and fingerprints are the archived ones.
  const bom = {
    main: ['J2601-00', '总图', 'Q235', 'V1'], one: ['J2601-01', '支架', 'Q235'], two: ['J2601-02', '底座', 'Q235'],
    m8: ['GB-5782', '螺栓 M8x30', '8.8'], m10: ['GB-5782', '螺栓 M10x40', '10.9'],
  }
  const frame = [['main', 'one', 1], ['main', 'two', 1]]
  const compareBom = async (root, parts, uses, nextRoot, nextParts, nextUses, relations) => {
    const [before, after] = [await receivedBom(1, root, parts, uses, relations), await receivedBom(2, nextRoot, nextParts, nextUses, relations)]
    const { details } = projectSnapshotChanges(after, before)
    assert.doesNotMatch(JSON.stringify(details), /pathKey|\\"|BOM-|"(main|one|two|m8|m10)"/)
    return details
  }
  const held = ({ reviewItems }) => reviewItems.map(item =>
    [item.componentCode ?? item.componentName, item.componentName, item.specification, item.reason, item.beforeLines, item.afterLines])
  const brief = ({ rows }) => rows.map(row => [row.componentCode ?? row.componentName, row.beforeQuantity, row.afterQuantity, row.changes])

  await run('two standard parts under one drawing number are removed and added, never one moved line', async () => {
    for (const [uses, next, parent] of [
      [[['one', 'm8', 4]], [['one', 'm10', 6]], 'J2601-01'],
      [[['one', 'm8', 4]], [['two', 'm10', 6]], 'J2601-02'],
    ]) {
      const details = await compareBom('main', bom, [...frame, ...uses], 'main', bom, [...frame, ...next])
      assert.deepEqual(new Set(brief(details)), new Set([['GB-5782', 4, null, ['removed']], ['GB-5782', null, 6, ['added']]]))
      const row = kind => details.rows.find(({ changes }) => changes.includes(kind))
      assert.deepEqual([row('removed').beforeSpecification, row('added').afterSpecification], ['M8x30', 'M10x40'])
      assert.deepEqual([row('removed').beforeUnit, row('added').afterUnit], ['件', '件'])
      assert.deepEqual(row('removed').fields, [{ field: 'sourceVersion', before: 'A', after: null },
        { field: 'material', before: '8.8', after: null }, { field: 'parentCode', before: 'J2601-01', after: null }])
      assert.deepEqual(row('added').fields.at(-1), { field: 'parentCode', before: null, after: parent })
      assert.deepEqual([details.counts.positionChanged, details.reviewItems], [0, []])
    }
  })
  await run('a part that moves is followed by its own PLM part even when a namesake moves too', async () => {
    const details = await compareBom('main', bom, [...frame, ['one', 'm8', 4], ['two', 'm10', 6]],
      'main', bom, [...frame, ['two', 'm8', 5], ['one', 'm10', 6]])
    assert.deepEqual(details.rows.map(row => [row.afterSpecification, row.changes]).sort(),
      [['M10x40', ['positionChanged']], ['M8x30', ['increased', 'positionChanged']]])
    assert.deepEqual(details.reviewItems, [])
  })
  await run('a specification or material that is filled in or cleared is named with its stored value', async () => {
    const parts = { ...bom, pin: ['J2601-03', '销', null], pad: ['J2601-04', '垫块 50x50', 'Q235'] }
    const next = { ...parts, pin: ['J2601-03', '销 6x30', 'HT200'], pad: ['J2601-04', '垫块', 'Q235'] }
    const uses = quantity => [...frame, ['one', 'pin', quantity], ['two', 'pad', 1]]
    const details = await compareBom('main', parts, uses(2), 'main', next, uses(3))
    assert.deepEqual(details.rows.map(row => [row.componentCode, row.changes, row.beforeSpecification, row.afterSpecification, row.fields]), [
      ['J2601-03', ['increased', 'specChanged', 'materialChanged'], null, '6x30', [{ field: 'material', before: null, after: 'HT200' }]],
      ['J2601-04', ['specChanged'], '50x50', null, []],
    ])
    assert.deepEqual([details.notCompared, details.counts.contentChanged], [{}, 0])
  })
  await run('a re-issued main drawing moves nothing and does not hide the real change below it', async () => {
    const parts = { ...bom, box: ['J2601-05', '箱体', 'Q235'], plain: [null, '垫片', 'Q235'] }
    const next = { ...parts, main3: ['J2601-00', '总图', 'Q235', 'V3'] }
    const uses = (root, bolts) => [[root, 'one', 1], [root, 'two', 1], ['one', 'm8', bolts], ['two', 'm8', 2], ['one', 'm10', 1],
      ['one', 'box', 1], ['two', 'box', 1], ['box', 'm8', 8], ['two', 'plain', 3]]
    const details = await compareBom('main', parts, uses('main', 4), 'main3', next, uses('main3', 6))
    assert.deepEqual(brief(details), [['GB-5782', 4, 6, ['increased']], ['J2601-00', 1, 1, ['versionChanged']],
      ['J2601-01', 1, 1, ['parentChanged']], ['J2601-02', 1, 1, ['parentChanged']]])
    assert.deepEqual(details.rows[2].fields, [{ field: 'parentVersion', before: 'V1', after: 'V3' }])
    assert.deepEqual([details.reviewItems, details.notCompared], [[], {}])
  })
  await run('a re-issued part keeps its line, and an invisible difference is said without naming a field', async () => {
    const uses = child => [...frame, ['one', child, 4]]
    const reissued = async record => brief(await compareBom('main', { ...bom, arm: ['J2601-06', '臂', 'Q235', 'A'] }, uses('arm'),
      'main', { ...bom, arm2: record }, uses('arm2')))
    assert.deepEqual(await reissued(['J2601-06', '臂', 'Q235', 'B']), [['J2601-06', 4, 4, ['versionChanged']]])
    assert.deepEqual(await reissued(['J2601-06', '臂', 'Q235', 'A']), [['J2601-06', 4, 4, ['contentChanged']]])
    const both = child => [...frame, ['one', child, 4], ['two', child, 2]]
    const twice = await compareBom('main', { ...bom, arm: ['J2601-06', '臂', 'Q235', 'A'] }, both('arm'),
      'main', { ...bom, arm2: ['J2601-06', '臂', 'Q235', 'B'] }, both('arm2'))
    assert.deepEqual([brief(twice).sort((a, b) => a[1] - b[1]), twice.reviewItems],
      [[['J2601-06', 2, 2, ['versionChanged']], ['J2601-06', 4, 4, ['versionChanged']]], []], 'the parent says which use is which')
    const mounted = mounting => [['main', 'one', 1, 'c1'], ['one', 'm8', 4, 'c2'], ['one', 'm8', 4, mounting]]
    assert.deepEqual(brief(await compareBom('main', bom, mounted('c3'), 'main', bom, mounted('c4'), true)),
      [['GB-5782', 4, 4, ['contentChanged']]])
    assert.deepEqual(brief(await compareBom('main', bom, mounted('c3'), 'main', bom, mounted('c3'), true)), [])
  })
  await run('a moved assembly is one position change, and a line that leaves a parent that stays is its own', async () => {
    const parts = { ...bom, box: ['J2601-05', '箱体', 'Q235'], twin: ['J2601-05', '箱体 右', 'Q235'] }
    const moved = await compareBom('main', parts, [...frame, ['one', 'box', 1], ['box', 'm8', 8]],
      'main', parts, [...frame, ['two', 'box', 1], ['box', 'm8', 8]])
    assert.deepEqual(brief(moved), [['J2601-05', 1, 1, ['positionChanged']]])
    assert.deepEqual(moved.rows[0].fields.map(({ field, before, after }) => [field, before, after]),
      [['parentCode', 'J2601-01', 'J2601-02'], ['parentName', '支架', '底座']])
    const twins = [...frame, ['one', 'box', 1], ['one', 'twin', 1], ['box', 'm10', 1], ['twin', 'm10', 1]]
    const between = await compareBom('main', parts, [...twins, ['box', 'm8', 8]], 'main', parts, [...twins, ['twin', 'm8', 8]])
    assert.deepEqual(brief(between), [['GB-5782', 8, 8, ['positionChanged']]], 'two parents may share one drawing number')
  })
  await run('a line without a drawing number at an unchanged position is compared and named', async () => {
    const parts = { ...bom, plain: [null, '垫片', 'Q235'], shim: [null, '调整片', 'Q235'] }
    const uses = quantity => [...frame, ['one', 'plain', quantity], ['two', 'shim', 1]]
    const details = await compareBom('main', parts, uses(3), 'main', { ...parts, plain: [null, '垫片', 'SUS304'] }, uses(30))
    assert.deepEqual(brief(details), [['垫片', 3, 30, ['increased', 'materialChanged']]])
    assert.deepEqual(details.reviewItems, [])
    const gone = await compareBom('main', parts, uses(3), 'main', parts, frame)
    assert.deepEqual(gone.reviewItems.map(item => [item.componentName, item.reason]), [['垫片', 'code_missing'], ['调整片', 'code_missing']])
    const numbered = await compareBom('main', parts, uses(3), 'main', { ...parts, plain: ['J2601-07', '垫片', 'Q235'] }, uses(3))
    assert.deepEqual(numbered.reviewItems.map(item => [item.componentCode, item.reason]), [['J2601-07', 'code_missing']])
  })
  await run('moves that the archive cannot settle stay with a person', async () => {
    const parts = { ...bom, three: ['J2601-08', '侧板', 'Q235'], four: ['J2601-09', '盖板', 'Q235'] }
    const all = [...frame, ['main', 'three', 1], ['main', 'four', 1]]
    const details = await compareBom('main', parts, [...all, ['one', 'm8', 1], ['two', 'm8', 2]],
      'main', parts, [...all, ['three', 'm8', 1], ['four', 'm8', 2]])
    assert.deepEqual([brief(details), details.reviewItems], [[], [{ componentCode: 'GB-5782', componentName: '螺栓', specification: 'M8x30',
      reason: 'position_ambiguous', beforeLines: 2, afterLines: 2 }]])
    const unclear = detailOf(changeBatch(2, [['A', 6, { pathKey: 'moved', spec: 'M10' }]]), changeBatch(1, [['A', 4, { spec: 'M8' }]]))
    assert.deepEqual([unclear.rows, unclear.reviewItems.map(item => item.reason)], [[], ['part_unclear']])
  })
  await run('a bolt that moves between two namesake assemblies is a move even when the main drawing is re-issued', async () => {
    const parts = { ...bom, main3: ['J2601-00', '总图', 'Q235', 'V3'], left: ['J2601-05', '箱体 左', 'Q235'], right: ['J2601-05', '箱体 右', 'Q235'] }
    const uses = (root, box) => [[root, 'one', 1], ['one', 'left', 1], ['one', 'right', 1], [box, 'm8', 8]]
    const reissue = [['J2601-00', 1, 1, ['versionChanged']], ['J2601-01', 1, 1, ['parentChanged']]]
    const moved = await compareBom('main', parts, uses('main', 'left'), 'main3', parts, uses('main3', 'right'))
    assert.deepEqual([brief(moved), moved.reviewItems], [[['GB-5782', 8, 8, ['positionChanged']], ...reissue], []])
    const still = await compareBom('main', parts, uses('main', 'left'), 'main3', parts, uses('main3', 'left'))
    assert.deepEqual([brief(still), still.reviewItems], [reissue, []])
  })
  await run('a re-issued main drawing moves nothing below an assembly without a drawing number', async () => {
    const parts = { ...bom, main3: ['J2601-00', '总图', 'Q235', 'V3'], weld: [null, '焊接组件', 'Q235'], again: [null, '焊接组件', 'Q235'] }
    const uses = (root, weld, bolts = 4) => [[root, 'one', 1], ['one', weld, 1], [weld, 'm8', bolts]]
    const reissue = [['J2601-00', 1, 1, ['versionChanged']], ['J2601-01', 1, 1, ['parentChanged']]]
    const details = await compareBom('main', parts, uses('main', 'weld'), 'main3', parts, uses('main3', 'weld'))
    assert.deepEqual([brief(details), details.reviewItems], [reissue, []])
    const more = await compareBom('main', parts, uses('main', 'weld'), 'main3', parts, uses('main3', 'weld', 6))
    assert.deepEqual(brief(more), [['GB-5782', 4, 6, ['increased']], ...reissue])
    // Nothing shows whether an assembly without a number was issued again, so the bolt below it is not called moved.
    const unclear = await compareBom('main', parts, uses('main', 'weld'), 'main', parts, uses('main', 'again'))
    assert.deepEqual([brief(unclear), unclear.reviewItems.map(item => [item.componentCode ?? item.componentName, item.reason, item.beforeLines, item.afterLines])],
      [[], [['焊接组件', 'code_missing', 1, 1], ['GB-5782', 'parent_unclear', 1, 1]]])
  })
  await run('a bolt whose assembly is replaced by a namesake is held, because the assembly may be the same one renamed', async () => {
    const parts = { ...bom, left: ['J2601-05', '箱体 左', 'Q235'], right: ['J2601-05', '箱体 右', 'Q235', 'B'] }
    for (const parent of ['one', 'two']) {
      const details = await compareBom('main', parts, [...frame, ['one', 'left', 1], ['left', 'm8', 8]],
        'main', parts, [...frame, [parent, 'right', 1], ['right', 'm8', 8]])
      assert.deepEqual(new Set(brief(details)), new Set([['J2601-05', 1, null, ['removed']], ['J2601-05', null, 1, ['added']]]), parent)
      assert.deepEqual(held(details), [['GB-5782', '螺栓', 'M8x30', 'parent_unclear', 1, 1]], parent)
    }
  })
  await run('two assemblies that differ only in material and are both still in the BOM moved, and neither changed material', async () => {
    const parts = { ...bom, mild: ['J2601-05', '箱体', 'Q235'], hard: ['J2601-05', '箱体', 'Q345'], next: ['J2601-05', '箱体', 'Q345'] }
    const below = [['mild', 'm8', 4], ['hard', 'm10', 6]]
    const swapped = await compareBom('main', parts, [...frame, ['one', 'mild', 2], ['two', 'hard', 3], ...below],
      'main', parts, [...frame, ['one', 'hard', 3], ['two', 'mild', 2], ...below])
    assert.deepEqual(brief(swapped).sort(), [['J2601-05', 2, 2, ['positionChanged']], ['J2601-05', 3, 3, ['positionChanged']]])
    assert.deepEqual(swapped.reviewItems, [])
    // The old one moved, and a new one took its place.
    const replaced = await compareBom('main', parts, [...frame, ['one', 'mild', 1], ['mild', 'm8', 4]],
      'main', parts, [...frame, ['one', 'next', 5], ['two', 'mild', 1], ['mild', 'm8', 4], ['next', 'm10', 6]])
    assert.deepEqual(new Set(brief(replaced)), new Set([['J2601-05', 1, 1, ['positionChanged']], ['J2601-05', null, 5, ['added']],
      ['GB-5782', null, 30, ['added']]]))
    assert.deepEqual(replaced.reviewItems, [])
  })
  await run('two versions of one part that swap places are two moves, and a version replaced at one place is a version change', async () => {
    const parts = { ...bom, three: ['J2601-08', '侧板', 'Q235'], next: ['J2601-00', '总图', 'Q235', 'V3'], two2: ['J2601-02', '底座', 'Q345', 'B'],
      v1: ['J2601-09', '垫块 50x50', 'Q235', 'V1'], v2: ['J2601-09', '垫块 50x50', 'Q235', 'V2'] }
    const all = (root = 'main', two = 'two') => [[root, 'one', 1], [root, two, 1], [root, 'three', 1]]
    // Both directions, as rows of the part itself.
    const compared = async (before, after, root = 'main') => {
      const answers = [await compareBom('main', parts, before, root, parts, after), await compareBom(root, parts, after, 'main', parts, before)]
      return answers.map(details => [brief(details).filter(([code]) => code === 'J2601-09').sort((a, b) => (a[1] ?? a[2]) - (b[1] ?? b[2])), held(details)])
    }
    const moved = quantity => ['J2601-09', quantity, quantity, ['positionChanged']]
    const reissued = quantity => ['J2601-09', quantity, quantity, ['versionChanged']]
    assert.deepEqual(await compared([...all(), ['one', 'v1', 1], ['two', 'v2', 8]], [...all(), ['one', 'v2', 8], ['two', 'v1', 1]]),
      [[[moved(1), moved(8)], []], [[moved(1), moved(8)], []]])
    // The old version stays elsewhere, also below an assembly that is issued again.
    assert.deepEqual(await compared([...all(), ['one', 'v1', 1], ['two', 'v1', 2]], [...all(), ['one', 'v2', 1], ['two', 'v1', 2]]),
      [[[reissued(1)], []], [[reissued(1)], []]])
    assert.deepEqual(await compared([...all(), ['one', 'v1', 1], ['two', 'v1', 2]],
      [...all('next', 'two2'), ['one', 'v2', 1], ['two2', 'v1', 2]], 'next'),
    [[[reissued(1), ['J2601-09', 2, 2, ['parentChanged']]], []], [[reissued(1), ['J2601-09', 2, 2, ['parentChanged']]], []]])
    // Where the old version has a new place as well, it can have come from either of the two.
    assert.deepEqual(await compared([...all(), ['one', 'v1', 1], ['two', 'v1', 2]], [...all(), ['one', 'v2', 1], ['three', 'v1', 2]]),
      Array(2).fill([[], [['J2601-09', '垫块', '50x50', 'position_ambiguous', 2, 2]]]))
    // A part that is still there moved. What took its place is new.
    assert.deepEqual(await compared([...all(), ['one', 'v1', 1]], [...all(), ['one', 'v2', 8], ['three', 'v1', 1]]),
      [[[moved(1), ['J2601-09', null, 8, ['added']]], []], [[moved(1), ['J2601-09', 8, null, ['removed']]], []]])
    // With one of the places used twice nobody can tell which line went where.
    assert.deepEqual(await compared([...all(), ['three', 'one', 1], ['one', 'v1', 1], ['two', 'v2', 8]],
      [...all(), ['three', 'one', 1], ['one', 'v2', 8], ['two', 'v1', 1]]),
    Array(2).fill([[], [['J2601-09', '垫块', '50x50', 'position_ambiguous', 3, 3]]]))
  })
  await run('every spread of three versions over three assemblies is told by what each version did, in both directions', () => {
    const amounts = [1, 8, 3]
    const none = amounts.length
    const worlds = Array.from({ length: 64 }, (_, i) => [i & 3, (i >> 2) & 3, i >> 4])
    // Line ids run the other way in every second batch, so that no answer can depend on the order of the lines.
    const received = (version, world, turned) => {
      const lines = [['main', 1, { pathKey: '["m"]' }], ...world.map((_, place) => ['P' + place, 1, { pathKey: JSON.stringify(['m', 'p' + place]) }]),
        ...world.map((part, place) => part === none ? null : ['A', amounts[part], { designQty: amounts[part], childName: 'Bolt', childVersion: 'V' + part,
          parentDrawingNo: 'P' + place, pathKey: JSON.stringify(['m', 'p' + place, 'v' + part]) }]).filter(Boolean)]
      return changeBatch(version, turned ? lines.reverse() : lines)
    }
    const facts = ({ rows, reviewItems }, turned) => JSON.stringify([
      rows.map(row => {
        const [added, removed] = turned ? ['removed', 'added'] : ['added', 'removed']
        const [more, fewer] = turned ? ['decreased', 'increased'] : ['increased', 'decreased']
        const kinds = row.changes.map(kind => ({ [added]: '+', [removed]: '-', [more]: '>', [fewer]: '<' }[kind] ?? kind)).sort()
        const sides = values => turned ? values.reverse() : values
        return JSON.stringify([kinds, sides([row.beforeQuantity, row.afterQuantity]), row.fields.map(({ field, before, after }) => [field, sides([before, after])])])
      }).sort(),
      reviewItems.map(item => turned ? [item.afterLines, item.beforeLines] : [item.beforeLines, item.afterLines]),
    ])
    const placesOf = (world, part) => world.flatMap((own, place) => own === part ? [place] : [])
    let unclear = 0
    for (const was of worlds) {
      for (const is of worlds) {
        const subject = `${was} to ${is}`
        const details = detailOf(received(2, is, false), received(1, was, false))
        assert.equal(facts(detailOf(received(2, is, true), received(1, was, true))), facts(details), 'order of ' + subject)
        assert.equal(facts(detailOf(received(2, was, false), received(1, is, false)), true), facts(details), 'direction of ' + subject)
        const linesHeld = side => details.reviewItems.reduce((sum, item) => sum + item[side], 0)
        const filled = world => world.filter(part => part !== none).length
        const lost = details.counts.removed + linesHeld('beforeLines')
        assert.equal(filled(was) - lost, filled(is) - details.counts.added - linesHeld('afterLines'), 'every line once in ' + subject)
        const at = (place, kind, side) => details.rows.find(({ changes, fields }) => changes.includes(kind)
          && (changes.includes('positionChanged') ? fields.find(({ field }) => field === 'parentCode')[side] === 'P' + place
            : fields.every(({ field }) => field !== 'parentCode')))
        const isMove = part => {
          const [from, to] = [placesOf(was, part), placesOf(is, part)]
          return from.length === 1 && to.length === 1 && from[0] !== to[0]
        }
        for (const [part, amount] of amounts.entries()) {
          const [from, to] = [placesOf(was, part), placesOf(is, part)]
          if (!isMove(part)) continue
          // The only line of a part that is at another place moved, with its own quantity and version. But where another
          // version was at the new place, and yet another is at the old one, both places may have got the next version. That
          // is so as well where one of those versions moved itself.
          const row = at(to[0], 'positionChanged', 'after')
          const others = [was[to[0]], is[from[0]]]
          if (others.every(other => other !== none) && others.some(other => !was.includes(other) || !is.includes(other))) {
            unclear++
            assert.deepEqual([row, linesHeld('beforeLines') > 0, linesHeld('afterLines') > 0], [undefined, true, true], `V${part} in ${subject}`)
            continue
          }
          assert.deepEqual([row?.changes, row?.beforeQuantity, row?.afterQuantity, row?.fields[0].before],
            [['positionChanged'], amount, amount, 'P' + from[0]], `the move of V${part} in ${subject}`)
        }
        // One place got another version, and nothing else changed. Two versions that both stay in use are two parts.
        const changed = was.flatMap((part, place) => part === is[place] ? [] : [place])
        if (changed.length === 1 && was[changed[0]] !== none && is[changed[0]] !== none) {
          const bothStay = is.includes(was[changed[0]]) && was.includes(is[changed[0]])
          const { versionChanged, removed, added } = details.counts
          assert.deepEqual([details.rows.length, versionChanged, removed, added, details.reviewCount], bothStay ? [2, 0, 1, 1, 0] : [1, 1, 0, 0, 0], subject)
        }
      }
    }
    assert.ok(unclear > 0)
  })
  // Rows and review items of a comparison, and of the one with the batches the other way round.
  const bothWays = async (parts, before, after, relations) => {
    const told = async (from, to) => {
      const details = await compareBom('main', parts, from, 'main', parts, to, relations)
      return [new Set(brief(details)), held(details)]
    }
    return [await told(before, after), await told(after, before)]
  }
  const shim = version => ['J2601-09', '垫块 50x50', 'Q235', version]
  const [came, went, stayed] = [quantity => ['J2601-09', null, quantity, ['added']], quantity => ['J2601-09', quantity, null, ['removed']],
    quantity => ['J2601-09', quantity, quantity, ['positionChanged']]]
  const unsettled = (reason, before, after) => ['J2601-09', '垫块', '50x50', reason, before, after]
  await run('a part that only changed places keeps its version and quantity, also when two assemblies share a drawing number', async () => {
    const parts = { ...bom, v1: shim('V1'), v2: shim('V2'), v3: shim('V3'), same: shim('V1'), arm: ['J2601-06', '臂', 'Q235'],
      left: ['J2601-05', '箱体 左', 'Q235'], right: ['J2601-05', '箱体 右', 'Q235'], box1: ['J2601-05', '箱体', 'Q235', 'V1'], box2: ['J2601-05', '箱体', 'Q235', 'V2'] }
    const pairs = [['left', 'right', [...frame, ['main', 'left', 1], ['main', 'right', 1]]], ['box1', 'box2', [...frame, ['main', 'box1', 1], ['two', 'box2', 1]]]]
    for (const [own, other, all] of pairs) {
      for (const next of ['v2', 'same']) {
        assert.deepEqual(await bothWays(parts, [...all, ['one', 'v1', 1], [other, 'v1', 2]], [...all, ['one', next, 8], [own, 'v1', 1], [other, 'v1', 2]]),
          [[new Set([stayed(1), came(8)]), []], [new Set([stayed(1), went(8)]), []]])
      }
      // Another version was at the new place, and one more is at the old place now. Both may have got the next version.
      assert.deepEqual(await bothWays(parts, [...all, ['one', 'v1', 1], [own, 'v3', 6], [other, 'v1', 2]], [...all, ['one', 'v2', 8], [own, 'v1', 1], [other, 'v1', 2]]),
        Array(2).fill([new Set(), [unsettled('position_ambiguous', 2, 2)]]))
    }
    // The parts are assemblies themselves, so a wrong pair would change the quantity of everything below it.
    const all = [...frame, ['main', 'left', 1], ['main', 'right', 1], ['left', 'v1', 1], ['v1', 'arm', 3]]
    assert.deepEqual(await bothWays(parts, [...all, ['one', 'v1', 1]], [...all, ['one', 'v2', 2], ['right', 'v1', 1], ['v2', 'arm', 5]]),
      [[new Set([stayed(1), came(2), ['J2601-06', null, 10, ['added']]]), []], [new Set([stayed(1), went(2), ['J2601-06', 10, null, ['removed']]]), []]])
  })
  await run('one of two mountings of a part in one assembly can move away', async () => {
    const parts = { ...bom, v1: shim('V1'), v2: shim('V2') }
    const all = [['main', 'one', 1, 'c1'], ['main', 'two', 1, 'c2'], ['one', 'v2', 10, 'c3']]
    assert.deepEqual(await bothWays(parts, [...all, ['one', 'v2', 6, 'c4'], ['two', 'v1', 6, 'c5']], [...all, ['two', 'v2', 6, 'c4']], true),
      [[new Set([stayed(6), went(6)]), []], [new Set([stayed(6), came(6)]), []]])
  })
  await run('a new version is told as a version change only where the old one cannot have moved away', async () => {
    const parts = { ...bom, v1: shim('V1'), v2: shim('V2'), three: ['J2601-08', '侧板', 'Q235'], four: ['J2601-10', '盖板', 'Q235'], five: ['J2601-11', '轴承座', 'Q235'] }
    const all = [...frame, ['main', 'three', 1], ['main', 'four', 1], ['main', 'five', 1]]
    // Two places got the new version and the old one has a new place, so it came from either.
    assert.deepEqual(await bothWays(parts, [...all, ['one', 'v1', 1], ['two', 'v1', 2]], [...all, ['one', 'v2', 8], ['two', 'v2', 2], ['three', 'v1', 1]]),
      [[new Set(), [unsettled('position_ambiguous', 2, 3)]], [new Set(), [unsettled('position_ambiguous', 3, 2)]]])
    // Both versions left a place and have a new one.
    assert.deepEqual(await bothWays(parts, [...all, ['one', 'v1', 1], ['two', 'v1', 5], ['three', 'v2', 8]], [...all, ['one', 'v2', 8], ['four', 'v1', 1], ['five', 'v2', 3]]),
      Array(2).fill([new Set(), [unsettled('position_ambiguous', 3, 3)]]))
  })
  await run('nothing took the place of a part that is still open in the other batch, because it may only have moved', async () => {
    const places = ['s0', 's1', 's2', 's3', 's4', 's5', 's6'], frames = places.map(part => ['main', part, 1])
    const parts = { ...bom, v1: shim('V1'), v2: shim('V2'), v3: shim('V3'), box1: ['J2601-05', '箱体', 'Q235', 'V1'], box2: ['J2601-05', '箱体', 'Q235', 'V2'],
      ...Object.fromEntries(places.map((part, i) => [part, ['J2601-2' + i, '工位' + i, 'Q235']])) }
    const upgraded = (before, after) => ['J2601-09', before, after, ['versionChanged']]
    const told = async (before, after) => (await bothWays(parts, [...frames, ...before], [...frames, ...after]))[0]
    // The first version left two places and has a new one. A third version moved.
    assert.deepEqual(await told([['s0', 'v1', 1], ['s1', 'v1', 1], ['s2', 'v3', 1], ['s3', 'v3', 1]], [['s0', 'v2', 1], ['s6', 'v1', 1], ['s4', 'v3', 1], ['s5', 'v3', 1]]),
      [new Set(), [unsettled('position_ambiguous', 4, 4)]])
    // The new place is in an assembly that is used twice.
    const twice = [['s2', 's3', 1]]
    assert.deepEqual(await told([...twice, ['s0', 'v1', 1], ['s1', 'v1', 1]], [...twice, ['s0', 'v2', 1], ['s3', 'v1', 1]]),
      [new Set(), [unsettled('position_ambiguous', 2, 3)]])
    // One more use of an assembly brings its parts along. They came from nowhere else.
    const inside = ['s3', 'v1', 1]
    assert.deepEqual(await told([inside, ['s0', 'v1', 4]], [inside, ['s0', 'v2', 4], ['s0', 's3', 2]]),
      [new Set([upgraded(4, 4), came(2), ['J2601-23', null, 2, ['added']]]), []])
    // The same for one more use of the box, while the old version in the box may have moved to either of two places.
    const boxes = [['s1', 'box1', 1], ['box1', 'v2', 1]]
    assert.deepEqual(await told([...boxes, ['s0', 'box2', 1], ['box2', 'v1', 1], ['s4', 'v1', 1]], [...boxes, ['s0', 'box1', 1], ['s2', 'box1', 1], ['s3', 'v1', 1], ['s5', 'v1', 1]]),
      [new Set([['J2601-05', 1, 1, ['versionChanged']], ['J2601-05', null, 1, ['added']], came(1), came(1)]), [unsettled('position_ambiguous', 2, 2)]])
    // The new place is in a box that was issued again, which is clear only after the first look.
    const all = places.slice(0, 3), issued = [...all.map(place => [place, 'v2', 1]), ['s4', 'box2', 1], ['box1', 'v1', 1], ['box2', 'v1', 1]]
    const old = [...all.map(place => [place, 'v1', 1]), ['s4', 'box1', 1], ['s5', 'box1', 1], ['box1', 'v1', 1]]
    assert.deepEqual(await told(old, [...issued, ['s5', 'box1', 1]]),
      [new Set([...all.map(() => upgraded(1, 1)), ['J2601-05', 1, 1, ['versionChanged']], ['J2601-09', 1, 1, ['parentChanged']]]), []])
    // With a new place of the old box that is never clear.
    assert.deepEqual(await told(old, [...issued, ['s6', 'box1', 1]]),
      [new Set(), [['J2601-05', '箱体', null, 'position_ambiguous', 2, 2], unsettled('position_ambiguous', 5, 5)]])
    // The new version was in use before, so it is another part than the old one, which has two new places.
    const known = ['s1', 'v2', 1]
    assert.deepEqual(await told([known, ['s0', 'v1', 1]], [known, ['s0', 'v2', 1], ['s2', 'v1', 1], ['s3', 'v1', 1]]),
      [new Set([came(1)]), [unsettled('position_ambiguous', 1, 2)]])
  })
  await run('two versions at two places are not joined while one of them is still in use elsewhere', async () => {
    const parts = { ...bom, v1: shim('V1'), v2: shim('V2'), three: ['J2601-08', '侧板', 'Q235'], four: ['J2601-10', '盖板', 'Q235'] }
    const all = [...frame, ['main', 'three', 1], ['main', 'four', 1], ['three', 'v1', 2]]
    // Both are in both batches, so they are two parts. One went and the other came.
    const both = [...all, ['four', 'v2', 3]]
    assert.deepEqual(await bothWays(parts, [...both, ['one', 'v1', 4]], [...both, ['two', 'v2', 6]]),
      [[new Set([went(4), came(6)]), []], [new Set([came(4), went(6)]), []]])
    // A version that is new may be the old one, issued again for this place.
    assert.deepEqual(await bothWays(parts, [...all, ['one', 'v1', 4]], [...all, ['two', 'v2', 6]]),
      Array(2).fill([new Set(), [unsettled('part_unclear', 1, 1)]]))
  })
  await run('no pair of small BOMs turns a version that changed places into another version, with one number for two assemblies', () => {
    // Every assembly can hold both versions. A world is a set of six possible lines.
    const worlds = Array.from({ length: 64 }, (_, world) => world)
    const lines = world => worlds.slice(0, 6).filter(i => world >> i & 1).map(i => [i % 3, i < 3 ? 0 : 1])
    const received = (version, world, turned) => {
      const own = [['main', 1, { pathKey: '["m"]' }], ...['P', 'J', 'J'].map((code, place) => [code, 1, { childName: 'box' + place, pathKey: JSON.stringify(['m', 'p' + place]) }]),
        ...lines(world).map(([place, part]) => ['A', [1, 8][part], { childName: 'Bolt', childVersion: 'V' + part, pathKey: JSON.stringify(['m', 'p' + place, 'v' + part]) }])]
      return changeBatch(version, turned ? own.reverse() : own)
    }
    const told = ({ rows, reviewItems }) => JSON.stringify([rows.map(row => JSON.stringify([row.changes, row.beforeQuantity, row.afterQuantity])).sort(), reviewItems])
    const wrong = []
    for (const was of worlds) {
      for (const is of worlds) {
        const details = detailOf(received(2, is), received(1, was))
        if (told(detailOf(received(2, is, true), received(1, was, true))) !== told(details)) wrong.push([was, is, 'order'])
        for (const [part, amount] of [1, 8].entries()) {
          const [gone, come] = [[was, is], [is, was]].map(([one, other]) => lines(one).filter(([place, own]) => own === part && !(other >> (place + 3 * part) & 1)))
          if (gone.length !== 1 || come.length !== 1) continue
          const row = details.rows.find(({ changes, afterQuantity }) => changes.includes('positionChanged') && afterQuantity === amount)
          if (String(row?.changes) !== 'positionChanged' || row.beforeQuantity !== amount) wrong.push([was, is, 'V' + part])
        }
      }
    }
    assert.deepEqual(wrong.slice(0, 5), [], wrong.length + ' answers are wrong')
  })
  await run('a line that leaves one part for another moved, also when nobody can tell the uses of either part apart', async () => {
    const parts = { ...bom, l: ['J2601-08', '侧板', 'Q235'], r: ['J2601-10', '盖板', 'Q235'], t: ['J2601-11', '轴承座', 'Q235'], shaft: ['J2601-07', '轴', '45'],
      box1: ['J2601-05', '箱体', 'Q235', 'V1'], box2: ['J2601-05', '箱体', 'Q235', 'V2'] }
    const uses = (p, q) => [[['main', 'l', 1], ['main', 'r', 1], ['main', 't', 1], ['l', q, 1], ['r', q, 1], ['main', p, 1], [p, 'shaft', 1]],
      [['main', 'l', 1], ['main', 'r', 1], ['main', 't', 1], ['l', p, 1], ['r', p, 1], ['t', q, 1], [q, 'shaft', 1]]]
    const [before, after] = uses('one', 'two')
    for (const [from, to, sides] of [[before, after, [['J2601-01', 'J2601-02'], ['支架', '底座'], [2, 3]]], [after, before, [['J2601-02', 'J2601-01'], ['底座', '支架'], [3, 2]]]]) {
      const details = await compareBom('main', parts, from, 'main', parts, to)
      assert.deepEqual(brief(details), [['J2601-07', 1, 1, ['positionChanged']]])
      assert.deepEqual(details.rows[0].fields.map(({ field, before: was, after: is }) => [field, [was, is]]), ['parentCode', 'parentName', 'bomLevel'].map((field, i) => [field, sides[i]]))
      assert.deepEqual(new Set(details.reviewItems.map(item => [item.componentCode, item.reason])), new Set([['J2601-01', 'position_ambiguous'], ['J2601-02', 'position_ambiguous']]))
    }
    // One PLM part can get another number. A line with that number and no PLM part keeps the two uses apart here.
    const renamed = (version, place, code, extra) => changeBatch(version, [['M', 1, { pathKey: '["m"]' }], [place, 1, { pathKey: JSON.stringify(['m', place]) }],
      [code, 1, { pathKey: JSON.stringify(['m', place, 'p']) }], ['X', 1, { pathKey: JSON.stringify(['m', place, 'p', 'x']), childName: 'x' }], ...extra])
    const same = detailOf(renamed(2, 'S', 'P-2', [['P-2', 1, { pathKey: null }]]), renamed(1, 'R', 'P-1', [['P-1', 1, { pathKey: null }]]))
    assert.deepEqual([same.rows.filter(row => row.componentCode === 'X').flatMap(row => row.changes), same.reviewItems.filter(item => item.componentCode === 'X').map(item => item.reason)], [[], ['parent_unclear']])
    // Two versions of one box that are both in both batches are two parts. A version that is gone may be the new one.
    const single = [[['main', 'l', 1], ['l', 'box1', 1], ['box1', 'shaft', 1]], [['main', 'l', 1], ['main', 'box2', 1], ['box2', 'shaft', 1]]]
    for (const [boxes, rows, unclear] of [[uses('box1', 'box2'), [['J2601-07', 1, 1, ['positionChanged']]], [['J2601-05', 'position_ambiguous']]],
      [single, [], [['J2601-05', 'part_unclear'], ['J2601-07', 'parent_unclear']]]]) {
      for (const [from, to] of [boxes, boxes.slice().reverse()]) {
        const details = await compareBom('main', parts, from, 'main', parts, to)
        assert.deepEqual(brief(details), rows)
        assert.deepEqual(new Set(details.reviewItems.map(item => [item.componentCode, item.reason])), new Set(unclear))
      }
    }
  })
  await run('a part that comes or goes with one more or one less use of its assembly did not move', async () => {
    const parts = { ...bom, v1: shim('V1'), v2: shim('V2'), arm: ['J2601-06', '臂', 'Q235'], three: ['J2601-08', '侧板', 'Q235'],
      box1: ['J2601-05', '箱体', 'Q235', 'V1'], box2: ['J2601-05', '箱体', 'Q235', 'V2'] }
    // Both directions, each also with the lines of both batches the other way round.
    const told = async (before, after, relations) => {
      const answers = []
      for (const [from, to] of [[before, after], [after, before]]) {
        const batches = [await receivedBom(2, 'main', parts, to, relations), await receivedBom(1, 'main', parts, from, relations)]
        const details = detailOf(...batches)
        assert.deepEqual(detailOf(...batches.map(batch => ({ ...batch, lines: new Map([...batch.lines].reverse()) }))), details)
        answers.push([new Set(brief(details)), held(details)])
      }
      return answers
    }
    const turned = rows => rows.map(([code, was, is, kinds]) => [code, is, was, kinds.map(kind => ({ added: 'removed', removed: 'added' }[kind] ?? kind))])
    const both = rows => [[new Set(rows), []], [new Set(turned(rows)), []]]
    const [one, two] = [quantity => ['J2601-01', null, quantity, ['added']], quantity => ['J2601-02', null, quantity, ['added']]]
    // The base holds the shim in both batches. It is used once more, inside a new bracket.
    const inside = [['main', 'two', 1], ['two', 'v1', 17]]
    const more = [...inside, ['main', 'one', 1], ['one', 'two', 3]]
    assert.deepEqual(await told([...inside, ['main', 'v1', 5]], more), both([went(5), came(51), one(1), two(3)]))
    // The same for a part that is an assembly itself, with everything below it.
    const arms = ['v1', 'arm', 2]
    assert.deepEqual(await told([...inside, arms, ['main', 'v1', 5]], [...more, arms]),
      both([went(5), ['J2601-06', 10, null, ['removed']], came(51), ['J2601-06', null, 102, ['added']], one(1), two(3)]))
    // Two levels down as well, where the part and the arm in it both left the main drawing.
    assert.deepEqual(await told([...inside, arms, ['main', 'v1', 5], ['main', 'arm', 4]], [...more, arms]),
      both([went(5), ['J2601-06', 10, null, ['removed']], ['J2601-06', 4, null, ['removed']], came(51), ['J2601-06', null, 102, ['added']], one(1), two(3)]))
    // One assembly is used once less and the other once more.
    const swap = [['main', 'one', 1], ['main', 'two', 1], ['main', 'three', 1], ['one', 'v1', 2], ['two', 'v1', 3]]
    assert.deepEqual(await told([...swap, ['three', 'one', 4]], [...swap, ['three', 'two', 5]]),
      both([['J2601-01', 4, null, ['removed']], went(8), two(5), came(15)]))
    // The assembly or the shim in it was issued again as well.
    for (const [box, version] of [['box2', 'v1'], ['box1', 'v2']]) {
      const [[rows, items]] = await told([['main', 'box1', 1], ['box1', 'v1', 2], ['main', 'v1', 5]], [['main', box, 1], ['main', 'one', 1], ['one', box, 3], [box, version, 2]])
      const changed = [box === 'box2' ? ['J2601-05', 1, 1, ['versionChanged']] : null, ['J2601-09', 2, 2, [box === 'box2' ? 'parentChanged' : 'versionChanged']]].filter(Boolean)
      assert.deepEqual([rows, items], [new Set([...changed, went(5), came(6), one(1), ['J2601-05', null, 3, ['added']]]), []])
    }
    // Nobody can tell whether the box on the main drawing went or was issued again for the bracket. The new box is empty,
    // so either way the shim left it, and the one in the bracket is new there.
    const box = [['main', 'one', 1], ['one', 'box1', 2], ['box1', 'v1', 3]]
    const open = [['J2601-05', '箱体', null, 'part_unclear', 1, 1]]
    assert.deepEqual(await told([...box, ['main', 'box1', 1]], [...box, ['one', 'box2', 1], ['one', 'v1', 3]]), Array(2).fill([new Set([went(3), came(3)]), open]))
    // Where the new box has a shim, it can be the same one.
    assert.deepEqual(await told([...box, ['main', 'box1', 1]], [...box, ['one', 'box2', 1], ['box2', 'v1', 3]]),
      Array(2).fill([new Set(), [...open, unsettled('parent_unclear', 1, 1)]]))
    // A parent that did not hold the shim before got it from the main drawing, also when the base is used once more.
    assert.deepEqual(await told([['main', 'one', 1], ['main', 'v1', 5]], [['main', 'one', 1], ['one', 'v1', 5]]), both([stayed(5)]))
    assert.deepEqual(await told([...inside, ['main', 'v1', 5]], [...more, ['one', 'v1', 5]]), both([stayed(5), came(51), one(1), two(3)]))
    // A second mounting in the base is new there, so it can have come from the main drawing.
    const mounted = [['main', 'two', 1, 'c1'], ['two', 'v1', 17, 'c2']]
    assert.deepEqual(await told([...mounted, ['main', 'v1', 5, 'c3']], [...mounted, ['two', 'v1', 5, 'c4']], true),
      both([['J2601-09', 5, 5, ['positionChanged', 'contentChanged']]]))
  })
  await run('no pair of small nested BOMs claims a move into or out of an assembly that holds the part in both batches', () => {
    // One bolt and the assemblies A and B, where B can be below A as well. A world is a set of these uses.
    const uses = [['M', 'A', 2], ['M', 'B', 3], ['A', 'B', 5], ['M', 'V', 7], ['A', 'V', 11], ['B', 'V', 13]]
    const worlds = Array.from({ length: 64 }, (_, world) => uses.filter((_, i) => world >> i & 1))
      .filter(world => world.every(([parent]) => parent === 'M' || world.some(([, child]) => child === parent)))
    const received = (version, world, turned) => {
      const lines = []
      const place = (part, path, total, quantity, parent) => {
        lines.push([part, total, { designQty: quantity, bomLevel: path.length, childName: part, parentDrawingNo: parent, pathKey: JSON.stringify([...path, part]) }])
        for (const [own, child, count] of world) if (own === part) place(child, [...path, part], total * count, count, part)
      }
      place('M', [], 1, 1, null)
      return changeBatch(version, turned ? lines.reverse() : lines)
    }
    const told = ({ rows, reviewItems }) => JSON.stringify([rows.map(row => JSON.stringify([row.componentCode, row.changes, row.beforeQuantity, row.afterQuantity])).sort(), reviewItems])
    const holds = world => world.filter(([, child]) => child === 'V').map(([parent]) => parent)
    const wrong = []
    let moves = 0
    for (const was of worlds) {
      for (const is of worlds) {
        const details = detailOf(received(2, is), received(1, was))
        if (told(detailOf(received(2, is, true), received(1, was, true))) !== told(details)) wrong.push([was, is, 'order'])
        for (const { componentCode, changes, fields } of details.rows) {
          const parent = fields.find(({ field }) => field === 'parentCode')
          if (componentCode !== 'V' || !changes.includes('positionChanged')) continue
          moves++
          if (holds(is).includes(parent.before) || holds(was).includes(parent.after)) wrong.push([was, is, 'move'])
        }
      }
    }
    assert.deepEqual([wrong.slice(0, 3), wrong.length, moves > 0], [[], 0, true])
  })
  // What the reviews of this comparison found wrong, and what each rule is for, in both directions and any order of the lines.
  await run('assemblies that share a drawing number, and parts that came with them, are told as the archive shows', async () => {
    const parts = { ...bom, one: ['J-1', '支架', 'Q235'], two: ['J-2', '底座', 'Q235'], three: ['J-3', '侧板', 'Q235'], left: ['J-5', '箱体 左', 'Q235'], right: ['J-5', '箱体 右', 'Q235'],
      box1: ['J-5', '箱体', 'Q235', 'V1'], box2: ['J-5', '箱体', 'Q235', 'V2'], pin: ['J-7', '销', '45'], bolt: ['GB-1', '螺栓 M8', '8.8'],
      box3: ['J-5', '箱体', 'Q345', 'V3'], next: ['J-5', '箱体 右', 'Q235', 'B'], bare: ['J-7', null, null], long: ['J-7', '销 长', '45'], short: ['J-7', '销 短', '45'],
      weld1: [null, '焊接组件', 'Q235'], weld2: [null, '焊接组件', 'Q235'], weld3: [null, '焊接组件', 'Q345'], weld4: [null, '焊接组件', 'Q390'], plate: ['J-4', '盖板', 'Q235'], plate2: ['J-4', '盖板', 'Q345'],
      left2: ['J-5', '箱体 左', 'Q345', 'B'], right2: ['J-5', '箱体 右', 'Q345', 'B'], twin: ['J-5', '箱体', 'Q235', 'V1'], box4: ['J-5', '箱体', 'Q390', 'V4'],
      core: ['J-6', '芯', 'Q235'], key: ['J-8', '键', '45'], two2: ['J-2', '底座', 'Q235', 'B'], base: ['J-2', '底板', 'Q345', 'C'], other: ['J-9', '垫块', 'Q345', 'X'],
      v2: ['J-9', '垫块', 'Q235', 'V'], w2: ['J-9', '垫块', 'Q235', 'W'], u: ['J-9', '垫块', 'Q235', 'U'], v: ['J-9', '垫块', 'Q235', 'V'], w: ['J-9', '垫块', 'Q235', 'W'], '["main",null,"pin"]': ['J-4', '盖板', 'Q235'] }
    const all = (...extra) => [['main', 'one', 2], ['main', 'two', 1], ['main', 'three', 1], ...extra]
    const sides = [['left', 'pin', 2], ['right', 'pin', 3]], versions = [['box1', 'pin', 2], ['box2', 'pin', 2]]
    const odd = ['main', '["main",null,"pin"]', 1], both = [['one', 'box1', 1], ['two', 'box1', 1], ['box1', 'bolt', 4]]
    const fixed = (...extra) => all(...extra).map(([parent, child, quantity, mounting = child]) => [parent, child, quantity, mounting])
    const cores = (...boxes) => [...boxes.map(box => [box, 'core', 1]), ['core', 'key', 1]]
    const ofCode = (batch, code) => [...batch.lines.values()].filter(line => line.childDrawingNo === code)
    const cases = {
      'one of two boxes takes the place of the other': [all(['one', 'left', 1], ['two', 'left', 1], ['three', 'right', 1], ...sides), all(['one', 'right', 1], ['two', 'left', 1], ['three', 'right', 1], ...sides),
        ['J-5 2 -', 'J-5 - 2', 'J-7 4 -', 'J-7 - 6'], []],
      'one box is used once less and the other once more elsewhere': [all(['one', 'left', 1], ['two', 'left', 1], ['right', 'pin', 3], ['main', 'right', 1], ['left', 'pin', 3]), all(['two', 'left', 1], ['three', 'right', 1], ['right', 'pin', 3], ['main', 'right', 1], ['left', 'pin', 3]),
        ['J-5 2 -', 'J-5 - 1', 'J-7 6 -', 'J-7 - 3'], []],
      'the same for two versions of one box': [all(['one', 'box1', 1], ['two', 'box1', 1], ['main', 'box2', 1], ...versions), all(['two', 'box1', 1], ['three', 'box2', 1], ['main', 'box2', 1], ...versions),
        ['J-5 2 -', 'J-5 - 1', 'J-7 4 -', 'J-7 - 2'], []],
      'a new version of the box holds the bolt at its other place as well': [all(['two', 'box2', 1], ['one', 'box1', 1], ...versions, ['box2', 'bolt', 4], ['three', 'bolt', 6]), all(['two', 'box2', 1], ['one', 'box2', 1], versions[1], ['box2', 'bolt', 4]),
        ['J-5 2 2 versionChanged', 'J-7 4 4 parentChanged', 'GB-1 6 -', 'GB-1 - 8'], []],
      'the box still holds the pin elsewhere, and its new version has none': [all(['main', 'box1', 2], ['box1', 'pin', 3], ['one', 'box1', 1]), all(['main', 'box1', 2], ['box1', 'pin', 3], ['one', 'box2', 1], ['main', 'pin', 7]),
        ['J-5 2 2 versionChanged', 'J-7 6 -', 'J-7 - 7'], []],
      // A box that is new may be any part of the archive, so the bolt in it can have come from another place.
      'an additional box is a new version': [all(['one', 'box1', 1], ['box1', 'bolt', 2], ['three', 'bolt', 6]), all(['one', 'box1', 1], ['two', 'box2', 1], ['box1', 'bolt', 2], ['box2', 'bolt', 2]),
        ['J-5 - 1', 'GB-1 6 2 decreased positionChanged'], []],
      'boxes inside one another': [[['main', 'one', 3], ['main', 'right', 37], ['one', 'left', 7], ['one', 'pin', 17], ['left', 'right', 29], ['right', 'pin', 31]],
        [['main', 'two', 2], ['main', 'one', 3], ['main', 'pin', 19], ['main', 'right', 37], ['two', 'one', 23], ['one', 'left', 7], ['one', 'pin', 17], ['right', 'pin', 31]],
        ['J-1 - 46', 'J-2 - 2', 'J-5 609 -', 'J-5 - 322', 'J-7 18879 -', 'J-7 - 19', 'J-7 - 782'], []],
      'a PLM id that looks like a use': [all(odd, ['main', 'pin', 2]), all(odd, [odd[1], 'pin', 7]), ['J-7 2 7 increased positionChanged'], []],
      'three versions at three places': [[['main', 'two', 1, 'b'], ['main', 'one', 1, 'a'], ['main', 'u', 5, 'u'], ['one', 'w', 8, 'w0'], ['one', 'v', 4, 'v'], ['two', 'u', 2, 's']],
        [['main', 'two', 1, 'b'], ['main', 'one', 1, 'a'], ['main', 'v', 4, 'v'], ['one', 'w', 8, 'w1'], ['two', 'v', 5, 'v'], ['two', 'w', 8, 's']],
        ['J-9 2 8 increased versionChanged', 'J-9 8 8 contentChanged'], ['J-9 position_ambiguous 2 2'], true],
      'the bolt of a box that is issued again hides that another bolt moved': [all(['main', 'box1', 1], ['box1', 'bolt', 4], ['main', 'bolt', 3]), all(['main', 'box2', 1], ['box2', 'bolt', 4], ['one', 'bolt', 3]),
        ['J-5 1 1 versionChanged', 'GB-1 4 4 parentChanged', 'GB-1 3 6 increased positionChanged'], []],
      'all versions stay in use, and one place has another one': [all(...both, ['three', 'box2', 1], ['box2', 'bolt', 4]), all(both[1], both[2], ['one', 'box2', 1], ['three', 'box2', 1], ['box2', 'bolt', 4]),
        ['J-5 2 -', 'J-5 - 2', 'GB-1 8 -', 'GB-1 - 8'], []],
      'a bolt only goes with its box, also when nobody can tell where that went': [all(...both), all(['one', 'box2', 1], ['box2', 'bolt', 4], ['main', 'bolt', 3], ['three', 'box3', 1]),
        ['J-5 2 2 versionChanged', 'GB-1 8 8 parentChanged', 'J-5 1 -', 'J-5 - 1', 'GB-1 4 -', 'GB-1 - 3'], []],
      'a box that stays lost its bolt, and another place has it': [all(...both), all(both[1], ['one', 'box2', 1], ['box2', 'bolt', 4], ['main', 'bolt', 3]),
        ['J-5 2 2 versionChanged', 'GB-1 8 8 parentChanged', 'GB-1 4 3 decreased positionChanged'], []],
      'a box inside a box takes its pin along': [[['main', 'left', 1], ['left', 'pin', 5], ['main', 'box1', 1], ['box1', 'left', 1]], [['main', 'left', 1], ['left', 'pin', 5], ['main', 'box2', 1], ['box2', 'pin', 2]],
        ['J-5 1 1 versionChanged', 'J-5 1 -', 'J-7 5 -', 'J-7 - 2'], []],
      'a box that is edited gets a second pin, and the one elsewhere is another box now': [all(['main', 'box1', 1], ['one', 'box1', 1], ['box1', 'pin', 3]), all(['main', 'box1', 1], ['three', 'left', 1], ['box1', 'pin', 3], ['box1', 'bare', 5]),
        ['J-5 2 -', 'J-5 - 1', 'J-7 6 -', 'J-7 - 5'], []],
      'a pin without a name that certainly went says nothing about the others': [all(['one', 'long', 1], ['main', 'bare', 1], ['one', 'bare', 4], ['main', 'short', 5]), all(['one', 'long', 1], ['main', 'bare', 1], ['main', 'long', 3]),
        ['J-7 8 -', 'J-7 5 -', 'J-7 - 3'], []],
      'a loose part with another material is another part': [all(['one', 'plate', 1]), all(['one', 'plate2', 1]), ['J-4 2 -', 'J-4 - 2'], []],
      'a box with another material is another box where the first is still in use': [all(...both), all(...both.slice(1), ['one', 'box3', 1], ['box3', 'bolt', 4]),
        ['J-5 2 -', 'J-5 - 2'], ['GB-1 parent_unclear 1 1']],
      'the same where the first is edited at its other place': [all(...both), all(...both.slice(1), ['one', 'box3', 1], ['box3', 'bolt', 4]),
        ['J-5 2 -', 'J-5 - 2', 'J-5 1 1 materialChanged'], ['GB-1 parent_unclear 1 1'], false, ([, after]) => { ofCode(after, 'J-5').find(line => line.childVersion === 'V1').material = 'Q275' }],
      'a box with another material is another box where the first may only have moved': [all(['one', 'box1', 1], ['box1', 'bolt', 4]), all(['one', 'box3', 1], ['two', 'box2', 1], ['box2', 'bolt', 4], ['box3', 'bolt', 4]),
        ['J-5 - 2'], ['GB-1 position_ambiguous 1 2', 'J-5 part_unclear 1 1']],
      'one of two pins stays in an assembly without a number': [all(['two', 'weld1', 1], ['weld1', 'pin', 2], ['main', 'pin', 3]), all(['two', 'weld2', 1], ['weld2', 'pin', 2]),
        [], ['J-7 position_ambiguous 2 1', '焊接组件 code_missing 1 1']],
      'a pin leaves an assembly without a number': [all(['main', 'weld1', 1], ['weld1', 'pin', 2]), all(['main', 'pin', 2]), ['J-7 2 2 positionChanged'], ['焊接组件 code_missing 1 0']],
      'nothing is certain about the pin of an assembly without a number': [all(['one', 'weld1', 1], ['main', 'weld1', 1], ['weld1', 'pin', 4]), all(['one', 'weld1', 1], ['two', 'one', 1], ['weld1', 'pin', 4]),
        ['J-1 - 1'], ['J-7 parent_unclear 1 1', '焊接组件 code_missing 1 1']],
      'a box whose archive lines are missing': [all(['one', 'left', 1], ['left', 'bolt', 4]), all(['two', 'left', 1], ['left', 'bolt', 4]),
        [], ['GB-1 parent_unclear 1 1'], false, batches => batches.forEach(batch => ofCode(batch, 'J-5').forEach(line => batch.lines.delete(line.snapshotLineId)))],
      'a box that may also be a line without a readable place': [all(['one', 'box1', 1], ['box1', 'bolt', 4]), all(['two', 'box1', 1], ['box1', 'bolt', 4], ['three', 'box3', 5]),
        [], ['GB-1 parent_unclear 1 1', 'J-5 position_ambiguous 1 2'], false, ([, after]) => { ofCode(after, 'J-5').find(line => line.childVersion === 'V3').pathKey = 'odd' }],
      'a bolt whose fixing changed below such a box may be another bolt that moved': [
        fixed(['one', 'box1', 1], ['box1', 'plate', 1], ['plate', 'bolt', 4, 'r1'], ['main', 'bolt', 3]), fixed(['two', 'box1', 1], ['box1', 'plate', 1], ['plate', 'bolt', 4, 'r2'], ['three', 'bolt', 3], ['three', 'box3', 5]),
        [], ['GB-1 position_ambiguous 2 2', 'J-4 parent_unclear 1 1', 'J-5 position_ambiguous 1 2'], true, ([, after]) => { ofCode(after, 'J-5').find(line => line.childVersion === 'V3').pathKey = 'odd' }],
      'a box that lost its number at one of its places': [all(...both), all(['one', 'box2', 1], ['two', 'box2', 1], ['box2', 'bolt', 4]),
        ['J-5 1 1 versionChanged', 'GB-1 4 4 parentChanged'], ['GB-1 parent_unclear 1 1', 'J-5 code_missing 1 1'], false, ([, after]) => { delete ofCode(after, 'J-5')[0].childDrawingNo }],
      // Each box holds its pin wherever it is. So the pin that is left never changed its quantity from one box to the other.
      'the left box went, and the right one is used in its place': [all(['one', 'left', 1], ['two', 'right', 1], ...sides), all(['one', 'right', 1], ['two', 'right', 1], sides[1]),
        ['J-5 2 -', 'J-5 - 2'], ['J-7 parent_unclear 1 1']],
      'a new right box takes one of two places of the left one': [all(['one', 'left', 1], ['two', 'left', 1], sides[0]), all(['one', 'right', 1], ['two', 'left', 1], ...sides),
        ['J-5 2 -', 'J-5 - 2'], ['J-7 parent_unclear 1 1']],
      'one version went, and the other one is used at one more place': [all(['one', 'box1', 1], ['two', 'box2', 1], ['box1', 'pin', 2], ['box2', 'pin', 3]), all(['three', 'box2', 1], ['two', 'box2', 1], ['box2', 'pin', 3]),
        [], ['J-5 part_unclear 1 1', 'J-7 parent_unclear 1 1']],
      'the same where the box that comes is issued again elsewhere': [all(['main', 'left', 1], ['one', 'left', 1], ['two', 'right', 1], ['left', 'pin', 2], ['right', 'pin', 4]),
        all(['main', 'left', 1], ['one', 'next', 1], ['two', 'next', 1], ['left', 'pin', 2], ['next', 'pin', 4]),
        ['J-5 1 1 versionChanged', 'J-5 2 -', 'J-5 - 2', 'J-7 4 4 parentChanged'], ['J-7 parent_unclear 1 1']],
      'two boxes with one content that both stay are two boxes': [all(['main', 'box1', 1], ['two', 'twin', 1], ['one', 'box1', 2], ['box1', 'pin', 2], ['twin', 'pin', 4]), all(['main', 'box1', 1], ['two', 'twin', 1], ['one', 'twin', 3], ['box1', 'pin', 2], ['twin', 'pin', 4]),
        ['J-5 4 -', 'J-5 - 6', 'J-7 8 -', 'J-7 - 24'], []],
      'a new version came where another one that stays is used as well, so either can be in the place of the first': [all(['main', 'u', 19], ['one', 'u', 5], ['one', 'v', 7]), all(['main', 'v', 21], ['main', 'w', 23], ['one', 'u', 5], ['one', 'v', 7]),
        ['J-9 - 21'], ['J-9 part_unclear 1 1']],
      // A part that is at another mounting may have changed it, or the parts at both mountings were issued again.
      'two versions follow one another at two mountings': [fixed(['main', 'u', 2, 'r1'], ['main', 'v', 5, 'r2']), fixed(['main', 'v', 2, 'r1'], ['main', 'w', 5, 'r2']), [], ['J-9 position_ambiguous 2 2'], true],
      'the same next to a part with another material that went': [fixed(['main', 'u', 2, 'r1'], ['main', 'v', 5, 'r2'], ['three', 'other', 4]), fixed(['main', 'v', 2, 'r1'], ['main', 'w', 5, 'r2']),
        ['J-9 4 -'], ['J-9 position_ambiguous 2 2'], true],
      'the same with one of the mountings empty': [fixed(['main', 'u', 2, 'r1'], ['main', 'v', 5, 'r2']), fixed(['main', 'v', 2, 'r1']), [], ['J-9 position_ambiguous 2 1'], true],
      'two versions change places at two mountings': [fixed(['main', 'u', 2, 'r1'], ['main', 'v', 5, 'r2']), fixed(['main', 'v', 2, 'r1'], ['main', 'u', 5, 'r2']), [], ['J-9 position_ambiguous 2 2'], true],
      'edited boxes follow one another at two mountings': [fixed(['main', 'box1', 2, 'r1'], ['main', 'box3', 5, 'r2'], ['box1', 'bolt', 4], ['box3', 'bolt', 4]), fixed(['main', 'box3', 2, 'r1'], ['main', 'box4', 5, 'r2'], ['box3', 'bolt', 4], ['box4', 'bolt', 4]),
        [], ['GB-1 position_ambiguous 2 2', 'J-5 position_ambiguous 2 2'], true],
      'the same where both got a breakdown at that time': [fixed(['main', 'u', 2, 'r1'], ['main', 'v2', 5, 'r2']), fixed(['main', 'v2', 2, 'r1'], ['main', 'w2', 5, 'r2'], ['v2', 'pin', 1], ['w2', 'pin', 1]),
        ['J-7 - 2', 'J-7 - 5'], ['J-9 position_ambiguous 2 2'], true],
      'two versions follow one another at two stations': [all(['two', 'u', 2], ['three', 'v', 5]), all(['two', 'v', 2], ['three', 'w', 5]), [], ['J-9 position_ambiguous 2 2']],
      'the same where the first one is still used at a third station': [all(['main', 'u', 7], ['two', 'u', 2], ['three', 'v', 5]), all(['main', 'u', 7], ['two', 'v', 2], ['three', 'w', 5]), [], ['J-9 position_ambiguous 2 2']],
      'the same where nothing took the old place': [all(['main', 'u', 7], ['two', 'u', 2], ['three', 'v', 5]), all(['main', 'u', 7], ['two', 'v', 2]), ['J-9 2 -', 'J-9 5 2 decreased positionChanged'], []],
      'edited boxes follow one another at two stations': [all(['two', 'box1', 2], ['three', 'box3', 5], ['box1', 'bolt', 4], ['box3', 'bolt', 4]), all(['two', 'box3', 2], ['three', 'box4', 5], ['box3', 'bolt', 4], ['box4', 'bolt', 4]),
        [], ['GB-1 position_ambiguous 2 2', 'J-5 position_ambiguous 2 2']],
      'the same where the first and the last one are used at other stations as well': [all(['main', 'u', 7], ['one', 'w', 3], ['two', 'u', 2], ['three', 'v', 5]), all(['main', 'u', 7], ['one', 'w', 3], ['two', 'v', 2], ['three', 'w', 5]),
        ['J-9 2 -', 'J-9 - 5'], ['J-9 position_ambiguous 1 1']],
      'the same for edited boxes': [all(['main', 'box1', 7], ['one', 'box4', 3], ['two', 'box1', 2], ['three', 'box3', 5], ...['box1', 'box3', 'box4'].map(box => [box, 'bolt', 4])),
        all(['main', 'box1', 7], ['one', 'box4', 3], ['two', 'box3', 2], ['three', 'box4', 5], ...['box1', 'box3', 'box4'].map(box => [box, 'bolt', 4])),
        ['J-5 2 -', 'J-5 - 5', 'GB-1 8 -', 'GB-1 - 20'], ['GB-1 parent_unclear 1 1', 'J-5 position_ambiguous 1 1']],
      'the same in a box that is issued again': [[['main', 'box1', 1], ...all(['one', 'u', 7], ['one', 'w', 3], ['two', 'u', 2], ['three', 'v', 5]).map(([parent, ...use], i) => [i < 3 ? 'box1' : parent, ...use])],
        [['main', 'box2', 1], ...all(['one', 'u', 7], ['one', 'w', 3], ['two', 'v', 2], ['three', 'w', 5]).map(([parent, ...use], i) => [i < 3 ? 'box2' : parent, ...use])],
        ['J-5 1 1 versionChanged', 'J-1 2 2 parentChanged', 'J-2 1 1 parentChanged', 'J-3 1 1 parentChanged', 'J-9 2 -', 'J-9 - 5'], ['J-9 position_ambiguous 1 1']],
      'the same where the first one also came along with an assembly': [all(['one', 'other', 1], ['two', 'other', 2], ['three', 'v', 5], ['main', 'w', 3]), all(['one', 'other', 1], ['two', 'v', 2], ['three', 'w', 5], ['three', 'one', 4]),
        ['J-1 - 4', 'J-9 2 -', 'J-9 - 4', 'J-9 3 5 increased positionChanged'], ['J-9 position_ambiguous 1 1']],
      'the same for parts with other names': [all(['one', 'pin', 4], ['two', 'long', 2]), all(['one', 'short', 4], ['two', 'pin', 2]), ['J-7 2 -', 'J-7 - 8'], ['J-7 position_ambiguous 1 1']],
      'the same for weldments without a number': [all(['two', 'weld1', 2], ['three', 'weld3', 5]), all(['two', 'weld3', 2], ['three', 'weld4', 5]), [], ['焊接组件 code_missing 2 2']],
      'a box took the mounting of another one, and both are used elsewhere': [fixed(['one', 'box1', 1], ['two', 'box1', 1], ['three', 'box3', 1], ...cores('box1', 'box3')), fixed(['one', 'box3', 1, 'box1'], ['two', 'box1', 1], ['three', 'box3', 1], ...cores('box1', 'box3')),
        ['J-5 2 -', 'J-5 - 2', 'J-6 2 -', 'J-6 - 2', 'J-8 2 -', 'J-8 - 2'], [], true],
      'the same where the last one only moved there': [all(['one', 'w', 7], ['two', 'u', 2], ['three', 'v', 5]), all(['two', 'v', 2], ['three', 'w', 5]),
        ['J-9 14 5 decreased positionChanged perLevelChanged'], ['J-9 position_ambiguous 2 1']],
      'a part with another material took the place of one that moved': [all(['one', 'v2', 4], ['two', 'plate', 2]), all(['one', 'other', 4], ['two', 'v2', 2]),
        ['J-4 2 -', 'J-9 - 8', 'J-9 8 2 decreased positionChanged perLevelChanged'], []],
      'three versions change places at three stations': [all(['one', 'u', 1], ['two', 'v', 2], ['three', 'w', 3]), all(['one', 'v', 1], ['two', 'w', 2], ['three', 'u', 6]),
        ['J-9 2 2 positionChanged perLevelChanged', 'J-9 2 6 increased positionChanged perLevelChanged', 'J-9 3 2 decreased positionChanged'], []],
      'the right box, which holds the left one, takes its place': [all(['main', 'left', 1], ['three', 'right', 1], ['right', 'left', 1], ['left', 'bolt', 4]), all(['main', 'right', 1], ['three', 'right', 1], ['right', 'left', 1], ['left', 'bolt', 4]),
        ['J-5 1 -', 'J-5 - 1', 'J-5 - 1', 'GB-1 4 -', 'GB-1 - 4'], []],
      'the right box took the mounting of the left one, and neither is used elsewhere': [fixed(['main', 'left', 1, 'r1'], ['left', 'pin', 2]), fixed(['main', 'right', 1, 'r1'], ['right', 'pin', 2]),
        ['J-5 1 -', 'J-5 - 1'], ['J-7 parent_unclear 1 1'], true],
      'a box with another material took the mounting of one that is still in use': [fixed(...both), fixed(['one', 'box3', 1, 'box1'], ...both.slice(1), ['box3', 'bolt', 4]),
        ['J-5 2 -', 'J-5 - 2'], ['GB-1 parent_unclear 1 1'], true],
      'a part only changed its mounting': [fixed(['main', 'u', 2, 'r1']), fixed(['main', 'u', 2, 'r3']), ['J-9 2 2 contentChanged'], [], true],
      'a part changed its mounting next to one that stayed': [fixed(['main', 'u', 2, 'r1'], ['main', 'v', 5, 'r2']), fixed(['main', 'u', 2, 'r1'], ['main', 'v', 5, 'r3']), ['J-9 5 5 contentChanged'], [], true],
      'a part changed its mounting to that of a loose part with another material': [fixed(['main', 'plate', 2, 'r1'], ['main', 'plate2', 5, 'r2']), fixed(['main', 'plate2', 5, 'r1']), [], ['J-4 position_ambiguous 2 1'], true],
      'one of two mountings got a new version': [fixed(['main', 'u', 2, 'r1'], ['main', 'u', 5, 'r2']), fixed(['main', 'v', 2, 'r1'], ['main', 'u', 5, 'r2']), ['J-9 2 2 versionChanged'], [], true],
      'both mountings got the new version': [fixed(['main', 'u', 2, 'r1'], ['main', 'u', 5, 'r2']), fixed(['main', 'v', 2, 'r1'], ['main', 'v', 5, 'r2']), ['J-9 2 2 versionChanged', 'J-9 5 5 versionChanged'], [], true],
      // The number alone shows an edited box only with two recorded versions, and while no other box with it is open.
      'the left and the right box are both edited and may have changed places': [all(['one', 'left', 1], ['two', 'right', 5], ...cores('left', 'right')), all(['one', 'right2', 1], ['two', 'left2', 5], ...cores('left2', 'right2')),
        ['J-5 2 -', 'J-5 5 -', 'J-5 - 2', 'J-5 - 5'], ['J-6 position_ambiguous 2 2', 'J-8 position_ambiguous 2 2']],
      'a box is edited and renamed at both of its places': [all(['one', 'left', 1], ['two', 'left', 5], ...cores('left')), all(['one', 'right2', 1], ['two', 'right2', 5], ...cores('right2')),
        ['J-5 2 2 specChanged versionChanged materialChanged', 'J-5 5 5 specChanged versionChanged materialChanged', 'J-6 2 2 parentChanged', 'J-6 5 5 parentChanged'], []],
      'the same next to a right box that stays in a base that is issued again': [all(['one', 'left', 1], ['two', 'right', 1], ...cores('left', 'right')),
        [['main', 'one', 2], ['main', 'two2', 1], ['main', 'three', 1], ['one', 'box4', 1], ['two2', 'right', 1], ...cores('box4', 'right')],
        ['J-2 1 1 versionChanged', 'J-5 1 1 parentChanged', 'J-5 2 2 specChanged versionChanged materialChanged', 'J-6 2 2 parentChanged'], []],
      'the same where it stays in a part of a base that is edited and renamed as well': [[['main', 'one', 2], ['one', 'left', 1], ['main', 'two', 1], ['two', 'three', 1], ['three', 'right', 1], ...cores('left')],
        [['main', 'one', 2], ['one', 'box4', 1], ['main', 'base', 1], ['base', 'three', 1], ['three', 'right', 1], ...cores('box4')],
        ['J-2 1 1 versionChanged materialChanged nameChanged', 'J-3 1 1 parentChanged', 'J-5 2 2 specChanged versionChanged materialChanged', 'J-6 2 2 parentChanged'], []],
      'a box with another title and version keeps its core': [all(['main', 'left', 1], ...cores('left')), all(['main', 'right2', 3], ...cores('right2')),
        ['J-5 1 3 increased specChanged versionChanged materialChanged', 'J-6 1 3 increased parentChanged', 'J-8 1 3 increased'], []],
      'the same with one version': [all(['main', 'left', 1], ...cores('left')), all(['main', 'right', 3], ...cores('right')), ['J-5 1 -', 'J-5 - 3'], ['J-6 parent_unclear 1 1', 'J-8 parent_unclear 1 1']],
      'the same without a recorded version': [all(['main', 'left', 1], ...cores('left')), all(['main', 'right2', 3], ...cores('right2')), ['J-5 1 -', 'J-5 - 3'], ['J-6 parent_unclear 1 1', 'J-8 parent_unclear 1 1'],
        false, ([before]) => { delete ofCode(before, 'J-5')[0].childVersion }],
      'two boxes at one position': [all(['one', 'left', 1], ['one', 'right', 3]), all(['one', 'box2', 1]),
        [], ['J-5 position_duplicate 1 0', 'J-5 position_duplicate 1 1'], false, ([before, after]) => {
          const [left, right] = ofCode(before, 'J-5')
          right.pathKey = left.pathKey
          ofCode(after, 'J-5')[0].spec = left.spec
        }],
    }
    const turned = batch => ({ ...batch, lines: new Map([...batch.lines].reverse()) })
    for (const [name, [before, after, rows, items, relations, edit]] of Object.entries(cases)) {
      const batches = [await receivedBom(1, 'main', parts, before, relations), await receivedBom(2, 'main', parts, after, relations)]
      edit?.(batches)
      for (const [is, was, swap] of [[batches[1], batches[0], false], [{ ...batches[0], snapshotVersion: 2 }, { ...batches[1], snapshotVersion: 1 }, true]]) {
        const details = detailOf(is, was)
        for (const [one, other] of [[turned(is), was], [is, turned(was)], [turned(is), turned(was)]]) assert.deepEqual(detailOf(one, other), details, 'order of ' + name)
        const told = brief(details).map(([code, from, to, kinds]) => [code, ...(swap ? [to, from] : [from, to]).map(value => value ?? '-'),
          ...kinds.filter(kind => !['added', 'removed'].includes(kind)).map(kind => swap ? { increased: 'decreased', decreased: 'increased' }[kind] ?? kind : kind)].join(' '))
        assert.deepEqual([told.sort(), held(details).map(([code, , , reason, from, to]) => [code, reason, ...(swap ? [to, from] : [from, to])].join(' ')).sort()], [rows.slice().sort(), items], name + (swap ? ', the other way round' : ''))
      }
    }
  })
  await run('versions that follow one another along any number of stations or mountings are all held, and those that only changed places are told', async () => {
    const box = i => 'v' + i
    const parts = { main: ['J-0', '总图', 'Q235'], pin: ['J-7', '销', '45'] }
    for (let i = 0; i < 9; i++) parts['s' + i] = ['J-1' + i, '工位' + i, 'Q235']
    const materials = [() => 'Q235', i => ['Q235', 'Q345', 'Q390'][i % 3]]
    // `counts` is how many stations in a row hold each version. Each of them has a quantity of its own.
    const told = async (counts, next, material, isMounted, isAssembly) => {
      const own = { ...parts }
      for (let i = 0; i <= counts.length; i++) own[box(i)] = ['J-9', '垫块', material(i), 'V' + i]
      const stations = counts.flatMap((count, i) => Array(count).fill(i))
      const uses = version => [...stations.map((_, s) => ['main', 's' + s, 1, 'c' + s]),
        ...stations.map((i, s) => [isMounted ? 's0' : 's' + s, box(version(i)), s + 2, 'm' + s]),
        ...isAssembly ? [...new Set(stations.map(version))].map(i => [box(i), 'pin', 1, 'p']) : []]
      return compareBom('main', own, uses(i => i), 'main', own, uses(next), isMounted)
    }
    const lines = (details, code) => details.reviewItems.filter(item => item.componentCode === code).reduce(([was, is], item) => [was + item.beforeLines, is + item.afterLines], [0, 0])
    for (const counts of [[1, 1], [1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1, 1], [1, 2, 1, 2, 1, 1], [1, 2, 1, 1, 2, 1]]) {
      const count = counts.reduce((sum, own) => sum + own)
      for (const [m, material] of materials.entries()) {
        for (const isAssembly of [false, true]) {
          for (const isMounted of [false, true]) {
            const details = await told(counts, i => i + 1, material, isMounted, isAssembly)
            const subject = `${counts} ${m} ${isAssembly} ${isMounted}`
            assert.deepEqual([kindsOf(details).filter(([code]) => code === 'J-9'), details.counts.increased, details.counts.decreased], [[], 0, 0], subject)
            if (counts.every(own => own === 1)) assert.deepEqual([kindsOf(details), lines(details, 'J-9')], [[], [count, count]], subject)
          }
          if (counts.some(own => own > 1)) continue
          const swapped = await told(counts, i => (i + 1) % count, material, false, isAssembly)
          assert.deepEqual([swapped.counts.positionChanged, swapped.reviewItems], [count, []], `closed swap of ${counts} ${m} ${isAssembly}`)
        }
      }
    }
  })
  await run('two assemblies with nothing but one drawing number are never one assembly with another quantity', async () => {
    const parts = { ...bom, old: ['J2601-05', null, null], new: ['J2601-05', null, null], hard: ['J2601-05', null, 'Q345', 'B'], mild: ['J2601-05', null, 'Q235'],
      arm: ['J2601-06', '臂', 'Q235'], pin: ['J2601-07', '销', '45'] }
    for (const [was, is] of [['old', 'new'], ['new', 'old']]) {
      const details = await compareBom('main', parts, [['main', was, 4], [was, 'm8', 1]], 'main', parts, [['main', is, 8], [is, 'pin', 1]])
      assert.deepEqual([new Set(brief(details)), held(details)], [new Set([['GB-5782', 4, null, ['removed']], ['J2601-07', null, 8, ['added']]]),
        [['J2601-05', null, null, 'part_unclear', 1, 1]]])
    }
    const other = await compareBom('main', parts, [['main', 'mild', 4], ['mild', 'm8', 1]], 'main', parts, [['main', 'hard', 8], ['hard', 'pin', 1]])
    assert.deepEqual([other.counts.increased, other.counts.removed, other.counts.added], [0, 2, 2])
    // A new version that keeps a sub-assembly shows that it is the same one.
    const kept = own => [['main', own, 1], [own, 'arm', 1], ['arm', 'pin', 2]]
    assert.deepEqual(brief(await compareBom('main', parts, kept('mild'), 'main', parts, kept('hard'))),
      [['J2601-05', 1, 1, ['versionChanged', 'materialChanged']], ['J2601-06', 1, 1, ['parentChanged']]])
  })
  await run('parts below an assembly that is issued again never moved, even when its old issue is still used elsewhere', async () => {
    const parts = { ...bom, old: ['J2601-05', '箱体', 'Q235', 'A'], new: ['J2601-05', '箱体', 'Q345', 'B'] }
    const below = [['old', 'm8', 4], ['new', 'm8', 4]]
    const before = [...frame, ['one', 'old', 1], ['two', 'old', 1], below[0]]
    const after = [...frame, ['one', 'new', 1], ['two', 'old', 1], ...below]
    for (const [from, to] of [[before, after], [after, before]]) {
      const details = await compareBom('main', parts, from, 'main', parts, to)
      // Nobody can tell whether the only bolt that is left came with its box, so nothing is said about it.
      assert.deepEqual(brief(details).filter(([code]) => code === 'GB-5782'), [])
      assert.deepEqual(held(details), [['GB-5782', '螺栓', 'M8x30', 'parent_unclear', 1, 1]])
    }
  })
  await run('an assembly that is edited and issued again is one changed row, and nothing below it moved', async () => {
    const parts = { ...bom, box: ['J2601-05', '箱体', 'Q235'], arm: ['J2601-06', '臂', 'Q235'], pin: ['J2601-07', '销', '45'],
      box2: ['J2601-05', '箱体', 'Q345', 'B'], arm2: ['J2601-06', '臂', 'Q345', 'B'], main2: ['J2601-00', '总图 改', 'Q235', 'B'] }
    const uses = (root, box, arm) => [[root, box, 1], [root, arm, 1], [box, 'one', 1], ['one', 'pin', 2], [box, 'm8', 4], [arm, 'm8', 6]]
    const compared = async (...next) => {
      const details = await compareBom('main', parts, uses('main', 'box', 'arm'), next[0], parts, uses(...next))
      assert.deepEqual(details.reviewItems, [])
      return new Set(brief(details))
    }
    const edited = ['versionChanged', 'materialChanged']
    assert.deepEqual(await compared('main', 'box2', 'arm'), new Set([['J2601-05', 1, 1, edited],
      ['J2601-01', 1, 1, ['parentChanged']], ['GB-5782', 4, 4, ['parentChanged']]]))
    assert.deepEqual(await compared('main', 'box2', 'arm2'), new Set([['J2601-05', 1, 1, edited], ['J2601-06', 1, 1, edited],
      ['J2601-01', 1, 1, ['parentChanged']], ['GB-5782', 4, 4, ['parentChanged']], ['GB-5782', 6, 6, ['parentChanged']]]))
    assert.deepEqual(await compared('main2', 'box', 'arm'), new Set([['J2601-00', 1, 1, ['specChanged', 'versionChanged']],
      ['J2601-05', 1, 1, ['parentChanged']], ['J2601-06', 1, 1, ['parentChanged']]]))
  })
  await run('a sub-assembly shows that an assembly was issued again only when it is one in both batches', async () => {
    const parts = { ...bom, left: ['J2601-05', '箱体 左', 'Q235', 'A'], right: ['J2601-05', '箱体 右', 'Q235', 'B'], core: ['J2601-06', '芯', 'Q235'], pin: ['J2601-07', '销', '45'] }
    const [before, after] = [[['main', 'left', 4], ['left', 'core', 1]], [['main', 'right', 8], ['right', 'core', 1], ['core', 'pin', 1]]]
    for (const [from, to, kinds] of [[before, after, ['removed', 'added']], [after, before, ['removed', 'added']]]) {
      const details = await compareBom('main', parts, from, 'main', parts, to)
      assert.deepEqual(details.rows.filter(row => row.componentCode === 'J2601-05').map(row => row.changes[0]).sort(), kinds.sort())
      assert.deepEqual(held(details), [['J2601-06', '芯', null, 'parent_unclear', 1, 1]])
    }
  })
  await run('a level is listed on its own only for a line without a drawing number that is certainly below another part', async () => {
    const parts = { ...bom, weld: [null, '焊接组件', 'Q235'], again: [null, '焊接组件', 'Q235'], shaft: ['J2601-07', '轴', '45'], key: ['J2601-08', '键', '45'], plain: [null, '垫片', 'Q235'] }
    const below = own => [[own, 'shaft', 4], ['shaft', 'key', 1]]
    const [before, after] = [[...frame, ['main', 'weld', 1], ...below('weld')], [...frame, ['one', 'again', 1], ...below('again')]]
    for (const [from, to] of [[before, after], [after, before]]) {
      const details = await compareBom('main', parts, from, 'main', parts, to)
      const items = ['轴', '键'].map((name, i) => ['J2601-0' + (7 + i), name, null, 'parent_unclear', 1, 1])
      assert.deepEqual([details.rows, held(details)], [[], [['焊接组件', '焊接组件', null, 'code_missing', 1, 1], ...items]])
    }
    const [inside, beside] = [[...frame, ['one', 'plain', 3]], [...frame, ['main', 'plain', 3]]]
    for (const [from, to, levels] of [[inside, beside, [2, 1]], [beside, inside, [1, 2]]]) {
      const details = await compareBom('main', parts, from, 'main', parts, to)
      assert.deepEqual([brief(details), held(details)], [[['垫片', 3, 3, ['levelChanged', 'parentChanged']]], [['垫片', '垫片', null, 'code_missing', 1, 1]]])
      assert.deepEqual(details.rows[0].fields.at(-1), { field: 'bomLevel', before: levels[0], after: levels[1] })
      assert.deepEqual([details.counts.levelChanged, details.counts.positionChanged], [1, 0])
    }
  })
  await run('one total that is reached in two ways is one quantity, and a small real change is still a change', async () => {
    const parts = { ...bom, wire: ['J2601-07', '导线', 'Cu'] }
    const moved = await compareBom('main', parts, [['main', 'one', 3], ['main', 'two', 1], ['one', 'wire', 0.1]],
      'main', parts, [['main', 'one', 3], ['main', 'two', 1], ['two', 'wire', 0.3]])
    assert.deepEqual(brief(moved), [['J2601-07', 0.3, 0.3, ['positionChanged', 'perLevelChanged']]])
    assert.notEqual(3 * 0.1, 0.3)
    const same = [await receivedBom(1, 'main', parts, [['main', 'one', 3], ['one', 'two', 0.1], ['two', 'wire', 1]]),
      await receivedBom(2, 'main', parts, [['main', 'one', 1], ['one', 'two', 0.3], ['two', 'wire', 1]])]
    const { rows, counts, details } = projectSnapshotChanges(same[1], same[0])
    assert.deepEqual([rows.map(row => [row.componentCode, row.changes]), counts.decreased], [[['J2601-01', ['decreased']]], 1])
    assert.deepEqual(kindsOf(details), [['J2601-01', ['decreased']], ['J2601-02', ['perLevelChanged']]])
    for (const [before, after] of [[1000000000, 1000000000.001], [0.1, 0.1000000000001], [0, 0.0000001]]) {
      const result = projectSnapshotChanges(changeBatch(2, [['A', after]]), changeBatch(1, [['A', before]]))
      assert.deepEqual([result.counts.increased, result.details.counts.increased], [1, 1], `${before} to ${after}`)
    }
  })
  await run('totals are the exact products of the archived quantities, and are sent without rounding', () => {
    // A chain of assemblies as the legacy expansion multiplied it.
    const chain = (version, quantities, extra) => {
      let total = 1
      const lines = quantities.map((quantity, i) => ['K-' + i, total *= quantity, { designQty: quantity, pathKey: JSON.stringify(['m', ...quantities.slice(0, i + 1).map((_, j) => 'k' + j)]), ...extra }])
      return changeBatch(version, [['M', 1, { pathKey: '["m"]' }], ...lines])
    }
    for (const [less, more, amounts] of [
      [[100000000000001], [100000000000001.25], [100000000000001, 100000000000001.25]],
      [[100000000000000, 1.5], [100000000000001, 1.5], [150000000000000, 150000000000001.5]],
      [[1], [1.00000000000001], [1, 1.00000000000001]], [[99999999999999], [100000000000001], [99999999999999, 100000000000001]],
      [[3, 0.1], [7, 0.1], [0.3, 0.7]], [[0.1, 0.1, 0.1], [0.1, 0.1, 0.3], [0.001, 0.003]],
    ]) {
      for (const [from, to, sides, kind] of [[less, more, amounts, 'increased'], [more, less, amounts.slice().reverse(), 'decreased']]) {
        const { rows, details } = projectSnapshotChanges(chain(2, to), chain(1, from))
        for (const row of [rows.at(-1), details.rows.at(-1)]) {
          assert.deepEqual([row.componentCode, row.beforeQuantity, row.afterQuantity, row.changes[0]], ['K-' + (less.length - 1), ...sides, kind], `${from} to ${to}`)
        }
      }
    }
    // The same factors in another order are one amount, whatever whole number each binary product is rounded to.
    const [one, other] = [[1.1, 80000000, 100000000], [100000000, 80000000, 1.1]]
    assert.notEqual(1.1 * 80000000 * 100000000, 100000000 * 80000000 * 1.1)
    for (const [from, to] of [[one, other], [other, one]]) {
      const { rows, details } = projectSnapshotChanges(chain(2, to), chain(1, from))
      assert.deepEqual([rows.map(row => row.componentCode), kindsOf(details).at(-1)], [['K-0', 'K-1'], ['K-2', ['perLevelChanged']]])
      assert.deepEqual([details.rows.at(-1).beforeQuantity, details.rows.at(-1).afterQuantity], [8800000000000000, 8800000000000000])
    }
    // Over 30 levels the rounding adds up to several last digits, which 15 digits show.
    const deep = [1.021, 2.507, 0.78, 0.81, 0.024, 1.1, 1.59, 0.53, 0.75, 1.35, 2.14, 0.81, 1.08, 2, 0.922, 2.2, 1.023, 1.236, 1.4, 0.836, 0.72, 2.21, 2.5, 2.9, 0.537, 0.9, 1.83, 1.04, 1.6, 0.4]
    assert.equal(deep.reduce((total, quantity) => total * quantity, 1), 2.780418618227355)
    const { rows } = projectSnapshotChanges(chain(2, deep), chain(1, [...deep.slice(0, -1), 0.8]))
    assert.deepEqual([rows.at(-1).beforeQuantity, rows.at(-1).afterQuantity], [5.560837236454702, 2.780418618227351])
    // Amounts without a unit have no direction, but both are sent.
    const blank = projectSnapshotChanges(chain(2, [1.00000000000001], { designUnit: null, childVersion: 'B' }), chain(1, [1], { designUnit: null, childVersion: 'A' })).details
    assert.deepEqual([blank.rows.map(row => [row.changes, row.beforeQuantity, row.afterQuantity]), blank.reviewItems.map(item => item.reason)],
      [[[['versionChanged'], 1, 1.00000000000001]], ['unit_missing']])
  })
  await run('a total whose factors are not archived may contain rounding, so only a larger difference is a change', () => {
    const told = (before, after) => {
      const { rows, details } = projectSnapshotChanges(changeBatch(2, [['A', ...after]]), changeBatch(1, [['A', ...before]]))
      return [rows, details.rows].map(own => own.map(row => [row.changes, row.beforeQuantity, row.afterQuantity]))
    }
    const noise = 0.1 * 3
    for (const [before, after] of [[[noise], [0.3]], [[0.3], [noise]], [[noise * 10], [3]], [[3], [noise * 10]]]) assert.deepEqual(told(before, after), [[], []])
    // A line with other archived quantities shows one amount for both batches. The difference between two is a change.
    assert.deepEqual(told([noise, { designQty: 0.1 }], [0.3, { designQty: 0.3 }]), [[], [[['perLevelChanged'], 0.3, 0.3]]])
    assert.deepEqual(told([3, { designQty: 0.3 }], [3, { designQty: noise }]), [[], [[['perLevelChanged'], 3, 3]]])
    // The quantity that is recorded for the line itself is its only factor where it is the whole total.
    const [less, more] = [100000000000001, 100000000000001.25].map(quantity => [quantity, { designQty: quantity }])
    for (const [before, after, kind] of [[less, more, 'increased'], [more, less, 'decreased']]) {
      assert.deepEqual(told(before, after), [[[[kind], before[0], after[0]]], [[[kind], before[0], after[0]]]])
    }
    // Fifteen digits still show the rounding of a deep product. The archived factors of the other line tell the amount.
    const [rounded, exact] = [[2.780418618227355], [2.78041861822735, { designQty: 2.78041861822735, pathKey: '["m"]' }]]
    assert.deepEqual(told(rounded, [2.780418618227351]), [[], []])
    const known = [rounded[0], { pathKey: '["m"]' }]
    for (const [before, after] of [[known, exact], [exact, known]]) assert.deepEqual(told(before, after), [[], [[['perLevelChanged'], exact[0], exact[0]]]])
    assert.deepEqual(told([noise], [noise * 1.0000000000001]), [[[['increased'], 0.3, 0.30000000000003]], [[['increased'], 0.3, 0.30000000000003]]])
  })
  await run('one amount that is multiplied down a deep BOM path in another order is still one amount', async () => {
    // The rounding of five factors adds up to more than the last binary digit.
    const factors = [1.2, 2.9, 2.9, 2.3, 1.9]
    const parts = { ...bom, ...Object.fromEntries(factors.map((_, i) => ['p' + i, ['K-' + i, '件' + i, 'Q235']])) }
    const chain = amounts => amounts.map((amount, i) => [i ? 'p' + (i - 1) : 'main', 'p' + i, amount])
    const [before, after] = [await receivedBom(1, 'main', parts, chain(factors)), await receivedBom(2, 'main', parts, chain(factors.slice().reverse()))]
    const last = ({ lines }) => [...lines.values()].find(line => line.childDrawingNo === 'K-4')
    assert.deepEqual([last(before).totalQuantity, last(after).totalQuantity], [44.10204, 44.10204])
    // Keep the original rounding witness for two old archives and for a pull across the upgrade.
    const legacy = batch => {
      const copy = structuredClone(batch)
      let total = 1
      for (const line of copy.lines.values()) {
        total *= line.designQty
        line.totalQuantity = total
      }
      return copy
    }
    const oldBefore = legacy(before)
    const oldAfter = legacy(after)
    assert.ok(Math.abs(last(oldAfter).totalQuantity - last(oldBefore).totalQuantity) > 2 * Number.EPSILON * last(oldAfter).totalQuantity)
    for (const [from, to] of [[oldBefore, oldAfter], [oldBefore, after], [before, after]]) {
      const { rows, details } = projectSnapshotChanges(to, from)
      assert.equal(rows.some(row => row.componentCode === 'K-4'), false)
      assert.deepEqual(kindsOf(details).at(-1), ['K-4', ['perLevelChanged']])
    }
  })
  await run('a declared relationship setting that changed is named for a line that moved as well', async () => {
    const parts = { ...bom, clip: ['J2601-07', '卡箍', 'Q235'] }
    const uses = (parent, mounting) => [['main', 'one', 1, 'C1', 'R1'], ['main', 'two', 1, 'C2', 'R2'], [parent, 'clip', 1, mounting, 'R3']]
    const compared = async (parent, mounting) => brief(await compareBom('main', parts, uses('one', 'C3'), 'main', parts, uses(parent, mounting), true))
    assert.deepEqual(await compared('two', 'C4'), [['J2601-07', 1, 1, ['positionChanged', 'contentChanged']]])
    assert.deepEqual(await compared('two', 'C3'), [['J2601-07', 1, 1, ['positionChanged']]])
    assert.deepEqual(await compared('one', 'C4'), [['J2601-07', 1, 1, ['contentChanged']]])
    // Another relationship of the clip shows below a bracket that is mounted in another way as well.
    const below = (mounting, relationship) => [['main', 'one', 1, mounting, 'R1'], ['one', 'clip', 3, 'C2', relationship]]
    for (const [mounting, relationship, changed] of [['C1', 'R4', ['J2601-07']], ['C3', 'R3', ['J2601-01']], ['C3', 'R4', ['J2601-01', 'J2601-07']]]) {
      const details = await compareBom('main', parts, below('C1', 'R3'), 'main', parts, below(mounting, relationship), true)
      assert.deepEqual([kindsOf(details), details.reviewItems], [changed.map(code => [code, ['contentChanged']]), []])
    }
  })
  await run('a held part lists the certain changes of the part itself, and none of its quantity or its place', async () => {
    const parts = { ...bom, weld: [null, '焊接组件', 'Q235'], again: [null, '焊接组件', 'Q235'], pin: ['J2601-07', '销', '45'], plain: [null, '垫片', 'Q235'] }
    const below = await compareBom('main', parts, [['main', 'weld', 1], ['weld', 'pin', 4]],
      'main', { ...parts, pin: ['J2601-07', '销 6x30', '60', 'B'] }, [['main', 'again', 1], ['again', 'pin', 40]])
    assert.deepEqual([brief(below), held(below)], [[['J2601-07', null, null, ['specChanged', 'versionChanged', 'materialChanged']]],
      [['焊接组件', '焊接组件', null, 'code_missing', 1, 1], ['J2601-07', '销', '6x30', 'parent_unclear', 1, 1]]])
    const [row] = below.rows
    assert.deepEqual([row.beforeUnit, row.afterUnit, row.beforeSpecification, row.afterSpecification, row.fields], [null, null, null, '6x30',
      [{ field: 'sourceVersion', before: 'A', after: 'B' }, { field: 'material', before: '45', after: '60' }]])
    // The same for an unnumbered part below an assembly that may be another one, and for a part that is unchanged itself.
    const unnumbered = await compareBom('main', parts, [['main', 'weld', 1], ['weld', 'plain', 4], ['weld', 'pin', 1]],
      'main', { ...parts, plain: [null, '调整垫片', 'Q345'] }, [['main', 'again', 1], ['again', 'plain', 9], ['again', 'pin', 2]])
    assert.deepEqual([brief(unnumbered), unnumbered.rows[0].fields, new Set(held(unnumbered))], [[['调整垫片', null, null, ['materialChanged', 'nameChanged']]],
      [{ field: 'componentName', before: '垫片', after: '调整垫片' }, { field: 'material', before: 'Q235', after: 'Q345' }],
      new Set([['焊接组件', '焊接组件', null, 'code_missing', 1, 1], ['调整垫片', '调整垫片', null, 'code_missing', 1, 1], ['J2601-07', '销', null, 'parent_unclear', 1, 1]])])
    const numbered = await compareBom('main', parts, [...frame, ['one', 'plain', 3]],
      'main', { ...parts, plain: ['J2601-08', '垫片', 'Q235'] }, [...frame, ['one', 'plain', 30]])
    assert.deepEqual([brief(numbered), held(numbered)], [[['J2601-08', 3, 30, ['increased']]], [['J2601-08', '垫片', null, 'code_missing', 1, 1]]])
    const elsewhere = await compareBom('main', parts, [...frame, ['one', 'plain', 3]], 'main', parts, [...frame, ['two', 'plain', 30]])
    assert.deepEqual([brief(elsewhere), held(elsewhere)], [[['垫片', 3, 30, ['increased', 'parentChanged']]], [['垫片', '垫片', null, 'code_missing', 1, 1]]])
  })
  await run('a part whose lines are held together with others still lists its own changes, once', async () => {
    const parts = { ...bom, one: ['J-1', '支架', 'Q235'], two: ['J-2', '底座', 'Q235'], left: ['J-5', '箱体 左', 'Q235', 'V1'], center: ['J-5', '箱体 中', 'Q235', 'V2'], right: ['J-5', '箱体 右', 'Q235', 'V3'],
      next: ['J-5', '机箱', 'Q235', 'V1'], pin: ['J-7', '销', '45'], plate: ['J-4', '盖板', 'Q235'], weld1: [null, '焊接组件', 'Q235'], weld2: [null, '焊接组件', 'Q235'], again: [null, '焊接组件', 'Q235'] }
    const told = async (before, edited, after, edit) => {
      const answers = []
      const batches = [await receivedBom(1, 'main', parts, before), await receivedBom(2, 'main', { ...parts, ...edited }, after)]
      edit?.(batches)
      const turned = batch => ({ ...batch, lines: new Map([...batch.lines].reverse()) })
      for (const [is, was, isBack] of [[batches[1], batches[0], false], [{ ...batches[0], snapshotVersion: 2 }, { ...batches[1], snapshotVersion: 1 }, true]]) {
        const details = detailOf(is, was)
        assert.deepEqual(detailOf(turned(is), turned(was)), details)
        const own = details.rows.filter(row => [row.beforeQuantity, row.afterQuantity, row.beforeUnit, row.afterUnit].every(value => value === null))
        answers.push([own.map(row => [row.componentCode ?? row.componentName, ...row.fields.map(({ field, before: from, after: to }) => [field, ...isBack ? [to, from] : [from, to]].join(' '))]),
          details.counts, held(details).map(([code, , , reason, from, to]) => [code, reason, ...isBack ? [to, from] : [from, to]].join(' '))])
      }
      assert.deepEqual(answers[1], answers[0])
      return [answers[0][0], answers[0][2]]
    }
    // Three boxes with one drawing number follow one another, and the one in the middle is edited.
    const pins = ['left', 'center', 'right'].map(box => [box, 'pin', 1])
    assert.deepEqual(await told([...frame, ['one', 'left', 2], ['two', 'center', 5], ...pins.slice(0, 2)], { center: ['J-5', '箱体 中', 'Q345', 'V2a'] }, [...frame, ['one', 'center', 2], ['two', 'right', 5], ...pins.slice(1)]),
      [[['J-5', 'sourceVersion V2 V2a', 'material Q235 Q345']], ['J-5 position_ambiguous 1 1', 'J-5 position_ambiguous 0 1', 'J-5 position_ambiguous 1 0', 'J-7 position_ambiguous 2 2']])
    // The plate in a box that is renamed at both of its places has two lines, and one record.
    const boxes = box => [...frame, ['one', box, 2], ['two', box, 5], [box, 'plate', 1]]
    const plate = { plate: ['J-4', '盖板', 'Q345'] }
    assert.deepEqual(await told(boxes('left'), plate, boxes('next')), [[['J-4', 'material Q235 Q345']], ['J-4 position_ambiguous 2 2']])
    // A damaged archive with two values for the plate in one batch shows no certain change.
    assert.deepEqual(await told(boxes('left'), plate, boxes('next'), ([, after]) => { [...after.lines.values()].find(line => line.childDrawingNo === 'J-4').material = 'Q390' }),
      [[], ['J-4 position_ambiguous 2 2']])
    // One of two weldments without a number is in both batches.
    const welds = (first, box) => [...frame, ['one', first, 2], ['one', box, 1], [box, 'weld2', 5]]
    assert.deepEqual(await told(welds('weld1', 'left'), { weld2: [null, '焊接组件', 'Q345', 'B'] }, welds('again', 'next')),
      [[['焊接组件', 'sourceVersion A B', 'material Q235 Q345']], ['焊接组件 code_missing 2 2']])
  })
  await run('a re-issued part is not paired while another open line could be the same part', async () => {
    const parts = { ...bom, copy: bom.m8, bare: ['GB-5782', null, null], three: ['J2601-08', '侧板', 'Q235'], four: ['J2601-09', '盖板', 'Q235'] }
    const all = [...frame, ['main', 'three', 1], ['main', 'four', 1]]
    const compared = async (next, uses) => {
      const details = await compareBom('main', parts, [...all, ['one', 'm8', 4]], 'main', { ...parts, ...next }, [...all, ...uses])
      return [brief(details), new Set(held(details))]
    }
    const item = (name, spec, before, after) => ['GB-5782', name, spec, 'position_ambiguous', before, after]
    assert.deepEqual(await compared({}, [['two', 'copy', 4], ['three', 'bare', 4]]),
      [[], new Set([item('螺栓', 'M8x30', 1, 1), item(null, null, 0, 1)])])
    assert.deepEqual(await compared({ m8: ['GB-5782', '螺栓 M9x30', '8.8'] }, [['two', 'copy', 4], ['three', 'm8', 4], ['four', 'm8', 4]]),
      [[['GB-5782', null, null, ['specChanged']]], new Set([item('螺栓', 'M8x30', 1, 1), item('螺栓', 'M9x30', 0, 2)])])
  })
  await run('a part that gets its first drawing number is not called new where its lines cannot be paired', async () => {
    const parts = { ...bom, three: ['J2601-08', '侧板', 'Q235'], four: ['J2601-09', '盖板', 'Q235'], plain: [null, '垫片', 'Q235'] }
    const all = [...frame, ['main', 'three', 1], ['main', 'four', 1]]
    const details = await compareBom('main', parts, [...all, ['one', 'plain', 1], ['two', 'plain', 2]],
      'main', { ...parts, plain: ['J2601-10', '垫片', 'Q235'] }, [...all, ['three', 'plain', 1], ['four', 'plain', 2]])
    assert.deepEqual([brief(details), held(details)], [[], [['J2601-10', '垫片', null, 'code_missing', 2, 2]]])
  })
  await run('a line whose parent has no row in the archive is not called moved', async () => {
    const parts = { ...bom, again: ['J2601-01', '支架', 'Q235'] }
    const without = async (version, box) => {
      const batch = await receivedBom(version, 'main', parts, [['main', box, 1], [box, 'm8', 4]])
      for (const [id, line] of batch.lines) if (line.childDrawingNo === 'J2601-01') batch.lines.delete(id)
      return batch
    }
    const details = detailOf(await without(2, 'again'), await without(1, 'one'))
    assert.deepEqual([brief(details), held(details)], [[], [['GB-5782', '螺栓', 'M8x30', 'parent_unclear', 1, 1]]])
  })
  await run('a review item takes a blank name and specification from the other batch', async () => {
    const parts = { ...bom, bare: ['GB-5782', null, null] }
    const details = await compareBom('main', parts, [...frame, ['one', 'm8', 4]], 'main', parts, [...frame, ['two', 'bare', 4]])
    assert.deepEqual([brief(details), held(details)], [[], [['GB-5782', '螺栓', 'M8x30', 'part_unclear', 1, 1]]])
  })
  await run('a review item names one archived line, never a mix of two', async () => {
    const parts = { ...bom, first: ['J2601-07', '螺栓 M8', 'Q235'], second: [null, '螺栓 M8', 'Q235'] }
    const next = { ...parts, second: ['J2601-07', '螺栓', 'Q235'] }
    const uses = [...frame, ['one', 'first', 1], ['one', 'second', 4]]
    for (const [before, after] of [[parts, next], [next, parts]]) {
      const details = await compareBom('main', before, uses, 'main', after, uses)
      // The first part is the only one that is 螺栓 M8 with this number.
      assert.deepEqual([kindsOf(details).map(([, kinds]) => kinds), held(details)], [[['specChanged']], [['J2601-07', '螺栓', null, 'code_missing', 1, 1]]])
    }
    // The newest name has no specification, and the older specification belongs to the older name.
    const [was, is] = [{ childName: 'Bolt', spec: 'M8' }, { childName: 'Pin', spec: null }].map(own => ({ ...own, designUnit: null }))
    assert.deepEqual(held(detailOf(changeBatch(2, [['A', 6, is]]), changeBatch(1, [['A', 4, was]]))), [['A', 'Pin', null, 'unit_missing', 1, 1]])
  })
  await run('an archive with two lines at one position gives one answer whatever the order of its lines', () => {
    const at = (...path) => ({ pathKey: JSON.stringify(['m', ...path]) })
    const version = (childVersion, ...path) => ({ ...at(...path), childName: 'Bolt', childVersion })
    const same = (before, after) => {
      const turned = batch => ({ ...batch, lines: new Map([...batch.lines].reverse()) })
      const details = detailOf(after, before)
      for (const [is, was] of [[after, turned(before)], [turned(after), before]]) assert.deepEqual(detailOf(is, was), details)
      return details
    }
    // One PLM part with two numbers, so its line without a number gets neither.
    const numbers = same(changeBatch(1, [['K-1', 1, at('p')], ['K-2', 1, at('p')], [null, 1, { ...at('x', 'p'), childName: 'Pin' }]]), changeBatch(2, [['K-1', 1, at('q')]]))
    assert.deepEqual(numbers.reviewItems.map(item => [item.componentCode, item.componentName, item.reason]),
      [[null, 'Pin', 'code_missing'], ['K-1', null, 'position_duplicate'], ['K-2', null, 'position_duplicate']])
    // Two assemblies at one place, so the bolt below has no known parent.
    const parents = same(changeBatch(1, [['X', 1, at('d')], ['Y', 1, at('d')], ['X', 1, at('p')], ['Z', 1, at('r')], ['A', 1, version('1', 'd', 'v1')], ['A', 1, version('1', 'p', 'v1')]]),
      changeBatch(2, [['X', 1, at('p')], ['Z', 1, at('r')], ['A', 8, version('2', 'p', 'v2')], ['A', 1, version('1', 'r', 'v1')]]))
    assert.deepEqual([parents.rows, parents.reviewItems.map(item => [item.componentCode, item.reason, item.beforeLines, item.afterLines])],
      [[], [['A', 'position_ambiguous', 2, 2], ['X', 'position_duplicate', 1, 0], ['Y', 'position_duplicate', 1, 0]]])
  })
  await run('a long chain of moves is compared without reading every line again for each of them', () => {
    // In each batch every part hangs below the next one, so each pair settles only the pair after it.
    const chain = (version, name) => changeBatch(version, Array.from({ length: 2500 }, (_, i) => [
      ['H' + version + '-' + i, 1, { pathKey: JSON.stringify(['main', name + i]) }],
      ['K' + i, 1, { pathKey: JSON.stringify(['main', name + i, 'k' + i]) }],
      ...(i ? [['K' + i, 1, { pathKey: JSON.stringify(['main', name + (i - 1), 'k' + (i - 1), 'k' + i]) }]] : []),
    ]).flat())
    const started = process.hrtime.bigint()
    const { counts, reviewCount } = detailOf(chain(2, 'new'), chain(1, 'old'))
    assert.deepEqual([counts.added, counts.removed, counts.positionChanged, reviewCount], [2500, 2500, 2500, 0])
    assert.ok(Number(process.hrtime.bigint() - started) < 5e9, 'compared within seconds')
  })
  await run('one assembly at very many places is compared without placing all of its parts again for each of them', () => {
    // The box is issued again at each of its places. Then the main drawing, above very many branches with one box.
    const boxes = (version, box) => changeBatch(version, [['M', 1, { pathKey: '["m"]' }], ...Array.from({ length: 1000 }, (_, i) => [
      ['P' + i, 1, { pathKey: JSON.stringify(['m', 'p' + i]) }],
      ['BOX', 1, { childName: 'Box', childVersion: box, pathKey: JSON.stringify(['m', 'p' + i, box]) }],
      ...Array.from({ length: 18 }, (_, j) => ['X' + j, 1, { parentVersion: box, pathKey: JSON.stringify(['m', 'p' + i, box, 'x' + j]) }]),
    ]).flat()])
    const branches = (version, main) => changeBatch(version, [['M', 1, { childName: 'Main', childVersion: main, pathKey: JSON.stringify([main]) }],
      ...Array.from({ length: 5000 }, (_, i) => [['p' + i], ['p' + i, 'box'], ['p' + i, 'box', 'x']].map(path =>
        [path.at(-1), 1, { pathKey: JSON.stringify([main, ...path]) }])).flat()])
    for (const [before, after, versions, parents] of [[boxes(1, 'v1'), boxes(2, 'v2'), 1000, 18000], [branches(1, 'm1'), branches(2, 'm2'), 1, 0]]) {
      const started = process.hrtime.bigint()
      const { counts, reviewCount, rows } = detailOf(after, before)
      assert.deepEqual([counts.versionChanged, counts.parentChanged, counts.added + counts.removed, reviewCount, rows.length], [versions, parents, 0, 0, Math.min(versions + parents, 100)])
      assert.ok(Number(process.hrtime.bigint() - started) < 5e9, 'compared within seconds')
    }
  })
  await run('housings that are issued again one after the other are compared without reading all of their screws again for each', () => {
    // Each casing has the number of the next housing, so every housing can be paired only after the one before it.
    const count = 4000
    const batch = (version, name) => changeBatch(version, [['M', 1, { pathKey: '["m"]' }], ...Array.from({ length: count }, (_, i) => {
      const [housing, casing] = [name + i, 's' + i]
      const at = (...path) => ({ pathKey: JSON.stringify(['m', housing, ...path]) })
      return [['Z' + i, 1, { childName: name, childVersion: name, ...at() }], ['Z' + (i + 1), 1, { childName: 'Casing', parentVersion: name, ...at(casing) }],
        ...['M8', 'M10'].map(size => ['STD', 1, { childName: size, ...at(casing, size) }])]
    }).flat()])
    const [before, after] = [batch(1, 'left'), batch(2, 'right')]
    const started = process.hrtime.bigint()
    const { counts, reviewCount } = detailOf(after, before)
    assert.deepEqual([counts.versionChanged, counts.nameChanged, counts.parentChanged, counts.added + counts.removed, reviewCount], [count, count, count, 0, 0])
    assert.ok(Number(process.hrtime.bigint() - started) < 5e9, 'compared within seconds')
  })
  await run('many lines that share one drawing number are told apart without reading them again for each line', () => {
    // Every part changed its name to the one of the next part. Each batch has a part of its own with each of the names
    // as well, which can be either of the two. So all of them hang together.
    const line = (top, part, name) => ['STD', 1, { childName: 'type' + name, pathKey: JSON.stringify(['m', top, part]) }]
    const batch = (version, tops) => changeBatch(version, [['M', 1, { pathKey: '["m"]' }], ...tops.flatMap(top => [
      ['T' + top, 1, { pathKey: JSON.stringify(['m', top]) }],
      ...Array.from({ length: 5000 }, (_, i) => [line(top, 'p' + i, i + version), line(top, 'q' + version + i, i + 1)]).flat(),
    ])])
    const started = process.hrtime.bigint()
    const { counts, reviewCount, reviewItems } = detailOf(batch(2, ['c', 'd']), batch(1, ['a', 'b']))
    assert.deepEqual([counts.added, counts.removed, reviewCount], [2, 2, 5001])
    assert.deepEqual([reviewItems[0].reason, reviewItems[0].beforeLines, reviewItems[0].afterLines], ['position_ambiguous', 4, 2])
    assert.ok(Number(process.hrtime.bigint() - started) < 5e9, 'compared within seconds')
  })
  await run('a declared relationship pairs two uses of one part and is compared below a re-issued main drawing', async () => {
    const parts = { ...bom, main3: ['J2601-00', '总图', 'Q235', 'V3'] }
    const reissue = [['J2601-00', 1, 1, ['versionChanged']], ['J2601-01', 1, 1, ['parentChanged']]]
    const compared = async (before, after) => {
      const uses = (root, bolts) => [[root, 'one', 1, 'c1'], ...bolts.map(([mounting, quantity]) => ['one', 'm8', quantity, mounting])]
      const details = await compareBom('main', parts, uses('main', before), 'main3', parts, uses('main3', after), true)
      assert.deepEqual(details.reviewItems, [])
      return brief(details)
    }
    assert.deepEqual(await compared([['c2', 4], ['c3', 2]], [['c2', 4], ['c3', 2]]), reissue)
    assert.deepEqual(await compared([['c2', 4]], [['c9', 4]]), [['GB-5782', 4, 4, ['contentChanged']], ...reissue])
    assert.deepEqual(await compared([['c2', 4], ['c3', 2]], [['c3', 5], ['c2', 4]]), [['GB-5782', 2, 5, ['increased']], ...reissue])
    assert.deepEqual(await compared([['c2', 4], ['c3', 2]], [['c2', 4]]), [['GB-5782', 2, null, ['removed']], ...reissue])
  })
  await run('review items name every material that shares a drawing number, with its specification', async () => {
    const parts = { ...bom, nut: ['GB-5782', '螺母 M8', '8'], bare: ['GB-5782', null, null], three: ['J2601-08', '侧板', 'Q235'], four: ['J2601-09', '盖板', 'Q235'] }
    const all = [...frame, ['main', 'three', 1], ['main', 'four', 1]]
    const uses = (left, right) => [...all, [left, 'm8', 1], [right, 'm8', 2], [left, 'nut', 1], [right, 'nut', 2]]
    const items = ({ reviewItems }) => reviewItems.map(item => [item.componentName, item.specification, item.reason, item.beforeLines, item.afterLines])
    const details = await compareBom('main', parts, uses('one', 'two'), 'main', parts, uses('three', 'four'))
    assert.deepEqual([brief(details), new Set(items(details))], [[], new Set([['螺栓', 'M8x30', 'position_ambiguous', 2, 2], ['螺母', 'M8', 'position_ambiguous', 2, 2]])])
    // A line with nothing but the number could be either part. All of them are named, each line once.
    const bare = await compareBom('main', parts, [...uses('one', 'two')], 'main', parts, [...uses('three', 'four'), ['four', 'bare', 1]])
    assert.deepEqual(new Set(items(bare)), new Set([['螺栓', 'M8x30', 'position_ambiguous', 2, 2], ['螺母', 'M8', 'position_ambiguous', 2, 2],
      [null, null, 'position_ambiguous', 0, 1]]))
  })
  await run('a line with a certain change and an unclear quantity is a row and a review item', () => {
    const none = { designUnit: null, childVersion: 'A' }
    const details = detailOf(changeBatch(2, [['A', 6, { ...none, childVersion: 'B' }]]), changeBatch(1, [['A', 4, none]]))
    assert.deepEqual([kindsOf(details), details.reviewItems.map(item => item.reason)], [[['A', ['versionChanged']]], ['unit_missing']])
  })
  await run('an assembly that moves to another level is one position change', async () => {
    const parts = { ...bom, box: ['J2601-05', '箱体', 'Q235'] }
    const details = await compareBom('main', parts, [...frame, ['main', 'box', 1], ['box', 'm8', 8]],
      'main', parts, [...frame, ['two', 'box', 1], ['box', 'm8', 8]])
    assert.deepEqual([brief(details), details.reviewItems], [[['J2601-05', 1, 1, ['positionChanged']]], []])
    assert.deepEqual(details.rows[0].fields.at(-1), { field: 'bomLevel', before: 1, after: 2 })
  })
  await run('generated BOM pairs list or hold every real change, and nothing that stayed the same', async () => {
    const failed = []
    for (let seed = 1; seed <= 1000; seed++) {
      const { problems, bom: { steps } } = await checkCompareCase(seed)
      if (problems.length) failed.push({ seed, steps: steps.join(), problems })
    }
    assert.deepEqual(failed.slice(0, 3), [], failed.length + ' generated pairs failed')
  })
  await run('details page on their own count while the older page keeps its own', () => {
    const codes = Array.from({ length: 101 }, (_, i) => 'P' + String(i).padStart(3, '0'))
    const before = changeBatch(1, codes.map(code => [code, 1, { childVersion: 'A' }]))
    const after = changeBatch(2, codes.map(code => [code, 1, { childVersion: 'B' }]))
    const second = projectSnapshotChanges(after, before, 1)
    assert.deepEqual(projectSnapshotChanges(after, before).page, { index: 0, count: 1, next: null })
    assert.deepEqual([second.rows, second.page], [[], { index: 1, count: 1, next: null }])
    assert.deepEqual(second.details.page, { index: 1, count: 2, next: null })
    assert.deepEqual([second.details.counts.versionChanged, kindsOf(second.details)], [101, [['P100', ['versionChanged']]]])
    assert.equal(projectSnapshotChanges(after, before, 2), null)
  })

  await run('private dispatch replay binds the full occurrence and line, independent of physical order', async () => {
    for (const named of [false, true]) {
      const { tables, read } = archivedFixture(named)
      tables.sheet_line.reverse()
      const result = await read()
      assert.equal(result.ok, true)
      assert.deepEqual(result.source.line, tables.sheet_line[0])
      assert.equal(result.source.occurrence?.sourceLineId, named ? 'edge' : undefined)
      assert.equal(result.source.declaredUnit, 'pc')
      assert.equal(result.source.demandId, undefined)
    }
  })
  await run('private dispatch denies wrong scope, ambiguous or partial reads, changed material, quantity or relationship', async () => {
    for (const change of [
      f => { f.args.scope.tenantId = 'other' }, f => { f.args.snapshotVersion = '02' },
      f => { f.tables.sheet_project[0].sourceProjectNo = 'other' }, f => { f.tables.sheet_batch.push(f.tables.sheet_batch[0]) },
      f => { f.tables.sheet_run.length = 0 }, f => { f.tables.sheet_line.shift() },
      f => { f.tables.sheet_line[1].material = 'changed' }, f => { f.tables.sheet_line[1].totalQuantity = 6 },
      f => { f.args.expansionResult.rows[1].sourceRelationship.id = 'different' }, f => { f.args.idempotencyKey = 'PART' },
    ]) {
      const fixture = archivedFixture(true)
      change(fixture)
      assert.equal((await fixture.read()).ok, false)
    }
  })

  // ---- LIST: contract shape + per-batch lineCount + completeness + project filter ----
  await run('list returns the contract shape with correct lineCount + incomplete per batch', async () => {
    const recordsApi = makeRecordsApi(fullFixture())
    const provisioning = makeProvisioning()
    const result = await listSnapshotBatches({
      recordsApi,
      provisioning,
      targetProjectId: STAGING_PROJECT,
      businessProjectId: BUSINESS_PROJECT,
      permission: 'admin',
    })
    assert.equal(result.projectId, BUSINESS_PROJECT, 'echoes the business project')
    assert.equal(result.batchCount, 4, 'bX (OTHER project) is filtered out')
    assert.equal(result.batches.length, 4)
    // Newest-first ordering by snapshotVersion.
    assert.deepEqual(result.batches.map((b) => b.snapshotBatchId), ['b4', 'b3', 'b2', 'b1'])
    const byId = new Map(result.batches.map((b) => [b.snapshotBatchId, b]))
    // Exact contract keys, no extras beyond the completeness addition.
    assert.deepEqual(
      Object.keys(byId.get('b1')).sort(),
      ['createdAtPresent', 'incomplete', 'lineCount', 'snapshotBatchId', 'snapshotStatus', 'snapshotVersion', 'syncRunId'],
    )
    assert.equal(byId.get('b1').lineCount, 2)
    assert.equal(byId.get('b2').lineCount, 2)
    assert.equal(byId.get('b3').lineCount, 0)
    assert.equal(byId.get('b4').lineCount, 1)
    // completeness: b1/b2 complete; b3 (0 lines + no run), b4 (lines but no run) incomplete.
    assert.equal(byId.get('b1').incomplete, false)
    assert.equal(byId.get('b2').incomplete, false)
    assert.equal(byId.get('b3').incomplete, true)
    assert.equal(byId.get('b4').incomplete, true)
    // values-free field shapes
    assert.equal(byId.get('b2').snapshotStatus, 'active')
    assert.equal(byId.get('b2').snapshotVersion, 2)
    assert.equal(byId.get('b2').syncRunId, 'run2')
    assert.equal(byId.get('b1').createdAtPresent, true)
    assert.equal(byId.get('b3').createdAtPresent, false, 'createdAtPresent is presence, not a value')
    // READONLY: only queryRecords ever hit the records api.
    assert.ok(recordsApi.calls.every((c) => c[0] === 'queryRecords'), 'no write method called')
  })

  // ---- LIST: reads { data: {...} }-wrapped records too ----
  await run('list unwraps { data } record envelopes', async () => {
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { data: { snapshotBatchId: 'w1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'active', syncRunId: 'wr1', createdAt: 'x' } },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { data: { snapshotLineId: 'wl1', snapshotBatchId: 'w1', pathKey: '/root/W', designQty: 1 } },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [{ data: { runId: 'wr1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' } }],
      [SHEET_IDS[EXCEPTION_OBJECT_ID]]: [],
    }
    const result = await listSnapshotBatches({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      businessProjectId: BUSINESS_PROJECT,
      permission: 'admin',
    })
    assert.equal(result.batchCount, 1)
    assert.equal(result.batches[0].snapshotBatchId, 'w1')
    assert.equal(result.batches[0].lineCount, 1)
    assert.equal(result.batches[0].incomplete, false)
  })

  // ---- LIST: empty / unprovisioned batch sheet ----
  await run('list on an unprovisioned batch sheet => batchCount 0', async () => {
    const recordsApi = makeRecordsApi(fullFixture())
    const result = await listSnapshotBatches({
      recordsApi,
      // batch object not provisioned yet
      provisioning: makeProvisioning({ present: [LINE_OBJECT_ID, RUN_OBJECT_ID, EXCEPTION_OBJECT_ID] }),
      targetProjectId: STAGING_PROJECT,
      businessProjectId: BUSINESS_PROJECT,
      permission: 'admin',
    })
    assert.deepEqual(result, { projectId: BUSINESS_PROJECT, batchCount: 0, batches: [] })
    assert.equal(recordsApi.calls.length, 0, 'no queryRecords when the batch sheet is absent')
  })

  // ---- PROJECT-SCOPE SPLIT: business project as the locator finds nothing ----
  await run('using the business project as the sheet locator finds no tables (split matters)', async () => {
    const recordsApi = makeRecordsApi(fullFixture())
    const result = await listSnapshotBatches({
      recordsApi,
      provisioning: makeProvisioning(),
      // BUG SIMULATION: pass the business project as the locator instead of the staging project.
      targetProjectId: BUSINESS_PROJECT,
      businessProjectId: BUSINESS_PROJECT,
      permission: 'admin',
    })
    assert.equal(result.batchCount, 0, 'sheets are only found under the staging project')
  })

  await run('unprovisioned summaries omit unsupported counters even when all counts are zero', async () => {
    const scope = {
      recordsApi: makeRecordsApi(), provisioning: makeProvisioning({ present: [] }),
      targetProjectId: STAGING_PROJECT, snapshotBatchId: 'b2', permission: 'admin',
    }
    const legacy = await getSnapshotDiff({ ...scope, compareSpecs: false })
    const current = await getSnapshotDiff(scope)
    assert.equal(Object.hasOwn(legacy.changeCounts, 'specChanged'), false)
    assert.deepEqual(current.changeCounts, { ...legacy.changeCounts, specChanged: 0 })
    assert.equal(scope.recordsApi.calls.length, 0)
  })

  // ---- DIFF: predecessor by version + byChangeType -> changeCounts + blockingExceptionCount ----
  await run('diff picks the predecessor by snapshotVersion and maps change counts', async () => {
    const recordsApi = makeRecordsApi(fullFixture())
    const result = await getSnapshotDiff({
      recordsApi,
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'b2',
      permission: 'admin',
    })
    assert.equal(result.snapshotBatchId, 'b2')
    assert.equal(result.baseSnapshotBatchId, 'b1', 'predecessor is the highest version below 2')
    assert.deepEqual(result.changeCounts, {
      added: 1,
      removed: 1,
      quantityChanged: 1,
      unitChanged: 0,
      versionChanged: 0,
      pathChanged: 0,
      missingChildBom: 0,
      fingerprintChanged: 0,
      componentCodeChanged: 0,
      materialChanged: 0,
      specChanged: 0,
    })
    assert.equal(result.blockingExceptionCount, 2, 'two blocking-severity exceptions (open + resolved)')
    assert.deepEqual(Object.keys(result).sort(), ['baseSnapshotBatchId', 'blockingExceptionCount', 'changeCounts', 'snapshotBatchId'])
    assert.ok(recordsApi.calls.every((c) => c[0] === 'queryRecords'), 'no write method called')
  })

  await run('counts exceptions only under a verified batch owner, never another project or a missing batch', async () => {
    const fixture = fullFixture()
    const exceptions = fixture[SHEET_IDS[EXCEPTION_OBJECT_ID]]
    exceptions.push(
      { ...exceptions[0], exceptionId: 'other', projectId: OTHER_PROJECT, message: SECRET },
      { ...exceptions[0], exceptionId: 'missing', projectId: null },
      { ...exceptions[0], exceptionId: 'orphan', snapshotBatchId: 'gone' },
    )
    for (const businessProjectId of [undefined, BUSINESS_PROJECT]) {
      const args = {
        recordsApi: makeRecordsApi(fixture), provisioning: makeProvisioning(),
        targetProjectId: STAGING_PROJECT, businessProjectId, permission: 'admin',
      }
      const result = await getSnapshotDiff({ ...args, snapshotBatchId: 'b2' })
      assert.equal(result.blockingExceptionCount, 2)
      assert.ok(!JSON.stringify(result).includes(SECRET))
      const missing = await getSnapshotDiff({ ...args, snapshotBatchId: 'gone' })
      assert.equal(missing.blockingExceptionCount, 0)
    }
  })

  await run('review summary and rows agree on rollups without changing which rows are held', async () => {
    const fixture = fullFixture()
    const common = { designQty: 2, childVersion: 'A', sourceFingerprint: 'same' }
    fixture[SHEET_IDS[LINE_OBJECT_ID]] = [
      { ...common, snapshotBatchId: 'b1', pathKey: '/A', totalQuantity: 4 },
      { ...common, snapshotBatchId: 'b2', pathKey: '/A', totalQuantity: 6, childVersion: 'B', sourceFingerprint: SECRET },
      { ...common, snapshotBatchId: 'b1', pathKey: '/B', totalQuantity: 4 },
      { ...common, snapshotBatchId: 'b2', pathKey: '/B', totalQuantity: 6 },
      { ...common, snapshotBatchId: 'b1', pathKey: '/C' },
      { ...common, snapshotBatchId: 'b2', pathKey: '/C', totalQuantity: 6, childVersion: 'B' },
    ]
    const scope = {
      recordsApi: makeRecordsApi(fixture), provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT, snapshotBatchId: 'b2', permission: 'admin',
    }
    const summary = await getSnapshotDiff(scope)
    const detail = await listSnapshotDiffRows({ ...scope, baseSnapshotBatchId: summary.baseSnapshotBatchId })
    assert.equal(summary.baseSnapshotBatchId, 'b1')
    assert.equal(detail.baseSnapshotBatchId, 'b1')
    assert.equal(summary.changeCounts.quantityChanged, 1)
    assert.equal(summary.changeCounts.versionChanged, 2)
    assert.equal(summary.changeCounts.fingerprintChanged, 1)
    assert.equal(detail.rowCount, 3)
    assert.equal(detail.heldRowCount, 2)
    const quantities = detail.rows.filter(row => row.changeTypes.includes('quantity_changed'))
    assert.equal(quantities.length, summary.changeCounts.quantityChanged)
    assert.deepEqual(quantities[0].changeTypes, ['quantity_changed', 'version_changed', 'source_fingerprint_changed'])
    assert.equal(quantities[0].reviewStatus, 'held')
    const ready = detail.rows.filter(row => row.reviewStatus === 'ready')
    assert.equal(ready.length, 1)
    assert.equal(ready[0].diffType, 'unchanged')
    assert.deepEqual(ready[0].changeTypes, [])
    assert.equal(JSON.stringify({ summary, detail }).includes(SECRET), false)
    assert.ok(scope.recordsApi.calls.every(([method]) => method === 'queryRecords'))
  })

  await run('stored specifications annotate only matched components and preserve ready/held filters', async () => {
    const fixture = fullFixture()
    const common = { designQty: 2, childVersion: 'A', sourceFingerprint: 'same' }
    const previous = { ...common, snapshotBatchId: 'b1', spec: SECRET + '_old' }
    const current = { ...common, snapshotBatchId: 'b2', spec: SECRET + '_new' }
    fixture[SHEET_IDS[LINE_OBJECT_ID]] = [
      { ...previous, pathKey: '/A', childDrawingNo: 'A' },
      { ...current, pathKey: '/A', childDrawingNo: ' a ' },
      { ...previous, pathKey: '/B', childDrawingNo: 'B', totalQuantity: 4 },
      { ...current, pathKey: '/B', childDrawingNo: 'B', totalQuantity: 6, sourceFingerprint: SECRET },
      { ...previous, pathKey: '/C', childDrawingNo: 'C' },
      { ...current, pathKey: '/C', childDrawingNo: 'D' },
      { ...common, snapshotBatchId: 'b1', pathKey: '/E', childDrawingNo: 'E' },
      { ...current, pathKey: '/E', childDrawingNo: 'E' },
    ]
    const scope = {
      recordsApi: makeRecordsApi(fixture), provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT, snapshotBatchId: 'b2', permission: 'admin',
    }
    const summary = await getSnapshotDiff(scope)
    const rows = await listSnapshotDiffRows({ ...scope, baseSnapshotBatchId: 'b1' })
    const ready = await listSnapshotDiffRows({ ...scope, reviewStatus: 'ready', diffType: 'changed' })
    assert.equal(summary.changeCounts.specChanged, 2)
    assert.equal(summary.changeCounts.quantityChanged, 1)
    assert.equal(summary.changeCounts.componentCodeChanged, 1)
    assert.equal(summary.blockingExceptionCount, 2)
    assert.equal(rows.rowCount, 4)
    assert.equal(rows.heldRowCount, 2)
    assert.equal(ready.heldRowCount, 2)
    assert.equal(ready.rowCount, 1)
    assert.deepEqual(ready.rows[0].changeTypes, ['spec_changed'])
    const annotated = rows.rows.filter(row => row.changeTypes.includes('spec_changed'))
    assert.equal(annotated.length, summary.changeCounts.specChanged)
    assert.deepEqual(annotated.find(row => row.reviewStatus === 'held').changeTypes,
      ['quantity_changed', 'source_fingerprint_changed', 'spec_changed'])
    assert.equal(JSON.stringify({ summary, rows, ready }).includes(SECRET), false)
    assert.ok(scope.recordsApi.calls.every(([method]) => method === 'queryRecords'))
  })

  // ---- DIFF: no predecessor => base null + counts vs empty (all current lines are added) ----
  await run('diff of the earliest batch => baseSnapshotBatchId null + counts vs empty', async () => {
    const result = await getSnapshotDiff({
      recordsApi: makeRecordsApi(fullFixture()),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'b1',
      permission: 'admin',
    })
    assert.equal(result.baseSnapshotBatchId, null)
    assert.equal(result.changeCounts.added, 2, 'both b1 lines surface as added vs an empty predecessor')
    assert.equal(result.changeCounts.removed, 0)
    assert.equal(result.changeCounts.quantityChanged, 0)
    assert.equal(result.blockingExceptionCount, 0)
  })

  // ---- ADMIN-GATED (fail closed BEFORE any read) ----
  await run('non-admin permission => 403 before any queryRecords', async () => {
    const recordsApi = makeRecordsApi(fullFixture())
    const provisioning = makeProvisioning()
    await assert.rejects(
      () => listSnapshotBatches({ recordsApi, provisioning, targetProjectId: STAGING_PROJECT, businessProjectId: BUSINESS_PROJECT, permission: 'write' }),
      (error) => error instanceof StockPreparationTargetProvisioningError && error.status === 403,
    )
    await assert.rejects(
      () => getSnapshotDiff({ recordsApi, provisioning, targetProjectId: STAGING_PROJECT, snapshotBatchId: 'b2', permission: 'read' }),
      (error) => error instanceof StockPreparationTargetProvisioningError && error.status === 403,
    )
    assert.equal(recordsApi.calls.length, 0, 'fail closed: no read attempted when denied')
    assert.equal(provisioning.calls.length, 0, 'fail closed: no sheet lookup when denied')
  })

  // ---- READONLY guard: missing queryRecords => 501 ----
  await run('records api without queryRecords => 501', async () => {
    await assert.rejects(
      () => listSnapshotBatches({ recordsApi: {}, provisioning: makeProvisioning(), targetProjectId: STAGING_PROJECT, businessProjectId: BUSINESS_PROJECT, permission: 'admin' }),
      (error) => error instanceof StockPreparationTargetProvisioningError && error.status === 501,
    )
  })

  // ---- VALUES-FREE: planted drawing number / quantity / message never reaches a summary ----
  await run('values-free: planted secrets never leak into list or diff summaries', async () => {
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'c1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'superseded', syncRunId: 'cr1', createdAt: 'x' },
        { snapshotBatchId: 'c2', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'active', syncRunId: 'cr2', createdAt: 'x' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { snapshotLineId: 'cl1', snapshotBatchId: 'c1', childDrawingNo: `DRW_${SECRET}`, childVersion: 'V1', pathKey: '/root/S', designQty: 999, designUnit: `unit_${SECRET}`, sourceFingerprint: `fp_${SECRET}` },
        { snapshotLineId: 'cl2', snapshotBatchId: 'c2', childDrawingNo: `DRW_${SECRET}`, childVersion: 'V2', pathKey: '/root/S', designQty: 111, designUnit: `unit_${SECRET}`, sourceFingerprint: `fp_${SECRET}_2` },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'cr1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'cr2', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
      [SHEET_IDS[EXCEPTION_OBJECT_ID]]: [
        { exceptionId: 'ce1', projectId: BUSINESS_PROJECT, snapshotBatchId: 'c2', exceptionType: 'unit_conflict', severity: 'blocking', status: 'open', message: `msg_${SECRET}` },
      ],
    }
    const listResult = await listSnapshotBatches({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      businessProjectId: BUSINESS_PROJECT,
      permission: 'admin',
    })
    assert.equal(JSON.stringify(listResult).includes(SECRET), false, 'no secret leaked into the list summary')

    const diffResult = await getSnapshotDiff({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'c2',
      permission: 'admin',
    })
    assert.equal(JSON.stringify(diffResult).includes(SECRET), false, 'no secret leaked into the diff summary')
    assert.equal(diffResult.blockingExceptionCount, 1, 'blocking exception still counted (values-free)')
    // The version/unit change between /root/S c1->c2 still counts, values-free.
    assert.equal(diffResult.baseSnapshotBatchId, 'c1')
    assert.ok(diffResult.changeCounts.versionChanged >= 1)
  })

  // ---- W3a: caller-chosen base pair on the counts diff ----
  await run('diff base-override: valid pair honored; unknown 404; cross-project 409; self 400', async () => {
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'b1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, syncRunId: 'r1' },
        { snapshotBatchId: 'b2', projectId: BUSINESS_PROJECT, snapshotVersion: 2, syncRunId: 'r2' },
        { snapshotBatchId: 'b3', projectId: BUSINESS_PROJECT, snapshotVersion: 3, syncRunId: 'r3' },
        { snapshotBatchId: 'bx', projectId: OTHER_PROJECT, snapshotVersion: 1, syncRunId: 'rx' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { snapshotLineId: 'l1', snapshotBatchId: 'b1', childDrawingNo: 'A', childVersion: 'V1', pathKey: '/root/A', designQty: 1 },
        { snapshotLineId: 'l3', snapshotBatchId: 'b3', childDrawingNo: 'A', childVersion: 'V3', pathKey: '/root/A', designQty: 1 },
      ],
      // H-1: run rows so b1/b3 (the gated current/base pair) are COMPLETE — this test locks the base-
      // override validation codes, not the completeness gate (which has its own tests below).
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'r1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'r3', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
    }
    // Explicit base b1 (predecessor auto-pick would choose b2): version change A V1 -> V3 counts.
    const result = await getSnapshotDiff({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'b3',
      baseSnapshotBatchId: 'b1',
      permission: 'admin',
    })
    assert.equal(result.baseSnapshotBatchId, 'b1', 'explicit base echoes back')
    assert.ok(result.changeCounts.versionChanged >= 1)
    const expectDiffError = async (base, status, code) => {
      let caught = null
      try {
        await getSnapshotDiff({
          recordsApi: makeRecordsApi(rows),
          provisioning: makeProvisioning(),
          targetProjectId: STAGING_PROJECT,
          snapshotBatchId: 'b3',
          baseSnapshotBatchId: base,
          permission: 'admin',
        })
      } catch (error) {
        caught = error
      }
      assert.ok(caught, `expected error for base ${base}`)
      assert.equal(caught.status, status)
      assert.equal(caught.code, code)
    }
    await expectDiffError('nope', 404, 'SNAPSHOT_DIFF_BASE_NOT_FOUND')
    await expectDiffError('bx', 409, 'SNAPSHOT_DIFF_BASE_PROJECT_MISMATCH')
    await expectDiffError('b3', 400, 'SNAPSHOT_DIFF_BASE_INVALID')
    // P2-A1 (review): a GHOST current batch with a caller-chosen base must fail closed 404 — never
    // skip the project gate and never fabricate an all-removed diff of the base project's rows.
    const expectGhostError = async (fn, base) => {
      let caught = null
      try {
        await fn({
          recordsApi: makeRecordsApi(rows),
          provisioning: makeProvisioning(),
          targetProjectId: STAGING_PROJECT,
          snapshotBatchId: 'ghost_current',
          baseSnapshotBatchId: base,
          permission: 'admin',
        })
      } catch (error) {
        caught = error
      }
      assert.ok(caught, 'ghost current + explicit base must not answer')
      assert.equal(caught.status, 404)
      assert.equal(caught.code, 'SNAPSHOT_DIFF_BASE_NOT_FOUND')
    }
    await expectGhostError(getSnapshotDiff, 'bx')
    await expectGhostError(getSnapshotDiff, 'b1')
    await expectGhostError(listSnapshotDiffRows, 'bx')
    // Predecessor auto-pick path for a ghost current stays the #4002 graceful shape (no throw).
    const ghostAuto = await getSnapshotDiff({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'ghost_current',
      permission: 'admin',
    })
    assert.equal(ghostAuto.baseSnapshotBatchId, null)
  })

  // ---- W3a: per-row diff browse ----
  await run('diff rows: 11-key whitelist projection, heldRowCount, filters, values-free', async () => {
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'd1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, syncRunId: 'r1' },
        { snapshotBatchId: 'd2', projectId: BUSINESS_PROJECT, snapshotVersion: 2, syncRunId: 'r2' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        // unchanged row + version-changed row + added row => mixed ready/held statuses.
        { snapshotLineId: 'p1', snapshotBatchId: 'd1', childDrawingNo: `S_${SECRET}`, childVersion: 'V1', pathKey: '/root/same', designQty: 1, designUnit: `u_${SECRET}` },
        { snapshotLineId: 'p2', snapshotBatchId: 'd1', childDrawingNo: 'B', childVersion: 'V1', pathKey: '/root/B', designQty: 1 },
        { snapshotLineId: 'c1', snapshotBatchId: 'd2', childDrawingNo: `S_${SECRET}`, childVersion: 'V1', pathKey: '/root/same', designQty: 1, designUnit: `u_${SECRET}` },
        { snapshotLineId: 'c2', snapshotBatchId: 'd2', childDrawingNo: 'B', childVersion: 'V2', pathKey: '/root/B', designQty: 1 },
        { snapshotLineId: 'c3', snapshotBatchId: 'd2', childDrawingNo: 'C', childVersion: 'V1', pathKey: '/root/C', designQty: 1 },
      ],
      // H-1: run rows so both sides of the browsed pair are complete (the gate has its own tests).
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'r1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'r2', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
    }
    const DIFF_ROW_KEY_SET = new Set([
      'diffId', 'diffType', 'reviewStatus', 'changeTypes', 'reason', 'rowCount',
      'previousSnapshotLineId', 'currentSnapshotLineId', 'keyFingerprint',
      'previousPathKeyFingerprint', 'currentPathKeyFingerprint',
    ])
    const result = await listSnapshotDiffRows({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'd2',
      permission: 'admin',
    })
    assert.equal(result.baseSnapshotBatchId, 'd1')
    assert.ok(result.rowCount >= 3, 'unchanged + changed + added rows surface')
    assert.ok(result.heldRowCount >= 2, 'version change + added are held under the all-blocking policy')
    for (const row of result.rows) {
      for (const key of Object.keys(row)) {
        assert.ok(DIFF_ROW_KEY_SET.has(key), `row key ${key} must be whitelisted`)
      }
      assert.ok(row.diffId && row.diffType && row.reviewStatus)
      assert.ok(Array.isArray(row.changeTypes))
    }
    assert.equal(JSON.stringify(result).includes(SECRET), false, 'no secret leaks through a diff row')

    // filters narrow by enum; held filter drops the unchanged row.
    const held = await listSnapshotDiffRows({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'd2',
      reviewStatus: 'held',
      permission: 'admin',
    })
    assert.equal(held.rowCount, held.rows.length)
    assert.ok(held.rows.every((row) => row.reviewStatus === 'held'))
    assert.ok(held.rowCount < result.rowCount, 'held filter narrows the unchanged row away')
    assert.equal(held.heldRowCount, result.heldRowCount, 'heldRowCount stays pre-filter context')
    const added = await listSnapshotDiffRows({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'd2',
      diffType: 'added',
      permission: 'admin',
    })
    assert.ok(added.rows.every((row) => row.diffType === 'added'))

    // bogus enum fails closed at the module belt-and-braces gate too.
    let caught = null
    try {
      await listSnapshotDiffRows({
        recordsApi: makeRecordsApi(rows),
        provisioning: makeProvisioning(),
        targetProjectId: STAGING_PROJECT,
        snapshotBatchId: 'd2',
        reviewStatus: 'bogus',
        permission: 'admin',
      })
    } catch (error) {
      caught = error
    }
    assert.equal(caught && caught.code, 'SNAPSHOT_READS_CONFIG_INVALID')
  })

  await run('diff rows: result row cap fails closed at 2000', async () => {
    const manyLines = []
    for (let index = 0; index < 2001; index += 1) {
      manyLines.push({ snapshotLineId: `m${index}`, snapshotBatchId: 'big1', childDrawingNo: `D${index}`, childVersion: 'V1', pathKey: `/root/D${index}`, designQty: 1 })
    }
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'big1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, syncRunId: 'r1' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: manyLines,
      // H-1: big1 must be COMPLETE so the read reaches the row-cap check (not the completeness 409).
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'r1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
    }
    let caught = null
    try {
      await listSnapshotDiffRows({
        recordsApi: makeRecordsApi(rows),
        provisioning: makeProvisioning(),
        targetProjectId: STAGING_PROJECT,
        snapshotBatchId: 'big1',
        permission: 'admin',
      })
    } catch (error) {
      caught = error
    }
    assert.equal(caught && caught.status, 422)
    assert.equal(caught && caught.code, 'SNAPSHOT_READS_ROWS_TOO_LARGE')
  })

  // ---- H-1 (#4452 P4 round-1): SERVER-SIDE diff completeness gate ----
  // The FE only DISABLES the diff entry for an incomplete batch; deep links / list-vs-diff races reach
  // the endpoints directly. Any incomplete side => 409 SNAPSHOT_DIFF_BATCH_INCOMPLETE, values-free.
  const expectIncomplete409 = async (fn, args) => {
    let caught = null
    try {
      await fn({
        provisioning: makeProvisioning(),
        targetProjectId: STAGING_PROJECT,
        permission: 'admin',
        ...args,
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught, 'an incomplete side must not be answered')
    assert.ok(caught instanceof StockPreparationTargetProvisioningError)
    assert.equal(caught.status, 409)
    assert.equal(caught.code, 'SNAPSHOT_DIFF_BATCH_INCOMPLETE')
    return caught
  }

  const diffReads = [getSnapshotDiff, listSnapshotDiffRows]
  const diffInput = (rows, overrides = {}) => ({
    recordsApi: makeRecordsApi(rows),
    provisioning: makeProvisioning(),
    targetProjectId: STAGING_PROJECT,
    permission: 'admin',
    snapshotBatchId: 'b2',
    ...overrides,
  })

  await run('admin diff separates a replacement when both PLM parts remain in both batches', async () => {
    const parts = { ...bom, three: ['J2601-03'] }
    const shared = [...frame, ['main', 'three', 1], ['one', 'm8', 1], ['two', 'm10', 1]]
    for (const relations of [false, true]) {
      const receive = (version, part, quantity) => receivedBom(version, 'main', parts,
        [...shared, ['three', part, quantity]].map((use, i) => [...use, 'mount-' + i]), relations)
      const before = await receive(1, 'm8', 4)
      const after = await receive(2, 'm10', 6)
      const project = projectSnapshotChanges(after, before)
      assert.equal(project.reviewCount, 1, 'the project compatibility projection still holds one possible move')
      assert.deepEqual(project.details.rows.map(row => row.changes).sort(), [['added'], ['removed']])

      const sheet_line = [before, after].flatMap(batch => [...batch.lines.values()].map(line =>
        ({ ...line, snapshotBatchId: 'b' + batch.snapshotVersion })))
      for (const compareSpecs of [true, false]) {
        const input = diffInput({ ...fullFixture(), sheet_line }, { compareSpecs })
        const { changeCounts } = await getSnapshotDiff(input)
        assert.deepEqual(changeCounts, {
          added: 1, removed: 1, quantityChanged: 0, unitChanged: 0, versionChanged: 0, pathChanged: 0,
          missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0, materialChanged: 0,
          ...(compareSpecs ? { specChanged: 0 } : {}),
        })
        const { rows, heldRowCount } = await listSnapshotDiffRows({ ...input, baseSnapshotBatchId: 'b1' })
        assert.deepEqual([rows.length, heldRowCount], [8, 2])
        const changed = rows.filter(row => row.diffType !== 'unchanged')
        assert.deepEqual(changed.map(row => row.changeTypes).sort(), [['added'], ['removed']])
        const removed = changed.find(row => row.diffType === 'removed')
        const added = changed.find(row => row.diffType === 'added')
        assert.ok(removed.currentSnapshotLineId === null && before.lines.get(removed.previousSnapshotLineId)?.designQty === 4)
        assert.ok(added.previousSnapshotLineId === null && after.lines.get(added.currentSnapshotLineId)?.designQty === 6)
      }
    }
  })

  await run('admin diff separates a replacement when a retained part changes version', async () => {
    const lines = (snapshotBatchId, m8Version, m10Version, replacement) => [
      ['A', 'M8', m8Version], ['B', 'M10', m10Version], ['C', replacement, 'A'],
    ].map(([parent, part, childVersion]) => ({
      snapshotBatchId, childDrawingNo: 'GB-5782', childVersion, designQty: 1, pathKey: JSON.stringify([parent, part]),
    }))
    for (const [before, after] of [['A', 'B'], ['B', 'A']]) {
      const sheet_line = [...lines('b1', 'A', before, 'M8'), ...lines('b2', after, 'A', 'M10')]
      for (const compareSpecs of [true, false]) {
        const input = diffInput({ ...fullFixture(), sheet_line }, { reviewStatus: 'held', compareSpecs })
        const { rows } = await listSnapshotDiffRows(input)
        assert.deepEqual(rows.map(row => row.changeTypes).sort(), [['added'], ['removed'], ['version_changed']])
        const { changeCounts } = await getSnapshotDiff(input)
        assert.deepEqual([changeCounts.added, changeCounts.removed, changeCounts.versionChanged, changeCounts.pathChanged], [1, 1, 1, 0])
      }
    }
  })

  await run('admin diff matches one drawing and version across positions used by other drawings', async () => {
    const lines = (snapshotBatchId, parent, part, designQty) => [
      ['A', '1', 'first', 1], ['B', '2', 'second', 1], [parent, part, 'moving', designQty],
    ].map(([p, id, childDrawingNo, designQty]) => ({
      snapshotBatchId, childDrawingNo, childVersion: 'A', pathKey: JSON.stringify([p, id]), designQty,
    }))
    const sheet_line = [...lines('b1', 'C', '1', 4), ...lines('b2', 'D', '2', 6)]
    const input = diffInput({ ...fullFixture(), sheet_line }, { reviewStatus: 'held' })
    const { rows } = await listSnapshotDiffRows(input)
    assert.deepEqual(rows.map(row => row.changeTypes), [['quantity_changed', 'path_changed']])
    const { changeCounts } = await getSnapshotDiff(input)
    assert.deepEqual([changeCounts.quantityChanged, changeCounts.pathChanged, changeCounts.added, changeCounts.removed], [1, 1, 0, 0])
  })

  await run('admin diff keeps moves and edits unless two distinct parts are proven in both batches', async () => {
    const at = (parent, part) => JSON.stringify([parent, part])
    const x = at('a', 'x')
    const y = at('b', 'y')
    const from = at('c', 'x')
    const to = at('c', 'y')
    for (const [shared, previous, current, version = 'A'] of [
      [[x, y], from, at('d', 'x')], // same part moved
      [[x, y], from, from, 'B'], // same position, new version
      [[], from, to], [[x], from, to], [[y], from, to], // possible reissue
      [[x, y], '/old', '/new'], [[x, y], from, '{'], [[x, y], '[null]', to],
      [[at('a', ' '), y], at('c', ' '), to], // no PLM id
    ]) {
      const lines = (snapshotBatchId, pathKey, childVersion, spec, designQty) => {
        const row = { snapshotBatchId, childDrawingNo: 'shared', childVersion: 'A', designQty: 1 }
        return [...shared.map(pathKey => ({ ...row, pathKey })), { ...row, pathKey, childVersion, spec, designQty }]
      }
      const sheet_line = [...lines('b1', previous, 'A', 'old', 4), ...lines('b2', current, version, 'new', 6)]
      const { rows } = await listSnapshotDiffRows(diffInput({ ...fullFixture(), sheet_line }, { reviewStatus: 'held' }))
      assert.deepEqual(rows.map(row => row.changeTypes), [
        ['quantity_changed', previous === current ? 'version_changed' : 'path_changed', 'spec_changed'],
      ])
    }
  })

  await run('a comparison that a split takes just over the limit says how many lines of each type to read', async () => {
    const at = (parent, part) => JSON.stringify([parent, part])
    const readOver = async (others) => {
      const lines = (snapshotBatchId, part) => [
        ...[at('a', 'x'), at('b', 'y'), at('c', part)].map(pathKey => ({ childDrawingNo: 'shared', pathKey })),
        ...Array.from({ length: others }, (_, i) => ({ childDrawingNo: 'D' + i, pathKey: at('o', 'd' + i) })),
      ].map(line => ({ snapshotBatchId, childVersion: 'A', designQty: 1, ...line }))
      const input = diffInput({ ...fullFixture(), sheet_line: [...lines('b1', 'x'), ...lines('b2', 'y')] }, { baseSnapshotBatchId: 'b1' })
      const error = await listSnapshotDiffRows(input).then(() => null, caught => caught)
      assert.deepEqual([error?.status, error?.code], [422, 'SNAPSHOT_READS_ROWS_TOO_LARGE'])
      const added = await listSnapshotDiffRows({ ...input, diffType: 'added' })
      assert.deepEqual([added.rowCount, added.heldRowCount], [1, 2])
      return error.details
    }
    assert.deepEqual(await readOver(1997), { maxRows: 2000, byDiffType: { added: 1, removed: 1, unchanged: 1999 }, heldRowCount: 2 })
    assert.deepEqual(await readOver(1998), { maxRows: 2000 }, 'it was already too large before the split')
  })

  await run('diff and rows refuse a different requested project, including an explicitly named pair', async () => {
    for (const read of diffReads) {
      for (const baseSnapshotBatchId of [undefined, 'b1']) {
        const input = diffInput(fullFixture(), { businessProjectId: OTHER_PROJECT, baseSnapshotBatchId })
        const error = await expectIncomplete409(read, input)
        assert.deepEqual(error.details, { target: 'current', reason: 'incomplete' })
        assert.ok(input.recordsApi.calls.every(([, query]) => query.sheetId === SHEET_IDS[BATCH_OBJECT_ID]))
      }
    }
  })

  await run('a missing stored project cannot be supplied by the request or the other side of a pair', async () => {
    for (const read of diffReads) {
      for (const businessProjectId of [undefined, BUSINESS_PROJECT]) {
        for (const [index, target] of [[0, 'base'], [1, 'current']]) {
          const rows = fullFixture()
          delete rows[SHEET_IDS[BATCH_OBJECT_ID]][index].projectId
          const error = await expectIncomplete409(read, diffInput(rows, { businessProjectId, baseSnapshotBatchId: 'b1' }))
          assert.deepEqual(error.details, { target, reason: 'incomplete' })
        }
      }
    }
  })

  await run('recheck the selected base project after auto-pick or explicit validation', async () => {
    for (const read of diffReads) {
      for (const baseSnapshotBatchId of [undefined, 'b1']) {
        const input = diffInput(fullFixture(), { baseSnapshotBatchId })
        const changed = fullFixture()
        changed[SHEET_IDS[BATCH_OBJECT_ID]][0].projectId = OTHER_PROJECT
        const changedApi = makeRecordsApi(changed)
        const initialQuery = input.recordsApi.queryRecords
        let batchReads = 0
        input.recordsApi.queryRecords = query => {
          if (query.sheetId === SHEET_IDS[BATCH_OBJECT_ID] && ++batchReads === 3) return changedApi.queryRecords(query)
          return initialQuery(query)
        }
        await assert.rejects(read(input), { status: 409, code: 'SNAPSHOT_DIFF_BASE_PROJECT_MISMATCH' })
      }
    }
  })

  await run('a current version repeated in the auto-pick scan must agree with the initial read', async () => {
    for (const read of diffReads) {
      for (const repeat of [null, '2', 10, 'duplicate']) {
        const input = diffInput(fullFixture())
        const changed = fullFixture()
        const batches = changed[SHEET_IDS[BATCH_OBJECT_ID]]
        if (repeat === null) batches.splice(1, 1)
        else if (repeat === 'duplicate') batches.push({ ...batches[1] })
        else batches[1].snapshotVersion = repeat
        const scan = makeRecordsApi(changed)
        const original = input.recordsApi.queryRecords
        input.recordsApi.queryRecords = query => query.sheetId === SHEET_IDS[BATCH_OBJECT_ID]
          && Object.values(query.filters).includes(BUSINESS_PROJECT) ? scan.queryRecords(query) : original(query)
        if (repeat === 10 || repeat === 'duplicate') {
          const error = await expectIncomplete409(read, input)
          assert.deepEqual(error.details, { target: 'current', reason: repeat === 10 ? 'incomplete' : 'ambiguous' })
        } else {
          assert.equal((await read(input)).baseSnapshotBatchId, 'b1')
        }
      }
    }
  })

  await run('an automatic predecessor must still have the selected version when read by id', async () => {
    for (const read of diffReads) {
      for (const version of [undefined, 1, 3, 10, '02', '2']) {
        const rows = fullFixture()
        rows[SHEET_IDS[BATCH_OBJECT_ID]][0].snapshotVersion = 2
        rows[SHEET_IDS[BATCH_OBJECT_ID]][1].snapshotVersion = 3
        const input = diffInput(rows)
        const replacement = fullFixture()
        replacement[SHEET_IDS[BATCH_OBJECT_ID]][0].snapshotVersion = version
        const afterSelection = makeRecordsApi(replacement)
        const original = input.recordsApi.queryRecords
        input.recordsApi.queryRecords = query => query.sheetId === SHEET_IDS[BATCH_OBJECT_ID]
          && Object.values(query.filters).includes('b1') ? afterSelection.queryRecords(query) : original(query)
        if (version === '2') {
          assert.equal((await read(input)).baseSnapshotBatchId, 'b1')
        } else {
          const error = await expectIncomplete409(read, input)
          assert.deepEqual(error.details, { target: 'base', reason: 'incomplete' })
        }
      }
    }
  })

  await run('compute both diff views from the lines checked for completeness, one scan per side', async () => {
    for (const read of diffReads) {
      for (const baseSnapshotBatchId of [undefined, 'b1']) {
        const input = diffInput(fullFixture(), { baseSnapshotBatchId })
        const initial = input.recordsApi.queryRecords
        const scans = { b1: 0, b2: 0 }
        input.recordsApi.queryRecords = async query => {
          if (query.sheetId === SHEET_IDS[LINE_OBJECT_ID]) {
            const [id] = Object.values(query.filters)
            if (++scans[id] > 1) return []
          }
          return initial(query)
        }
        const result = await read(input)
        assert.deepEqual(scans, { b1: 1, b2: 1 })
        assert.equal(result.baseSnapshotBatchId, 'b1')
        if (read === getSnapshotDiff) {
          assert.equal(result.changeCounts.quantityChanged, 1)
          assert.equal(result.changeCounts.added, 1)
          assert.equal(result.changeCounts.removed, 1)
        } else {
          assert.equal(result.rowCount, 3)
          assert.equal(result.rows.filter(row => row.changeTypes.includes('quantity_changed')).length, 1)
        }
      }
    }
  })

  await run('auto-pick never treats an unorderable current version as the first batch', async () => {
    for (const read of diffReads) {
      for (const version of [undefined, 0, -1, 1.5, '02', '2e0', Number.MAX_SAFE_INTEGER + 1]) {
        const rows = fullFixture()
        rows[SHEET_IDS[BATCH_OBJECT_ID]][1].snapshotVersion = version
        const error = await expectIncomplete409(read, diffInput(rows))
        assert.deepEqual(error.details, { target: 'current', reason: 'incomplete' })
      }
    }
  })

  await run('auto-pick refuses an unorderable predecessor, but never puts a damaged row before version 1', async () => {
    for (const read of diffReads) {
      for (const version of [undefined, 0, -1, 1.5, '01', '1e0']) {
        const rows = fullFixture()
        rows[SHEET_IDS[BATCH_OBJECT_ID]][0].snapshotVersion = version
        const error = await expectIncomplete409(read, diffInput(rows))
        assert.deepEqual(error.details, { target: 'base', reason: 'incomplete' })
        rows[SHEET_IDS[BATCH_OBJECT_ID]][1].snapshotVersion = 1
        assert.equal((await read(diffInput(rows))).baseSnapshotBatchId, null)
      }
      // An unrelated unorderable row cannot sit between two consecutive, proven versions.
      const rows = fullFixture()
      delete rows[SHEET_IDS[BATCH_OBJECT_ID]][3].snapshotVersion
      assert.equal((await read(diffInput(rows))).baseSnapshotBatchId, 'b1')
      const missingId = fullFixture()
      delete missingId[SHEET_IDS[BATCH_OBJECT_ID]][0].snapshotBatchId
      const error = await expectIncomplete409(read, diffInput(missingId))
      assert.deepEqual(error.details, { target: 'base', reason: 'incomplete' })
      // Imported history can start above version 1 or have gaps between known versions.
      const sparse = fullFixture()
      sparse[SHEET_IDS[BATCH_OBJECT_ID]] = sparse[SHEET_IDS[BATCH_OBJECT_ID]].slice(0, 2)
      sparse[SHEET_IDS[BATCH_OBJECT_ID]][0].snapshotVersion = 5
      sparse[SHEET_IDS[BATCH_OBJECT_ID]][1].snapshotVersion = 8
      assert.equal((await read(diffInput(sparse, { snapshotBatchId: 'b1' }))).baseSnapshotBatchId, null)
      assert.equal((await read(diffInput(sparse))).baseSnapshotBatchId, 'b1')
      sparse[SHEET_IDS[BATCH_OBJECT_ID]].push({ snapshotBatchId: 'no-order', projectId: BUSINESS_PROJECT })
      const gapError = await expectIncomplete409(read, diffInput(sparse))
      assert.deepEqual(gapError.details, { target: 'base', reason: 'incomplete' })
    }
  })

  await run('auto-pick and explicit pairs retain the first batch, canonical string versions and optional project', async () => {
    for (const read of diffReads) {
      for (const businessProjectId of [undefined, BUSINESS_PROJECT]) {
        const rows = fullFixture()
        rows[SHEET_IDS[BATCH_OBJECT_ID]][0].snapshotVersion = '1'
        rows[SHEET_IDS[BATCH_OBJECT_ID]][1].snapshotVersion = '2'
        const first = await read(diffInput(rows, { businessProjectId, snapshotBatchId: 'b1' }))
        assert.equal(first.baseSnapshotBatchId, null)
        assert.equal(first.changeCounts?.added ?? first.rowCount, 2)
        assert.equal((await read(diffInput(rows, { businessProjectId }))).baseSnapshotBatchId, 'b1')
        // The explicit pair names both batches and never depends on version ordering.
        delete rows[SHEET_IDS[BATCH_OBJECT_ID]][1].snapshotVersion
        const pair = await read(diffInput(rows, { businessProjectId, baseSnapshotBatchId: 'b1' }))
        assert.equal(pair.baseSnapshotBatchId, 'b1')
      }
    }
  })

  // a1 COMPLETE (v1) < a2 INCOMPLETE (v2, zero lines, run row present) < a3 COMPLETE (v3): the
  // auto-pick for a3 is a2 (highest version strictly below 3) — the incomplete one.
  const h1AutoBaseFixture = () => ({
    [SHEET_IDS[BATCH_OBJECT_ID]]: [
      { snapshotBatchId: 'a1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'superseded', syncRunId: 'ar1', createdAt: 'x' },
      { snapshotBatchId: 'a2', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'draft', syncRunId: 'ar2' },
      { snapshotBatchId: 'a3', projectId: BUSINESS_PROJECT, snapshotVersion: 3, snapshotStatus: 'active', syncRunId: 'ar3', createdAt: 'x' },
    ],
    [SHEET_IDS[LINE_OBJECT_ID]]: [
      { snapshotLineId: 'al1', snapshotBatchId: 'a1', childDrawingNo: 'A', childVersion: 'V1', pathKey: '/root/A', designQty: 1 },
      // a2: NO lines — the 0-line orphan sitting between two complete batches.
      { snapshotLineId: 'al3', snapshotBatchId: 'a3', childDrawingNo: 'A', childVersion: 'V2', pathKey: '/root/A', designQty: 2 },
    ],
    [SHEET_IDS[RUN_OBJECT_ID]]: [
      { runId: 'ar1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      { runId: 'ar2', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      { runId: 'ar3', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
    ],
  })

  await run('H-1 gate: current batch with zero lines => 409 incomplete {target: current}', async () => {
    // Run row PRESENT + zero lines: isolates the lineCount signal of the shared predicate.
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'g1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'gr1', createdAt: 'x' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [],
      [SHEET_IDS[RUN_OBJECT_ID]]: [{ runId: 'gr1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' }],
    }
    const caught = await expectIncomplete409(getSnapshotDiff, {
      recordsApi: makeRecordsApi(rows),
      snapshotBatchId: 'g1',
    })
    assert.deepEqual(caught.details, { target: 'current', reason: 'incomplete' })
  })

  await run('H-1 gate: current with lines but missing run row => 409 incomplete {target: current}', async () => {
    // fullFixture b4: 1 line, no run4 row. Its auto-pick b3 is ALSO incomplete — the CURRENT side is
    // checked first, so target must say 'current'.
    const caught = await expectIncomplete409(getSnapshotDiff, {
      recordsApi: makeRecordsApi(fullFixture()),
      snapshotBatchId: 'b4',
    })
    assert.deepEqual(caught.details, { target: 'current', reason: 'incomplete' })
  })

  await run('H-1 gate: explicit base incomplete (0-line orphan) => 409 incomplete {target: base}', async () => {
    // The 0-line orphan as an EXPLICIT base is exactly the fabricated all-'added' diff H-1 closes.
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'e1', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'er1' },
        { snapshotBatchId: 'e2', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'active', syncRunId: 'er2', createdAt: 'x' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        // e1 has NO lines (orphan); e2 is complete.
        { snapshotLineId: 'el2', snapshotBatchId: 'e2', childDrawingNo: 'A', childVersion: 'V1', pathKey: '/root/A', designQty: 1 },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'er1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'er2', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
    }
    const caught = await expectIncomplete409(getSnapshotDiff, {
      recordsApi: makeRecordsApi(rows),
      snapshotBatchId: 'e2',
      baseSnapshotBatchId: 'e1',
    })
    assert.deepEqual(caught.details, { target: 'base', reason: 'incomplete' })
  })

  await run('H-1 gate: AUTO-picked predecessor incomplete => 409 {target: base}, never a silent skip', async () => {
    // a1 (older) is COMPLETE: a silent-skip implementation would answer with base a1 and silently
    // change the diff result. The lock chose loud-409 — the incomplete auto-picked a2 must surface.
    const caught = await expectIncomplete409(getSnapshotDiff, {
      recordsApi: makeRecordsApi(h1AutoBaseFixture()),
      snapshotBatchId: 'a3',
    })
    assert.deepEqual(caught.details, { target: 'base', reason: 'incomplete' })
  })

  await run('H-1 gate: both sides complete => diff and diff/rows answer exactly as before (regression)', async () => {
    const diffResult = await getSnapshotDiff({
      recordsApi: makeRecordsApi(fullFixture()),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'b2',
      permission: 'admin',
    })
    assert.equal(diffResult.baseSnapshotBatchId, 'b1')
    assert.deepEqual(diffResult.changeCounts, {
      added: 1,
      removed: 1,
      quantityChanged: 1,
      unitChanged: 0,
      versionChanged: 0,
      pathChanged: 0,
      missingChildBom: 0,
      fingerprintChanged: 0,
      componentCodeChanged: 0,
      materialChanged: 0,
      specChanged: 0,
    })
    assert.equal(diffResult.blockingExceptionCount, 2)
    const rowsResult = await listSnapshotDiffRows({
      recordsApi: makeRecordsApi(fullFixture()),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'b2',
      permission: 'admin',
    })
    assert.equal(rowsResult.baseSnapshotBatchId, 'b1')
    assert.ok(rowsResult.rowCount >= 3, 'changed + removed + added rows still surface under the gate')
  })

  await run('H-1 gate: diff/rows is gated identically (incomplete current AND incomplete auto base)', async () => {
    const caughtCurrent = await expectIncomplete409(listSnapshotDiffRows, {
      recordsApi: makeRecordsApi(fullFixture()),
      snapshotBatchId: 'b4',
    })
    assert.deepEqual(caughtCurrent.details, { target: 'current', reason: 'incomplete' })
    const caughtBase = await expectIncomplete409(listSnapshotDiffRows, {
      recordsApi: makeRecordsApi(h1AutoBaseFixture()),
      snapshotBatchId: 'a3',
    })
    assert.deepEqual(caughtBase.details, { target: 'base', reason: 'incomplete' })
  })

  await run('H-1 round-2: GHOST current (no batch row) with orphan LINE rows => 409, never a fabricated all-added diff; empty ghost keeps the #4002 graceful shape', async () => {
    // Orphan line rows under an id that has NO batch row: the row-conditioned gate cannot fire, so a
    // dedicated ghost-with-lines gate must. A genuinely empty ghost id (second call) still answers
    // the locked graceful shape.
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { snapshotLineId: 'gl1', snapshotBatchId: 'ghost_with_lines', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [],
    }
    for (const fn of [getSnapshotDiff, listSnapshotDiffRows]) {
      const caught = await expectIncomplete409(fn, {
        recordsApi: makeRecordsApi(rows),
        snapshotBatchId: 'ghost_with_lines',
      })
      assert.deepEqual(caught.details, { target: 'current', reason: 'incomplete' })
    }
    const emptyGhost = await getSnapshotDiff({
      recordsApi: makeRecordsApi(rows),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'ghost_truly_empty',
      permission: 'admin',
    })
    assert.equal(emptyGhost.baseSnapshotBatchId, null)
  })

  await run('R3: duplicate batch identity (same snapshotBatchId, different projects) => 409 ambiguous on BOTH endpoints, never an arbitrary twin', async () => {
    // Two batch rows share one snapshotBatchId (substrate has no unique index; concurrent writers can
    // produce this — P4 lock §0.3). Both twins are individually COMPLETE so the completeness gate
    // alone would pass; the exactly-one identity check must refuse instead of answering from rows[0].
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'dup1', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'draft', syncRunId: 'dr1', createdAt: 'x' },
        { snapshotBatchId: 'dup1', projectId: 'proj_other', snapshotVersion: 5, snapshotStatus: 'draft', syncRunId: 'dr2', createdAt: 'x' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { snapshotLineId: 'dl1', snapshotBatchId: 'dup1', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'dr1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'dr2', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
    }
    for (const fn of [getSnapshotDiff, listSnapshotDiffRows]) {
      const caught = await expectIncomplete409(fn, {
        recordsApi: makeRecordsApi(rows),
        snapshotBatchId: 'dup1',
      })
      assert.deepEqual(caught.details, { target: 'current', reason: 'ambiguous' })
    }
  })

  await run('R3: duplicate BASE identity and duplicate RUN identity => 409 ambiguous {target: base/current}', async () => {
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'cur1', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'draft', syncRunId: 'cr1', createdAt: 'x' },
        { snapshotBatchId: 'baseX', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'br1', createdAt: 'x' },
        { snapshotBatchId: 'baseX', projectId: 'proj_other', snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'br2', createdAt: 'x' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { snapshotLineId: 'cl1', snapshotBatchId: 'cur1', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
        { snapshotLineId: 'bl1', snapshotBatchId: 'baseX', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'cr1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'br1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'br2', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
      ],
    }
    // Explicit-base path: base identity is duplicated -> ambiguous {target: 'base'}.
    const caughtBase = await expectIncomplete409(getSnapshotDiff, {
      recordsApi: makeRecordsApi(rows),
      snapshotBatchId: 'cur1',
      baseSnapshotBatchId: 'baseX',
    })
    assert.deepEqual(caughtBase.details, { target: 'base', reason: 'ambiguous' })

    // Round-4: REVERSED twin order must yield the SAME verdict — before the fix the outcome depended
    // on database return order ([other-project twin first] surfaced BASE_PROJECT_MISMATCH instead).
    const reversedRows = {
      ...rows,
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        rows[SHEET_IDS[BATCH_OBJECT_ID]][0],
        { snapshotBatchId: 'baseX', projectId: 'proj_other', snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'br2', createdAt: 'x' },
        { snapshotBatchId: 'baseX', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'br1', createdAt: 'x' },
      ],
    }
    for (const fn of [getSnapshotDiff, listSnapshotDiffRows]) {
      const caughtReversed = await expectIncomplete409(fn, {
        recordsApi: makeRecordsApi(reversedRows),
        snapshotBatchId: 'cur1',
        baseSnapshotBatchId: 'baseX',
      })
      assert.deepEqual(caughtReversed.details, { target: 'base', reason: 'ambiguous' })
    }

    // Duplicate RUN identity for the current batch -> ambiguous {target: 'current'} (both endpoints).
    const runDupRows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: 'cur2', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'rr1', createdAt: 'x' },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [
        { snapshotLineId: 'rl1', snapshotBatchId: 'cur2', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
      ],
      [SHEET_IDS[RUN_OBJECT_ID]]: [
        { runId: 'rr1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        { runId: 'rr1', runType: 'plm_sync', status: 'failed', startedAt: 'y' },
      ],
    }
    for (const fn of [getSnapshotDiff, listSnapshotDiffRows]) {
      const caught = await expectIncomplete409(fn, {
        recordsApi: makeRecordsApi(runDupRows),
        snapshotBatchId: 'cur2',
      })
      assert.deepEqual(caught.details, { target: 'current', reason: 'ambiguous' })
    }
  })

  await run('R5: AUTO base tie — two distinct predecessors at the same highest version => 409 ambiguous on BOTH endpoints, forward AND reversed order', async () => {
    // Two COMPLETE predecessor batches share the highest prior version (substrate has no logical
    // unique index; concurrent writers can produce this). The auto-pick previously depended on
    // database return order ({"ab":"base_a","ba":"base_b"} at the pre-fix head).
    const makeRows = (reversed) => {
      const preds = [
        { snapshotBatchId: 'base_a', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'ta1', createdAt: 'x' },
        { snapshotBatchId: 'base_b', projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: 'tb1', createdAt: 'x' },
      ]
      return {
        [SHEET_IDS[BATCH_OBJECT_ID]]: [
          { snapshotBatchId: 'tie_cur', projectId: BUSINESS_PROJECT, snapshotVersion: 2, snapshotStatus: 'draft', syncRunId: 'tc1', createdAt: 'x' },
          ...(reversed ? [...preds].reverse() : preds),
        ],
        [SHEET_IDS[LINE_OBJECT_ID]]: [
          { snapshotLineId: 'tc_l1', snapshotBatchId: 'tie_cur', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
          { snapshotLineId: 'ta_l1', snapshotBatchId: 'base_a', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
          { snapshotLineId: 'tb_l1', snapshotBatchId: 'base_b', projectId: BUSINESS_PROJECT, pathKey: '/root/a', childDrawingNo: 'D-1', designQty: 1, lineStatus: 'active' },
        ],
        [SHEET_IDS[RUN_OBJECT_ID]]: [
          { runId: 'tc1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
          { runId: 'ta1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
          { runId: 'tb1', runType: 'plm_sync', status: 'succeeded', startedAt: 'x' },
        ],
      }
    }
    for (const reversed of [false, true]) {
      for (const fn of [getSnapshotDiff, listSnapshotDiffRows]) {
        const caught = await expectIncomplete409(fn, {
          recordsApi: makeRecordsApi(makeRows(reversed)),
          snapshotBatchId: 'tie_cur',
        })
        assert.deepEqual(caught.details, { target: 'base', reason: 'ambiguous' })
      }
    }
    // Positive control: an EXPLICIT base pick between the twins remains allowed (caller named one).
    const explicit = await getSnapshotDiff({
      recordsApi: makeRecordsApi(makeRows(false)),
      provisioning: makeProvisioning(),
      targetProjectId: STAGING_PROJECT,
      snapshotBatchId: 'tie_cur',
      baseSnapshotBatchId: 'base_a',
      permission: 'admin',
    })
    assert.equal(explicit.baseSnapshotBatchId, 'base_a')
  })

  await run('H-1 gate: 409 error is values-free — details carry ONLY {target, reason}, no ids or counts', async () => {
    // Plant the secret into the HANDLES the gate touches (batch id / run id): none of them may appear
    // anywhere in the thrown 409 (closed details shape + fixed values-free message).
    const batchId = `batch_${SECRET}`
    const rows = {
      [SHEET_IDS[BATCH_OBJECT_ID]]: [
        { snapshotBatchId: batchId, projectId: BUSINESS_PROJECT, snapshotVersion: 1, snapshotStatus: 'draft', syncRunId: `run_${SECRET}` },
      ],
      [SHEET_IDS[LINE_OBJECT_ID]]: [],
      [SHEET_IDS[RUN_OBJECT_ID]]: [],
    }
    const caught = await expectIncomplete409(getSnapshotDiff, {
      recordsApi: makeRecordsApi(rows),
      snapshotBatchId: batchId,
    })
    assert.deepEqual(Object.keys(caught.details).sort(), ['reason', 'target'])
    assert.equal(caught.details.target, 'current')
    assert.equal(caught.details.reason, 'incomplete')
    const serialized = JSON.stringify({ message: caught.message, details: caught.details })
    assert.equal(serialized.includes(SECRET), false, 'no handle/value leaks through the 409')
    assert.equal(/\d/.test(JSON.stringify(caught.details)), false, 'no counts leak into the details')
  })

  console.log(`\nstock-preparation-snapshot-reads.test.cjs: ${passed} passed, ${failed} failed`)
  if (failed > 0) {
    for (const { name } of failures) console.error(`  - ${name}`)
    process.exit(1)
  }
  console.log('stock-preparation-snapshot-reads.test.cjs OK')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-snapshot-reads.test.cjs', main)

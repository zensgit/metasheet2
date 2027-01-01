'use strict'

const assert = require('node:assert/strict')
const { attest } = require('./fixtures/selected-execution-evidence.cjs')
const tests = []
const test = (name, fn) => tests.push([name, fn])
const { createHash } = require('node:crypto')
const { buildSelectedAppendData } = require('../lib/stock-preparation-selected-append-data.cjs')
const { indexSelectedAppendReceipts, indexSelectedDispatchOccurrences } = require('../lib/stock-preparation-selected-dispatch-plan.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
const { __internals: { makeIdempotencyKey } } = require('../lib/stock-preparation-bom-expansion.cjs')
const { __internals: { readExistingStockPreparationRows } } = require('../lib/stock-preparation-table-actions.cjs')
const { buildProjectTargetBinding, deriveProjectSheetObjectId } = require('../lib/stock-preparation-project-targets.cjs')
const { EXISTING_ROW_RECORD_REF, __internals: { duplicateResolvedKey } } = require('../lib/stock-preparation-conflict-planner.cjs')
const {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE: template, HUMAN_PRESERVED_FIELD_IDS, MACHINE_WRITEBACK_FIELD_IDS,
} = require('../lib/stock-preparation-templates.cjs')

const path = ['root', 'part']
const scope = { tenantId: 'tenant-a', projectNo: 'P-01', sheetId: 'sheet-a' }
const objectId = deriveProjectSheetObjectId(scope.tenantId, scope.projectNo)
const registrationId = 'registration-a'
const operationId = '6f834020-99c3-4b97-a1a2-dd737133c852'
const plannedAt = '2026-12-19T06:20:00.000Z'
const priorDemandId = 'prior-demand'
const map = Object.fromEntries(template.fields.map(({ id }, index) => [id, 'fld_' + index]))
const sensitive = [...HUMAN_PRESERVED_FIELD_IDS, ...MACHINE_WRITEBACK_FIELD_IDS, 'ext_secret', 'firstPullBatch', 'pullBatch']
const sentinels = Object.fromEntries(sensitive.map(name => [name, 'old-private-' + name]))

function fixture({ mode = 'supplement', quantities = [2], totalQuantity = 5, spec = 'M1', named = false, version = 2 } = {}) {
  const root = {
    projectNo: scope.projectNo, active: true, componentSourceId: path[0], parentSourceId: null,
    path: JSON.stringify(path.slice(0, 1)), depth: 0, componentName: 'root-name', componentCode: 'parent-drawing',
    sourceVersion: 'v1', totalQuantity: 1, rawQuantity: 1,
    idempotencyKey: makeIdempotencyKey(scope.projectNo, path[0], null, path.slice(0, 1)),
  }
  const idempotencyKey = makeIdempotencyKey(scope.projectNo, path[1], path[0], path, named ? ['cfg-a'] : undefined)
  const incoming = {
    projectNo: scope.projectNo, active: true, path: JSON.stringify(path), depth: 1, idempotencyKey,
    componentSourceId: path[1], parentSourceId: path[0], componentCode: 'drawing', componentName: 'name',
    spec, material: 'steel', sourceVersion: 'v1', rawQuantity: 1, totalQuantity, designUnit: 'mg',
    ...(named ? { sourceRelationship: { id: 'relation-a', config: 'cfg-a' }, parentOccurrenceKey: root.idempotencyKey } : {}),
  }
  const expansionResult = {
    valid: true, status: 'expanded', rows: [root, incoming], summary: { rowsExpanded: 2 }, errors: [], rowErrors: [],
  }
  const { snapshotBatch, snapshotLines } = planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'project-a', snapshotBatchId: 'batch-' + version, snapshotVersion: version,
    syncRunId: 'sync-' + version, expansionResult,
  })
  const line = snapshotLines.find(item => item.childDrawingNo === 'drawing')
  const source = {
    ...scope, demandId: priorDemandId, matchCount: 1, activeRecordCount: quantities.length,
    snapshotBatchId: snapshotBatch.snapshotBatchId, snapshotVersion: snapshotBatch.snapshotVersion,
    snapshotLineId: line.snapshotLineId, line, declaredUnit: incoming.designUnit,
  }
  if (named) {
    source.occurrence = indexSelectedDispatchOccurrences({ scope, expansionResult, snapshotBatch, snapshotLines }).get(line.snapshotLineId)
    assert.ok(source.occurrence)
  }
  const rows = quantities.map((qty, index) => {
    const recordId = 'rec-' + index
    const key = quantities.length === 1 ? idempotencyKey : duplicateResolvedKey(idempotencyKey, 'group', 'sourceDetail', recordId)
    const row = {
      ...incoming, ...sentinels, [EXISTING_ROW_RECORD_REF]: { id: recordId, version: index + 1 },
      idempotencyKey: key, componentSpec: 'M1', totalQuantity: qty, rawQuantity: 82, parentComponentName: 'old-parent',
      lastPlmRefreshRunId: 'old-run', lastPlmRefreshAt: '2026-01-01T00:00:00.000Z',
      lastPlmRefreshDecision: 'update', lastPlmConflictSummary: 'old-private-summary',
    }
    return {
      ...scope, row, recordId, idempotencyKey: key, designUnit: 'mg', demandId: priorDemandId,
      completion: { state: 'completed', recordId, recordVersion: index + 1 },
      ...(named ? { sourceLineId: 'relation-a', sourceLineConfig: 'cfg-a', runId: row.lastPlmRefreshRunId, writtenAt: row.lastPlmRefreshAt } : {}),
    }
  })
  const references = mode === 'independent' ? [] : rows.map(({ recordId }, index) => ({ recordId, recordVersion: index + 1 }))
  return {
    scope: { ...scope }, source, rows, decision: { mode, references }, registrationId, operationId, actorId: 'actor-a',
    plannedAt, target: { sheetId: scope.sheetId, objectId, keyField: 'idempotencyKey', fieldIdMap: { ...map, ext_secret: 'fld_ext' } },
  }
}

function materialize(input) {
  const result = buildSelectedAppendData(input)
  assert.equal(result.ok, true, result.code)
  return result.append
}

function refused(input, code) {
  assert.deepEqual(buildSelectedAppendData(input), { ok: false, code })
}

test('2 → 5 yields a physically bound, typed add of 3 or a separate demand of 5, with the old row untouched', async () => {
  for (const [mode, quantity] of [['supplement', 3], ['independent', 5]]) {
    const input = fixture({ mode })
    input.target = await buildProjectTargetBinding({
      projectId: 'registered-project', target: { sheetId: scope.sheetId, objectId }, extensionFieldIds: ['ext_secret'],
      provisioning: { async resolveFieldIds(request) {
        assert.equal(request.objectId, objectId)
        assert.deepEqual(request.fieldIds, [...Object.keys(map), 'ext_secret'])
        return { ...map, ext_secret: 'fld_ext' }
      } },
    })
    Object.assign(input.source.line, sentinels, { lastPlmConflictSummary: 'old-private-summary' })
    const before = JSON.stringify(input)
    Object.freeze(input.rows[0].row)
    const append = materialize(input)
    assert.equal(JSON.stringify(input), before)
    const hash = createHash('sha256').update(JSON.stringify([
      scope.tenantId, scope.projectNo, scope.sheetId, registrationId, 'batch-2', input.source.snapshotLineId,
    ])).digest('hex')
    const recordKey = 'split:v1:' + hash
    const expected = {
      projectNo: scope.projectNo, active: true, idempotencyKey: recordKey, componentSourceId: 'part', parentSourceId: 'root',
      path: JSON.stringify(path), depth: 1, componentCode: 'drawing', componentName: 'name', componentSpec: 'M1',
      parentComponentCode: 'parent-drawing', parentComponentName: 'root-name', material: 'steel', sourceVersion: 'v1',
      totalQuantity: quantity, designUnit: 'mg', lastPlmRefreshRunId: operationId, lastPlmRefreshAt: plannedAt,
      lastPlmRefreshDecision: 'add', lastPlmConflictSummary: '',
    }
    assert.deepEqual(append, {
      ...scope, registrationId, operationId, actorId: input.actorId,
      sourceBatchId: 'batch-2', sourceLineId: input.source.snapshotLineId, sourceVersion: 2,
      mode, priorDemandId, demandId: mode === 'supplement' ? priorDemandId : 'demand:v1:' + hash,
      recordKey, quantity, designUnit: 'mg', sourceQuantity: 5,
      checks: [{ recordId: 'rec-0', recordVersion: 1, idempotencyKey: input.rows[0].idempotencyKey, totalQuantity: 2, componentSpec: 'M1' }],
      fieldIdMap: Object.fromEntries(Object.keys(expected).map(name => [name, map[name]])),
      data: Object.fromEntries(Object.entries(expected).map(([name, value]) => [map[name], value])),
    })
    const [read] = await readExistingStockPreparationRows({ async queryRecords(query) {
      assert.deepEqual(query.filters, { [map.projectNo]: scope.projectNo })
      return [{ id: 'new-record', version: 1, data: append.data }]
    } }, input.target, scope.projectNo)
    assert.deepEqual(read, { ...expected, [EXISTING_ROW_RECORD_REF]: { id: 'new-record', version: 1 } })
    assert.ok(!JSON.stringify(append).includes('old-private'))
  }
})

test('a legacy sheet without a unit column keeps the same verified append receipt', () => {
  const input = fixture()
  const expected = materialize(input)
  delete expected.fieldIdMap.designUnit
  delete expected.data[map.designUnit]
  delete input.target.fieldIdMap.designUnit
  delete input.rows[0].row.designUnit
  assert.deepEqual(materialize(input), expected)
})

test('changing model on a completed 4 requires explicit increment treatment, then adds only 2 in the new model', () => {
  const input = fixture({ quantities: [4], spec: 'M2', totalQuantity: 6 })
  refused(input, 'MODEL_TREATMENT_REQUIRED')
  input.decision.treatment = 'increment'
  const append = materialize(input)
  assert.equal(append.data[map.componentSpec], 'M2')
  assert.equal(append.data[map.totalQuantity], 2)
  assert.equal(append.checks[0].componentSpec, 'M1')
  assert.equal(input.rows[0].row.componentSpec, 'M1')
  assert.equal(input.rows[0].row.totalQuantity, 4)
})

test('a named position keeps its raw BOM path and checked prior run stamps, never a relationship key in path', () => {
  const input = fixture({ named: true })
  const append = materialize(input)
  assert.notEqual(input.source.line.pathKey, JSON.stringify(path))
  assert.equal(append.data[map.path], JSON.stringify(path))
  assert.equal(append.checks[0].lastPlmRefreshRunId, input.rows[0].runId)
  assert.equal(append.checks[0].lastPlmRefreshAt, input.rows[0].writtenAt)
  input.source.occurrence = JSON.parse(JSON.stringify(input.source.occurrence))
  refused(input, 'SOURCE_OCCURRENCE_UNVERIFIED')
})

test('same source has one split identity across attempts, modes and row order, scoped to registration and batch', () => {
  const input = fixture({ quantities: [1, 2] })
  const append = materialize(input)
  assert.equal(append.quantity, 2)
  input.rows.reverse()
  input.decision.references.reverse()
  assert.deepEqual(materialize(input), append)
  input.operationId = '56042735-3e84-4b35-bce0-21531b105433'
  input.decision = { mode: 'independent', references: [] }
  const other = materialize(input)
  assert.equal(append.recordKey, other.recordKey)
  assert.notEqual(append.demandId, other.demandId)
  input.registrationId = 'other-reg'
  assert.notEqual(materialize(input).recordKey, append.recordKey)
  input.registrationId = registrationId
  input.source.snapshotBatchId = input.source.line.snapshotBatchId = 'other-batch'
  assert.notEqual(materialize(input).recordKey, append.recordKey)
})

test('an independent addition needs a verified empty set or every old record, with no fallback to a guessed unit', () => {
  const input = fixture({ mode: 'independent', quantities: [] })
  const append = materialize(input)
  assert.deepEqual(append.checks, [])
  assert.notEqual(append.demandId, input.source.demandId)
  assert.equal(append.quantity, 5)
  input.source.activeRecordCount = 1
  refused(input, 'RECORD_SET_INCOMPLETE')
  input.source.activeRecordCount = 0
  input.source.demandId = append.demandId
  refused(input, 'DEMAND_ID_CONFLICT')
  input.source.demandId = priorDemandId
  delete input.source.declaredUnit
  refused(input, 'UNIT_UNVERIFIED')
})

test('no prebuilt payload, decision cells, stale references, reductions or unverified source metadata', () => {
  for (const field of ['quantity', 'fields', 'unit', 'data', 'checks', 'plan', 'recordKey', 'demandId']) {
    const input = fixture()
    input[field] = 'forged'
    refused(input, 'APPEND_INPUT_INVALID')
    delete input[field]
    input.decision[field] = 'forged'
    refused(input, 'DECISION_INVALID')
  }
  const stale = fixture()
  stale.decision.references[0].recordVersion++
  refused(stale, 'REFERENCE_STALE')
  const reduced = fixture({ mode: 'reduce', totalQuantity: 1 })
  reduced.rows[0].completion.state = 'open'
  Object.assign(reduced.rows[0].row, { procurementDone: false, warehouseDone: false })
  reduced.decision.references[0].reduceBy = 1
  refused(reduced, 'COMPLETION_UNVERIFIED')
  const [binding] = reduced.rows
  reduced.source.registrationId = registrationId
  binding.registrationId = registrationId
  for (const field of ['issueConfirmDate', 'actualArrivalDate']) delete binding.row[field]
  attest(binding, reduced.source, 1)
  refused(reduced, 'APPEND_MODE_UNSUPPORTED')
  for (const [key, value] of [['operationId', 'bad'], ['actorId', ' '], ['plannedAt', 'bad'], ['registrationId', null]]) {
    const input = fixture()
    input[key] = value
    refused(input, 'APPEND_INPUT_INVALID')
  }
})

test('missing or colliding bindings fail closed, including collisions with human, write-back and extension columns', () => {
  for (const change of [
    target => { delete target.fieldIdMap.totalQuantity },
    target => { target.fieldIdMap = {} },
    target => { target.fieldIdMap.totalQuantity = 'totalQuantity' },
    target => { target.fieldIdMap.totalQuantity = 'notes' },
    target => { target.fieldIdMap.totalQuantity = '__proto__' },
    target => { target.fieldIdMap.totalQuantity = ' fld_9' },
    ...['notes', 'issueConfirmDate', 'ext_secret', 'componentSpec'].map(name => target => { target.fieldIdMap.totalQuantity = target.fieldIdMap[name] }),
    target => { target.keyField = 'componentCode' },
    target => { delete target.objectId },
    target => { target.objectId = template.objectId },
    target => { target.objectId = deriveProjectSheetObjectId('other-tenant', scope.projectNo) },
    target => { target.objectId = deriveProjectSheetObjectId(scope.tenantId, 'P-02') },
    target => { target.objectId = 'other' },
    target => { target.sheetId = 'other' },
  ]) {
    const input = fixture()
    change(input.target)
    refused(input, 'APPEND_TARGET_INVALID')
  }
})

test('unavailable optional labels stay absent, while ambiguous or untyped source metadata is refused', () => {
  const empty = fixture({ mode: 'independent', quantities: [] })
  for (const key of ['childName', 'material', 'parentDrawingNo', 'parentName']) delete empty.source.line[key]
  const { data } = materialize(empty)
  for (const id of ['componentName', 'material', 'parentComponentCode', 'parentComponentName', 'rawQuantity']) assert.ok(!Object.hasOwn(data, map[id]))
  for (const [key, value] of [
    ['bomLevel', 2], ['parentName', {}], ['parentDrawingNo', ' '], ['childName', false],
    ['material', 0], ['pathKey', '["part","part"]'], ['childDrawingNo', 'a\0b'],
  ]) {
    const input = fixture({ mode: 'independent', quantities: [] })
    input.source.line[key] = value
    refused(input, 'APPEND_SOURCE_INVALID')
  }
})

test('receipt-bound identifiers have a 255 byte limit and no NUL, including prior identity and unit', () => {
  for (const value of ['中'.repeat(86), 'bad\0value']) {
    const input = fixture()
    input.registrationId = value
    refused(input, 'APPEND_INPUT_INVALID')
    input.registrationId = registrationId
    input.source.line.designUnit = input.source.declaredUnit = input.rows[0].designUnit = value
    refused(input, 'APPEND_SOURCE_INVALID')
  }
  const prior = fixture({ mode: 'independent' })
  prior.rows[0].row.componentSpec = 'invalid\0prior'
  refused(prior, 'APPEND_SOURCE_INVALID')
})

async function nextSupplement(named = false) {
  const previous = fixture({ named })
  const { data, checks, fieldIdMap, actorId, ...metadata } = materialize(previous)
  const receipt = { ...metadata, recordId: 'split-1', recordVersion: 1, currentVersion: 2 }
  const [row] = await readExistingStockPreparationRows({ async queryRecords() {
    return [{ id: receipt.recordId, version: receipt.currentVersion, data: { ...data, [map.notes]: 'old-private' } }]
  } }, previous.target, scope.projectNo)
  const input = fixture({ named, version: 3, totalQuantity: 6 })
  input.operationId = '56042735-3e84-4b35-bce0-21531b105433'
  input.plannedAt = '2026-12-19T07:00:00.000Z'
  const proofs = indexSelectedAppendReceipts({ scope, registrationId, receipts: [receipt], sources: [previous.source] })
  input.rows.push({ ...scope, recordId: receipt.recordId, idempotencyKey: receipt.recordKey, designUnit: receipt.designUnit,
    demandId: receipt.demandId, row, appendReceipt: proofs.get(receipt.recordId) })
  input.source.activeRecordCount = 2
  input.decision.references.push({ recordId: receipt.recordId, recordVersion: receipt.currentVersion })
  return input
}

test('2 + 3 to 6 checks the live split revision and its own original stamps, including named positions', async () => {
  for (const named of [false, true]) {
    const input = await nextSupplement(named)
    const split = input.rows[1]
    const append = materialize(input)
    assert.equal(append.quantity, 1)
    assert.equal(append.data[map.totalQuantity], 1)
    assert.equal(append.data[map.lastPlmRefreshRunId], input.operationId)
    assert.notEqual(append.recordKey, split.idempotencyKey)
    assert.deepEqual(append.checks[1], { recordId: split.recordId, recordVersion: 2, idempotencyKey: split.idempotencyKey,
      totalQuantity: 3, componentSpec: 'M1', lastPlmRefreshRunId: operationId, lastPlmRefreshAt: plannedAt })
    assert.equal(append.checks[0].lastPlmRefreshRunId, named ? 'old-run' : undefined)
    assert.ok(!JSON.stringify(append).includes('old-private'))
    input.rows.reverse()
    assert.deepEqual(materialize(input), append)
  }
})

test('mismatched registration, unverifiable split stamps, copied proof or stale live reference refuse the next append', async () => {
  const input = await nextSupplement()
  const split = input.rows[1]
  input.scope.registrationId = 'another'
  refused(input, 'APPEND_INPUT_INVALID')
  input.scope.registrationId = registrationId
  for (const at of [undefined, ' ', 'invalid']) {
    split.row.lastPlmRefreshAt = at
    refused(input, 'APPEND_SOURCE_INVALID')
  }
  split.row.lastPlmRefreshAt = plannedAt
  input.decision.references[1].recordVersion = 1
  refused(input, 'REFERENCE_STALE')
  input.decision.references[1].recordVersion = 2
  split.appendReceipt = { ...split.appendReceipt }
  refused(input, 'APPEND_RECEIPT_UNVERIFIED')
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-selected-append-data.test.cjs', tests)

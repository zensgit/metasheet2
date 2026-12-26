'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { test } = require('node:test')
const { deriveStockPreparationProjectSheetObjectId, deriveStockPreparationBaseId } = require('../lib/stock-preparation-own-base.cjs')
const { planSheets, deleteSheets, existsProjectRoot } = require('../lib/stock-preparation-project-delete-sheets.cjs')
const { planSheetDependencies, deleteSheetDependencies } = require('../lib/stock-preparation-project-delete-sheet-dependencies.cjs')

const scope = { tenantId: 'synthetic', projectNo: 'one' }
const stage = scope.tenantId + ':integration-core'
const object = deriveStockPreparationProjectSheetObjectId(scope.tenantId, scope.projectNo)
const physical = (prefix, ...parts) => prefix + '_' + createHash('sha1').update(parts.join(':')).digest('hex').slice(0, 24)
const id = physical('sheet', stage, object)
const ambiguous = { code: 'STOCK_PREPARATION_PROJECT_DELETE_AMBIGUOUS', status: 409 }
const owner = { id, name: 'Synthetic dedicated sheet', object_id: object, project_id: stage, plugin_name: 'plugin-integration-core', sheet_hash: 's', owner_hash: 'o' }
const target = { sheet_id: id, object_id: object, hash: 'r' }
const pulled = { id: 'pulled', record_id: 'pulled', projectNo: 'one', hash: 'a' }
const manual = { id: 'hand', record_id: 'hand', projectNo: null, idempotencyKey: 'manual:v1:hand', hash: 'b' }
const binned = { id: '00000000-0000-4000-8000-000000000001', record_id: 'bin', projectNo: null, hash: 'c' }

function sheetFixture({ registry = [target], owners = [owner], live = [pulled, manual], trash = [binned], history = [] } = {}) {
  const writes = []
  const reads = []
  const tx = { async query(sql, params) {
    reads.push({ sql, params })
    if (sql.includes('FROM integration_stock_prep_project_target t')) return registry
    if (sql.includes('FROM meta_sheets s LEFT JOIN')) return owners
    if (sql.includes('FROM meta_fields f')) return params[1].map(id => ({ sheet_id: params[0][0], id, hash: id }))
    if (sql.includes('FROM meta_records r WHERE r.sheet_id')) return live
    if (sql.includes('FROM meta_records_trash r WHERE r.sheet_id')) return trash
    if (sql.startsWith('WITH history AS')) return history
    if (sql.includes('ORDER BY rule') || sql.includes('NOT id = ANY') || sql.includes('FROM snapshots s')) return []
    if (sql.startsWith('SELECT 1 FROM meta_records')) return live.length ? [{ exists: 1 }] : []
    if (sql.startsWith('DELETE')) {
      writes.push({ sql, params })
      return Array.from({ length: Array.isArray(params[1]) ? params[1].length : 1 }, () => ({}))
    }
    assert.fail('Unexpected query')
  } }
  return { tx, reads, writes }
}

test('dedicated sheet covers manual and recycled rows; same-count content edits invalidate its fingerprint', async () => {
  const { tx, writes } = sheetFixture()
  const plan = await planSheets(tx, scope)
  assert.equal(plan.counts.dedicatedRows, 2)
  assert.equal(plan.counts.trashRows, 1)
  assert.deepEqual(plan.tables, [{ sheetId: id, name: owner.name, kind: 'dedicated', rowCount: 2 }])
  assert.equal(plan.identityPresent, true)
  assert.deepEqual(plan.ownedTargetSheetIds, [id])
  assert.deepEqual(writes, [])
  const changed = await planSheets(sheetFixture({ live: [pulled, { ...manual, hash: 'changed' }] }).tx, scope)
  assert.notEqual(changed.fingerprint, plan.fingerprint)
  await deleteSheets(tx, scope, plan, { deleteDedicatedSheet: async () => { writes.push({ sql: 'host delete meta_sheets' }); return 1 } })
  assert.deepEqual(writes.map(({ sql }) => sql.split(' ')[2]), ['meta_records_trash', 'meta_records', 'integration_stock_prep_project_target', 'plugin_multitable_object_registry', 'meta_sheets'])
  assert.deepEqual(writes[2].params, ['synthetic', 'one', id])
  assert.deepEqual(writes[3].params, [stage, object, 'plugin-integration-core', id])
})

test('registry, ownership, both row ownership signals and writer state are independently enforced', async () => {
  for (const data of [
    { registry: [] }, { owners: [] }, { registry: [{ ...target, object_id: 'wrong' }] },
    { owners: [{ ...owner, plugin_name: 'another-plugin' }] }, { owners: [{ ...owner, project_id: 'foreign:integration-core' }] },
    { live: [{ ...manual, projectNo: 'other' }] },
    { live: [{ ...pulled, idempotencyKey: JSON.stringify({ projectNo: 'other' }) }] },
    { trash: [{ ...binned, projectNo: 'other' }] },
  ]) {
    const { tx, writes } = sheetFixture(data)
    await assert.rejects(planSheets(tx, scope), ambiguous)
    assert.deepEqual(writes, [])
  }
  await assert.rejects(planSheets(sheetFixture({ owners: [{ ...owner, writer_state: 'applying' }] }).tx, scope), {
    code: 'STOCK_PREPARATION_PROJECT_DELETE_BUSY', status: 409,
  })
})

test('uses the server-bound shared ownership column and keeps the legacy sheet and managed registry', async () => {
  const legacy = { ...owner, id: 'registered-bound', object_id: 'custom-bound' }
  const data = { registry: [], owners: [legacy], live: [pulled], trash: [] }
  const scoped = { ...scope, boundTarget: { sheetId: legacy.id, objectId: legacy.object_id, fieldIdMap: { projectNo: 'mapped-project-field' } } }
  const { tx, reads, writes } = sheetFixture(data)
  const plan = await planSheets(tx, scoped)
  assert.equal(plan.counts.sharedPullRows, 1)
  assert.equal(plan.dedicatedSheetId, null)
  assert.deepEqual(plan.tables, [{ sheetId: legacy.id, name: legacy.name, kind: 'shared', rowCount: 1 }])
  assert.ok(reads.some(read => read.sql.includes('FROM meta_records r WHERE') && read.params.includes('mapped-project-field')))
  assert.equal(await existsProjectRoot(tx, scoped), false)
  await deleteSheets(tx, scoped, plan)
  assert.deepEqual(writes.map(w => w.params), [[legacy.id, ['pulled']]])
  await assert.rejects(planSheets(sheetFixture({ ...data, live: [{ ...pulled, projectNo: null }] }).tx, scoped), ambiguous)
  await assert.rejects(planSheets(sheetFixture(data).tx, { ...scope, boundTarget: { ...scoped.boundTarget, fieldIdMap: { bogus: 'column' } } }), ambiguous)
  const foreign = sheetFixture({ ...data, owners: [{ ...legacy, project_id: 'other:integration-core' }] })
  assert.equal((await planSheets(foreign.tx, scoped)).identityPresent, false)
  assert.equal(await existsProjectRoot(foreign.tx, scoped), false)
})

test('shared recreation proves the live deployment target and binds an empty project to its deletion receipt', async () => {
  const bound = { ...owner, id: 'deployed', object_id: 'plm_stock_preparation_sandbox_shared' }
  const scoped = { ...scope, boundTarget: { sheetId: bound.id, objectId: bound.object_id } }
  const fixture = owners => sheetFixture({ registry: [], live: [], trash: [], owners }).tx
  const now = await planSheets(fixture([bound]), scoped, false, 'first deletion')
  const next = await planSheets(fixture([bound]), scoped, false, 'next deletion')
  assert.ok(now.identityPresent)
  assert.deepEqual(now.tables, [])
  assert.notEqual(now.fingerprint, next.fingerprint)
  assert.equal(await existsProjectRoot(fixture([bound]), scoped, { requireSharedTarget: true }), false)
  assert.equal(await existsProjectRoot(fixture([bound]), scoped, { sharedRecreated: true }), true)
  for (const invalid of [[], [{ ...bound, deleted_at: new Date() }], [{ ...bound, object_id: 'different' }],
    [{ ...bound, base_deleted_at: new Date() }], [{ ...bound, project_id: 'foreign:integration-core' }]]) {
    for (const options of [{ requireSharedTarget: true }, { sharedRecreated: true }]) {
      await assert.rejects(existsProjectRoot(fixture(invalid), scoped, options), ambiguous)
    }
  }
  await assert.rejects(existsProjectRoot(fixture([]), scope, { requireSharedTarget: true }), ambiguous)
  assert.equal((await planSheets(fixture([]), scope, false, 'removed target')).identityPresent, true)
})

test('shared pull ownership checks both projects and the configured PLM key in live and recycled rows', async () => {
  const legacy = { ...owner, id: 'mapped-shared', object_id: 'bound' }
  const scoped = { ...scope, boundTarget: { sheetId: legacy.id, keyField: 'configuredKey',
    fieldIdMap: { projectNo: 'mapped-owner', configuredKey: 'mapped-key' } } }
  const fixture = (live, trash) => sheetFixture({ registry: [], owners: [legacy], live, trash })
  for (const [column, embedded] of [['one', 'two'], ['two', 'one']]) {
    const row = { ...pulled, projectNo: column, idempotencyKey: JSON.stringify({ projectNo: embedded }) }
    for (const f of [fixture([row], []), fixture([], [row])]) {
      await assert.rejects(planSheets(f.tx, scoped), ambiguous)
      assert.deepEqual(f.writes, [])
    }
  }
  const base = JSON.stringify({ projectNo: 'one', componentSourceId: 'part::duplicate:detail' })
  const split = { ...pulled, idempotencyKey: base + '::duplicate:sourceDetail:sha16:1234567890abcdef' }
  const control = { ...pulled, id: 'other', record_id: 'other', projectNo: 'two', idempotencyKey: '{"projectNo":"two"}' }
  const f = fixture([split, control], [])
  const plan = await planSheets(f.tx, scoped)
  assert.deepEqual(plan.selected.get(legacy.id), { live: ['pulled'], trash: [], recordIds: ['pulled'] })
  for (const relation of ['meta_records', 'meta_records_trash']) {
    const read = f.reads.find(r => r.sql.includes('FROM ' + relation + ' r WHERE r.sheet_id'))
    assert.deepEqual(read.params, [legacy.id, 'mapped-owner', 'mapped-key', ['one'], '"one"'])
    assert.ok(read.sql.includes('strpos(r.data->>$3::text, $5::text)'))
  }
  await assert.rejects(planSheets(fixture([{ ...split, idempotencyKey: base + '::duplicate:broken' }], []).tx, scoped), ambiguous)
})

test('verified recycled project and pull rows prove cleanup ownership; other recycled rows cannot establish a project', async () => {
  const fixture = (objectId, changes) => {
    const sheet = { ...owner, id: physical('sheet', stage, objectId), object_id: objectId }
    return sheetFixture({ registry: [], owners: [sheet], live: [], trash: [{ ...binned, ...changes }] })
  }
  for (const [objectId, data] of [
    ['plm_stock_preparation_project', { sourceProjectNo: scope.projectNo, projectId: 'registered-project' }],
    ['plm_stock_preparation_sandbox_shared', { projectNo: scope.projectNo, idempotencyKey: JSON.stringify({ projectNo: scope.projectNo }) }],
  ]) {
    const { tx } = fixture(objectId, data)
    const plan = await planSheets(tx, scope)
    assert.equal(plan.identityPresent, true)
    assert.equal(plan.counts.projectRows, 0)
    assert.equal(plan.counts.sharedPullRows, 0)
    assert.equal(plan.counts.trashRows, 1)
    assert.deepEqual(plan.selected.get(physical('sheet', stage, objectId)), { live: [], trash: [binned.id], recordIds: [binned.record_id] })
    assert.equal(await existsProjectRoot(tx, scope), false)
  }
  const onlyOverview = fixture('plm_stock_preparation_project_overview', { projectNo: scope.projectNo })
  await assert.rejects(planSheets(onlyOverview.tx, scope), ambiguous)
})

test('cross-sheet dependencies block cleanup and ordinary side-table deletes must match the preview', async () => {
  const selected = new Map([[id, { live: ['pulled'], trash: [], recordIds: ['pulled'] }]])
  const inventory = []
  let blockedTable = 'meta_record_history_operations'
  const ruleIds = new Map()
  const tx = { query: async sql => {
    if (sql.includes('NOT id = ANY')) return []
    for (const branch of sql.split('\nUNION ALL\n')) {
      const match = branch.match(/SELECT (\d+) AS rule[\s\S]*?AS deny FROM (\w+) r WHERE/)
      if (match && !ruleIds.has(match[2])) ruleIds.set(match[2], Number(match[1]))
    }
    if (blockedTable) return [{ rule: ruleIds.get(blockedTable), n: 1, blocked: true, hash: 'protected' }]
    return inventory
  } }
  for (const [table, recoveryKind] of [['meta_record_history_operations', null], ['meta_recovery_archives', 'archive'],
    ['meta_recovery_archive_legal_holds', 'hold'], ['meta_recovery_archive_jobs', 'job']]) {
    blockedTable = table
    await assert.rejects(planSheetDependencies(tx, id, selected), {
      code: 'STOCK_PREPARATION_PROJECT_DELETE_DEPENDENCY', status: 409,
      details: { reason: 'recovery', ...(recoveryKind ? { recoveryKind } : {}) },
    })
  }
  const stale = { code: 'STOCK_PREPARATION_PROJECT_DELETE_STALE', status: 409 }
  for (const rule of [...['meta_recovery_archives', 'meta_recovery_archive_legal_holds', 'meta_recovery_archive_jobs', 'meta_record_history_operations', 'meta_links'].map(table => ruleIds.get(table)), -1, 99999]) {
    const refuseWrite = { query: async () => assert.fail('A refusal-only or unknown dependency cannot be written') }
    await assert.rejects(deleteSheetDependencies(refuseWrite, id, selected, { present: [{ rule, count: 1 }] }), stale)
  }
  blockedTable = null
  inventory.push({ rule: ruleIds.get('meta_comments'), n: 1, blocked: false, hash: 'metadata' })
  const plan = await planSheetDependencies(tx, id, selected)
  assert.equal(plan.count, 1)
  let writes = 0
  await assert.rejects(deleteSheetDependencies({ query: async (sql, params) => {
    writes++
    assert.match(sql, /DELETE FROM meta_comments r WHERE/)
    assert.deepEqual(params, [id, [id], ['pulled']])
    return [{ n: 0 }]
  } }, id, selected, plan), stale)
  assert.equal(writes, 1)
})


test('pre-registry legacy binding accepts only a live tenant stock-preparation system base', async () => {
  const objectId = 'plm_stock_preparation_sandbox'
  const sheetId = physical('sheet', stage, objectId)
  const legacy = {
    id: sheetId, name: 'Legacy', sheet_hash: 's', object_id: null, plugin_name: null, project_id: null,
    base_id: deriveStockPreparationBaseId(scope.tenantId), owner_id: null, workspace_id: null, base_deleted_at: null,
  }
  const bound = { ...scope, boundTarget: { sheetId, objectId, fieldIdMap: { projectNo: 'mapped' } } }
  const fixture = (change = {}) => sheetFixture({ registry: [], owners: [{ ...legacy, ...change }], live: [pulled], trash: [] })
  assert.equal((await planSheets(fixture().tx, bound)).counts.sharedPullRows, 1)
  for (const change of [
    { base_id: 'default' }, { base_id: deriveStockPreparationBaseId('foreign') }, { owner_id: 'user' }, { workspace_id: 'ws' },
    { deleted_at: new Date() }, { base_deleted_at: new Date() },
  ]) await assert.rejects(planSheets(fixture(change).tx, bound), ambiguous)
})

test('shared MVP proof visits the blocked generation run even with no prep lines, checks inverse joins and preserves tenant controls', async () => {
  const { generationRunId } = require('../lib/stock-preparation-mvp-generation.cjs')
  const generated = generationRunId('platform-id', 'batch')
  const registry = [
    ['project', [{ sourceProjectNo: 'one', projectId: 'platform-id', lastSyncRunId: 'sync' }, { sourceProjectNo: 'two', projectId: 'other' }]],
    ['bom_snapshot_batch', [{ projectId: 'platform-id', snapshotBatchId: 'batch', syncRunId: 'sync' }]],
    ['bom_snapshot_line', [{ snapshotBatchId: 'batch', snapshotLineId: 'line' }]],
    ['line', []],
    ['exception_confirmation', [{ projectId: 'platform-id', snapshotBatchId: 'batch', snapshotLineId: 'line' }]],
    ['run', [{ runId: 'sync', status: 'succeeded' }, { runId: generated, status: 'failed' }]],
  ]
  const sheets = registry.map(([role]) => {
    const objectId = 'plm_stock_preparation_' + role
    return { ...owner, id: physical('sheet', stage, objectId), object_id: objectId }
  })
  const grid = new Map(sheets.map((sheet, i) => [sheet.id, registry[i][1]]))
  const past = new Map()
  const tx = { async query(sql, params) {
    if (sql.includes('FROM integration_stock_prep_project_target t')) return []
    if (sql.includes('FROM meta_sheets s LEFT JOIN')) return sheets
    if (sql.includes('FROM meta_fields f')) {
      const keys = ['sourceProjectNo', 'projectId', 'lastSyncRunId', 'snapshotBatchId', 'snapshotLineId', 'stockPrepLineId', 'createdFromRunId', 'runId', 'status', 'syncRunId']
      return sheets.flatMap(sheet => keys.map(key => {
        const id = physical('fld', stage, sheet.object_id, key)
        return { sheet_id: sheet.id, id, hash: id }
      }))
    }
    if (sql.startsWith('WITH history AS')) return past.get(params[0])?.(sql, params) || []
    if (sql.includes('NOT id = ANY') || sql.includes('ORDER BY rule') || sql.includes('FROM meta_records_trash r') || sql.includes('FROM snapshots s')) return []
    if (sql.includes('FROM meta_records r WHERE r.sheet_id')) {
      const keyAt = new Map([...sql.matchAll(/r\.data->\$(\d+)::text AS "(\w+)"/g)].map(m => [m[1], m[2]]))
      const filters = [...sql.matchAll(/btrim\(r\.data->>\$(\d+)::text\) = ANY\(\$(\d+)::text\[\]\)/g)].map(m => [keyAt.get(m[1]), params[Number(m[2]) - 1]])
      const rows = grid.get(params[0])
      return rows.map((row, i) => ({ id: params[0] + i, record_id: params[0] + i, ...row, hash: JSON.stringify(row) }))
        .filter(row => filters.some(([key, values]) => values.includes(row[key])))
    }
    assert.fail('Unexpected query')
  } }
  const plan = await planSheets(tx, scope)
  assert.equal(plan.counts.runRows, 2)
  assert.equal(plan.counts.projectRows, 1)
  assert.equal(plan.counts.snapshotLines, 1)
  assert.equal(plan.counts.preparationLines, 0)
  assert.equal(plan.counts.exceptions, 1)
  assert.deepEqual(plan.tables.map(t => t.kind), Array(5).fill('shared'))
  registry[5][1][1].status = 'running'
  await assert.rejects(planSheets(tx, scope), { code: 'STOCK_PREPARATION_PROJECT_DELETE_BUSY', status: 409 })
  registry[5][1][1].status = 'failed'

  // The ledger row and its batch were hard-deleted. History still proves both, and the live
  // lines and generation run reached only through them are cleaned with the project.
  const [ledger, batch] = [registry[0][1].shift(), registry[1][1].shift()]
  past.set(sheets[0].id, () => [{ record_id: 'old-ledger', present: false, sourceProjectNo: 'one', projectId: ledger.projectId, lastSyncRunId: null }])
  past.set(sheets[1].id, (_sql, params) => {
    assert.ok(params.some(value => Array.isArray(value) && value.includes('platform-id')))
    return [{ record_id: 'old-batch', present: false, ...batch }]
  })
  // Ids are reusable once the current row is gone. Any other past owner stops the whole cleanup.
  const ledgerStates = past.get(sheets[0].id)()
  for (const [index, foreign] of [
    [0, { record_id: 'reused-id', present: false, sourceProjectNo: 'two', projectId: ledger.projectId }],
    [0, { record_id: 'reused-run', present: false, sourceProjectNo: 'two', projectId: 'other', lastSyncRunId: 'sync' }],
    [1, { record_id: 'reused-batch', present: false, projectId: 'other', snapshotBatchId: 'batch' }],
    [3, { record_id: 'reused-prep', present: false, projectId: 'other', snapshotBatchId: 'batch' }],
    [4, { record_id: 'reused-exception', present: false, projectId: 'other', snapshotBatchId: 'batch' }],
  ]) {
    const saved = past.get(sheets[index].id)
    past.set(sheets[index].id, () => [...(saved?.('', ['platform-id'].map(id => [id])) || []), foreign])
    await assert.rejects(planSheets(tx, scope), ambiguous, foreign.record_id)
    if (saved) past.set(sheets[index].id, saved)
    else past.delete(sheets[index].id)
  }
  // An older internal id of the SAME project number is cleaned along with the current one.
  registry[0][1].unshift({ ...ledger })
  past.set(sheets[0].id, () => ledgerStates.map(state => ({ ...state, projectId: 'older-id' })))
  assert.deepEqual((await planSheets(tx, scope)).selected.get(sheets[0].id).recordIds, [sheets[0].id + '0', 'old-ledger'])
  // The surviving ledger's own history can hold that older id too. Its old batch is still ours.
  const batchStates = past.get(sheets[1].id)
  past.set(sheets[0].id, () => [{ record_id: sheets[0].id + '0', present: true, sourceProjectNo: 'one', projectId: 'older-id' }])
  past.set(sheets[1].id, () => [{ record_id: 'older-batch', present: false, projectId: 'older-id', snapshotBatchId: 'batch' }])
  assert.deepEqual((await planSheets(tx, scope)).selected.get(sheets[1].id).recordIds, ['older-batch'])
  registry[0][1].shift()
  past.set(sheets[0].id, () => ledgerStates)
  past.set(sheets[1].id, batchStates)
  const remains = await planSheets(tx, scope)
  assert.equal(remains.identityPresent, true)
  assert.deepEqual([remains.counts.projectRows, remains.counts.snapshotBatches, remains.counts.snapshotLines, remains.counts.runRows], [0, 0, 1, 2])
  assert.deepEqual(remains.selected.get(sheets[0].id), { live: [], trash: [], recordIds: ['old-ledger'] })
  assert.deepEqual(remains.selected.get(sheets[1].id).recordIds, ['old-batch'])
  registry[0][1].unshift(ledger)
  registry[1][1].unshift(batch)
  past.clear()

  registry[1][1].push({ projectId: 'other', snapshotBatchId: 'batch' })
  await assert.rejects(planSheets(tx, scope), ambiguous)
})

test('runbook-adopted sandbox keeps the managed claim, drops only A rows and releases the project registry', async () => {
  const actualObject = 'plm_stock_preparation_sandbox_legacy'
  const actual = { ...owner, id: physical('sheet', stage, actualObject), object_id: actualObject }
  const registered = { ...target, sheet_id: actual.id, object_id: actualObject }
  const neighbor = { ...pulled, id: 'other-row', record_id: 'other-row', projectNo: 'two', idempotencyKey: '{"projectNo":"two"}' }
  const data = { registry: [registered], owners: [actual], live: [pulled, neighbor], trash: [] }
  const { tx, writes } = sheetFixture(data)
  const plan = await planSheets(tx, scope)
  assert.equal(plan.identityPresent, true)
  assert.deepEqual([plan.dedicatedSheetId, plan.counts.dedicatedSheets, plan.counts.managedRegistrations, plan.counts.projectTargets, plan.counts.sharedPullRows], [null, 0, 0, 1, 1])
  assert.deepEqual(plan.tables, [{ sheetId: actual.id, name: actual.name, kind: 'shared', rowCount: 1 }])
  assert.equal(await existsProjectRoot(tx, scope), true)
  await deleteSheets(tx, scope, plan)
  assert.deepEqual(writes.map(({ sql, params }) => [sql.split(' ')[2], params]), [
    ['meta_records', [actual.id, ['pulled']]], ['integration_stock_prep_project_target', [scope.tenantId, scope.projectNo, actual.id]],
  ])
  const empty = await planSheets(sheetFixture({ ...data, live: [] }).tx, scope)
  assert.deepEqual(empty.tables, [{ sheetId: actual.id, name: actual.name, kind: 'shared', rowCount: 0 }])
  const scoped = { ...scope, boundTarget: { sheetId: actual.id, objectId: actualObject } }
  for (const change of [
    { owners: [] }, { owners: [{ ...actual, object_id: actualObject + '_other' }] },
    { owners: [{ ...actual, project_id: 'another:integration-core' }] }, { owners: [{ ...actual, plugin_name: 'foreign' }] },
    { owners: [{ ...actual, object_id: null, project_id: null, plugin_name: null }] },
    { live: [{ ...pulled, projectNo: null }] },
    { live: [{ ...neighbor, idempotencyKey: '{"projectNo":"one"}' }] },
  ]) await assert.rejects(planSheets(sheetFixture({ ...data, ...change }).tx, scoped), ambiguous)
})

test('a member of a shared checkpoint blocks cleanup even when only the other project has a sealed event', async () => {
  const selected = new Map([['shared', { recordIds: ['A'], live: ['A'], trash: [] }]])
  const tx = { async query(sql, params) {
    if (sql.includes('NOT id = ANY') || sql.includes('FROM snapshots s')) return []
    assert.deepEqual(params, [null, ['shared'], ['A'], [], []])
    const branch = sql.split('UNION ALL').find(s => s.includes('FROM meta_history_baselines r WHERE'))
    assert.match(branch, /true AS deny/)
    assert.match(branch, /\(r.sheet_id, r.record_id\) IN \(SELECT \* FROM affected\)/)
    return [{ rule: Number(branch.match(/SELECT (\d+) AS rule/)[1]), n: 1, blocked: true, hash: '' }]
  } }
  await assert.rejects(planSheetDependencies(tx, null, selected), {
    status: 409, code: 'STOCK_PREPARATION_PROJECT_DELETE_DEPENDENCY', details: { reason: 'recovery' },
  })
})

test('adopted deployment refuses an unproven mapped owner while admitting an agreed manual row without a PLM key', async () => {
  const objectId = 'plm_stock_preparation_sandbox_adopted'
  const sheetId = physical('sheet', stage, objectId)
  const bound = { ...scope, boundTarget: { sheetId, fieldIdMap: { projectNo: 'mapped-owner', idempotencyKey: 'mapped-key' } } }
  const base = { owners: [{ ...owner, id: sheetId, object_id: objectId }], registry: [{ ...target, sheet_id: sheetId, object_id: objectId }] }
  for (const kind of ['live', 'trash']) {
    const fixture = row => sheetFixture({ ...base, live: [], trash: [], [kind]: [row] })
    for (const deployedProjectNo of [undefined, null, '', 'two']) {
      await assert.rejects(planSheets(fixture({ ...pulled, deployedProjectNo }).tx, bound), ambiguous)
    }
    const manual = { ...pulled, deployedProjectNo: scope.projectNo }
    const plan = await planSheets(fixture(manual).tx, bound)
    assert.deepEqual(plan.selected.get(sheetId)[kind], [manual.id])
    await assert.rejects(planSheets(fixture({ ...manual, deployedKey: '{"projectNo":"two"}' }).tx, bound), ambiguous)
  }
})

test('same-sheet attachment and archive checks use stored and legacy file IDs as refusal signals only', async () => {
  const selected = new Map([['shared', { live: [], trash: [binned.id], recordIds: ['bin'] }]])
  const values = [['one', 2], ' three , four ', 'five', JSON.stringify(['six']), JSON.stringify(JSON.stringify(['seven'])), [{ id: 'eight' }], { id: 'nine' }, null]
  const ids = ['one', '2', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']
  const tx = { async query(sql, params) {
    if (sql.includes('NOT id = ANY')) return []
    if (sql.includes('FROM snapshots s')) return values.map(value => ({ sheet_id: 'shared', value }))
    assert.deepEqual(params, [null, ['shared'], ['bin'], ids.map(() => 'shared'), ids])
    const branches = sql.split('\nUNION ALL\n')
    const files = branches.find(s => s.includes('FROM multitable_attachments r WHERE') && s.includes('r.blob_purged_at IS NULL'))
    const pins = branches.find(s => s.includes('FROM meta_recovery_archive_attachment_refs r WHERE'))
    const deletable = branches.find(s => s.includes('false AS deny FROM multitable_attachments r WHERE'))
    for (const branch of [files, pins]) assert.match(branch, /\(r\.sheet_id, r\.id\) IN \(SELECT \* FROM referenced_files\)/)
    assert.match(pins, /f\.sheet_id = g\.sheet_id\s+WHERE g\.generation_id = r\.generation_id AND f\.attachment_id = r\.attachment_id/)
    assert.doesNotMatch(deletable, /referenced_files/)
    return []
  } }
  assert.equal((await planSheetDependencies(tx, null, selected)).count, 0)
})

test('shared history joins the cleanup when only history is left, and blocks it when another project appears in it', async () => {
  const shared = { ...owner, id: 'shared-history', object_id: 'custom-bound' }
  const scoped = { ...scope, boundTarget: { sheetId: shared.id, objectId: shared.object_id } }
  const key = projectNo => JSON.stringify({ projectNo })
  const fixture = data => sheetFixture({ registry: [], owners: [shared], live: [], trash: [], ...data })
  const state = (record_id, projectNo, change = {}) => ({ record_id, projectNo, idempotencyKey: null, present: false, ...change })

  const leftovers = fixture({ history: [state('gone', 'one'), state('gone', 'one', { idempotencyKey: key('one') }), state('gone', null)] })
  const plan = await planSheets(leftovers.tx, scoped)
  assert.equal(plan.identityPresent, true)
  assert.deepEqual([plan.counts.sharedPullRows, plan.counts.trashRows], [0, 0])
  assert.deepEqual(plan.tables, [{ sheetId: shared.id, name: shared.name, kind: 'shared', rowCount: 0 }])
  assert.deepEqual(plan.selected.get(shared.id), { live: [], trash: [], recordIds: ['gone'] })
  const other = await planSheets(fixture({ history: [state('another', 'one')] }).tx, scoped)
  assert.notEqual(other.fingerprint, plan.fingerprint)
  await deleteSheets(leftovers.tx, scoped, plan)
  assert.deepEqual(leftovers.writes, [], 'history has no live or recycled row to delete')

  // Agreeing history of a live row changes nothing. Blank and manual states claim nobody.
  const live = [{ ...pulled }]
  const agreed = await planSheets(fixture({ live, history: [state('pulled', 'one', { present: true }), state('pulled', '', { present: true, idempotencyKey: 'manual:v1:x' })] }).tx, scoped)
  assert.deepEqual(agreed.selected.get(shared.id).recordIds, ['pulled'])

  for (const [label, data] of Object.entries({
    'the live row belonged to another project': { live, history: [state('pulled', 'two', { present: true }), state('pulled', 'one', { present: true })] },
    'the recycled row belonged to another project': { trash: [{ ...binned, projectNo: 'one' }], history: [state('bin', 'two', { present: true })] },
    'an old key of the live row names another project': { live, history: [state('pulled', 'one', { present: true, idempotencyKey: key('two') })] },
    'our old row now belongs to another project': { history: [state('moved', 'one', { present: true }), state('moved', 'two', { present: true })] },
    'our old row is present without any foreign state': { history: [state('moved', 'one', { present: true })] },
    'a deleted record moved between projects': { history: [state('gone', 'one'), state('gone', 'two')] },
    'an old key names this project under another owner': { history: [state('gone', 'two', { idempotencyKey: key('one') })] },
    'a matching key is malformed': { history: [state('gone', null, { idempotencyKey: '{"projectNo":"one"' })] },
  })) {
    const f = fixture(data)
    await assert.rejects(planSheets(f.tx, scoped), ambiguous, label)
    assert.deepEqual(f.writes, [])
  }

  // The text search also returns a sibling whose component merely quotes this number.
  const quoted = JSON.stringify({ projectNo: 'two', componentSourceId: 'one' })
  const sibling = await planSheets(fixture({ history: [state('sibling', 'two', { present: true, idempotencyKey: quoted })] }).tx, scoped)
  assert.equal(sibling.identityPresent, false)
  assert.equal(sibling.selected.size, 0)
})

test('history left only by an overview row is cleaned, while a live overview row still proves no project', async () => {
  const objectId = 'plm_stock_preparation_project_overview'
  const overview = { ...owner, id: physical('sheet', stage, objectId), object_id: objectId }
  const data = { registry: [], owners: [overview], live: [], trash: [], history: [{ record_id: 'duplicate', projectNo: 'one', present: false }] }
  const plan = await planSheets(sheetFixture(data).tx, scope)
  assert.equal(plan.identityPresent, true)
  assert.deepEqual(plan.selected.get(overview.id), { live: [], trash: [], recordIds: ['duplicate'] })
  await assert.rejects(planSheets(sheetFixture({ ...data, live: [pulled] }).tx, scope), ambiguous)
})

test('a dedicated sheet is removed whole and needs no per-record history proof', async () => {
  const { tx, reads } = sheetFixture()
  await planSheets(tx, scope)
  assert.equal(reads.some(({ sql }) => sql.startsWith('WITH history AS')), false)
})

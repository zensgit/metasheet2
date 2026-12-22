// Node-only. Project identifiers are fixture bindings, not guesses derived from an order number.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { tenantId, projectId } from './snapshot-api.mjs'

const require = createRequire(import.meta.url)
const plugin = '../../../../../plugins/plugin-integration-core/'

export async function captureSnapshots({ binding, materials, beforePage }) {
  assert.equal(binding.projectNo, 'XM-26128')
  const reads = require(plugin + 'lib/stock-preparation-snapshot-reads.cjs')
  const { PROJECT_OBJECT_ID } = require(plugin + 'lib/stock-preparation-sync-run-persist.cjs')
  const { mapExpansionRowsToSnapshotLines } = require(plugin + 'lib/stock-preparation-expansion-snapshot-mapper.cjs')
  const fakes = require(plugin + '__tests__/fixtures/stock-preparation-multitable-fakes.cjs')
  const targetProjectId = tenantId + ':integration-core'
  const keys = new Map(beforePage.proposal.records.map(record => [record.recordId, JSON.parse(record.key)]))
  const sourceSystem = 'fixture'
  const batches = ['superseded', 'active'].map((snapshotStatus, index) => ({
    projectId, sourceSystem, snapshotStatus, snapshotVersion: index + 1,
    snapshotBatchId: 'snap-' + (index + 1), syncRunId: 'run-' + (index + 1),
    createdAt: new Date(Date.UTC(2026, 11, 17 + index)).toISOString(),
  }))
  const lines = batches.flatMap(({ snapshotBatchId }, index) => {
    // The same source key and path survive the guide post rename.
    const expansion = materials.map(item => {
      const key = keys.get(item.id)
      assert.equal(key.projectNo, binding.projectNo)
      const quantity = index ? item.quantity : item.priorQuantity
      return {
        componentSourceId: key.componentSourceId, path: JSON.stringify(key.path), depth: 0,
        componentCode: item.code, componentName: index ? item.name : item.priorName,
        spec: index ? item.spec : item.priorSpec, sourceVersion: index ? item.version : item.priorVersion,
        material: index ? item.material : item.priorMaterial,
        rawQuantity: index ? item.rawQuantity : item.priorRawQuantity,
        totalQuantity: quantity, designUnit: index ? item.unit : item.priorUnit,
      }
    })
    const result = mapExpansionRowsToSnapshotLines(expansion, { snapshotBatchId })
    assert.equal(result.status, 'mapped')
    return result.lines
  })

  const records = {
    [PROJECT_OBJECT_ID]: [{ projectId, sourceProjectNo: binding.projectNo, sourceSystem, projectStatus: 'active' }],
    [reads.BATCH_OBJECT_ID]: batches,
    [reads.RUN_OBJECT_ID]: batches.map(batch => ({
      runId: batch.syncRunId, runType: 'plm_sync', status: 'succeeded',
      resultShape: JSON.stringify({ snapshotLines: materials.length }),
    })),
    [reads.LINE_OBJECT_ID]: lines,
    [reads.EXCEPTION_OBJECT_ID]: [],
  }
  const sheetIdByObjectId = Object.fromEntries(Object.keys(records).map(id => [id, id]))
  const tables = new Map(Object.entries(records).map(([id, rows]) => [
    id, rows.map((row, index) => fakes.physicalRow(targetProjectId, id, row, id + '-' + index)),
  ]))
  const scope = {
    targetProjectId, businessProjectId: projectId, permission: 'admin',
    provisioning: fakes.makeFakeProvisioning({ stagingProjectId: targetProjectId, sheetIdByObjectId }),
    recordsApi: {
      async queryRecords({ sheetId, filters = {}, offset, limit }) {
        fakes.assertKnownFieldIds(targetProjectId, sheetId, Object.keys(filters))
        return tables.get(sheetId).filter(row =>
          Object.entries(filters).every(([key, value]) => row.data[key] === value),
        ).slice(offset, offset + limit)
      },
    },
  }
  const list = await reads.listSnapshotBatches(scope)
  assert.equal(list.projectId, projectId)
  assert.equal(list.batchCount, 2)
  const pairs = []
  const received = []
  for (const { snapshotBatchId, snapshotVersion, lineCount, incomplete } of list.batches) {
    assert.equal(incomplete, false)
    assert.equal(lineCount, materials.length)
    const request = { ...scope, snapshotBatchId }
    const batch = await reads.readDispatchHistoryBatch({ ...request, tenantId })
    assert.equal(batch?.projectNo, binding.projectNo)
    const page = reads.projectReceivedSnapshot(batch, 0)
    assert.equal(page.snapshotBatchId, snapshotBatchId)
    assert.equal(page.snapshotVersion, snapshotVersion)
    assert.equal(page.receivedCount, lineCount)
    assert.equal(page.page.count, 1)
    received.push(page)
    const summary = await reads.getSnapshotDiff(request)
    const detail = await reads.listSnapshotDiffRows({ ...request, baseSnapshotBatchId: summary.baseSnapshotBatchId })
    assert.equal(detail.baseSnapshotBatchId, summary.baseSnapshotBatchId)
    assert.equal(detail.rowCount, materials.length)
    const changedSpecs = detail.rows.filter(row => row.changeTypes.includes('spec_changed'))
    const expectedSpecs = summary.baseSnapshotBatchId ? materials.filter(item => item.priorSpec !== item.spec).length : 0
    assert.equal(summary.changeCounts.specChanged, expectedSpecs)
    assert.equal(changedSpecs.length, expectedSpecs)
    assert.equal(detail.heldRowCount, summary.baseSnapshotBatchId ? 7 : materials.length)
    pairs.push({ summary, detail })
  }

  // The list and diff never contain material values. Only the separate received-lines read does.
  const json = JSON.stringify({ list, pairs })
  assert.doesNotMatch(json, /"(?:childDrawingNo|childVersion|childName|sourceVersion|spec|pathKey|designQty|designUnit|totalQuantity|sourceFingerprint|material)"\s*:/)
  for (const item of materials) {
    for (const value of [item.name, item.priorName, item.code, item.priorSpec, item.spec, item.id, item.material, item.priorMaterial]) {
      assert.ok(!json.includes(value), 'Raw material value in snapshot response')
    }
  }
  return { list, pairs, received }
}

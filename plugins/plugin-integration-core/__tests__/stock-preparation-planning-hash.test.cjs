'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { hashPlanningRevision } = require('../lib/stock-preparation-planning-hash.cjs')
const { dryRunStockPreparationAction, applyStockPreparationAction, __internals } = require('../lib/stock-preparation-table-actions.cjs')
const { stableFingerprint } = require('../lib/stock-preparation-conflict-planner.cjs').__internals
const K = require('./support/stock-preparation-project-write-lock-kit.cjs')

const { hashJson, stableStringify, canonicalHashOrder } = __internals

test('planning digests match the synchronous serializer at row boundaries', async () => {
  const cells = [undefined, null, false, [], { text: '材料😀', empty: [], nested: [undefined, { x: -0 }] }, NaN, Infinity]
  for (const size of [0, 1, 127, 128, 129, 255, 256, 257, 999, 1000, 1001]) {
    const rows = Array.from({ length: size }, (_, i) => ({ key: i % 5, data: cells[i % cells.length] }))
    const sorted = canonicalHashOrder(rows, (row) => row.key)
    const sparse = rows.slice()
    if (size > 128) delete sparse[128]
    for (const input of [{ rows: sorted }, { expansion: { errors: [], rows: sparse, rowErrors: undefined }, existingRows: sorted }]) {
      let pauses = 0
      const digest = await hashPlanningRevision(input, stableStringify, async () => { pauses++ })
      assert.equal(digest, hashJson(input))
      assert.equal(pauses, Math.max(0, Math.ceil(size / 128) - 1) * (input.expansion ? 2 : 1))
    }
  }
})

test('a refused turn stops before the next block is serialized', async () => {
  let read = false
  const rows = [...Array(128).fill(null), {
    get value() {
      read = true
      return 1
    },
  }]
  const refusal = new Error('cancelled')
  await assert.rejects(hashPlanningRevision({ rows }, stableStringify, async () => { throw refusal }), refusal)
  assert.equal(read, false)
})

function history(length) {
  const existing = Array.from({ length }, (_, i) => ({
    sheetId: K.GOLDEN_SHEET_ID, data: { projectNo: K.GOLDEN_PROJECT_NO, active: false, idempotencyKey: 'old' + i },
  }))
  return K.createRecordsApi({ existing }).recordsApi
}

test('both scalar previews and recomputations yield only above one page', async () => {
  for (const length of [999, 1000, 1001]) {
    const recordsApi = history(length)
    const query = recordsApi.queryRecords
    let current
    recordsApi.queryRecords = async (request) => {
      const page = await query(request)
      if (request.filters.projectNo && !request.offset) {
        const probe = { turns: 0 }
        current = probe
        const tick = () => {
          if (probe !== current) return
          probe.turns += 1
          if (probe.turns < 10) setImmediate(tick)
        }
        setImmediate(tick)
      }
      return page
    }
    const env = K.createLibWriteLockHarness()
    const input = {
      action: K.goldenAction(), parameters: { projectNo: K.GOLDEN_PROJECT_NO }, recordsApi,
      sourceAdapter: K.createSourceAdapter(K.goldenPlmData()).adapter, tokenStore: K.createConsumableStorage(),
    }
    const preview = await env.wrapDryRun(dryRunStockPreparationAction)(input)
    // Two phase boundaries plus seven boundaries inside 1,001 existing rows.
    assert.equal(current.turns, length === 1001 ? 9 : 0)
    current = null
    const result = await env.wrapApply(applyStockPreparationAction)({
      ...input, dryRunToken: preview.dryRunToken, permission: 'write', sandboxPolicy: K.SANDBOX_POLICY,
    })
    assert.equal(result.status, 'succeeded')
    assert.equal(current.turns, length === 1001 ? 9 : 0)
    current = null
  }
})

test('a multi-page confirmation reads the original version and binds the resolved version', async () => {
  const projectNo = K.GOLDEN_PROJECT_NO
  const source = K.goldenPlmData()
  source.DN_PDM_OrderDetailInfo = ['2', '3'].map((quantity, i) => ({
    order_id: 'SWL-ORDER-1', part_id: 'SWL-PART-A', quantity, sort_id: String(10 + i),
  }))
  source.DN_PDM_BomHeadInfo = []
  source.DN_PDM_BomDetailsInfo = []
  const tokenStore = K.createConsumableStorage()
  const reviews = []
  const fingerprint = stableFingerprint(JSON.stringify({
    projectNo, componentSourceId: 'SWL-PART-A', parentSourceId: null, path: ['SWL-PART-A'],
  }))
  const result = await dryRunStockPreparationAction({
    action: K.goldenAction(), parameters: { projectNo }, sourceAdapter: K.createSourceAdapter(source).adapter,
    recordsApi: history(1001), tokenStore,
    plannedAt: K.GOLDEN_PLANNED_AT, runId: K.GOLDEN_RUN_ID,
    confirmationDecisionResolver: async ({ sourceRevision }) => {
      reviews.push(sourceRevision)
      return { policies: [{ fingerprint, policy: 'keep_multiple_rows' }] }
    },
  })
  // Frozen from the synchronous planner with this synthetic fixture.
  assert.deepEqual(reviews, ['05b96d4cd5623722a10b85b7a50bdc0bb55c6c92a3a371273ccc0275a29ead37'])
  assert.equal(result.revision, '1921680002ea1df3e19e929be5889e0e2ebbe432faa365488b41cd048566dcfb')
  assert.equal(result.counts.add, 2)
  assert.equal(tokenStore.map.size, 1)
  assert.equal(tokenStore.map.values().next().value.revision, result.revision)
})

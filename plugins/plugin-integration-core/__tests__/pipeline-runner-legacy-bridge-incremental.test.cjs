'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createBridgeAgentReadonlyAdapterFactory } = require('../lib/adapters/bridge-agent-readonly-adapter.cjs')
const { createDataSourceSqlReadonlySourceAdapterFactory } = require('../lib/adapters/data-source-sql-readonly-source-adapter.cjs')
const { createAdapterRegistry, createUpsertResult } = require('../lib/contracts.cjs')
const { createPipelineRunner } = require('../lib/pipeline-runner.cjs')
const { normalizePipelineInput } = require('../lib/pipelines.cjs')
const { createRunLogger } = require('../lib/run-log.cjs')

const BRIDGE = 'bridge:legacy-sql-readonly'
const SQL = 'data-source:sql-readonly'
const oldWatermark = Object.freeze({ pipelineId: 'pipe', type: 'monotonic_id', value: '7' })

function pendingFeedback() {
  const hex = (text) => Buffer.from(text).toString('hex')
  return {
    id: 'letter', status: 'open', errorCode: 'ERP_FEEDBACK_PENDING', idempotencyKey: '7',
    sourcePayload: {
      erpFeedbackPending: true,
      targetHex: hex(JSON.stringify(['project', 'items', 'id'])),
      update: { keyHex: hex('7'), fields: { erpSyncStatus: 'success' } },
    },
  }
}

function harness({ mode, kind = BRIDGE, watermark = null, pending = false } = {}) {
  const pipeline = normalizePipelineInput({
    id: 'pipe', name: 'test', tenantId: 'tenant', createdBy: 'owner', status: 'active',
    sourceSystemId: 'source', sourceObject: 'items', targetSystemId: 'target', targetObject: 'items',
    ...(mode ? { mode } : {}),
    options: { batchSize: 20, watermark: { type: 'monotonic_id', field: 'id' } },
    idempotencyKeyFields: ['id'],
    fieldMappings: [{ sourceField: 'id', targetField: 'id' }],
  })
  const source = kind === BRIDGE
    ? { kind, credentials: { sharedSecret: 'synthetic' } }
    : { kind, config: { dataSourceId: 'db' } }
  const systems = {
    source: { id: 'source', role: 'source', ...source },
    target: { id: 'target', role: 'target', kind: 'memory' },
  }
  const calls = []
  const runs = []
  const target = new Map()
  const writes = []
  const rows = kind === BRIDGE ? Array.from({ length: 19 }, (_, i) => ({ id: i + 1 })) : []
  const fetchImpl = async (_url, init) => {
    calls.push('http')
    const { limit } = JSON.parse(init.body)
    return { ok: true, async text() { return JSON.stringify({ records: rows.slice(0, limit), limit, done: true }) } }
  }
  const dataSources = {
    test() {}, getSchema() {}, getTableInfo() {},
    async select(_id, _object, { where }) {
      calls.push('select')
      return { data: rows.filter((row) => row.id > Number(where?.id?.$gt ?? 0)) }
    },
  }
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter(BRIDGE, createBridgeAgentReadonlyAdapterFactory({ fetchImpl }))
    .registerAdapter(SQL, createDataSourceSqlReadonlySourceAdapterFactory({ context: { api: { dataSources } } }))
    .registerAdapter('memory', () => ({
      testConnection() {}, listObjects() {}, getSchema() {}, read() {},
      async upsert({ records }) {
        calls.push('upsert')
        const before = target.size
        for (const record of records) target.set(record._integration_idempotency_key, record.id)
        const written = target.size - before
        return createUpsertResult({ written, skipped: records.length - written })
      },
    }))
  const pipelineRegistry = {
    async getPipeline() { return pipeline },
    async createPipelineRun(input) {
      const run = { ...input, id: String(runs.length + 1) }
      runs.push(run)
      return run
    },
    async updatePipelineRun(input) { return Object.assign(runs.at(-1), input) },
  }
  async function save(input) {
    calls.push('saveWatermark')
    writes.push(input.value)
    watermark = input
  }
  const runner = createPipelineRunner({
    pipelineRegistry,
    runLogger: createRunLogger({ pipelineRegistry }),
    externalSystemRegistry: {
      async getExternalSystem({ id }) { return systems[id] },
      async getExternalSystemForAdapter({ id }) { return systems[id] },
    },
    adapterRegistry,
    deadLetterStore: {
      async createDeadLetter() { assert.fail('unexpected dead letter') },
      async listDeadLetters() {
        calls.push('listPending')
        return pending ? [pendingFeedback()] : []
      },
      async markReplayed() { pending = false },
      async markDiscarded() { pending = false },
    },
    erpFeedbackWriter: {
      async writeBack() { calls.push('feedback'); return {} },
      async writePending() { calls.push('resend'); return { writtenKeys: ['7'] } },
    },
    watermarkStore: {
      async getWatermark() { calls.push('getWatermark'); return watermark },
      advanceWatermark: save,
      setWatermark: save,
    },
  })
  const run = (input = {}) => runner.runPipeline(
    { tenantId: pipeline.tenantId, pipelineId: pipeline.id, ...input },
    { checkpoint() { calls.push('checkpoint') } },
  )
  return { run, pipeline, calls, runs, target, rows, writes, get watermark() { return watermark } }
}

async function assertUnsupported(h, input) {
  const error = await h.run(input).then(() => null, (caught) => caught)
  assert.deepEqual(h.calls, [], 'no watermark access, checkpoint, feedback, source request or target write')
  assert.equal(h.runs.length, 1)
  assert.equal(h.runs[0].mode, 'incremental')
  assert.equal(h.runs[0].status, 'failed')
  assert.equal(h.runs[0].details.watermarkAdvanced, false)
  assert.ok(error)
  assert.equal(error.failureStage, 'read')
  assert.match(error.details.cause, /^SOURCE_INCREMENTAL_UNSUPPORTED: .*pipeline.*full/i)
  assert.equal(h.runs[0].errorSummary, error.details.cause)
}

test('the first incremental bridge run fails before reading', async () => {
  await assertUnsupported(harness({ mode: 'incremental' }))
})

test('an incremental refusal leaves pending feedback for a full run', async () => {
  const h = harness({ mode: 'incremental', watermark: oldWatermark, pending: true })
  await assertUnsupported(h)
  assert.equal(h.watermark, oldWatermark)
  const { run } = await h.run({ mode: 'full' })
  assert.equal(run.status, 'succeeded')
  assert.equal(h.calls.filter((call) => call === 'resend').length, 1)
  assert.equal(run.details.watermarkAdvanced, false)
})

test('an incremental override fails on a full pipeline', async () => {
  await assertUnsupported(harness({ mode: 'full' }), { mode: 'incremental' })
})

test('an omitted pipeline mode defaults to incremental', async () => {
  const h = harness()
  assert.equal(h.pipeline.mode, 'incremental')
  await assertUnsupported(h)
})

test('two full bridge runs read 19 rows each and leave the old watermark intact', async () => {
  const h = harness({ mode: 'full', watermark: oldWatermark })
  for (const added of [19, 0]) {
    const { run } = await h.run()
    assert.equal(run.status, 'succeeded')
    assert.equal(run.rowsRead, 19)
    assert.equal(run.rowsWritten, added)
    assert.equal(h.target.size, 19)
    assert.equal(run.details.watermarkAdvanced, false)
    assert.deepEqual(h.writes, [])
    assert.equal(h.watermark, oldWatermark)
  }
  assert.equal(h.calls.filter((call) => call === 'http').length, 2)
})

test('a manual bridge run never creates a watermark', async () => {
  const h = harness({ mode: 'manual' })
  const { run } = await h.run()
  assert.equal(run.rowsWritten, 19)
  assert.equal(run.details.watermarkAdvanced, false)
  assert.deepEqual(h.writes, [])
})

test('SQL reads only new rows and advances the watermark twice', async () => {
  const h = harness({ kind: SQL, mode: 'incremental' })
  for (const id of [1, 2]) {
    h.rows.push({ id })
    const { run } = await h.run()
    assert.equal(run.status, 'succeeded')
    assert.equal(run.rowsRead, 1)
    assert.equal(run.rowsWritten, 1)
    assert.equal(run.details.watermarkAdvanced, true)
    assert.equal(h.watermark.value, String(id))
  }
  assert.deepEqual([...h.target.values()], [1, 2])
  assert.deepEqual(h.writes, ['1', '2'])
})

test('an incremental bridge preview still reads a sample', async () => {
  const h = harness({ mode: 'incremental' })
  const { run, preview } = await h.run({ dryRun: true, sampleLimit: 3 })
  assert.equal(run.status, 'succeeded')
  assert.equal(preview.records.length, 3)
  assert.deepEqual(h.calls, ['getWatermark', 'checkpoint', 'http'])
  assert.equal(run.details.watermarkAdvanced, false)
})

test('a preview with a stored watermark still reaches the bridge validation', async () => {
  const h = harness({ mode: 'incremental', watermark: oldWatermark })
  await assert.rejects(h.run({ dryRun: true }), (error) => /does not support watermarks/.test(error.details.cause))
  assert.deepEqual(h.calls, ['getWatermark', 'checkpoint'])
})

test('supplied rows bypass the bridge and never advance its watermark', async () => {
  const h = harness({ mode: 'incremental', watermark: oldWatermark })
  const { run } = await h.run({ sourceRecords: [{ id: 42 }] })
  assert.equal(run.status, 'succeeded')
  assert.deepEqual([...h.target.values()], [42])
  assert.equal(h.calls.includes('http'), false)
  assert.equal(run.details.watermarkAdvanced, false)
  assert.deepEqual(h.writes, [])
  assert.equal(h.watermark, oldWatermark)
})

'use strict'

// A live run must not report success, write a page, or move the watermark when it cannot show that
// the source was read to its end. Synthetic rows only: real runner, real source adapters, fake
// transports, in-memory target.

const assert = require('node:assert/strict')
const { createAdapterRegistry, createReadResult, createUpsertResult } = require('../lib/contracts.cjs')
const { createPipelineRunner } = require('../lib/pipeline-runner.cjs')
const { createBridgeAgentReadonlyAdapter } = require('../lib/adapters/bridge-agent-readonly-adapter.cjs')
const { createHttpAdapter } = require('../lib/adapters/http-adapter.cjs')
const { createK3WiseSqlServerChannel } = require('../lib/adapters/k3-wise-sqlserver-channel.cjs')
const { createK3WiseSqlServerReadOnlyExecutor } = require('../lib/adapters/k3-wise-sqlserver-executor.cjs')
const { createYuantusPlmWrapperAdapter } = require('../lib/adapters/plm-yuantus-wrapper.cjs')

const rowsOf = (count) => Array.from({ length: count }, (_, i) => ({
  code: `C-${i}`,
  updatedAt: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
}))

function harness({ read, batchSize, mode = 'full', watermark = true, keyField = 'code', maxPages }) {
  const target = new Map()
  const saved = []
  const runs = []
  const calls = { read: 0, upsert: 0, feedback: 0 }
  const pipeline = {
    id: 'pipe_1', tenantId: 'tenant_1', workspaceId: null, projectId: 'project_1',
    sourceSystemId: 'source_1', sourceObject: 'materials', targetSystemId: 'target_1', targetObject: 'T',
    mode, status: 'active', idempotencyKeyFields: [keyField],
    options: {
      batchSize,
      ...(maxPages ? { maxPages } : {}),
      ...(watermark ? { watermark: { type: 'updated_at', field: 'updatedAt', tiebreaker: 'code' } } : {}),
    },
    fieldMappings: [{ sourceField: keyField, targetField: 'code', validation: [{ type: 'required' }] }],
  }
  const systems = {
    source_1: { id: 'source_1', name: 's', kind: 'mock-source', role: 'source', config: {} },
    target_1: { id: 'target_1', name: 't', kind: 'mock-target', role: 'target', config: {} },
  }
  const base = {
    async testConnection() { return { ok: true } },
    async listObjects() { return [] },
    async getSchema() { return { fields: [] } },
  }
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter('mock-source', () => ({
      ...base,
      async read(input) { calls.read += 1; return read(input) },
      async upsert() { throw new Error('source upsert') },
    }))
    .registerAdapter('mock-target', () => ({
      ...base,
      async read() { return createReadResult({ records: [] }) },
      async upsert({ records }) {
        calls.upsert += 1
        let written = 0
        for (const record of records) {
          if (target.has(record._integration_idempotency_key)) continue
          target.set(record._integration_idempotency_key, record)
          written += 1
        }
        return createUpsertResult({ written, skipped: records.length - written })
      },
    }))
  const runner = createPipelineRunner({
    pipelineRegistry: {
      async getPipeline() { return pipeline },
    },
    externalSystemRegistry: {
      async getExternalSystem({ id }) { return systems[id] },
      async getExternalSystemForAdapter({ id }) { return systems[id] },
    },
    adapterRegistry,
    deadLetterStore: { async createDeadLetter() { throw new Error('no dead letter expected') } },
    watermarkStore: {
      async getWatermark() { return null },
      async setWatermark(input) { saved.push(input) },
    },
    runLogger: {
      async startRun() { return { id: 'run_1', details: {} } },
      async finishRun(run, metrics, status, extra) {
        const done = { ...run, status, metrics: { ...metrics }, ...extra }
        runs.push(done)
        return done
      },
    },
    erpFeedbackWriter: { async writeBack() { calls.feedback += 1; return {} } },
    clock: () => 0,
  })
  const run = (input = {}) => runner.runPipeline({ tenantId: 'tenant_1', workspaceId: null, pipelineId: 'pipe_1', ...input })
  return { run, target, saved, runs, calls }
}

async function assertComplete(label, options, rows) {
  const h = harness(options)
  const result = await h.run()
  assert.equal(result.run.status, 'succeeded', label)
  assert.equal(h.target.size, rows, `${label}: every row written`)
  return h
}

async function assertRefused(label, options, { written = 0, upserts = 0, counts } = {}) {
  const h = harness(options)
  const error = await h.run().then(() => null, (caught) => caught)
  assert.ok(error, `${label}: the run must fail`)
  assert.match(error.details.cause, /^SOURCE_READ_INCOMPLETE: /, label)
  if (counts) assert.match(error.details.cause, counts, label)
  assert.doesNotMatch(error.details.cause, /C-\d/, `${label}: no row values in the message`)
  assert.equal(h.runs.at(-1).status, 'failed', label)
  assert.equal(h.target.size, written, `${label}: rows written`)
  assert.equal(h.calls.upsert, upserts, `${label}: target calls`)
  assert.equal(h.calls.feedback, upserts, `${label}: feedback calls`)
  assert.equal(h.saved.length, 0, `${label}: watermark untouched`)
  return h
}

function bridge(total, { limit, legacy = false, reply = {} }) {
  const adapter = createBridgeAgentReadonlyAdapter({
    system: {
      id: 'b', name: 'b', kind: 'bridge:legacy-sql-readonly', role: 'source',
      config: { baseUrl: 'http://127.0.0.1:19091/', maxLimit: limit },
      credentials: { sharedSecret: 'synthetic' },
    },
    fetchImpl: async (_url, init) => {
      const asked = JSON.parse(init.body).limit
      const records = rowsOf(total).slice(0, asked)
      const hasMore = total > asked
      const body = { records, limit: asked, ...(legacy ? { done: true } : { hasMore, done: !hasMore }), ...reply }
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, async text() { return JSON.stringify(body) }, async json() { return body } }
    },
  })
  return (input) => adapter.read(input)
}

function k3(total) {
  class Request {
    input() { return this }
    async query(sql) { return { recordset: rowsOf(total).slice(0, Number(/TOP (\d+)/.exec(sql)[1])), rowsAffected: [] } }
  }
  const driver = { ConnectionPool: class { async connect() { return this } request() { return new Request() } async close() {} } }
  const channel = createK3WiseSqlServerChannel({
    system: {
      id: 'k', name: 'k', kind: 'erp:k3-wise-sqlserver', role: 'source',
      credentials: { username: 'u', password: 'synthetic' },
      config: {
        server: 's', database: 'd', allowedTables: ['dbo.t_ICItem'],
        objects: { materials: { table: 'dbo.t_ICItem', operations: ['read'], keyField: 'code' } },
      },
    },
    queryExecutor: createK3WiseSqlServerReadOnlyExecutor({ driver }),
  })
  return (input) => channel.read(input)
}

function http(respond, object = {}) {
  const adapter = createHttpAdapter({
    system: {
      id: 'h', name: 'h', kind: 'http', role: 'source',
      config: { baseUrl: 'https://source.example.test', objects: { materials: { path: '/m', recordsPath: 'items', ...object } } },
    },
    fetchImpl: async (url) => {
      const query = new URL(url).searchParams
      const body = respond({ limit: Number(query.get('limit')), cursor: query.get('cursor') || null })
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, async text() { return JSON.stringify(body) }, async json() { return body } }
    },
  })
  return (input) => adapter.read(input)
}

const pages = (list) => { let i = 0; return async () => createReadResult(list[Math.min(i++, list.length - 1)]) }

const tests = {
  // R01-R06
  async 'bridge with lookahead: L-1 and L complete, L+1 refused'() {
    for (const limit of [20, 500]) {
      await assertComplete(`${limit}-1`, { read: bridge(limit - 1, { limit }), batchSize: 1000 }, limit - 1)
      await assertComplete(`${limit}`, { read: bridge(limit, { limit }), batchSize: 1000 }, limit)
      await assertRefused(`${limit}+1`, { read: bridge(limit + 1, { limit }), batchSize: 1000 },
        { counts: new RegExp(`page 1, rows ${limit}, limit ${limit}\\b`) })
    }
  },
  // R07, R20: an old bridge always says done
  async 'old bridge: a full page is refused with or without a watermark, a short one is complete'() {
    await assertRefused('R07', { read: bridge(21, { limit: 20, legacy: true }), batchSize: 1000 })
    await assertRefused('R20', { read: bridge(501, { limit: 500, legacy: true }), batchSize: 1000, watermark: false })
    await assertComplete('short', { read: bridge(19, { limit: 20, legacy: true }), batchSize: 1000 }, 19)
  },
  // R08: refused by the adapter itself, before this rule
  async 'bridge that does not confirm its limit writes nothing'() {
    for (const limit of [19, undefined]) {
      const h = harness({ read: bridge(21, { limit: 20, reply: { limit } }), batchSize: 1000 })
      await assert.rejects(h.run())
      assert.equal(h.calls.upsert, 0)
      assert.equal(h.saved.length, 0)
    }
  },
  // R09
  async 'cursor pages are read to the real end'() {
    const rows = rowsOf(3)
    const h = await assertComplete('R09', {
      batchSize: 2,
      read: pages([{ records: rows.slice(0, 2), nextCursor: 'p2', done: false }, { records: rows.slice(2), done: true }]),
    }, 3)
    assert.equal(h.calls.read, 2)
    assert.equal(h.saved.length, 1)
    // A full last page needs the same proof as a full first one: a lost cursor looks just like the end.
    const four = rowsOf(4)
    await assertComplete('full last page, end stated', {
      batchSize: 2,
      read: pages([{ records: four.slice(0, 2), nextCursor: 'p2' }, { records: four.slice(2), metadata: { hasMore: false } }]),
    }, 4)
    await assertRefused('full second page, no statement', {
      batchSize: 2,
      read: pages([{ records: four.slice(0, 2), nextCursor: 'p2' }, { records: four.slice(2) }]),
    }, { written: 2, upserts: 1 })
  },
  // R10
  async 'a repeated cursor is refused before its page is written, and a retry adds nothing twice'() {
    const rows = rowsOf(4)
    const read = async ({ cursor }) => createReadResult({ records: cursor ? rows.slice(2) : rows.slice(0, 2), nextCursor: 'same', done: false })
    const h = await assertRefused('R10', { batchSize: 2, read }, { written: 2, upserts: 1, counts: /page 2, rows 2, limit 2\b/ })
    await assert.rejects(h.run())
    assert.equal(h.target.size, 2)
    assert.equal(h.saved.length, 0)
  },
  async 'cursors that go round in a circle are refused'() {
    let n = 0
    await assertRefused('A B A', {
      batchSize: 1,
      read: async () => { n += 1; return createReadResult({ records: [rowsOf(9)[n]], nextCursor: ['A', 'B', 'A'][n - 1], done: false }) },
    }, { written: 2, upserts: 2 })
  },
  async 'a cursor that differs only by blanks is the same cursor'() {
    let n = 0
    await assertRefused('blanks', {
      batchSize: 1,
      read: async () => { n += 1; return createReadResult({ records: [rowsOf(9)[n]], nextCursor: ['X', ' X '][n - 1], done: false }) },
    }, { written: 1, upserts: 1 })
  },
  async 'a refused page is not even transformed, and sampleLimit does not switch the check off in a live run'() {
    // A row that fails validation would leave a dead letter; this harness throws on any dead letter.
    const bad = rowsOf(20).map((row) => ({ ...row, code: '' }))
    await assertRefused('before transform', { batchSize: 20, read: pages([{ records: bad, done: true }]) })
    const h = harness({ batchSize: 20, read: k3(21) })
    await assert.rejects(h.run({ sampleLimit: 3 }), (error) => /SOURCE_READ_INCOMPLETE/.test(error.details.cause))
    assert.equal(h.calls.upsert, 0)
  },
  async 'a page that returns the cursor the run started from is refused'() {
    const h = harness({ batchSize: 2, read: async () => createReadResult({ records: rowsOf(2), nextCursor: 'start', done: false }) })
    await assert.rejects(h.run({ cursor: 'start' }), (error) => /SOURCE_READ_INCOMPLETE/.test(error.details.cause))
    assert.equal(h.calls.upsert, 0)
    // A supplied start cursor is not evidence that the source pages: K3 ignores it.
    const ignored = harness({ batchSize: 20, read: k3(21) })
    await assert.rejects(ignored.run({ cursor: 'start' }), (error) => /SOURCE_READ_INCOMPLETE/.test(error.details.cause))
    assert.equal(ignored.calls.upsert, 0)
  },
  // R11, R12
  async 'unfinished or contradictory signals are refused'() {
    const records = rowsOf(1)
    await assertRefused('R11 no cursor', { batchSize: 20, read: pages([{ records, done: false }]) })
    await assertRefused('blank cursor', { batchSize: 20, read: pages([{ records, done: false, nextCursor: '  ' }]) })
    await assertRefused('R12', { batchSize: 20, read: bridge(20, { limit: 20, reply: { hasMore: true, done: true } }) })
    await assertRefused('hasMore with a cursor but done', { batchSize: 20, read: pages([{ records, done: true, nextCursor: 'x', metadata: { hasMore: true } }]) })
    for (const limit of [0, 21, '20', null]) {
      await assertRefused(`reported limit ${limit}`, { batchSize: 20, read: pages([{ records, done: true, metadata: { limit } }]) })
    }
    await assertRefused('more rows than the reported limit', { batchSize: 20, read: pages([{ records: rowsOf(3), done: true, metadata: { limit: 2, hasMore: false } }]) })
  },
  // R13
  async 'a sampled preview still works and changes nothing'() {
    for (const read of [bridge(21, { limit: 20 }), k3(21)]) {
      const h = harness({ read, batchSize: 20 })
      const result = await h.run({ dryRun: true, sampleLimit: 3 })
      assert.equal(result.preview.records.length, 3)
      assert.equal(h.calls.upsert + h.calls.feedback + h.saved.length, 0)
    }
  },
  async 'K3 SQL Server always says done, so only a short page is complete'() {
    for (const mode of ['full', 'manual', 'incremental']) {
      await assertComplete(`K3 19 ${mode}`, { read: k3(19), batchSize: 20, mode }, 19)
      await assertRefused(`K3 20 ${mode}`, { read: k3(20), batchSize: 20, mode })
      await assertRefused(`K3 21 ${mode}`, { read: k3(21), batchSize: 20, mode })
    }
  },
  async 'HTTP: a full page needs the end stated by the source'() {
    const items = rowsOf(20)
    await assertComplete('short, no paging', { batchSize: 20, read: http(() => ({ items: items.slice(1) })) }, 19)
    await assertRefused('full, no paging', { batchSize: 20, read: http(() => ({ items })) })
    await assertRefused('limit ignored', { batchSize: 10, read: http(() => ({ items })) })
    await assertComplete('null cursor', { batchSize: 20, read: http(() => ({ items, nextCursor: null })) }, 20)
    await assertComplete('empty cursor', { batchSize: 20, read: http(() => ({ items, nextCursor: '' })) }, 20)
    await assertComplete('done flag', { batchSize: 20, read: http(() => ({ items, end: true }), { donePath: 'end' }) }, 20)
    await assertRefused('not done, no cursor', { batchSize: 20, read: http(() => ({ items, end: false }), { donePath: 'end' }) })
    await assertComplete('cursor omitted on a short last page', {
      batchSize: 15,
      read: http(({ cursor }) => (cursor ? { items: items.slice(15) } : { items: items.slice(0, 15), nextCursor: 'p2' })),
    }, 20)
    await assertRefused('cursor omitted on a full page', {
      batchSize: 10,
      read: http(({ cursor }) => (cursor ? { items: items.slice(10) } : { items: items.slice(0, 10), nextCursor: 'p2' })),
    }, { written: 10, upserts: 1 })
  },
  async 'HTTP: end flags are read strictly and a stated rest is believed'() {
    const items = rowsOf(3)
    const byCursor = (first, second) => http(({ cursor }) => (cursor ? second : first), { donePath: 'end' })
    for (const end of [false, 'false', 'False', '0', 0, 'N', null, undefined, 'maybe']) {
      await assertComplete(`goes on after end=${end}`, {
        batchSize: 20, read: byCursor({ items: items.slice(0, 1), end, nextCursor: 'b' }, { items: items.slice(1), end: true }),
      }, 3)
      await assertRefused(`no cursor, end=${end}`, { batchSize: 20, read: http(() => ({ items, end }), { donePath: 'end' }) })
    }
    for (const end of [true, 'true', 'TRUE', 1, '1', 'Y']) {
      await assertComplete(`end=${end}`, { batchSize: 3, read: http(() => ({ items, end }), { donePath: 'end' }) }, 3)
    }
    for (const hasMore of [false, 'false', 0]) await assertComplete(`hasMore=${hasMore}`, { batchSize: 3, read: http(() => ({ items, hasMore })) }, 3)
    await assertRefused('hasMore as text', { batchSize: 3, read: http(() => ({ items, hasMore: 'true', nextCursor: null })) })
    await assertRefused('unknown hasMore', { batchSize: 3, read: http(() => ({ items, hasMore: 'maybe' })) })
    await assertRefused('hasMore, no cursor', { batchSize: 20, read: http(() => ({ items, hasMore: true })) })
    await assertRefused('hasMore, null cursor', { batchSize: 3, read: http(() => ({ items, hasMore: true, nextCursor: null })) })
    await assertRefused('hasMore against end', { batchSize: 20, read: http(() => ({ items, hasMore: true, end: true }), { donePath: 'end' }) })
  },
  async 'a reply without a record list is not an empty source'() {
    const items = rowsOf(4)
    await assertRefused('HTTP first page', { batchSize: 2, read: http(() => ({ data: items })) })
    await assertRefused('HTTP second page', {
      batchSize: 2,
      read: http(({ cursor }) => (cursor ? { data: items.slice(2) } : { items: items.slice(0, 2), nextCursor: 'b' })),
    }, { written: 2, upserts: 1 })
    await assertRefused('HTTP empty body, no recordsPath', {
      batchSize: 1,
      read: http(({ cursor }) => (cursor ? null : [{ ...items[0], next: 'b' }]), { recordsPath: undefined, nextCursorPath: '0.next' }),
    }, { written: 1, upserts: 1 })
    for (const empty of [[], null]) await assertComplete('HTTP empty', { batchSize: 2, read: http(() => ({ items: empty })) }, 0)
    for (const records of [null, undefined, {}]) {
      const h = harness({ read: bridge(3, { limit: 20, reply: { records } }), batchSize: 20 })
      await assert.rejects(h.run(), (error) => /record list/.test(error.details.cause))
      assert.equal(h.calls.upsert + h.saved.length, 0)
    }
  },
  async 'Yuantus BOM tree: a last page that is exactly full is complete'() {
    const tree = { id: 'P', code: 'P', children: rowsOf(4).map((row, i) => ({ id: row.code, code: row.code, quantity: 1, sequence: i + 1, children: [] })) }
    let reply = {}
    const adapter = createYuantusPlmWrapperAdapter({
      system: { id: 'y', name: 'y', kind: 'plm:yuantus-wrapper', role: 'source', config: { defaultProductId: 'P' } },
      plmClient: { async getProductBOM() { return { data: [tree], ...reply } }, async getProducts() { return { data: [] } } },
    })
    const all = await adapter.read({ object: 'bom', limit: 100 })
    assert.ok(all.records.length > 1)
    const keyField = Object.keys(all.records[0]).find((key) => new Set(all.records.map((row) => row[key])).size === all.records.length)
    const options = { batchSize: all.records.length, read: (input) => adapter.read({ ...input, object: 'bom' }), keyField, watermark: false }
    await assertComplete('tree', options, all.records.length)
    for (const hasMore of [false, 'false']) {
      reply = { metadata: { hasMore, cursor: '1' } }
      await assertComplete('tree with echoed cursor', options, all.records.length)
    }
    for (const metadata of [{ hasMore: true }, { hasMore: 'true' }, { hasMore: 1 }, { nextCursor: 'more' }]) {
      reply = { metadata }
      await assertRefused('tree with more upstream', { ...options, batchSize: 100 })
    }
    for (reply of [
      { metadata: { hasMore: false, nextCursor: 'more' } },
      { metadata: { hasMore: false, next_cursor: 'more' } },
      { metadata: { hasMore: false, cursor: '1' }, nextCursor: 'more' },
      { metadata: { hasMore: false }, pagination: { nextCursor: 'more' } },
    ]) {
      await assertRefused('next cursor despite hasMore=false', { ...options, batchSize: 100 })
    }
  },
  async 'supplied records are not judged as a page, and maxPages still ends as partial'() {
    const supplied = harness({ batchSize: 1, read: async () => { throw new Error('must not read') } })
    assert.equal((await supplied.run({ sourceRecords: rowsOf(1) })).run.status, 'succeeded')
    let n = 0
    const endless = harness({ batchSize: 1, maxPages: 2, read: async () => createReadResult({ records: [rowsOf(9)[n]], nextCursor: `c${n++}` }) })
    assert.equal((await endless.run()).run.status, 'partial')
    assert.equal(endless.saved.length, 0)
  },
}

async function main() {
  let failed = 0
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test()
      console.log(`ok - ${name}`)
    } catch (error) {
      failed += 1
      console.error(`not ok - ${name}\n  ${error && error.stack}`)
    }
  }
  if (failed > 0) throw new Error(`${failed} of ${Object.keys(tests).length} failed`)
  console.log('✓ pipeline-runner-incomplete-read')
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})

'use strict'

const assert = require('node:assert/strict')
const { runFailClosedSuite } = require('./support/fail-closed-suite-runner.cjs')
const { sheetReadPort } = require('./support/sheet-read-authority-kit.cjs')
const { createAdapterRegistry } = require('../lib/contracts.cjs')
const { createExternalSystemRegistry } = require('../lib/external-systems.cjs')
const { createIntegrationTemplateRegistry } = require('../lib/integration-templates.cjs')
const { createPipelineRegistry } = require('../lib/pipelines.cjs')
const { createPipelineRunner } = require('../lib/pipeline-runner.cjs')
const { createMetaSheetStagingSourceAdapterFactory } = require('../lib/adapters/metasheet-staging-source-adapter.cjs')
const { createMetaSheetMultitableTargetAdapterFactory, createMetaSheetMultitableWriteSource } = require('../lib/adapters/metasheet-multitable-target-adapter.cjs')
const { createMultitableFeedbackWriter } = require('../lib/erp-feedback.cjs')

const tests = []
const test = (name, fn) => tests.push([name, fn])
const refused = { code: 'CROSS_ORG_REFERENCE', status: 422 }

function fixture(foreign, strict = true) {
  const effects = []
  const sheetAuthority = {
    requiresOrganization: strict,
    async assertSheetsInOrganization({ tenantId, sheetIds }) {
      assert.equal(strict, true, 'compatibility makes no organization check')
      if (tenantId !== 'A' || sheetIds.some(id => !['src-A', 'dst-A'].includes(id))) {
        throw Object.assign(new Error('sheet unavailable'), refused)
      }
    },
  }
  const context = {
    // What the requester may read is another check, and always yes here: this file is about whose sheet it is.
    services: { multitableSheetOrgAuthority: sheetAuthority, multitableSheetReadAuthority: sheetReadPort({ readableFieldIds: ['code'] }) },
    api: { multitable: {
      records: {
        async queryRecords({ sheetId }) { effects.push(['read', sheetId]); return [{ id: 'item', data: { code: 'one' } }] },
        async createRecord({ sheetId }) { effects.push(['create', sheetId]); return { id: 'created' } },
        async patchRecord({ sheetId }) { effects.push(['update', sheetId]); return { id: 'updated' } },
      },
      provisioning: { async findObjectSheet() { return { id: 'dst-B' } } },
    } },
  }
  const src = { id: 'src', tenantId: 'A', role: 'source', kind: 'metasheet:staging', name: 'Source', status: 'active',
    config: { targets: [{ id: 'items', sheetId: foreign === 'source' ? 'src-B' : 'src-A', fields: ['code'] }] } }
  const dst = { id: 'dst', tenantId: 'A', role: 'target', kind: 'metasheet:multitable', name: 'Target', status: 'active',
    config: { objects: { items: { sheetId: foreign === 'target' ? 'dst-B' : 'dst-A', fields: ['code'], mode: 'append' } } } }
  const systems = { src, dst }
  const pipeline = {
    id: 'sync', tenantId: 'A', name: 'Sync', status: 'active', mode: 'manual', createdBy: 'admin',
    sourceSystemId: 'src', targetSystemId: 'dst', sourceObject: 'items', targetObject: 'items',
    idempotencyKeyFields: ['code'], fieldMappings: [{ sourceField: 'code', targetField: 'code' }],
  }
  const db = {
    async transaction(task) { return task(db) },
    async setTransactionIsolationLevel() {},
    async selectOneForKeyShare(_table, { id }) { return { ...systems[id], tenant_id: 'A' } },
    async selectOne(table) {
      return table === 'integration_templates'
        ? { id: 'template', name: 'Template', version: 1, source_kind: src.kind, target_kind: dst.kind, source_object: 'items', target_object: 'items' }
        : null
    },
    async select() { return [] },
    async countRows() { return 0 },
    async updateRow() { effects.push('update') },
    async insertOne(table, row) { effects.push(table); return [row] },
    async deleteRows() {},
    async insertMany(_table, rows) { return rows },
  }
  const registry = createPipelineRegistry({ db, sheetAuthority })
  const external = createExternalSystemRegistry({ db, sheetAuthority, credentialStore: { async encrypt() {}, async fingerprint() {} } })
  const templates = createIntegrationTemplateRegistry({
    db, sheetAuthority, externalSystemRegistry: { async getExternalSystem({ id }) { return systems[id] } },
  })
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter(src.kind, createMetaSheetStagingSourceAdapterFactory({ context }))
    .registerAdapter(dst.kind, createMetaSheetMultitableTargetAdapterFactory({ context }))
  const runner = createPipelineRunner({
    sheetAuthority, adapterRegistry,
    pipelineRegistry: { async getPipeline() { return pipeline } },
    externalSystemRegistry: { async getExternalSystem() {}, async getExternalSystemForAdapter({ id }) { return systems[id] } },
    deadLetterStore: { async createDeadLetter() { effects.push('dead letter') } },
    watermarkStore: { async getWatermark() {}, async setWatermark() {} },
    runLogger: { async startRun() { effects.push('run'); return { id: 'run' } }, async finishRun(run) { return run } },
  })
  return {
    effects, src, dst, pipeline, context, sheetAuthority,
    save: () => registry.upsertPipeline(pipeline),
    instantiate: named => templates.instantiateTemplate({ ...pipeline, templateId: 'template', ...named }),
    saveSystem: system => external.upsertExternalSystem(system),
    adapter: system => adapterRegistry.createAdapter(system, { operatorId: 'admin' }),
    run: dryRun => runner.runPipeline({ tenantId: 'A', pipelineId: 'sync', runAs: 'user', operatorId: 'admin', dryRun }),
  }
}

for (const side of ['source', 'target']) {
  for (const phase of ['save', 'instantiate', 'save system', 'listObjects', 'getSchema', 'testConnection', 'preview', 'execute']) {
    test(`${phase} refuses a foreign ${side} before any records or run`, async () => {
      const f = fixture(side)
      const system = side === 'source' ? f.src : f.dst
      if (phase === 'save' || phase === 'instantiate') await assert.rejects(f[phase](), refused)
      else if (phase === 'save system') await assert.rejects(f.saveSystem(system), refused)
      else if (phase === 'preview' || phase === 'execute') await assert.rejects(f.run(phase === 'preview'), refused)
      else await assert.rejects(f.adapter(system)[phase]({ object: 'items' }), refused)
      assert.deepEqual(f.effects, [])
    })
  }
}

test('a direct staging read checks the sheet', async () => {
  const f = fixture('source')
  await assert.rejects(f.adapter(f.src).read({ object: 'items' }), refused)
  assert.deepEqual(f.effects, [])
})

for (const method of ['upsert', 'previewUpsert']) {
  test(`${method} checks the target even outside the runner`, async () => {
    const f = fixture('target')
    await assert.rejects(f.adapter(f.dst)[method]({ object: 'items', records: [{ code: 'one' }] }), refused)
    assert.deepEqual(f.effects, [])
  })
}

for (const method of ['test', 'lookupByKey', 'insertRows', 'updateRows']) {
  test(`C6 ${method} checks the target`, async () => {
    const f = fixture('target')
    const target = createMetaSheetMultitableWriteSource({ system: f.dst, context: f.context, operatorId: 'admin', targetObject: 'items', targetFields: ['code'] })
    const data = method === 'lookupByKey' ? { code: 'one' } : [{ code: 'one' }]
    await assert.rejects(target[method]('dst', 'items', data, { keyFields: ['code'] }), refused)
    assert.deepEqual(f.effects, [])
  })
}

test('a C6 write source asks whose sheets it uses once for its reads and once for its writes, however many rows', async () => {
  const f = fixture()
  let asked = 0
  const assertSheets = f.sheetAuthority.assertSheetsInOrganization
  f.sheetAuthority.assertSheetsInOrganization = async input => { asked += 1; return assertSheets(input) }
  const target = createMetaSheetMultitableWriteSource({ system: f.dst, context: f.context, operatorId: 'admin', targetObject: 'items', targetFields: ['code'] })
  const policy = { keyFields: ['code'] }
  await target.test('dst')
  for (let row = 0; row < 20; row += 1) await target.lookupByKey('dst', 'items', { code: 'row-' + row }, policy)
  assert.equal(asked, 1)
  for (let row = 0; row < 20; row += 1) await target.insertRows('dst', 'items', [{ code: 'row-' + row }], policy)
  for (let row = 0; row < 20; row += 1) await target.updateRows('dst', 'items', [{ code: 'one' }], policy)
  assert.equal(asked, 2)
})

test('ERP feedback checks the resolved sheet before looking up a record', async () => {
  const f = fixture()
  const feedback = createMultitableFeedbackWriter({ context: f.context })
  await assert.rejects(feedback.updateRecords({ tenantId: 'A', projectId: 'B:integration-core', objectId: 'items', keyField: 'code', updates: [{ key: 'one', fields: { status: 'ok' } }] }), refused)
  assert.deepEqual(f.effects, [])
})

for (const phase of ['save', 'run']) {
  test(`${phase} checks the optional staging sheet`, async () => {
    const f = fixture()
    f.pipeline.stagingSheetId = 'src-B'
    await assert.rejects(f[phase](), refused)
    assert.deepEqual(f.effects, [])
  })
}

test('own sheets remain usable and compatibility does not consult the organization check', async () => {
  for (const f of [fixture(), fixture('target', false)]) {
    assert.equal((await f.save()).id, 'sync')
    assert.equal((await f.adapter(f.src).listObjects()).length, 1)
    assert.equal((await f.adapter(f.dst).getSchema({ object: 'items' })).object, 'items')
    assert.equal((await f.run(true)).preview.records.length, 1)
    assert.equal((await f.run(false)).metrics.rowsWritten, 1)
    assert.deepEqual(f.effects, ['integration_pipelines', 'run', ['read', 'src-A'], 'run', ['read', 'src-A'], ['create', f.dst.config.objects.items.sheetId]])
  }
})

// The registry of systems throws for an id it does not have. One that answers with nothing is refused the same way.
for (const side of ['sourceSystemId', 'targetSystemId']) {
  test(`instantiate refuses a ${side} that the registry answers with nothing as a reference across organizations`, async () => {
    const f = fixture()
    await assert.rejects(f.instantiate({ [side]: 'nobody' }), refused)
    assert.deepEqual(f.effects, [])
  })
}

runFailClosedSuite('pipeline organization', tests)

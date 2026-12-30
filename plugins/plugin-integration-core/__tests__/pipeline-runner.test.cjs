'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { createAdapterRegistry, createReadResult, createUpsertResult } = require(path.join(__dirname, '..', 'lib', 'contracts.cjs'))
const { createPipelineRunner, assertActiveSystem } = require(path.join(__dirname, '..', 'lib', 'pipeline-runner.cjs'))
const { createDeadLetterStore } = require(path.join(__dirname, '..', 'lib', 'dead-letter.cjs'))
const { createWatermarkStore } = require(path.join(__dirname, '..', 'lib', 'watermark.cjs'))
const { createRunLogger } = require(path.join(__dirname, '..', 'lib', 'run-log.cjs'))
const { createDataSourceSqlReadonlySourceAdapterFactory } = require(path.join(__dirname, '..', 'lib', 'adapters', 'data-source-sql-readonly-source-adapter.cjs'))
const { createMetaSheetStagingSourceAdapterFactory } = require(path.join(__dirname, '..', 'lib', 'adapters', 'metasheet-staging-source-adapter.cjs'))
const { sheetReadPort, withSheetReadPort } = require('./support/sheet-read-authority-kit.cjs')
const { createDataSourceSqlWriteGatedTargetAdapterFactory } = require(path.join(__dirname, '..', 'lib', 'adapters', 'data-source-sql-write-gated-target-adapter.cjs'))

const WATERMARK_CURSOR_PREFIX = 'dswm1:'

function encodeWatermarkCursor(payload) {
  return `${WATERMARK_CURSOR_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`
}

function createMockDb() {
  const tables = new Map([
    ['integration_dead_letters', []],
    ['integration_watermarks', []],
    ['integration_runs', []],
  ])

  function rows(table) {
    if (!tables.has(table)) tables.set(table, [])
    return tables.get(table)
  }

  function matches(row, where) {
    return Object.entries(where || {}).every(([key, value]) => {
      if (value === null || value === undefined) return row[key] === null || row[key] === undefined
      return row[key] === value
    })
  }

  return {
    tables,
    async selectOne(table, where) {
      return rows(table).find((row) => matches(row, where)) || null
    },
    async insertOne(table, row) {
      const stored = {
        ...row,
        created_at: row.created_at || '2026-04-24T00:00:00.000Z',
        updated_at: row.updated_at || '2026-04-24T00:00:00.000Z',
      }
      rows(table).push(stored)
      return [stored]
    },
    async updateRow(table, set, where) {
      const row = rows(table).find((candidate) => matches(candidate, where))
      if (!row) return []
      Object.assign(row, set, { updated_at: '2026-04-24T01:00:00.000Z' })
      return [row]
    },
    async select(table, options = {}) {
      return rows(table).filter((row) => matches(row, options.where || {}))
    },
  }
}

function createPipelineRegistry(pipeline, db) {
  let nextRun = 1
  return {
    async getPipeline(input) {
      assert.equal(input.id, pipeline.id)
      return pipeline
    },
    async createPipelineRun(input) {
      const id = `run_${nextRun++}`
      const row = {
        id,
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId ?? null,
        pipeline_id: input.pipelineId,
        mode: input.mode,
        triggered_by: input.triggeredBy,
        status: input.status,
        rows_read: input.rowsRead || 0,
        rows_cleaned: input.rowsCleaned || 0,
        rows_written: input.rowsWritten || 0,
        rows_failed: input.rowsFailed || 0,
        started_at: input.startedAt || null,
        details: input.details || {},
      }
      await db.insertOne('integration_runs', row)
      return {
        id,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId ?? null,
        pipelineId: input.pipelineId,
        mode: input.mode,
        triggeredBy: input.triggeredBy,
        status: input.status,
        details: input.details || {},
      }
    },
    async updatePipelineRun(input) {
      const rows = await db.updateRow('integration_runs', {
        status: input.status,
        rows_read: input.rowsRead,
        rows_cleaned: input.rowsCleaned,
        rows_written: input.rowsWritten,
        rows_failed: input.rowsFailed,
        duration_ms: input.durationMs,
        error_summary: input.errorSummary || null,
        details: input.details || {},
        ...(input.provenanceEvents !== undefined && { provenance_events: input.provenanceEvents }),
      }, {
        tenant_id: input.tenantId,
        workspace_id: input.workspaceId ?? null,
        id: input.id,
      })
      const row = rows[0]
      return {
        id: row.id,
        tenantId: row.tenant_id,
        workspaceId: row.workspace_id ?? null,
        pipelineId: row.pipeline_id,
        status: row.status,
        rowsRead: row.rows_read,
        rowsCleaned: row.rows_cleaned,
        rowsWritten: row.rows_written,
        rowsFailed: row.rows_failed,
        durationMs: row.duration_ms,
        errorSummary: row.error_summary,
        details: row.details,
        provenanceEvents: row.provenance_events ?? [],
      }
    },
  }
}

function createExternalSystemRegistry({ sourceSystemKind = 'mock-source', targetSystemKind = 'mock-target' } = {}) {
  const systems = new Map([
    ['source_1', { id: 'source_1', name: 'PLM mock', kind: sourceSystemKind, role: 'source', config: {} }],
    ['target_1', { id: 'target_1', name: 'ERP mock', kind: targetSystemKind, role: 'target', config: {} }],
  ])
  return {
    async getExternalSystem(input) {
      return systems.get(input.id)
    },
    async getExternalSystemForAdapter(input) {
      const system = systems.get(input.id)
      return system ? { ...system, credentials: { bearerToken: `${system.id}-token` } } : null
    },
  }
}

function createRunnerHarness({ sourceRecords, pipelineOverrides = {}, sourceRead, sourceSystemKind = 'mock-source', targetSystemKind = 'mock-target', targetUpsert, erpFeedbackWriter } = {}) {
  const db = createMockDb()
  const targetRows = new Map()
  const adapterSystems = []
  const targetAdapterDeps = []
  const defaultOptions = {
    batchSize: 100,
    watermark: { type: 'updated_at', field: 'updatedAt', tiebreaker: 'code' },
  }
  const pipeline = {
    id: 'pipe_1',
    tenantId: 'tenant_1',
    workspaceId: null,
    projectId: 'project_1',
    sourceSystemId: 'source_1',
    sourceObject: 'materials',
    targetSystemId: 'target_1',
    targetObject: 'BD_MATERIAL',
    mode: 'incremental',
    status: 'active',
    idempotencyKeyFields: ['code', 'revision'],
    options: defaultOptions,
    fieldMappings: [
      { sourceField: 'code', targetField: 'FNumber', transform: ['trim', 'upper'], validation: [{ type: 'required' }] },
      { sourceField: 'qty', targetField: 'FQty', transform: { fn: 'toNumber' }, validation: [{ type: 'min', value: 1 }] },
      { sourceField: 'name', targetField: 'FName', transform: { fn: 'trim' }, validation: [{ type: 'required' }] },
    ],
    ...pipelineOverrides,
    options: {
      ...defaultOptions,
      ...(pipelineOverrides.options || {}),
    },
  }
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter(sourceSystemKind, ({ system }) => ({
      system,
      async testConnection() { return { ok: true } },
      async listObjects() { return [{ name: 'materials' }] },
      async getSchema() { return { fields: [] } },
      async read(input) {
        if (sourceRead) return sourceRead(input)
        const watermark = input.watermark && input.watermark.updatedAt
        const records = watermark
          ? sourceRecords.filter((record) => Date.parse(record.updatedAt) > Date.parse(watermark))
          : sourceRecords.slice()
        return createReadResult({ records })
      },
      async upsert() {
        throw new Error('source upsert should not be called')
      },
    }))
    .registerAdapter('mock-target', ({ system, principal }) => {
      adapterSystems.push(system)
      targetAdapterDeps.push({ principal })
      return {
      async testConnection() { return { ok: true } },
      async listObjects() { return [{ name: 'BD_MATERIAL' }] },
      async getSchema() { return { fields: [] } },
      async read() { return createReadResult({ records: [] }) },
      async upsert(input) {
        if (targetUpsert) return targetUpsert(input)
        let written = 0
        let skipped = 0
        const results = []
        for (const record of input.records) {
          const key = record._integration_idempotency_key
          if (targetRows.has(key)) {
            skipped += 1
            continue
          }
          targetRows.set(key, record)
          written += 1
          results.push({ key })
        }
        return createUpsertResult({ written, skipped, results })
      },
      }
    })

  const pipelineRegistry = createPipelineRegistry(pipeline, db)
  const runner = createPipelineRunner({
    pipelineRegistry,
    externalSystemRegistry: createExternalSystemRegistry({ sourceSystemKind, targetSystemKind }),
    adapterRegistry,
    deadLetterStore: createDeadLetterStore({ db, idGenerator: () => `dl_${db.tables.get('integration_dead_letters').length + 1}` }),
    watermarkStore: createWatermarkStore({ db }),
    runLogger: createRunLogger({ pipelineRegistry }),
    erpFeedbackWriter,
    clock: (() => {
      let tick = 0
      return () => tick++ * 25
    })(),
  })

  return { adapterSystems, db, pipeline, runner, sourceRecords, targetRows, targetAdapterDeps }
}

// C2a harness: runs a pipeline whose SOURCE is the real `data-source:sql-readonly` bridge adapter,
// reading through a faithful fake of the host facade (which fails closed on a missing principal,
// exactly like the real createDataSourcePluginFacade). Proves the runner threads pipeline.createdBy
// to the source read, that a dry-run reads real rows, and that a NULL createdBy fails closed.
function createDataSourceBridgeHarness({ rows, createdBy }) {
  const db = createMockDb()
  const targetRows = new Map()
  const facadeCalls = { test: [], getSchema: [], getTableInfo: [], select: [] }
  const adapterLoads = []
  function requirePrincipal(principal) {
    if (typeof principal !== 'string' || principal.trim() === '') {
      throw new Error('data source read requires an owner principal (none provided)')
    }
  }
  const dataSourcesApi = {
    async test(id, principal) { requirePrincipal(principal); facadeCalls.test.push({ id, principal }); return { success: true } },
    async getSchema(id, principal) { requirePrincipal(principal); facadeCalls.getSchema.push({ id, principal }); return { tables: [{ name: 'items', schema: 'public', columns: [] }], views: [] } },
    async getTableInfo(id, object, principal) { requirePrincipal(principal); facadeCalls.getTableInfo.push({ id, object, principal }); return { columns: [{ name: 'id', type: 'int' }, { name: 'name', type: 'text' }] } },
    async select(id, table, options, principal) {
      requirePrincipal(principal)
      facadeCalls.select.push({ id, table, options, principal })
      const offset = options.offset || 0
      const limit = options.limit || rows.length
      return { data: rows.slice(offset, offset + limit), metadata: {} }
    },
  }
  const pipeline = {
    id: 'pipe_ds',
    tenantId: 'tenant_1',
    workspaceId: null,
    projectId: 'project_1',
    createdBy,
    sourceSystemId: 'source_ds',
    sourceObject: 'public.items',
    targetSystemId: 'target_1',
    targetObject: 'BD_MATERIAL',
    mode: 'full',
    status: 'active',
    idempotencyKeyFields: ['id'],
    options: { batchSize: 100 },
    fieldMappings: [
      { sourceField: 'id', targetField: 'FID', validation: [{ type: 'required' }] },
      { sourceField: 'name', targetField: 'FName', validation: [{ type: 'required' }] },
    ],
  }
  const systems = new Map([
    ['source_ds', { id: 'source_ds', name: 'DS bridge', kind: 'data-source:sql-readonly', role: 'source', config: { dataSourceId: 'pg-1' } }],
    ['target_1', { id: 'target_1', name: 'ERP mock', kind: 'mock-target', role: 'target', config: {} }],
  ])
  const externalSystemRegistry = {
    async getExternalSystem(input) { return systems.get(input.id) },
    async getExternalSystemForAdapter(input) {
      adapterLoads.push({ ...input })
      const s = systems.get(input.id)
      return s ? { ...s } : null
    },
  }
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter('data-source:sql-readonly', createDataSourceSqlReadonlySourceAdapterFactory({ context: { api: { dataSources: dataSourcesApi } } }))
    .registerAdapter('mock-target', ({ system }) => ({
      system,
      async testConnection() { return { ok: true } },
      async listObjects() { return [{ name: 'BD_MATERIAL' }] },
      async getSchema() { return { fields: [] } },
      async read() { return createReadResult({ records: [] }) },
      async upsert(input) {
        for (const record of input.records) targetRows.set(record._integration_idempotency_key, record)
        return createUpsertResult({ written: input.records.length, skipped: 0, results: input.records.map((record) => ({ key: record._integration_idempotency_key })) })
      },
    }))
  const pipelineRegistry = createPipelineRegistry(pipeline, db)
  const runner = createPipelineRunner({
    pipelineRegistry,
    externalSystemRegistry,
    adapterRegistry,
    deadLetterStore: createDeadLetterStore({ db, idGenerator: () => `dl_${db.tables.get('integration_dead_letters').length + 1}` }),
    watermarkStore: createWatermarkStore({ db }),
    runLogger: createRunLogger({ pipelineRegistry }),
    clock: (() => { let tick = 0; return () => tick++ * 25 })(),
  })
  return { db, pipeline, runner, facadeCalls, targetRows, adapterLoads }
}

function createDataSourceWriteGatedTargetHarness({ createdBy = 'owner-7' } = {}) {
  const db = createMockDb()
  const facadeCalls = { test: [], getSchema: [], getTableInfo: [], lookupByKey: [], insertRows: [], updateRows: [] }
  const dataSourceWrites = {
    async test(id, principal) { facadeCalls.test.push({ id, principal }); return { success: true } },
    async getSchema(id, principal, schema) { facadeCalls.getSchema.push({ id, principal, schema }); return { tables: [], views: [] } },
    async getTableInfo(id, object, principal, schema) {
      facadeCalls.getTableInfo.push({ id, object, principal, schema })
      return { columns: [{ name: 'externalId', type: 'text' }, { name: 'name', type: 'text' }] }
    },
    async lookupByKey(id, object, key, policy, principal) {
      facadeCalls.lookupByKey.push({ id, object, key, policy, principal })
      return { data: [], metadata: {} }
    },
    async insertRows(id, object, rows, policy, principal) {
      facadeCalls.insertRows.push({ id, object, rows, policy, principal })
      return { data: [], metadata: {} }
    },
    async updateRows(id, object, rows, policy, principal) {
      facadeCalls.updateRows.push({ id, object, rows, policy, principal })
      return { rowCount: 0, results: [] }
    },
  }
  const pipeline = {
    id: 'pipe_c6',
    tenantId: 'tenant_1',
    workspaceId: null,
    projectId: 'project_1',
    createdBy,
    sourceSystemId: 'source_1',
    sourceObject: 'materials',
    targetSystemId: 'target_c6',
    targetObject: 'public.target_items',
    mode: 'full',
    status: 'active',
    idempotencyKeyFields: ['code'],
    options: { batchSize: 100 },
    fieldMappings: [
      { sourceField: 'code', targetField: 'externalId', validation: [{ type: 'required' }] },
      { sourceField: 'name', targetField: 'name', validation: [{ type: 'required' }] },
    ],
  }
  const systems = new Map([
    ['source_1', { id: 'source_1', name: 'PLM mock', kind: 'mock-source', role: 'source', config: {} }],
    ['target_c6', {
      id: 'target_c6',
      name: 'C6 write target',
      kind: 'data-source:sql-write-gated',
      role: 'target',
      config: {
        dataSourceId: 'writable-ds',
        object: 'public.target_items',
        keyFields: ['externalId'],
        writableFields: ['name'],
      },
    }],
  ])
  const externalSystemRegistry = {
    async getExternalSystem(input) { return systems.get(input.id) },
    async getExternalSystemForAdapter(input) { const s = systems.get(input.id); return s ? { ...s } : null },
  }
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter('mock-source', ({ system }) => ({
      system,
      async testConnection() { return { ok: true } },
      async listObjects() { return [{ name: 'materials' }] },
      async getSchema() { return { fields: [] } },
      async read() { return createReadResult({ records: [{ code: 'a-01', name: 'Bolt' }] }) },
      async upsert() { throw new Error('source upsert should not be called') },
    }))
    .registerAdapter('data-source:sql-write-gated', createDataSourceSqlWriteGatedTargetAdapterFactory({ context: { api: { dataSourceWrites } } }))
  const pipelineRegistry = createPipelineRegistry(pipeline, db)
  const runner = createPipelineRunner({
    pipelineRegistry,
    externalSystemRegistry,
    adapterRegistry,
    deadLetterStore: createDeadLetterStore({ db, idGenerator: () => `dl_${db.tables.get('integration_dead_letters').length + 1}` }),
    watermarkStore: createWatermarkStore({ db }),
    runLogger: createRunLogger({ pipelineRegistry }),
    clock: (() => { let tick = 0; return () => tick++ * 25 })(),
  })
  return { db, facadeCalls, runner }
}

function createStagingRunHarness({ port, rows = [{ code: 'M-1' }, { code: 'M-2' }, { code: 'M-3' }], mappings = [] } = {}) {
  const db = createMockDb()
  const queries = []
  const written = []
  const deps = { source: [], target: [] }
  const context = withSheetReadPort({ api: { multitable: { records: {
    async queryRecords(input) {
      queries.push(input)
      return rows.slice(input.offset, input.offset + input.limit).map((data, index) => ({ id: `rec_${input.offset + index}`, version: 1, data }))
    },
  } } } }, port)
  const staging = createMetaSheetStagingSourceAdapterFactory({ context })
  const systems = {
    source_1: { id: 'source_1', name: 'staging', kind: 'metasheet:staging', role: 'source', config: { objects: { materials: { sheetId: 'sheet_src', fields: ['code'] } } } },
    target_1: { id: 'target_1', name: 'ERP mock', kind: 'mock-target', role: 'target', config: {} },
  }
  const load = async (input) => systems[input.id]
  const adapterRegistry = createAdapterRegistry()
    .registerAdapter('metasheet:staging', (input) => {
      const { system: _system, logger: _logger, ...rest } = input
      deps.source.push(rest)
      return staging(input)
    })
    .registerAdapter('mock-target', (input) => {
      const { system: _system, logger: _logger, ...rest } = input
      deps.target.push(rest)
      return {
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() { return createReadResult({ records: [] }) },
        async upsert(batch) {
          written.push(...batch.records)
          return createUpsertResult({ written: batch.records.length, skipped: 0, results: [] })
        },
      }
    })
  const pipelineRegistry = createPipelineRegistry({
    id: 'pipe_1', tenantId: 'tenant_1', workspaceId: null, projectId: 'project_1', createdBy: 'u_creator', mode: 'full', status: 'active',
    sourceSystemId: 'source_1', sourceObject: 'materials', targetSystemId: 'target_1', targetObject: 'BD_MATERIAL',
    idempotencyKeyFields: ['code'], options: { batchSize: 2 }, fieldMappings: [{ sourceField: 'code', targetField: 'FNumber' }, ...mappings],
  }, db)
  const runner = createPipelineRunner({
    pipelineRegistry,
    externalSystemRegistry: { getExternalSystem: load, getExternalSystemForAdapter: load },
    adapterRegistry,
    deadLetterStore: createDeadLetterStore({ db }),
    watermarkStore: createWatermarkStore({ db }),
    runLogger: createRunLogger({ pipelineRegistry }),
  })
  const run = (extra = {}) => runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'api', ...extra })
  return { run, db, deps, queries, written, port }
}

async function assertRunRefused(harness, input, name) {
  const outcome = await harness.run(input).then(() => null, (error) => error)
  assert.ok(outcome, `${name}: expected the run to be refused`)
  assert.match(outcome.details.cause, /^Sheet unavailable/, name)
  const runs = harness.db.tables.get('integration_runs')
  assert.equal(runs.length, 1, name)
  assert.equal(runs[0].status, 'failed', `${name}: the run row is closed as failed`)
}

async function testStagingRunOperator() {
  const allow = () => sheetReadPort({ readableFieldIds: ['code'] })

  for (const mapping of [
    { sourceField: 'f_qty', targetField: 'qty', defaultValue: null },
    { sourceField: 'code', targetField: 'label', transform: { steps: [{ fn: 'concat', fields: ['f_qty'] }] } },
  ]) {
    const world = createStagingRunHarness({
      port: sheetReadPort({ readableFieldIds: ['code'], hiddenFieldIds: ['f_qty'] }),
      rows: [{ code: 'M-1', f_qty: 3 }], mappings: [mapping],
    })
    await assertRunRefused(world, { runAs: 'user', operatorId: 'u_requester' }, mapping.targetField)
    assert.deepEqual(world.written, [])
    assert.deepEqual(world.db.tables.get('integration_watermarks'), [])
  }

  const asked = createStagingRunHarness({ port: allow() })
  await asked.run({ runAs: 'user', operatorId: 'u_requester' })
  assert.deepEqual(asked.deps.source, [{ role: 'source', principal: 'u_creator', operatorId: 'u_requester' }], 'the source adapter gets the requester; its principal is still the creator')
  assert.deepEqual(asked.deps.target, [{ role: 'target', principal: 'u_creator' }], 'the target adapter gets no operator')
  assert.deepEqual(asked.port.calls, [{ userId: 'u_requester', sheetId: 'sheet_src' }, { userId: 'u_requester', sheetId: 'sheet_src' }], 'asked once per page')
  assert.equal(asked.written.length, 3)

  // Only a run made for a user carries an operator.
  for (const [name, input] of [
    ['a service run that names an operator', { runAs: 'service', operatorId: 'u_requester' }],
    ['a run of unstated kind that names an operator', { operatorId: 'u_requester' }],
    ['a user run without an operator', { runAs: 'user' }],
  ]) {
    const harness = createStagingRunHarness({ port: allow() })
    await assertRunRefused(harness, input, name)
    assert.deepEqual(harness.deps.source, [{ role: 'source', principal: 'u_creator' }], `${name}: no operator key`)
    assert.deepEqual([harness.port.calls, harness.queries, harness.written], [[], [], []], `${name}: nothing asked, read or written`)
  }

  const creatorOnly = createStagingRunHarness({ port: sheetReadPort(({ userId }) => (userId === 'u_creator' ? { readableFieldIds: ['code'] } : null)) })
  await assertRunRefused(creatorOnly, { runAs: 'user', operatorId: 'u_requester' }, 'distinct creator and operator')
  assert.deepEqual([creatorOnly.queries, creatorOnly.written], [[], []])

  const removed = createStagingRunHarness({ port: sheetReadPort((_input, call) => (call === 1 ? { readableFieldIds: ['code'] } : null)) })
  await assertRunRefused(removed, { runAs: 'user', operatorId: 'u_requester' }, 'change after page 1')
  assert.equal(removed.queries.length, 1, 'page 2 was not queried')
  assert.deepEqual(removed.written.map((row) => row.FNumber), ['M-1', 'M-2'], 'the rows of page 1 stay written')
}

async function main() {
  // --- 1. Cleanse + validation failure goes to dead letter --------------
  const cleanse = createRunnerHarness({
    sourceRecords: [
      { code: '  a-01  ', revision: 'r1', qty: '3.50', name: ' Bolt ', updatedAt: '2026-04-24T01:00:00.000Z' },
      { code: 'b-02', revision: 'r1', qty: 'bad', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' },
    ],
  })
  const first = await cleanse.runner.runPipeline({
    tenantId: 'tenant_1',
    workspaceId: null,
    pipelineId: 'pipe_1',
    mode: 'incremental',
    triggeredBy: 'manual',
  })
  assert.equal(first.run.status, 'partial')
  assert.equal(first.metrics.rowsRead, 2)
  assert.equal(first.metrics.rowsCleaned, 1)
  assert.equal(first.metrics.rowsWritten, 1)
  assert.equal(first.metrics.rowsFailed, 1)
  assert.deepEqual(cleanse.adapterSystems[0].credentials, { bearerToken: 'target_1-token' }, 'runner passes decrypted target credentials to adapter')
  assert.equal(cleanse.targetAdapterDeps[0].principal, undefined, 'legacy/missing createdBy is passed through to target adapter with no fallback identity')
  assert.equal(cleanse.targetRows.size, 1)
  assert.equal(Array.from(cleanse.targetRows.values())[0].FNumber, 'A-01')
  assert.equal(cleanse.db.tables.get('integration_dead_letters').length, 1)
  assert.equal(await cleanse.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'failed batch does not advance watermark')

  // --- 1a. C6 target seam: runner threads pipeline.createdBy to target adapters too --------------
  {
    const h = createRunnerHarness({
      pipelineOverrides: { createdBy: 'owner-7' },
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    await h.runner.runPipeline({
      tenantId: 'tenant_1',
      workspaceId: null,
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      dryRun: true,
    })
    assert.equal(h.targetAdapterDeps[0].principal, 'owner-7', 'C6: target adapter receives pipeline.createdBy as the data-source owner principal')
    assert.equal(h.targetRows.size, 0, 'dry-run still does not write the target')
  }

  // --- 1b. C6 write-gated target stays latent: live pipeline upsert fails closed before C6-3 ----
  {
    const h = createDataSourceWriteGatedTargetHarness()
    await assert.rejects(
      () => h.runner.runPipeline({
        tenantId: 'tenant_1',
        workspaceId: null,
        pipelineId: 'pipe_c6',
        mode: 'full',
        triggeredBy: 'manual',
      }),
      (error) => {
        assert.equal(error.name, 'PipelineRunnerError')
        assert.match(error.details && error.details.cause, /does not support upsert until C6 token-bound apply is implemented/)
        return true
      }
    )
    assert.equal(h.facadeCalls.lookupByKey.length, 0, 'normal pipeline upsert must not use the C6 write facade before C6-3')
    assert.equal(h.facadeCalls.insertRows.length, 0, 'normal pipeline upsert must not insert through the C6 write facade before C6-3')
    assert.equal(h.facadeCalls.updateRows.length, 0, 'normal pipeline upsert must not update through the C6 write facade before C6-3')
    const failedRun = h.db.tables.get('integration_runs')[0]
    assert.equal(failedRun.status, 'failed', 'runner records the unsupported C6 target as a failed run, not a partial write')
  }

  // --- 1b. Target runtime options are passed through to the adapter ----
  let observedTargetOptions = null
  const targetOptions = createRunnerHarness({
    sourceRecords: [
      { code: 'save-01', revision: 'r1', qty: '1', name: 'Save Only', updatedAt: '2026-04-24T01:00:00.000Z' },
    ],
    pipelineOverrides: {
      options: {
        batchSize: 100,
        watermark: { type: 'updated_at', field: 'updatedAt' },
        target: { autoSubmit: false, autoAudit: false, marker: 'save-only' },
      },
    },
    targetUpsert: async (input) => {
      observedTargetOptions = input.options
      return createUpsertResult({
        written: input.records.length,
        skipped: 0,
        results: input.records.map((record) => ({ key: record._integration_idempotency_key })),
      })
    },
  })
  const targetOptionsRun = await targetOptions.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  assert.equal(targetOptionsRun.run.status, 'succeeded')
  assert.deepEqual(observedTargetOptions, { autoSubmit: false, autoAudit: false, marker: 'save-only' })

  // --- 1c. Source runtime filters/options are passed through to adapter ---
  let observedSourceRead = null
  const sourceOptions = createRunnerHarness({
    sourceRecords: [],
    pipelineOverrides: {
      sourceObject: 'bom',
      options: {
        batchSize: 100,
        source: {
          filters: {
            productId: 'PRODUCT-TEST-001',
            revision: 'A',
          },
          productId: 'LEGACY-SHOULD-NOT-PASS',
          limit: 999,
          cursor: 'operator-cursor',
          watermark: { updatedAt: 'operator-watermark' },
          includeSubstitutes: false,
        },
      },
    },
    sourceRead: async (input) => {
      observedSourceRead = input
      return createReadResult({
        records: [
          { code: 'bom-01', revision: 'r1', qty: '1', name: 'BOM', updatedAt: '2026-04-24T01:00:00.000Z' },
        ],
        done: true,
      })
    },
  })
  const sourceOptionsRun = await sourceOptions.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  assert.equal(sourceOptionsRun.run.status, 'succeeded')
  assert.equal(observedSourceRead.object, 'bom')
  assert.equal(observedSourceRead.limit, 100)
  assert.equal(observedSourceRead.cursor, null)
  assert.deepEqual(observedSourceRead.filters, { productId: 'PRODUCT-TEST-001', revision: 'A' })
  assert.deepEqual(observedSourceRead.options, { includeSubstitutes: false })

  const invalidSourceFilters = createRunnerHarness({
    pipelineOverrides: {
      options: {
        source: {
          filters: 'PRODUCT-TEST-001',
        },
      },
    },
  })
  await assert.rejects(
    () => invalidSourceFilters.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' }),
    (error) => error.name === 'PipelineRunnerError' && /pipeline\.options\.source\.filters/.test(error.details.cause),
  )

  // --- 2. Idempotency prevents duplicate target writes ------------------
  const idem = createRunnerHarness({
    sourceRecords: [
      { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
    ],
  })
  const idemRun1 = await idem.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  const idemRun2 = await idem.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  assert.equal(idemRun1.metrics.rowsWritten, 1)
  assert.equal(idemRun2.metrics.rowsWritten, 0)
  assert.equal(idem.targetRows.size, 1)

  // --- 2b. Additional idempotency fields prevent multi-org collisions ----
  const multiFieldIdem = createRunnerHarness({
    sourceRecords: [
      { code: 'a-01', revision: 'r1', org: '100', qty: '3', name: 'Bolt CN', updatedAt: '2026-04-24T01:00:00.000Z' },
      { code: 'a-01', revision: 'r1', org: '200', qty: '3', name: 'Bolt EU', updatedAt: '2026-04-24T01:01:00.000Z' },
    ],
    pipelineOverrides: {
      idempotencyKeyFields: ['code', 'revision', 'org'],
    },
  })
  const multiFieldRun = await multiFieldIdem.runner.runPipeline({
    tenantId: 'tenant_1',
    pipelineId: 'pipe_1',
    mode: 'full',
    triggeredBy: 'manual',
  })
  assert.equal(multiFieldRun.metrics.rowsWritten, 2, 'same code/revision in different orgs are distinct target writes')
  assert.equal(multiFieldIdem.targetRows.size, 2, 'third idempotency key field contributes to the target idempotency key')

  // --- 3. Incremental runs only read records above stored watermark ------
  const incrementalRecords = [
    { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
  ]
  const incremental = createRunnerHarness({ sourceRecords: incrementalRecords })
  const incRun1 = await incremental.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(incRun1.metrics.rowsWritten, 1)
  assert.equal((await incremental.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' })).watermark_value, '2026-04-24T01:00:00.000Z')

  incrementalRecords.push({ code: 'b-02', revision: 'r1', qty: '4', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' })
  const incRun2 = await incremental.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(incRun2.metrics.rowsRead, 1)
  assert.equal(incRun2.metrics.rowsWritten, 1)
  assert.equal((await incremental.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' })).watermark_value, '2026-04-24T02:00:00.000Z')

  // --- 3b. Incremental reads receive the resolved watermarkConfig ----------
  {
    const readInputs = []
    const configHarness = createRunnerHarness({
      sourceRecords: [],
      sourceRead: async (input) => {
        readInputs.push(input)
        return createReadResult({
          records: [
            { code: 'cfg-01', revision: 'r1', qty: '1', name: 'Config', updatedAt: '2026-04-24T03:00:00.000Z' },
          ],
        })
      },
      pipelineOverrides: {
        options: {
          batchSize: 100,
          watermark: { type: 'updated_at', field: 'updatedAt', tiebreaker: 'code' },
        },
      },
    })
    await configHarness.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
    })
    assert.deepEqual(readInputs[0].watermarkConfig, {
      type: 'updated_at',
      field: 'updatedAt',
      tiebreaker: 'code',
    }, 'runner passes the resolved C3 watermark config to sourceAdapter.read')
  }

  // --- 3c. SQL bridge updated_at incremental mode requires a tiebreaker ----
  {
    let sourceReadCalls = 0
    const invalidConfig = createRunnerHarness({
      sourceRecords: [],
      sourceSystemKind: 'data-source:sql-readonly',
      sourceRead: async () => {
        sourceReadCalls += 1
        return createReadResult({ records: [] })
      },
      pipelineOverrides: {
        options: {
          batchSize: 100,
          watermark: { type: 'updated_at', field: 'updatedAt' },
        },
      },
    })
    await assert.rejects(
      () => invalidConfig.runner.runPipeline({
        tenantId: 'tenant_1',
        pipelineId: 'pipe_1',
        mode: 'incremental',
        triggeredBy: 'manual',
      }),
      (error) => error && error.details && /updated_at watermark config requires a tiebreaker/.test(error.details.cause),
      'incremental updated_at without tiebreaker fails closed',
    )
    assert.equal(sourceReadCalls, 0, 'invalid watermark config fails before any source read')
  }

  // --- 3d. Non-bridge incremental sources keep the legacy optional-tiebreaker path.
  {
    const readInputs = []
    const legacySource = createRunnerHarness({
      sourceRecords: [],
      sourceRead: async (input) => {
        readInputs.push(input)
        return createReadResult({
          records: [
            { code: 'legacy-01', revision: 'r1', qty: '1', name: 'Legacy', updatedAt: '2026-04-24T03:30:00.000Z' },
          ],
        })
      },
      pipelineOverrides: {
        options: {
          batchSize: 100,
          watermark: { type: 'updated_at', field: 'updatedAt' },
        },
      },
    })
    await legacySource.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
    })
    assert.deepEqual(readInputs[0].watermarkConfig, {
      type: 'updated_at',
      field: 'updatedAt',
    }, 'non-bridge adapters are not forced onto the SQL bridge tiebreaker contract')
  }

  // --- 3e. monotonic_id incremental mode does not require a tiebreaker -----
  {
    const readInputs = []
    const monotonic = createRunnerHarness({
      sourceRecords: [],
      sourceRead: async (input) => {
        readInputs.push(input)
        return createReadResult({
          records: [
            { code: 'mono-01', revision: 'r1', qty: '1', name: 'Mono', id: 10 },
          ],
        })
      },
      pipelineOverrides: {
        options: {
          batchSize: 100,
          watermark: { type: 'monotonic_id', field: 'id' },
        },
      },
    })
    await monotonic.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
    })
    assert.deepEqual(readInputs[0].watermarkConfig, {
      type: 'monotonic_id',
      field: 'id',
    }, 'monotonic_id config is passed without requiring a tiebreaker')
  }

  // --- 4. Dry-run previews records without target/dead-letter/watermark --
  const dryRun = createRunnerHarness({
    sourceRecords: [
      {
        code: 'a-01',
        revision: 'r1',
        qty: '3',
        name: 'Bolt',
        updatedAt: '2026-04-24T01:00:00.000Z',
        password: 'source-secret',
        headers: { Authorization: 'Bearer source-token' },
        rawPayload: { token: 'raw-token' },
      },
      { code: 'bad', revision: 'r1', qty: 'oops', name: 'Bad', updatedAt: '2026-04-24T02:00:00.000Z', token: 'bad-token' },
    ],
  })
  const dry = await dryRun.runner.runPipeline({
    tenantId: 'tenant_1',
    pipelineId: 'pipe_1',
    mode: 'incremental',
    triggeredBy: 'manual',
    dryRun: true,
    sampleLimit: 2,
  })
  assert.equal(dry.run.status, 'partial')
  assert.equal(dry.metrics.rowsRead, 2)
  assert.equal(dry.metrics.rowsCleaned, 1)
  assert.equal(dry.metrics.rowsWritten, 0)
  assert.equal(dry.metrics.rowsFailed, 1)
  assert.equal(dry.preview.records.length, 1)
  assert.equal(dry.preview.errors.length, 1)
  assert.equal(dry.preview.records[0].source.password, '[redacted]')
  assert.equal(dry.preview.records[0].source.headers.Authorization, '[redacted]')
  assert.equal(dry.preview.records[0].source.rawPayload, '[redacted]')
  assert.equal(dry.preview.errors[0].sourcePayload.token, '[redacted]')
  assert.equal(dryRun.targetRows.size, 0, 'dry-run does not write target')
  assert.equal(dryRun.db.tables.get('integration_dead_letters').length, 0, 'dry-run does not create dead letters')
  assert.equal(await dryRun.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'dry-run does not advance watermark')

  // --- 4b. Idempotency failures are per-record dead letters -------------
  const noId = createRunnerHarness({
    sourceRecords: [
      { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
    ],
    pipelineOverrides: {
      idempotencyKeyFields: ['missingId', 'revision'],
    },
  })
  const noIdRun = await noId.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  assert.equal(noIdRun.run.status, 'partial')
  assert.equal(noIdRun.metrics.rowsFailed, 1)
  assert.equal(noId.db.tables.get('integration_dead_letters')[0].error_code, 'IDEMPOTENCY_FAILED')

  // --- 4c. Target failures without item errors create an aggregate dead letter
  const targetFailed = createRunnerHarness({
    sourceRecords: [
      { code: 'x-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      { code: 'x-02', revision: 'r1', qty: '4', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' },
      { code: 'x-03', revision: 'r1', qty: '5', name: 'Washer', updatedAt: '2026-04-24T03:00:00.000Z' },
    ],
    targetUpsert: async () => createUpsertResult({ written: 0, failed: 3, errors: [] }),
  })
  const targetFailedRun = await targetFailed.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  assert.equal(targetFailedRun.run.status, 'partial')
  assert.equal(targetFailedRun.metrics.rowsFailed, 3)
  assert.equal(targetFailed.db.tables.get('integration_dead_letters').length, 1)
  assert.equal(targetFailed.db.tables.get('integration_dead_letters')[0].error_code, 'TARGET_WRITE_AGGREGATE_FAILED')
  assert.equal(targetFailed.db.tables.get('integration_dead_letters')[0].source_payload.failed, 3)

  // --- 4c.1. Adapter under-report creates aggregate failure and blocks watermark
  const underReported = createRunnerHarness({
    sourceRecords: [
      { code: 'ur-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      { code: 'ur-02', revision: 'r1', qty: '4', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' },
    ],
    targetUpsert: async () => createUpsertResult({ written: 1, failed: 0, errors: [] }),
  })
  const underReportedRun = await underReported.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(underReportedRun.run.status, 'partial')
  assert.equal(underReportedRun.metrics.rowsWritten, 1)
  assert.equal(underReportedRun.metrics.rowsFailed, 1)
  assert.equal(underReported.db.tables.get('integration_dead_letters').length, 1)
  assert.equal(underReported.db.tables.get('integration_dead_letters')[0].error_code, 'TARGET_WRITE_AGGREGATE_FAILED')
  assert.equal(underReported.db.tables.get('integration_dead_letters')[0].source_payload.unaccountedFailed, 1)
  assert.equal(await underReported.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'under-reported target result does not advance watermark')

  // --- 4c.1a. Malformed target counters are normalized to a safe failure --
  const malformedCounters = createRunnerHarness({
    sourceRecords: [
      { code: 'bad-count-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
    ],
    targetUpsert: async () => ({
      written: Infinity,
      skipped: -1,
      failed: '0',
      errors: [],
    }),
  })
  const malformedCounterRun = await malformedCounters.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(malformedCounterRun.run.status, 'partial')
  assert.equal(malformedCounterRun.metrics.rowsWritten, 0, 'invalid written counter is not added to metrics')
  assert.equal(malformedCounterRun.metrics.rowsFailed, 1, 'malformed adapter counters force a safe aggregate failure')
  const malformedLetter = malformedCounters.db.tables.get('integration_dead_letters')[0]
  assert.equal(malformedLetter.error_code, 'TARGET_WRITE_AGGREGATE_FAILED')
  assert.deepEqual(malformedLetter.source_payload.invalidCounts.map((item) => item.field).sort(), ['skipped', 'written'])
  assert.equal(await malformedCounters.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'malformed target counters do not advance watermark')

  // --- 4c.1. Adapter errors count as failed even if failed=0 ------------
  const errorOnly = createRunnerHarness({
    sourceRecords: [
      { code: 'err-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z', _metaSheetId: 'sheet_src' },
    ],
    targetUpsert: async (input) => createUpsertResult({
      written: 0,
      failed: 0,
      errors: [
        {
          key: input.records[0]._integration_idempotency_key,
          sourcePayload: input.records[0],
          code: 'ERP_REJECTED',
          message: 'business rule rejected',
        },
      ],
    }),
  })
  const errorOnlyRun = await errorOnly.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(errorOnlyRun.run.status, 'partial')
  assert.equal(errorOnlyRun.metrics.rowsFailed, 1)
  assert.equal(errorOnly.db.tables.get('integration_dead_letters')[0].error_code, 'ERP_REJECTED')
  assert.equal(errorOnly.db.tables.get('integration_dead_letters')[0].source_payload._metaSheetId, 'sheet_src', 'the original row keeps its sheet through mapping')
  assert.equal(await errorOnly.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'error-only target result does not advance watermark')

  // --- 4c.1b. Adapter business summaries are persisted on run details ---
  const targetSummary = createRunnerHarness({
    sourceRecords: [
      { code: 'sum-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
    ],
    targetUpsert: async (input) => createUpsertResult({
      written: 0,
      failed: 1,
      errors: [
        {
          key: input.records[0]._integration_idempotency_key,
          code: 'K3_WISE_SAVE_BUSINESS_FAILED',
          message: 'unit group parameter invalid',
          responseSummary: {
            operation: 'save',
            success: false,
            envelopeStatusCode: 200,
            responseMessagePresent: true,
            failedRowCount: 1,
            externalIdPresent: false,
            token: 'must-redact',
          },
        },
      ],
      metadata: {
        businessResponses: [
          {
            operation: 'save',
            success: false,
            envelopeStatusCode: 200,
            responseMessagePresent: true,
            failedRowCount: 1,
            token: 'must-redact',
          },
        ],
      },
    }),
  })
  const targetSummaryRun = await targetSummary.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(targetSummaryRun.run.status, 'partial')
  assert.equal(targetSummaryRun.run.details.targetWriteSummaries.length, 1)
  assert.equal(targetSummaryRun.run.details.targetWriteSummaries[0].success, false)
  assert.equal(targetSummaryRun.run.details.targetWriteSummaries[0].token, '[redacted]')

  // --- 4c.2. Itemized plus aggregate failures preserve replay evidence ---
  const mixedFailure = createRunnerHarness({
    sourceRecords: [
      { code: 'mix-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      { code: 'mix-02', revision: 'r1', qty: '4', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' },
    ],
    targetUpsert: async (input) => createUpsertResult({
      written: 0,
      failed: 2,
      errors: [
        {
          key: input.records[0]._integration_idempotency_key,
          code: 'ERP_REJECTED',
          message: 'business rule rejected',
        },
      ],
    }),
  })
  const mixedFailureRun = await mixedFailure.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual' })
  assert.equal(mixedFailureRun.run.status, 'partial')
  assert.equal(mixedFailureRun.metrics.rowsFailed, 2)
  assert.deepEqual(
    mixedFailure.db.tables.get('integration_dead_letters').map((row) => row.error_code),
    ['ERP_REJECTED', 'TARGET_WRITE_AGGREGATE_FAILED'],
  )
  assert.equal(mixedFailure.db.tables.get('integration_dead_letters')[1].source_payload.failed, 1)
  assert.equal(await mixedFailure.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'mixed target failures do not advance watermark')

  // --- 4c.2. Unmatched target errors do not bind to the first record ----
  const unmatched = createRunnerHarness({
    sourceRecords: [
      { code: 'u-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      { code: 'u-02', revision: 'r1', qty: '4', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' },
    ],
    targetUpsert: async () => createUpsertResult({
      written: 0,
      failed: 0,
      errors: [
        {
          key: 'missing-key',
          code: 'ERP_UNKNOWN_RECORD',
          message: 'not mapped',
          record: { FNumber: 'remote-only', password: 'remote-secret' },
        },
      ],
    }),
  })
  await unmatched.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  const unmatchedLetter = unmatched.db.tables.get('integration_dead_letters')[0]
  assert.equal(unmatchedLetter.error_code, 'TARGET_WRITE_UNMATCHED_ERROR')
  assert.equal(unmatchedLetter.source_payload.adapterError, true)
  assert.equal(unmatchedLetter.source_payload.key, 'missing-key')
  assert.equal(unmatchedLetter.transformed_payload.password, '[redacted]')

  // --- 4d. ERP feedback writes target result summaries after upsert ----
  const feedbackCalls = []
  const feedback = createRunnerHarness({
    sourceRecords: [
      { code: 'k3-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
    ],
    targetUpsert: async (input) => createUpsertResult({
      written: 1,
      failed: 0,
      results: [
        {
          key: input.records[0]._integration_idempotency_key,
          externalId: 'k3_item_1',
          billNo: 'K3-BILL-001',
          responseMessage: 'saved',
        },
      ],
    }),
    erpFeedbackWriter: {
      async writeBack(input) {
        feedbackCalls.push(input)
        return {
          ok: true,
          skipped: false,
          projectId: input.pipeline.projectId,
          objectId: 'standard_materials',
          keyField: '_integration_idempotency_key',
          items: [
            { key: input.writeResult.results[0].key, fields: { erpSyncStatus: 'synced' } },
          ],
          result: { written: 1 },
        }
      },
    },
  })
  const feedbackRun = await feedback.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
  assert.equal(feedbackCalls.length, 1)
  assert.equal(feedbackCalls[0].pipeline.id, 'pipe_1')
  assert.equal(feedbackCalls[0].runId, feedbackRun.run.id)
  assert.equal(feedbackCalls[0].cleanRecords.length, 1)
  assert.equal(feedbackCalls[0].writeResult.results[0].externalId, 'k3_item_1')
  assert.deepEqual(feedbackRun.run.details.erpFeedback, [
    {
      ok: true,
      skipped: false,
      reason: null,
      projectId: 'project_1',
      objectId: 'standard_materials',
      keyField: '_integration_idempotency_key',
      items: 1,
      written: 1,
    },
  ])

  // --- 4e. Dry-run sampleLimit is a total cap across pages --------------
  let page = 0
  const pagedDryRun = createRunnerHarness({
    sourceRecords: [],
    sourceRead: async () => {
      page += 1
      return createReadResult({
        records: [
          { code: `p-${page}-1`, revision: 'r1', qty: '3', name: 'Bolt', updatedAt: `2026-04-24T0${page}:00:00.000Z` },
          { code: `p-${page}-2`, revision: 'r1', qty: '3', name: 'Nut', updatedAt: `2026-04-24T0${page}:10:00.000Z` },
        ],
        nextCursor: page < 3 ? `cursor-${page + 1}` : null,
        done: page >= 3,
      })
    },
  })
  const limitedDryRun = await pagedDryRun.runner.runPipeline({
    tenantId: 'tenant_1',
    pipelineId: 'pipe_1',
    mode: 'incremental',
    triggeredBy: 'manual',
    dryRun: true,
    sampleLimit: 2,
  })
  assert.equal(limitedDryRun.metrics.rowsRead, 2)
  assert.equal(page, 1, 'dry-run stops once total sampleLimit is reached')

  // --- 5. Replay processes dead-letter source payload and marks replayed -
  const replay = createRunnerHarness({
    sourceRecords: [],
  })
  const deadLetterStore = createDeadLetterStore({ db: replay.db, idGenerator: () => 'dl_1' })
  await deadLetterStore.createDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    runId: 'run_original',
    pipelineId: 'pipe_1',
    sourcePayload: { code: 'c-03', revision: 'r2', qty: '5', name: 'Washer', updatedAt: '2026-04-24T03:00:00.000Z' },
    transformedPayload: null,
    errorCode: 'VALIDATION_FAILED',
    errorMessage: 'old mapping failed',
  })
  const replayed = await replay.runner.replayDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    id: 'dl_1',
  })
  assert.equal(replayed.deadLetter.status, 'replayed')
  assert.equal(replayed.replay.metrics.rowsWritten, 1)
  assert.equal(replay.targetRows.size, 1)

  const truncatedReplay = createRunnerHarness({
    sourceRecords: [],
  })
  const truncatedStore = createDeadLetterStore({ db: truncatedReplay.db, idGenerator: () => 'dl_truncated' })
  await truncatedStore.createDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    runId: 'run_original',
    pipelineId: 'pipe_1',
    sourcePayload: {
      code: 'big-01',
      revision: 'r1',
      qty: '5',
      name: 'Big',
      details: Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field_${index}`, 'x'.repeat(2000)])),
    },
    transformedPayload: null,
    errorCode: 'VALIDATION_FAILED',
    errorMessage: 'large payload failed',
  })
  const replayError = await truncatedReplay.runner.replayDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    id: 'dl_truncated',
  }).catch((error) => error)
  assert.equal(replayError.name, 'PipelineRunnerError')
  assert.equal(replayError.details.reason, 'PAYLOAD_TRUNCATED')
  assert.equal(truncatedReplay.targetRows.size, 0, 'truncated replay is rejected before target write')

  // --- 5b. null / non-object sourcePayload is rejected before target write -
  // createDeadLetter validates sourcePayload is non-null, so simulate rows
  // that arrive with corrupted payloads via direct DB table injection.
  for (const [label, badPayload, expectedReason] of [
    ['null', null, 'NULL_PAYLOAD'],
    ['undefined', undefined, 'NULL_PAYLOAD'],
    ['array', [{ code: 'x' }], 'INVALID_PAYLOAD_TYPE'],
    ['string', 'raw-value', 'INVALID_PAYLOAD_TYPE'],
    ['number', 42, 'INVALID_PAYLOAD_TYPE'],
  ]) {
    const badPayloadHarness = createRunnerHarness({ sourceRecords: [] })
    const badStore = createDeadLetterStore({
      db: badPayloadHarness.db,
      idGenerator: () => `dl_bad_${label}`,
    })
    // Inject a row directly into the DB table to bypass createDeadLetter validation
    badPayloadHarness.db.tables.get('integration_dead_letters').push({
      id: `dl_bad_${label}`,
      tenant_id: 'tenant_1',
      workspace_id: null,
      run_id: 'run_original',
      pipeline_id: 'pipe_1',
      source_payload: badPayload,
      transformed_payload: null,
      error_code: 'VALIDATION_FAILED',
      error_message: `bad payload: ${label}`,
      retry_count: 0,
      status: 'open',
      created_at: '2026-04-26T00:00:00.000Z',
      updated_at: '2026-04-26T00:00:00.000Z',
    })
    const badError = await badPayloadHarness.runner.replayDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      id: `dl_bad_${label}`,
    }).catch((error) => error)
    assert.equal(badError.name, 'PipelineRunnerError',
      `${label} payload rejected with PipelineRunnerError`)
    assert.equal(badError.details.reason, expectedReason,
      `${label} payload reason is ${expectedReason}`)
    assert.equal(badPayloadHarness.targetRows.size, 0,
      `${label} payload is rejected before any target write`)
  }

  // --- 5c. markReplayed failure after successful replay does not throw ----
  // If markReplayed fails (DB down at cleanup time), the replay already wrote to ERP.
  // Throwing would cause the caller to retry → duplicate ERP write. Instead, return
  // a structured result with a warning so the caller knows the bookkeeping is inconsistent.
  {
    const markFailDb = createMockDb()
    const realDeadLetterStore = createDeadLetterStore({ db: markFailDb, idGenerator: () => 'dl_mark_fail' })
    await realDeadLetterStore.createDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      runId: 'run_original',
      pipelineId: 'pipe_1',
      sourcePayload: { code: 'c-mark', revision: 'r1', qty: '5', name: 'Screw', updatedAt: '2026-04-24T04:00:00.000Z' },
      transformedPayload: null,
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'original failure',
    })
    // Wrap the store: getDeadLetter works, markReplayed always throws
    const throwingMarkStore = {
      ...realDeadLetterStore,
      async markReplayed() {
        throw new Error('DB connection lost — cannot mark dead letter replayed')
      },
    }
    const markFailTargetRows = new Map()
    const markFailRunner = createPipelineRunner({
      pipelineRegistry: createPipelineRegistry(
        { ...createRunnerHarness({ sourceRecords: [] }).pipeline },
        markFailDb
      ),
      externalSystemRegistry: createExternalSystemRegistry(),
      adapterRegistry: createAdapterRegistry()
        .registerAdapter('mock-source', () => ({
          async testConnection() { return { ok: true } },
          async listObjects() { return [] },
          async getSchema() { return { fields: [] } },
          async read() { return createReadResult({ records: [] }) },
          async upsert() { throw new Error('source upsert should not be called') },
        }))
        .registerAdapter('mock-target', () => ({
          async testConnection() { return { ok: true } },
          async listObjects() { return [] },
          async getSchema() { return { fields: [] } },
          async read() { return createReadResult({ records: [] }) },
          async upsert(input) {
            for (const record of input.records) {
              markFailTargetRows.set(record._integration_idempotency_key, record)
            }
            return createUpsertResult({ written: input.records.length, skipped: 0, results: input.records.map((r) => ({ key: r._integration_idempotency_key })) })
          },
        })),
      deadLetterStore: throwingMarkStore,
      watermarkStore: createWatermarkStore({ db: markFailDb }),
      runLogger: createRunLogger({ pipelineRegistry: createPipelineRegistry(
        { ...createRunnerHarness({ sourceRecords: [] }).pipeline },
        markFailDb
      ) }),
    })
    const markFailResult = await markFailRunner.replayDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      id: 'dl_mark_fail',
    })
    assert.equal(markFailTargetRows.size, 1, 'ERP write succeeded despite markReplayed failure')
    assert.ok(markFailResult.warning, 'result includes a warning when markReplayed fails')
    assert.equal(markFailResult.warning.code, 'MARK_REPLAYED_FAILED', 'warning code identifies the failure')
    assert.match(markFailResult.warning.message, /DB connection lost/, 'warning message includes original error')
    assert.equal(markFailResult.deadLetter.status, 'open', 'dead letter status remains open when marking failed')
    assert.ok(markFailResult.replay.metrics.rowsWritten >= 1, 'replay metrics confirm write happened')
  }

  // --- 6. Dead-letter status guard — already-replayed letter is rejected --
  // The first replay in scenario 5 left dl_1 in status='replayed'. A second
  // replay attempt must throw before any ERP call happens.
  // --- OWNER REVIEW P1 (20260805): K3 live writes are C6-ONLY at the runner layer ---
  {
    const k3Run = createRunnerHarness({ sourceRecords: [{ code: 'c-run', revision: 'r1', qty: '1', name: 'X', updatedAt: '2026-08-05T00:00:00.000Z' }], targetSystemKind: 'erp:k3-wise-webapi' })
    const runRefusal = await k3Run.runner.runPipeline({
      tenantId: 'tenant_1', workspaceId: null, pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'test',
    }).catch((error) => error)
    assert.ok(runRefusal instanceof Error, 'K3-target live run must refuse')
    assert.equal(runRefusal.details && runRefusal.details.code, 'K3_WISE_PIPELINE_RUN_DISABLED')
    assert.equal(k3Run.targetRows.size, 0, 'nothing may be written')
    // Discriminating control: with dryRun the guard must NOT fire — the next failure is the
    // harness registry not knowing the K3 kind (adapter creation), proving the guard keys on
    // dryRun, not on the kind alone.
    const dryProbe = await k3Run.runner.runPipeline({
      tenantId: 'tenant_1', workspaceId: null, pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'test', dryRun: true,
    }).catch((error) => error)
    assert.ok(dryProbe instanceof Error)
    assert.notEqual(dryProbe.details && dryProbe.details.code, 'K3_WISE_PIPELINE_RUN_DISABLED',
      'dry-run must pass the guard (its failure here is the harness registry, by design)')
  }

  // --- RATIFIED (owner, 20260805): replay is DISABLED for K3 WISE targets ---
  // The guard fires in replayDeadLetter BEFORE runPipeline — before any read, any run
  // record, any adapter creation — so the unregistered K3 kind never reaches the registry.
  // The successful replay above (mock-target) is the POSITIVE CONTROL: the refusal below is
  // attributable to the KIND, not to replay being broken.
  {
    const k3Replay = createRunnerHarness({ sourceRecords: [], targetSystemKind: 'erp:k3-wise-webapi' })
    const k3Letters = createDeadLetterStore({ db: k3Replay.db, idGenerator: () => 'dl_k3' })
    await k3Letters.createDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      runId: 'run_k3',
      pipelineId: 'pipe_1',
      sourcePayload: { code: 'c-k3', revision: 'r1', qty: '1', name: 'K3 row', updatedAt: '2026-08-05T00:00:00.000Z' },
      transformedPayload: null,
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'k3 row failed',
    })
    const k3Refusal = await k3Replay.runner.replayDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      id: 'dl_k3',
    }).catch((error) => error)
    assert.ok(k3Refusal instanceof Error, 'K3-target replay must refuse')
    assert.equal(k3Refusal.details && k3Refusal.details.code, 'K3_WISE_REPLAY_DISABLED')
    assert.equal(k3Replay.targetRows.size, 0, 'nothing may be written by a refused replay')
    const k3LetterAfter = await k3Letters.getDeadLetter({ tenantId: 'tenant_1', workspaceId: null, id: 'dl_k3' })
    assert.equal(k3LetterAfter.status, 'open', 'the letter stays open — refusal is not consumption')
  }

  // --- E4 / G-4 PARITY (20260901): the SIBLING K3 kind, refused at the SAME replay gate ---
  // The gate above named `erp:k3-wise-webapi` as a literal, so `erp:k3-wise-sqlserver` — the other
  // K3 transport — walked past it and replayed a live write. It is now matched by the fence's
  // kind predicate, with the same code and the same "letter stays open" property. The mock-target
  // replay above remains the POSITIVE CONTROL: this refusal is attributable to the KIND.
  {
    const sqlReplay = createRunnerHarness({ sourceRecords: [], targetSystemKind: 'erp:k3-wise-sqlserver' })
    const sqlLetters = createDeadLetterStore({ db: sqlReplay.db, idGenerator: () => 'dl_k3sql' })
    await sqlLetters.createDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      runId: 'run_k3sql',
      pipelineId: 'pipe_1',
      sourcePayload: { code: 'c-k3sql', revision: 'r1', qty: '1', name: 'K3 SQL row', updatedAt: '2026-09-01T00:00:00.000Z' },
      transformedPayload: null,
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'k3 sqlserver row failed',
    })
    const sqlRefusal = await sqlReplay.runner.replayDeadLetter({
      tenantId: 'tenant_1',
      workspaceId: null,
      id: 'dl_k3sql',
    }).catch((error) => error)
    assert.ok(sqlRefusal instanceof Error, 'K3 SQL Server-target replay must refuse')
    assert.equal(sqlRefusal.details && sqlRefusal.details.code, 'K3_WISE_REPLAY_DISABLED')
    assert.equal(sqlReplay.targetRows.size, 0, 'nothing may be written by a refused replay')
    const sqlLetterAfter = await sqlLetters.getDeadLetter({ tenantId: 'tenant_1', workspaceId: null, id: 'dl_k3sql' })
    assert.equal(sqlLetterAfter.status, 'open', 'the letter stays open — refusal is not consumption')
  }

  const doubleReplay = await replay.runner.replayDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    id: 'dl_1',
  }).catch((error) => error)
  assert.equal(doubleReplay.name, 'PipelineRunnerError', 'double-replay rejected with PipelineRunnerError')
  assert.match(doubleReplay.message, /status is not open/, 'error message identifies the problem')
  assert.equal(doubleReplay.details.status, 'replayed', 'error details include current status')
  assert.equal(doubleReplay.details.id, 'dl_1', 'error details include dead letter id')
  assert.equal(replay.targetRows.size, 1, 'target unchanged after rejected double-replay')

  // Discarded dead letter is also rejected
  const discardHarness = createRunnerHarness({ sourceRecords: [] })
  const discardStore = createDeadLetterStore({ db: discardHarness.db, idGenerator: () => 'dl_discarded' })
  await discardStore.createDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    runId: 'run_original',
    pipelineId: 'pipe_1',
    sourcePayload: { code: 'c-04', revision: 'r1', qty: '1', name: 'Nut', updatedAt: '2026-04-24T04:00:00.000Z' },
    errorCode: 'VALIDATION_FAILED',
    errorMessage: 'failed',
    status: 'discarded',
  })
  const discardReplay = await discardHarness.runner.replayDeadLetter({
    tenantId: 'tenant_1',
    workspaceId: null,
    id: 'dl_discarded',
  }).catch((error) => error)
  assert.equal(discardReplay.name, 'PipelineRunnerError', 'discarded letter replay rejected')
  assert.equal(discardReplay.details.status, 'discarded', 'error details include discarded status')
  assert.equal(discardHarness.targetRows.size, 0, 'target unchanged after rejected discarded-letter replay')

  // --- 7. finishRun failure does not mask original pipeline error ----------
  // If finishRun itself throws (e.g. DB is down at the moment of failure),
  // the caller must still see the ORIGINAL pipeline error, not the DB error.
  {
    const failingDb = createMockDb()
    const failingPipelineRegistry = createPipelineRegistry(
      { ...createRunnerHarness({ sourceRecords: [] }).pipeline },
      failingDb
    )
    // Build a runLogger where finishRun always throws a secondary DB error
    const throwingRunLogger = {
      async startRun(input) {
        const id = 'run_fail_test'
        const row = {
          id,
          tenant_id: input.tenantId,
          workspace_id: input.workspaceId ?? null,
          pipeline_id: input.pipelineId,
          mode: input.mode,
          triggered_by: input.triggeredBy,
          status: input.status,
          rows_read: 0,
          rows_cleaned: 0,
          rows_written: 0,
          rows_failed: 0,
          started_at: input.startedAt || null,
          details: input.details || {},
        }
        await failingDb.insertOne('integration_runs', row)
        return { id, tenantId: input.tenantId, workspaceId: input.workspaceId ?? null, pipelineId: input.pipelineId, status: 'running', details: {} }
      },
      async finishRun() {
        throw new Error('DB connection lost — cannot update run status')
      },
    }
    const failRunner = createPipelineRunner({
      pipelineRegistry: failingPipelineRegistry,
      externalSystemRegistry: createExternalSystemRegistry(),
      adapterRegistry: createAdapterRegistry()
        .registerAdapter('mock-source', () => ({
          async testConnection() { return { ok: true } },
          async listObjects() { return [] },
          async getSchema() { return { fields: [] } },
          async read() { throw new Error('source read failed: network timeout') },
          async upsert() { throw new Error('source upsert should not be called') },
        }))
        .registerAdapter('mock-target', () => ({
          async testConnection() { return { ok: true } },
          async listObjects() { return [] },
          async getSchema() { return { fields: [] } },
          async read() { return createReadResult({ records: [] }) },
          async upsert() { return createUpsertResult({ written: 0, skipped: 0, results: [] }) },
        })),
      deadLetterStore: createDeadLetterStore({ db: failingDb }),
      watermarkStore: createWatermarkStore({ db: failingDb }),
      runLogger: throwingRunLogger,
    })
    const originalError = await failRunner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'manual',
      triggeredBy: 'api',
    }).catch((error) => error)
    assert.equal(originalError.name, 'PipelineRunnerError', 'error is PipelineRunnerError even when finishRun throws')
    assert.match(originalError.details.cause, /source read failed/, 'original pipeline error preserved in cause')
    assert.doesNotMatch(originalError.message + (originalError.details.cause || ''), /DB connection lost/, 'secondary finishRun error is suppressed')
  }

  // --- 11. dryRun string coercion (REST API hand-typed booleans) ---------
  {
    const stringDry = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    const result = await stringDry.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      dryRun: 'true',  // STRING — would previously fall through to LIVE run via strict ===
      sampleLimit: 1,
    })
    assert.equal(stringDry.targetRows.size, 0, 'dryRun: "true" (string) must NOT write to target')
    assert.equal(stringDry.db.tables.get('integration_dead_letters').length, 0, 'dryRun: "true" (string) must NOT create dead letters')
    assert.equal(await stringDry.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null, 'dryRun: "true" (string) must NOT advance watermark')
    assert.ok(result.preview, 'dryRun: "true" (string) must produce preview object')
    assert.equal(result.preview.records.length, 1, 'preview captured the cleaned record')
  }

  // --- 12. dryRun numeric 1 / Chinese "是" also work ---------------------
  for (const truthyVariant of [1, '是', 'YES', 'on']) {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    await harness.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      dryRun: truthyVariant,
      sampleLimit: 1,
    })
    assert.equal(
      harness.targetRows.size,
      0,
      `dryRun: ${JSON.stringify(truthyVariant)} must be honored as truthy and NOT write to target`,
    )
  }

  // --- 13. dryRun explicit "false" / 0 / "否" → real run ------------------
  for (const falsyVariant of [false, 'false', 0, '否', '']) {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    await harness.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      dryRun: falsyVariant,
      sampleLimit: 1,
    })
    assert.equal(
      harness.targetRows.size,
      1,
      `dryRun: ${JSON.stringify(falsyVariant)} should be falsy → live run writes 1 row`,
    )
  }

  // --- 14. dryRun "maybe" (unknown) throws PipelineRunnerError -----------
  {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    const error = await harness.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      dryRun: 'maybe',
    }).catch((err) => err)
    assert.equal(error.name, 'PipelineRunnerError', 'unknown string for dryRun should throw PipelineRunnerError')
    assert.equal(error.details.field, 'input.dryRun', 'error includes the field name')
  }

  // --- 15. allowInactive string coercion: inactive pipeline + "true" runs ---
  {
    const inactive = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
      pipelineOverrides: { status: 'paused' },
    })

    // Without allowInactive: rejected
    const rejected = await inactive.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
    }).catch((err) => err)
    assert.equal(rejected.name, 'PipelineRunnerError', 'paused pipeline rejected when allowInactive unset')
    assert.equal(rejected.message, 'pipeline is not active')

    // With allowInactive: "true" (string) — must allow the run
    const allowed = await inactive.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      allowInactive: 'true',  // STRING — would previously be rejected via strict !== true
    })
    assert.ok(allowed.run, 'allowInactive: "true" (string) lets the inactive pipeline run')
    assert.equal(allowed.metrics.rowsRead, 1, 'inactive pipeline with allowInactive: "true" reads source')
  }

  // --- 16. allowInactive Chinese "是" / numeric 1 also work --------------
  for (const truthyVariant of ['是', 1, 'YES']) {
    const inactive = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
      pipelineOverrides: { status: 'paused' },
    })
    const result = await inactive.runner.runPipeline({
      tenantId: 'tenant_1',
      pipelineId: 'pipe_1',
      mode: 'incremental',
      triggeredBy: 'manual',
      allowInactive: truthyVariant,
    })
    assert.ok(result.run, `allowInactive: ${JSON.stringify(truthyVariant)} lets the inactive pipeline run`)
  }

  // --- 17. missing pipeline returns a structured runner error ------------
  {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    const runner = createPipelineRunner({
      pipelineRegistry: {
        async getPipeline(input) {
          assert.equal(input.id, 'missing_pipe')
          return null
        },
      },
      externalSystemRegistry: createExternalSystemRegistry(),
      adapterRegistry: createAdapterRegistry()
        .registerAdapter('mock-source', () => ({
          async testConnection() { return { ok: true } },
          async listObjects() { return [] },
          async getSchema() { return { fields: [] } },
          async read() { return createReadResult({ records: [] }) },
          async upsert() { return createUpsertResult({ written: 0 }) },
        }))
        .registerAdapter('mock-target', () => ({
          async testConnection() { return { ok: true } },
          async listObjects() { return [] },
          async getSchema() { return { fields: [] } },
          async read() { return createReadResult({ records: [] }) },
          async upsert() { return createUpsertResult({ written: 0 }) },
        })),
      deadLetterStore: createDeadLetterStore({ db: harness.db }),
      watermarkStore: createWatermarkStore({ db: harness.db }),
      runLogger: createRunLogger({
        pipelineRegistry: createPipelineRegistry(harness.pipeline, harness.db),
      }),
    })

    const error = await runner.runPipeline({
      tenantId: 'tenant_1',
      workspaceId: null,
      pipelineId: 'missing_pipe',
      mode: 'manual',
      triggeredBy: 'api',
    }).catch((err) => err)
    assert.equal(error.name, 'PipelineRunnerError')
    assert.equal(error.message, 'pipeline not found')
    assert.equal(error.details.pipelineId, 'missing_pipe')
    assert.equal(error.details.tenantId, 'tenant_1')
    assert.equal(error.details.workspaceId, null)
    assert.doesNotMatch(error.stack || '', /Cannot read properties/)
    assert.equal(harness.db.tables.get('integration_runs').length, 0, 'missing pipeline fails before creating run rows')
  }

  // --- 18. abandonStaleRuns called before run and is best-effort ----------
  {
    const staleDb = createMockDb()
    const stalePipeline = {
      id: 'pipe_1', tenantId: 'tenant_1', workspaceId: null, projectId: 'project_1',
      sourceSystemId: 'source_1', sourceObject: 'materials',
      targetSystemId: 'target_1', targetObject: 'BD_MATERIAL',
      mode: 'manual', status: 'active',
      idempotencyKeyFields: ['code', 'revision'],
      options: { batchSize: 100 },
      fieldMappings: [
        { sourceField: 'code', targetField: 'FNumber', transform: ['trim', 'upper'], validation: [{ type: 'required' }] },
        { sourceField: 'qty', targetField: 'FQty', transform: { fn: 'toNumber' }, validation: [{ type: 'min', value: 1 }] },
        { sourceField: 'name', targetField: 'FName', transform: { fn: 'trim' }, validation: [{ type: 'required' }] },
      ],
    }
    const staleSourceRecord = { code: 'a-01', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' }
    const staleAdapterRegistry = createAdapterRegistry()
      .registerAdapter('mock-source', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() { return createReadResult({ records: [staleSourceRecord] }) },
        async upsert() { throw new Error('should not upsert on source') },
      }))
      .registerAdapter('mock-target', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() { return createReadResult({ records: [] }) },
        async upsert(input) { return createUpsertResult({ written: input.records.length, skipped: 0, results: [] }) },
      }))

    function buildRunner(registryExtension = {}) {
      const registry = { ...createPipelineRegistry(stalePipeline, staleDb), ...registryExtension }
      return createPipelineRunner({
        pipelineRegistry: registry,
        externalSystemRegistry: createExternalSystemRegistry(),
        adapterRegistry: staleAdapterRegistry,
        deadLetterStore: createDeadLetterStore({ db: staleDb }),
        watermarkStore: createWatermarkStore({ db: staleDb }),
        runLogger: createRunLogger({ pipelineRegistry: registry }),
      })
    }

    // 18a: abandonStaleRuns is called with correct tenant/pipeline context
    const abandonCalls = []
    const runnerWithAbandon = buildRunner({
      async abandonStaleRuns(input) { abandonCalls.push(input); return [] },
    })
    await runnerWithAbandon.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'api' })
    assert.equal(abandonCalls.length, 1, 'abandonStaleRuns called once before run')
    assert.equal(abandonCalls[0].tenantId, 'tenant_1', 'abandonStaleRuns receives tenantId')
    assert.equal(abandonCalls[0].pipelineId, 'pipe_1', 'abandonStaleRuns receives pipelineId')

    // 18b: abandonStaleRuns throws -> pipeline still runs (best-effort protection)
    const resilientRunner = buildRunner({
      async abandonStaleRuns() { throw new Error('DB connection lost during stale-run cleanup') },
    })
    const resilientResult = await resilientRunner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'api',
    })
    assert.ok(resilientResult.run, 'pipeline run succeeds even when abandonStaleRuns throws')
    assert.equal(resilientResult.metrics.rowsRead, 1, 'pipeline reads source despite cleanup failure')

    // 18c: registry without abandonStaleRuns (typeof check) -> no TypeError
    const plainRunner = buildRunner()
    const plainResult = await plainRunner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'api',
    })
    assert.ok(plainResult.run, 'pipeline runs fine when registry has no abandonStaleRuns')
  }

  // --- 19. finishRun failure in success path returns warning, not error ----
  {
    const db18 = createMockDb()
    const pipeline18 = {
      id: 'pipe_1', tenantId: 'tenant_1', workspaceId: null, projectId: 'project_1',
      sourceSystemId: 'source_1', sourceObject: 'materials',
      targetSystemId: 'target_1', targetObject: 'BD_MATERIAL',
      mode: 'manual', status: 'active',
      idempotencyKeyFields: ['code', 'revision'],
      options: { batchSize: 100 },
      fieldMappings: [
        { sourceField: 'code', targetField: 'FNumber', transform: ['trim', 'upper'], validation: [{ type: 'required' }] },
        { sourceField: 'name', targetField: 'FName', transform: { fn: 'trim' }, validation: [{ type: 'required' }] },
      ],
    }
    const targetRows18 = new Map()
    const adapterRegistry18 = createAdapterRegistry()
      .registerAdapter('mock-source', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() {
          return createReadResult({ records: [
            { code: 'mat-01', revision: 'r1', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
          ] })
        },
        async upsert() { throw new Error('source upsert should not be called') },
      }))
      .registerAdapter('mock-target', () => ({
        async testConnection() { return { ok: true } },
        async listObjects() { return [] },
        async getSchema() { return { fields: [] } },
        async read() { return createReadResult({ records: [] }) },
        async upsert(input) {
          for (const record of input.records) targetRows18.set(record._integration_idempotency_key, record)
          return createUpsertResult({ written: input.records.length, skipped: 0, results: [] })
        },
      }))

    function buildRunner18(pipelineRegistryOverride = {}) {
      const registry = { ...createPipelineRegistry(pipeline18, db18), ...pipelineRegistryOverride }
      return createPipelineRunner({
        pipelineRegistry: registry,
        externalSystemRegistry: createExternalSystemRegistry(),
        adapterRegistry: adapterRegistry18,
        deadLetterStore: createDeadLetterStore({ db: db18 }),
        watermarkStore: createWatermarkStore({ db: db18 }),
        runLogger: createRunLogger({ pipelineRegistry: registry }),
      })
    }

    // 19a: finishRun throws (DB down) after ERP write -> returns warning, not error
    const throwingRunner = buildRunner18({
      async updatePipelineRun() {
        throw new Error('DB connection lost after ERP write')
      },
    })
    const warnResult = await throwingRunner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'api',
    })
    assert.ok(warnResult.run, 'result.run is present even when finishRun throws')
    assert.equal(warnResult.metrics.rowsWritten, 1, 'ERP write completed before finishRun threw')
    assert.ok(warnResult.warning, 'warning field present when finishRun fails')
    assert.equal(warnResult.warning.code, 'FINISH_RUN_FAILED', 'warning code is FINISH_RUN_FAILED')
    assert.equal(typeof warnResult.warning.message, 'string', 'warning message is a string')
    assert.equal(targetRows18.size, 1, 'target record was written despite finishRun failure')

    // 19b: normal finishRun (no override) — no warning field
    const normalRunner = buildRunner18()
    const normalResult = await normalRunner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'manual', triggeredBy: 'api',
    })
    assert.ok(normalResult.run, 'normal result has run')
    assert.equal(normalResult.run.status, 'succeeded', 'run status is succeeded')
    assert.equal(normalResult.warning, undefined, 'no warning when finishRun succeeds')
  }

  // --- 20. maxPagesReached signal in run details when cap exhausted ---------
  {
    // Source returns 3 pages of records; pipeline maxPages=2 → cap hit, more data unread
    let cappedPage = 0
    const cappedHarness = createRunnerHarness({
      sourceRecords: [],
      pipelineOverrides: { options: { batchSize: 100, maxPages: 2 } },
      sourceRead: async () => {
        cappedPage += 1
        return createReadResult({
          records: [
            { code: `cap-${cappedPage}-1`, revision: 'r1', qty: '1', name: 'Bolt', updatedAt: `2026-04-24T0${cappedPage}:00:00.000Z` },
          ],
          nextCursor: cappedPage < 3 ? `cursor-${cappedPage + 1}` : null,
          done: cappedPage >= 3,
        })
      },
    })
    const cappedResult = await cappedHarness.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual',
    })
    assert.equal(cappedResult.run.details.maxPagesReached, true,
      'maxPagesReached=true when source has more data and page cap is hit')
    assert.equal(cappedResult.run.details.pagesProcessed, 2,
      'pagesProcessed reflects the number of pages read')
    assert.equal(cappedResult.run.status, 'partial',
      'a capped source read is incomplete and must not be marked succeeded')
    assert.equal(cappedResult.run.details.watermarkAdvanced, false,
      'a capped source read must not advance the watermark and skip unread rows')
    assert.equal(await cappedHarness.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null,
      'maxPagesReached blocks watermark persistence')
    assert.equal(cappedPage, 2, 'source read called exactly maxPages times')

    // Source returns 1 page (done=true) → maxPagesReached=false, exited normally
    let normalPage = 0
    const normalHarness = createRunnerHarness({
      sourceRecords: [],
      pipelineOverrides: { options: { batchSize: 100, maxPages: 5 } },
      sourceRead: async () => {
        normalPage += 1
        return createReadResult({
          records: [
            { code: `n-${normalPage}-1`, revision: 'r1', qty: '1', name: 'Bolt', updatedAt: `2026-04-24T01:00:00.000Z` },
          ],
          nextCursor: null,
          done: true,
        })
      },
    })
    const normalResult = await normalHarness.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual',
    })
    assert.equal(normalResult.run.details.maxPagesReached, false,
      'maxPagesReached=false when source signals done before cap')
    assert.equal(normalResult.run.details.pagesProcessed, 1,
      'pagesProcessed=1 when single page completes the run')
    assert.equal(normalResult.run.details.nextCursor, null,
      'normal terminal reads do not persist a stale previous cursor')
  }

  // --- 20b. Watermark cursors are internal and values-free in persisted run details.
  {
    const secretTiebreaker = 'PART-SECRET-001'
    const sensitiveCursor = encodeWatermarkCursor({
      v: 1,
      mode: 'wm-composite',
      type: 'updated_at',
      field: 'updatedAt',
      value: '2026-04-24T01:00:00.000Z',
      tiebreaker: 'code',
      tiebreakerValue: secretTiebreaker,
    })
    let page = 0
    const cursorHarness = createRunnerHarness({
      sourceRecords: [],
      pipelineOverrides: { options: { batchSize: 1, maxPages: 1 } },
      sourceRead: async () => {
        page += 1
        return createReadResult({
          records: [
            { code: secretTiebreaker, revision: 'r1', qty: '1', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
          ],
          nextCursor: sensitiveCursor,
          done: false,
        })
      },
    })
    const result = await cursorHarness.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual',
    })
    assert.equal(page, 1)
    assert.equal(result.run.status, 'partial')
    assert.equal(result.run.details.nextCursor, null)
    assert.equal(result.run.details.nextCursorRedacted, true)
    assert.equal(result.run.details.nextCursorKind, 'watermark')
    assert.equal(result.run.details.watermarkAdvanced, false)
    assert.equal(await cursorHarness.db.selectOne('integration_watermarks', { pipeline_id: 'pipe_1' }), null,
      'redacted incomplete watermark cursor does not advance the store')
    const serializedDetails = JSON.stringify(result.run.details)
    assert.ok(!serializedDetails.includes(secretTiebreaker), 'run details must not leak cursor tiebreaker source values')
    assert.ok(!serializedDetails.includes(sensitiveCursor), 'run details must not persist the raw watermark cursor')
  }

  // --- 21. invalid source record (null/array/scalar) → dead letter, run continues
  {
    // Source returns a mix of nulls, valid records, and a scalar; transformRecord
    // throws TransformError on non-objects, so without per-record guard the entire
    // run dies on the first null. Verify each invalid record becomes its own
    // dead letter with INVALID_SOURCE_RECORD and valid records still write.
    let mixedPage = 0
    const mixedHarness = createRunnerHarness({
      sourceRecords: [],
      sourceRead: async () => {
        mixedPage += 1
        return createReadResult({
          records: [
            null,
            { code: 'valid-1', revision: 'r1', qty: '3', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
            undefined,
            'raw-string-not-an-object',
            { code: 'valid-2', revision: 'r1', qty: '5', name: 'Nut', updatedAt: '2026-04-24T01:10:00.000Z' },
            [{ nested: 'array' }],
          ],
          done: true,
          nextCursor: null,
        })
      },
    })
    const mixedResult = await mixedHarness.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual',
    })
    assert.equal(mixedResult.run.status, 'partial', 'run completes with partial status')
    assert.equal(mixedResult.metrics.rowsRead, 6, 'all 6 records counted as read')
    assert.equal(mixedResult.metrics.rowsCleaned, 2, 'two valid records cleaned')
    assert.equal(mixedResult.metrics.rowsWritten, 2, 'two valid records written to target')
    assert.equal(mixedResult.metrics.rowsFailed, 4, 'four invalid records failed')
    assert.equal(mixedHarness.targetRows.size, 2, 'target has the two valid records only')

    // Each invalid record produced its own dead letter with INVALID_SOURCE_RECORD
    const deadLetters = mixedHarness.db.tables.get('integration_dead_letters')
    const invalidLetters = deadLetters.filter((row) => row.error_code === 'INVALID_SOURCE_RECORD')
    assert.equal(invalidLetters.length, 4, 'four INVALID_SOURCE_RECORD dead letters created')
    const messages = invalidLetters.map((row) => row.error_message).sort()
    assert.ok(messages.some((m) => m.includes('null')), 'null reported in error message')
    assert.ok(messages.some((m) => m.includes('undefined')), 'undefined reported')
    assert.ok(messages.some((m) => m.includes('array')), 'array reported')
    assert.ok(messages.some((m) => m.includes('string')), 'string reported')
  }

  // --- 22. invalid runner paging options fall back / cap safely ----------
  {
    const invalidOptionLimits = []
    const invalidOptionHarness = createRunnerHarness({
      sourceRecords: [],
      pipelineOverrides: { options: { batchSize: 0, maxPages: 0 } },
      sourceRead: async (input) => {
        invalidOptionLimits.push(input.limit)
        return createReadResult({
          records: [
            { code: 'fallback-1', revision: 'r1', qty: '1', name: 'Bolt', updatedAt: '2026-04-24T01:00:00.000Z' },
          ],
          done: true,
          nextCursor: null,
        })
      },
    })
    const invalidOptionResult = await invalidOptionHarness.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual',
    })
    assert.equal(invalidOptionLimits[0], 1000, 'batchSize=0 falls back to default batch size')
    assert.equal(invalidOptionResult.metrics.rowsRead, 1, 'maxPages=0 falls back instead of producing a silent no-op')
    assert.equal(invalidOptionResult.run.details.pagesProcessed, 1, 'fallback maxPages allows one page to run')
    assert.equal(invalidOptionHarness.targetRows.size, 1, 'valid record still writes with invalid option fallbacks')

    const hugeOptionLimits = []
    const hugeOptionHarness = createRunnerHarness({
      sourceRecords: [],
      pipelineOverrides: { options: { batchSize: 999999, maxPages: 1 } },
      sourceRead: async (input) => {
        hugeOptionLimits.push(input.limit)
        return createReadResult({
          records: [
            { code: 'cap-1', revision: 'r1', qty: '1', name: 'Nut', updatedAt: '2026-04-24T02:00:00.000Z' },
          ],
          done: true,
          nextCursor: null,
        })
      },
    })
    await hugeOptionHarness.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'incremental', triggeredBy: 'manual',
    })
    assert.equal(hugeOptionLimits[0], 10000, 'huge batchSize is capped before adapter read()')
  }

  // --- 14. DF-N2-2b: per-row write-outcome provenance, normalized + idempotency-keyed ---
  {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'prov-ok', revision: 'r1', qty: '2', name: 'Widget', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
    })
    const res = await harness.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
    assert.equal(res.run.status, 'succeeded')
    const events = res.run.provenanceEvents
    assert.equal(events.length, 1, 'one write-outcome event for the one written row')
    const ev = events[0]
    assert.equal(ev.eventType, 'target_write_succeeded')
    assert.ok(typeof ev.rowId === 'string' && ev.rowId.length > 0, 'rowId is the idempotency key')
    assert.equal(ev.runId, res.run.id, 'event carries the run id')
    assert.match(ev.at, /^\d{4}-\d{2}-\d{2}T.*Z$/, 'at normalized to ISO (proves normalizeProvenanceEvent ran)')
    assert.deepEqual(Object.keys(ev).sort(), ['at', 'attrs', 'eventType', 'rowId', 'runId'], 'canonical contract shape only')
    assert.equal(res.run.details.provenanceCap, 500, 'cap surfaced in run details')
  }

  // --- 15. DF-N2-2b KEYSTONE: a secret-shaped VALUE in attrs is scrubbed BEFORE persist ---
  // Proves the shared value-scrubber (payload-redaction SECRET_VALUE_PATTERNS, the #1882 F1
  // fix) actually runs on provenance attrs via normalizeProvenanceEvents — not trusted blind.
  // This assertion FAILS if normalize/scrub is bypassed (raw password would survive).
  {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'leak-01', revision: 'r1', qty: '1', name: 'Leak', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
      targetUpsert: async (input) => createUpsertResult({
        written: 0,
        failed: 1,
        errors: [{
          key: input.records[0]._integration_idempotency_key,
          code: 'TARGET_AUTH',
          message: 'connect failed: postgres://erp:S3cretPass@10.0.0.5:5432/k3db',
        }],
      }),
    })
    const res = await harness.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
    const events = res.run.provenanceEvents
    assert.equal(events.length, 1, 'one target_write_failed event')
    assert.equal(events[0].eventType, 'target_write_failed')
    const msg = events[0].attrs.errorMessage
    assert.ok(!msg.includes('S3cretPass'), 'password VALUE scrubbed from provenance attrs (value-scrub ran)')
    assert.match(msg, /postgres:\/\/erp:\[redacted\]@10\.0\.0\.5/, 'DSN context preserved, password masked')
  }

  // --- 16. DF-N2-2b: per-run cap (drop overflow, counter in details) + per-row uniqueness ---
  {
    const many = Array.from({ length: 502 }, (_, i) => ({
      code: `cap-${i}`, revision: 'r1', qty: '1', name: `N${i}`, updatedAt: '2026-04-24T01:00:00.000Z',
    }))
    const harness = createRunnerHarness({ sourceRecords: many, pipelineOverrides: { options: { batchSize: 1000 } } })
    const res = await harness.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
    assert.equal(res.run.status, 'succeeded')
    const events = res.run.provenanceEvents
    assert.equal(events.length, 500, 'events capped at MAX_PROVENANCE_EVENTS')
    assert.equal(res.run.details.provenanceDropped, 2, 'overflow counted in details, not appended')
    assert.equal(res.run.details.provenanceCap, 500)
    assert.equal(new Set(events.map((e) => e.rowId)).size, 500, 'one event per row (no duplicate rowIds)')
  }

  // --- 17. DF-N2-2b: replay does NOT duplicate lineage (new run, original untouched) ---
  {
    let attempt = 0
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'replay-01', revision: 'r1', qty: '1', name: 'Replay', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
      targetUpsert: async (input) => {
        attempt += 1
        if (attempt === 1) {
          return createUpsertResult({ written: 0, failed: 1, errors: [{ key: input.records[0]._integration_idempotency_key, code: 'TARGET_TEMP', message: 'temporary target failure' }] })
        }
        return createUpsertResult({ written: 1, failed: 0, results: input.records.map((r) => ({ key: r._integration_idempotency_key })) })
      },
    })
    const firstRun = await harness.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
    const firstRunId = firstRun.run.id
    assert.equal(firstRun.run.provenanceEvents.length, 1)
    assert.equal(firstRun.run.provenanceEvents[0].eventType, 'target_write_failed')
    const deadLetter = harness.db.tables.get('integration_dead_letters')[0]
    assert.ok(deadLetter, 'first run produced a dead letter to replay')
    const replay = await harness.runner.replayDeadLetter({ tenantId: 'tenant_1', workspaceId: null, id: deadLetter.id })
    const replayRunId = replay.replay.run.id
    assert.notEqual(replayRunId, firstRunId, 'replay creates a NEW run')
    assert.equal(replay.replay.run.provenanceEvents.length, 1, 'replay run has exactly one event')
    assert.equal(replay.replay.run.provenanceEvents[0].eventType, 'target_write_succeeded')
    const originalRow = harness.db.tables.get('integration_runs').find((r) => r.id === firstRunId)
    assert.equal(originalRow.provenance_events.length, 1, 'original run lineage is NOT rewritten/duplicated by replay')
    assert.equal(originalRow.provenance_events[0].eventType, 'target_write_failed')
  }

  // --- 18. DF-N2-2b: failed-run path keeps lineage for rows written before a mid-run throw ---
  {
    let pageReads = 0
    const harness = createRunnerHarness({
      sourceRecords: [],
      sourceRead: async () => {
        pageReads += 1
        if (pageReads === 1) {
          return createReadResult({ records: [{ code: 'pre-throw', revision: 'r1', qty: '1', name: 'Early', updatedAt: '2026-04-24T01:00:00.000Z' }], done: false, nextCursor: 'page-2' })
        }
        throw new Error('source read exploded on page 2')
      },
    })
    await assert.rejects(
      () => harness.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' }),
      /pipeline run failed/,
    )
    const runRow = harness.db.tables.get('integration_runs')[0]
    assert.equal(runRow.status, 'failed', 'run marked failed')
    assert.equal(runRow.provenance_events.length, 1, 'pre-throw written row keeps its lineage on the failed run')
    assert.equal(runRow.provenance_events[0].eventType, 'target_write_succeeded')
  }

  // --- 19. DF-N2-2b: unitemized failures → NO false success events (attribution gap recorded) ---
  {
    const harness = createRunnerHarness({
      sourceRecords: [
        { code: 'unitemized-a', revision: 'r1', qty: '1', name: 'A', updatedAt: '2026-04-24T01:00:00.000Z' },
        { code: 'unitemized-b', revision: 'r1', qty: '1', name: 'B', updatedAt: '2026-04-24T01:00:00.000Z' },
      ],
      targetUpsert: async () => createUpsertResult({ written: 0, failed: 2, errors: [] }),
    })
    const res = await harness.runner.runPipeline({ tenantId: 'tenant_1', pipelineId: 'pipe_1', mode: 'full', triggeredBy: 'manual' })
    assert.equal(res.run.provenanceEvents.length, 0, 'no events emitted when failures are unattributed (no false success)')
    assert.equal(res.run.details.provenanceAttributionSkipped, 2, 'attribution gap recorded in details')
  }

  // --- 20. DF-N2-2b: run-log normalize is best-effort — a bad event never loses the run record ---
  {
    let captured = null
    const registry = {
      async createPipelineRun(input) { return { id: input.id || 'run_x', ...input } },
      async updatePipelineRun(input) { captured = input; return { id: input.id, details: input.details } },
    }
    const logger = createRunLogger({ pipelineRegistry: registry })
    const run = { id: 'run_x', tenantId: 'tenant_1', workspaceId: null, startedAt: '2026-04-24T00:00:00.000Z', details: {} }
    await logger.finishRun(run, { rowsWritten: 1 }, 'succeeded', {
      provenanceEvents: [{ runId: 'run_x', rowId: 'r1', eventType: 'NOT_A_REAL_TYPE', at: '2026-04-24T00:00:00.000Z', attrs: {} }],
    })
    assert.ok(captured, 'run still persisted despite a malformed provenance event')
    assert.equal(captured.provenanceEvents, undefined, 'bad provenance dropped (not persisted)')
    assert.ok(captured.details.provenanceWarning, 'details surfaces a provenance warning')
    assert.equal(captured.details.provenanceWarning.code, 'PROVENANCE_NORMALIZE_FAILED')
  }

  // --- C2a: runner threads pipeline.createdBy to the data-source:sql-readonly source -----------
  {
    const h = createDataSourceBridgeHarness({
      rows: [{ id: 1, name: 'Widget' }, { id: 2, name: 'Gadget' }],
      createdBy: 'owner-7',
    })
    const dry = await h.runner.runPipeline({
      tenantId: 'tenant_1', pipelineId: 'pipe_ds', mode: 'full', triggeredBy: 'manual', dryRun: true, sampleLimit: 10,
    })
    // Reachability keystone: the dry-run read real rows end-to-end through the real bridge adapter -> facade.
    assert.equal(dry.metrics.rowsRead, 2, 'C2a: dry-run reads rows from the data-source:sql-readonly bridge')
    assert.ok(dry.preview.records.length >= 1, 'C2a: dry-run produced a cleansed preview')
    assert.equal(h.targetRows.size, 0, 'C2a: dry-run does not write the target')
    // Principal keystone: the facade saw pipeline.createdBy, not the request user and not null.
    assert.ok(h.facadeCalls.select.length >= 1, 'C2a: the source read routed through the host facade')
    assert.equal(h.facadeCalls.select[0].principal, 'owner-7', 'C2a: run uses pipeline.createdBy as the source principal')
    assert.ok(h.adapterLoads.length >= 2, 'C2a: source and target systems were loaded')
    assert.ok(h.adapterLoads.every((load) => load.runAs === 'service'),
      'C2a: a direct/in-process runner call defaults to service identity')
  }

  // --- C2a: NULL createdBy fails closed (no fallback principal, no read performed) --------------
  {
    const h = createDataSourceBridgeHarness({ rows: [{ id: 1, name: 'Widget' }], createdBy: null })
    let failed = false
    let message = ''
    try {
      const run = await h.runner.runPipeline({
        tenantId: 'tenant_1', pipelineId: 'pipe_ds', mode: 'full', triggeredBy: 'manual', dryRun: true, sampleLimit: 10,
      })
      if (run && run.run && run.run.status === 'failed') { failed = true; message = run.run.errorSummary || '' }
    } catch (err) {
      failed = true
      // The runner wraps a source-read failure in PipelineRunnerError('pipeline run failed') and keeps
      // the original message under details.cause — here the facade's missing-principal fail-closed.
      message = (err && err.details && err.details.cause) || (err && err.message) || String(err)
    }
    assert.ok(failed, 'C2a: a pipeline with NULL createdBy fails closed (no silent success)')
    assert.match(message, /owner principal/i, 'C2a: the fail-closed reason is the missing owner principal')
    assert.equal(h.facadeCalls.select.length, 0, 'C2a: no read is performed without a principal (no fallback identity)')
    assert.equal(h.targetRows.size, 0, 'C2a: nothing is written when the source principal is missing')
  }

  // --- C2-recovery (#2223): assertActiveSystem stale-status legibility hint ------------------
  // A recovered-but-not-retested source sits in `error`; the run must point the operator at the
  // retest/reactivate action (not read as "the dry-run itself broke"), while PRESERVING the
  // {field, systemId, status} details #2205's evidence references. `inactive` gets a distinct hint
  // (a connection test deliberately won't reactivate an inactive system). `active` does not throw.
  {
    assert.doesNotThrow(
      () => assertActiveSystem({ id: 'sys_ok', status: 'active' }, 'sourceSystem'),
      'active system passes',
    )
    const tryAssert = (system) => {
      try { assertActiveSystem(system, 'sourceSystem'); return null } catch (e) { return e }
    }

    const errThrown = tryAssert({ id: 'sys_err', status: 'error' })
    assert.ok(errThrown, 'error-status system throws')
    assert.match(errThrown.message, /external system is not active/, 'keeps the base reason')
    assert.match(errThrown.message, /source connection last failed its test/, 'sourceSystem hint names the source side')
    assert.match(errThrown.message, /retest\/reactivate/i, 'error status points at the retest/reactivate action')
    assert.equal(errThrown.details.field, 'sourceSystem', 'details preserve field')
    assert.equal(errThrown.details.systemId, 'sys_err', 'details preserve systemId (#2205 evidence)')
    assert.equal(errThrown.details.status, 'error', 'details preserve status')

    const targetErrThrown = (() => {
      try { assertActiveSystem({ id: 'target_err', status: 'error' }, 'targetSystem'); return null } catch (e) { return e }
    })()
    assert.ok(targetErrThrown, 'target error-status system throws')
    assert.match(targetErrThrown.message, /target connection last failed its test/, 'targetSystem hint names the target side (#2438)')
    assert.doesNotMatch(targetErrThrown.message, /source connection last failed its test/, 'targetSystem hint does not blame the source side')
    assert.equal(targetErrThrown.details.field, 'targetSystem', 'target details preserve field')
    assert.equal(targetErrThrown.details.systemId, 'target_err', 'target details preserve systemId')
    assert.equal(targetErrThrown.details.status, 'error', 'target details preserve status')

    const inactiveThrown = tryAssert({ id: 'sys_inact', status: 'inactive' })
    assert.ok(inactiveThrown, 'inactive-status system throws')
    assert.match(inactiveThrown.message, /activate it before running/i, 'inactive status says activate')
    assert.doesNotMatch(inactiveThrown.message, /retest/i, 'inactive must NOT tell the operator to retest (a test will not reactivate it)')
    assert.equal(inactiveThrown.details.status, 'inactive', 'details preserve inactive status')
  }

  await testStagingRunOperator()

  console.log('✓ pipeline-runner: cleanse/idempotency/incremental E2E tests passed')
  console.log('✓ pipeline-runner: DF-N2-2b provenance write tests passed (14-20)')
  console.log('✓ pipeline-runner: C2a data-source bridge principal-threading tests passed')
  console.log('✓ pipeline-runner: C2-recovery stale-status hint tests passed (#2223)')
}

main().catch((err) => {
  console.error('✗ pipeline-runner FAILED')
  console.error(err)
  process.exit(1)
})

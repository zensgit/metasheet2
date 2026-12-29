'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const {
  AdapterValidationError,
  UnsupportedAdapterOperationError,
} = require(path.join(__dirname, '..', 'lib', 'contracts.cjs'))
const {
  createMetaSheetStagingSourceAdapter,
  createMetaSheetStagingSourceAdapterFactory,
} = require(path.join(__dirname, '..', 'lib', 'adapters', 'metasheet-staging-source-adapter.cjs'))
const { createAdapterRegistry } = require(path.join(__dirname, '..', 'lib', 'contracts.cjs'))
const { OPERATOR_ID: operatorId, sheetReadPort, withSheetReadPort } = require('./support/sheet-read-authority-kit.cjs')

const ALL_COLUMNS = ['code', 'name', 'quantity', 'fld_code', 'fld_name', 'fld_quantity']

function createContext({ rows = [], provisioning = null, port = sheetReadPort({ readableFieldIds: ALL_COLUMNS }) } = {}) {
  const calls = []
  return {
    calls,
    context: withSheetReadPort({
      api: {
        multitable: {
          records: {
            async queryRecords(input) {
              calls.push(['queryRecords', input])
              const offset = Number(input.offset || 0)
              const limit = Number(input.limit || rows.length)
              return rows.slice(offset, offset + limit)
            },
          },
          ...(provisioning ? { provisioning } : {}),
        },
      },
    }, port),
  }
}

function createSystem(config = {}) {
  return {
    id: 'metasheet_staging_project_1',
    name: 'MetaSheet staging',
    kind: 'metasheet:staging',
    role: 'source',
    config: {
      objects: {
        standard_materials: {
          name: 'Standard Materials',
          sheetId: 'sheet_materials',
          viewId: 'view_materials',
          openLink: '/multitable/sheet_materials/view_materials',
          fieldDetails: [
            { id: 'code', name: 'Code', type: 'string' },
            { id: 'name', name: 'Name', type: 'string' },
            { id: 'quantity', name: 'Quantity', type: 'number' },
          ],
        },
      },
      ...config,
    },
  }
}

async function main() {
  const { context, calls } = createContext({
    rows: [
      { id: 'r1', sheetId: 'sheet_materials', version: 3, data: { code: 'MAT-001', name: 'Bolt', quantity: '2' } },
      { id: 'r2', sheetId: 'sheet_materials', version: 4, data: { code: 'MAT-002', name: 'Nut', quantity: '5' } },
    ],
  })
  const adapter = createMetaSheetStagingSourceAdapter({
    system: createSystem(),
    context,
    operatorId,
  })

  const test = await adapter.testConnection()
  assert.equal(test.ok, true, 'testConnection passes when records API and object config exist')
  assert.equal(test.connected, true)

  const objects = await adapter.listObjects()
  assert.equal(objects.length, 1)
  assert.equal(objects[0].name, 'standard_materials')
  assert.deepEqual(objects[0].operations, ['read'])
  assert.equal(objects[0].schema[0].name, 'code')

  const schema = await adapter.getSchema({ object: 'standard_materials' })
  assert.equal(schema.object, 'standard_materials')
  assert.deepEqual(schema.fields.map((field) => field.name), ['code', 'name', 'quantity'])
  assert.equal(schema.raw.sheetId, 'sheet_materials')

  const manualConfigAdapter = createMetaSheetStagingSourceAdapter({
    system: createSystem({
      objects: {
        standard_materials: {
          sheetId: 'sheet_materials',
        },
      },
    }),
    context,
  })
  const fallbackObjects = await manualConfigAdapter.listObjects()
  assert.ok(
    fallbackObjects[0].schema.some((field) => field.name === 'code'),
    'manual staging source config derives schema from built-in descriptors',
  )
  const fallbackSchema = await manualConfigAdapter.getSchema({ object: 'standard_materials' })
  assert.ok(fallbackSchema.fields.length > 0, 'manual staging source schema is not empty')
  assert.ok(fallbackSchema.fields.some((field) => field.name === 'name'), 'descriptor fallback includes material name field')

  const firstPage = await adapter.read({ object: 'standard_materials', limit: 1 })
  assert.equal(firstPage.records.length, 1)
  assert.equal(firstPage.records[0].code, 'MAT-001')
  assert.equal(firstPage.records[0]._metaRecordId, 'r1')
  assert.equal(firstPage.nextCursor, '1')
  assert.equal(firstPage.done, false)
  assert.deepEqual(calls[0][1], {
    sheetId: 'sheet_materials',
    filters: {},
    limit: 1,
    offset: 0,
  })

  const secondPage = await adapter.read({ object: 'standard_materials', limit: 10, cursor: firstPage.nextCursor })
  assert.equal(secondPage.records.length, 1)
  assert.equal(secondPage.records[0].code, 'MAT-002')
  assert.equal(secondPage.nextCursor, null)
  assert.equal(secondPage.done, true)

  const fieldAliasCalls = []
  const { context: physicalContext } = createContext({
    rows: [
      {
        id: 'r3',
        sheetId: 'sheet_materials',
        version: 5,
        data: {
          fld_code: 'MAT-003',
          fld_name: 'Screw',
          fld_quantity: '8',
        },
      },
      {
        id: 'r4',
        sheetId: 'sheet_materials',
        version: 6,
        data: {
          code: 'MAT-004-LOGICAL',
          fld_code: 'MAT-004-PHYSICAL',
          fld_name: 'Washer',
          fld_quantity: '13',
        },
      },
    ],
    provisioning: {
      async resolveFieldIds(input) {
        fieldAliasCalls.push(input)
        return {
          code: 'fld_code',
          name: 'fld_name',
          quantity: 'fld_quantity',
        }
      },
    },
  })
  const physicalAdapter = createMetaSheetStagingSourceAdapter({
    system: createSystem({ projectId: 'default:integration-core' }),
    context: physicalContext,
    operatorId,
  })
  const physicalRows = await physicalAdapter.read({ object: 'standard_materials', limit: 10 })
  assert.equal(physicalRows.records[0].code, 'MAT-003')
  assert.equal(physicalRows.records[0].name, 'Screw')
  assert.equal(physicalRows.records[0].quantity, '8')
  assert.equal(physicalRows.records[0].fld_code, 'MAT-003', 'physical field id is preserved for manually patched pipelines')
  assert.equal(physicalRows.records[1].code, 'MAT-004-LOGICAL', 'existing logical fields are not overwritten')
  assert.deepEqual(fieldAliasCalls, [{
    projectId: 'default:integration-core',
    objectId: 'standard_materials',
    fieldIds: ['code', 'name', 'quantity'],
  }])

  const explicitMapAdapter = createMetaSheetStagingSourceAdapter({
    system: createSystem({
      objects: {
        standard_materials: {
          name: 'Standard Materials',
          sheetId: 'sheet_materials',
          fieldDetails: [
            { id: 'code', name: 'Code', type: 'string' },
          ],
          fieldIdMap: {
            code: 'fld_code',
          },
        },
      },
    }),
    context: createContext({
      rows: [
        { id: 'r5', sheetId: 'sheet_materials', version: 1, data: { fld_code: 'MAT-005' } },
      ],
    }).context,
    operatorId,
  })
  const explicitMapRows = await explicitMapAdapter.read({ object: 'standard_materials', limit: 1 })
  assert.equal(explicitMapRows.records[0].code, 'MAT-005', 'explicit fieldIdMap works without provisioning API')

  await assert.rejects(
    () => adapter.read({ object: 'unknown', limit: 1 }),
    AdapterValidationError,
    'unknown staging object is rejected',
  )
  await assert.rejects(
    () => adapter.upsert({ object: 'standard_materials', records: [{ code: 'MAT-001' }] }),
    UnsupportedAdapterOperationError,
    'staging source is read-only',
  )

  const broken = createMetaSheetStagingSourceAdapter({
    system: createSystem(),
    context: { api: { multitable: { records: {} } } },
  })
  await assert.rejects(
    () => broken.testConnection(),
    AdapterValidationError,
    'missing records API is reported as adapter validation error',
  )

  console.log('✓ metasheet-staging-source-adapter: read-only multitable source tests passed')
}


const ROWS = [
  { id: 'r1', sheetId: 'sheet_materials', version: 1, data: { fld_code: 'MAT-001', fld_name: 'Bolt' } },
  { id: 'r2', sheetId: 'sheet_materials', version: 1, data: { fld_code: 'MAT-002', fld_name: 'Nut' } },
  { id: 'r3', sheetId: 'sheet_materials', version: 1, data: { fld_code: 'MAT-003', fld_name: 'Pin' } },
]
const READABLE = { readableFieldIds: ['fld_code', 'fld_name', 'fld_quantity'] }
const FIELD_ID_MAP = { code: 'fld_code', name: 'fld_name', quantity: 'fld_quantity' }

function readWorld({ port = sheetReadPort(READABLE), rows = ROWS, object = {}, ...deps } = {}) {
  const { context, calls } = createContext({ rows, port })
  const system = createSystem()
  Object.assign(system.config.objects.standard_materials, { fieldIdMap: FIELD_ID_MAP }, object)
  const adapter = createMetaSheetStagingSourceAdapter({ system, context, operatorId, ...deps })
  return { calls, port, read: (input = {}) => adapter.read({ object: 'standard_materials', limit: 10, ...input }) }
}

async function refusal(promise) {
  const outcome = await promise.then((value) => ({ value }), (error) => ({ error }))
  assert.ok(outcome.error, `expected a refusal, got ${JSON.stringify(outcome.value && outcome.value.records)}`)
  const { error } = outcome
  assert.ok(error instanceof AdapterValidationError, String(error))
  assert.equal(error.status, 403)
  assert.equal(error.code, 'FORBIDDEN')
  assert.match(error.message, /^Sheet unavailable/)
  for (const named of ['sheet_materials', 'standard_materials', 'fld_']) {
    assert.equal(JSON.stringify([error.message, error.details]).includes(named), false, `the refusal names ${named}`)
  }
  return error
}

const readTests = {
  async 'missing host service: refused, no row query'() {
    for (const port of [null, {}]) {
      const world = readWorld({ port })
      await refusal(world.read())
      assert.deepEqual(world.calls, [])
    }
  },
  async 'missing operator stops before row query'() {
    for (const operator of [undefined, null, '', '   ', 42]) {
      const world = readWorld({ operatorId: operator })
      await refusal(world.read())
      assert.deepEqual(world.port.calls, [])
      assert.deepEqual(world.calls, [])
    }
  },
  async 'empty host result: refused, no row query'() {
    const world = readWorld({ port: sheetReadPort(null) })
    await refusal(world.read())
    assert.deepEqual(world.calls, [])
  },
  async 'host call fails, or answers something else than a field list: the same refusal'() {
    const denied = await refusal(readWorld({ port: sheetReadPort(null) }).read())
    for (const answer of [() => { throw new Error('host text') }, true, {}, { readableFieldIds: 'fld_code' }, { ...READABLE, hiddenFieldIds: undefined }]) {
      const world = readWorld({ port: sheetReadPort(answer) })
      const error = await refusal(world.read())
      assert.equal(error.message, denied.message)
      assert.deepEqual(error.details, denied.details)
      assert.deepEqual(world.calls, [])
    }
  },
  async 'allowed: asked for this operator and this sheet, and the row query is unchanged'() {
    const world = readWorld()
    const page = await world.read({ filters: { fld_code: 'MAT-001' } })
    assert.deepEqual(world.port.calls, [{ userId: operatorId, sheetId: 'sheet_materials' }])
    assert.deepEqual(world.calls, [['queryRecords', { sheetId: 'sheet_materials', filters: { fld_code: 'MAT-001' }, limit: 10, offset: 0 }]])
    assert.equal(page.records[0].code, 'MAT-001')
  },
  async 'field resolution finishes before the first page'() {
    let current = READABLE
    const { context, calls } = createContext({
      port: sheetReadPort(() => current),
      provisioning: { async resolveFieldIds() { current = null; return FIELD_ID_MAP } },
    })
    const adapter = createMetaSheetStagingSourceAdapter({ system: createSystem({ projectId: 'project' }), context, operatorId })
    await refusal(adapter.read({ object: 'standard_materials' }))
    assert.deepEqual(calls, [])
  },
  async 'change between pages stops the second query'() {
    const world = readWorld({ port: sheetReadPort((_input, call) => (call === 1 ? READABLE : null)) })
    const first = await world.read({ limit: 1 })
    assert.equal(first.records.length, 1)
    await refusal(world.read({ limit: 1, cursor: first.nextCursor }))
    assert.equal(world.calls.length, 1, 'page 2 was not queried')
  },
  async 'filter on a missing physical field'() {
    for (const field of ['fld_missing', 'code']) {
      const world = readWorld()
      await assert.rejects(world.read({ filters: { [field]: 'x' } }), (error) =>
        error instanceof AdapterValidationError && error.details.field === 'filters' && !error.status)
      assert.deepEqual(world.calls, [])
    }
    const world = readWorld({ port: sheetReadPort({ ...READABLE, hiddenFieldIds: ['fld_other'] }) })
    await refusal(world.read({ filters: { fld_other: 'x' } }))
    assert.deepEqual(world.calls, [])
  },
  async 'pipeline fields and transform inputs'() {
    const world = readWorld({
      object: { fieldDetails: [{ id: 'code' }], fieldIdMap: { code: 'fld_code' } },
      port: sheetReadPort({ readableFieldIds: ['fld_code'], hiddenFieldIds: ['fld_quantity'] }),
    })
    const mapping = { sourceField: 'code', targetField: 'quantity', defaultValue: null }
    for (const input of [
      { fieldMappings: [{ ...mapping, sourceField: 'fld_quantity' }] },
      { fieldMappings: [{ ...mapping, sourceField: 'fld_quantity[].value' }] },
      { fieldMappings: [{ ...mapping, transform: { type: 'concat', fields: ['fld_quantity'] } }] },
      { fieldMappings: [{ ...mapping, transform: { steps: ['trim', { fn: 'concat', args: { fields: ['fld_quantity[].value'] } }] } }] },
      { idempotencyKeyFields: ['code', 'fld_quantity.value'] },
      { watermarkConfig: { field: 'fld_quantity' } },
    ]) {
      await refusal(world.read(input))
    }
    assert.deepEqual(world.calls, [])
    const page = await world.read({ fieldMappings: [{ ...mapping, transform: { fn: 'concat', values: ['fld_quantity'] } }] })
    assert.equal(page.records[0].code, 'MAT-001')
  },
  async 'stored staging row and aliases'() {
    const { checkStoredStagingRow } = require('../lib/adapters/metasheet-staging-source-adapter.cjs')
    const { calls, context } = createContext({ port: sheetReadPort({ ...READABLE, hiddenFieldIds: ['fld_other'] }) })
    const system = createSystem()
    system.config.objects.standard_materials.fieldIdMap = FIELD_ID_MAP
    const row = { _metaSheetId: 'sheet_materials', _metaRecordId: 'r1', _metaRecordVersion: 1, fld_code: 'M1', code: 'M1' }
    const check = (record, sourceField = 'code') => checkStoredStagingRow({
      context, operatorId, config: system.config, record,
      pipeline: { sourceObject: 'standard_materials', fieldMappings: [{ sourceField, targetField: 'code' }] },
    })
    await check(row)
    await refusal(check(row, 'fld_other'))
    await refusal(check({ ...row, fld_other: 'M2' }))
    await refusal(check({ ...row, _metaSheetId: 'sheet_other' }))
    assert.deepEqual(calls, [])
  },
  async 'a hidden column the config names: the read is refused, by alias and by declared field'() {
    const hiddenName = sheetReadPort({ readableFieldIds: ['fld_code'], hiddenFieldIds: ['fld_name'] })
    await refusal(readWorld({ port: hiddenName }).read())
    // Declared under its own stored id, with no alias.
    await refusal(readWorld({ port: hiddenName, object: { fieldIdMap: { code: 'fld_code' }, fieldDetails: [{ id: 'code' }, { id: 'fld_name' }] } }).read())
    await refusal(readWorld({ port: hiddenName, object: { fieldIdMap: { code: 'fld_code', fld_name: 'fld_name' }, fieldDetails: [{ id: 'code' }] } }).read())
  },
  async 'a hidden column the config names is refused on the column list, before the row query: no row carries its key, or there is no row'() {
    const port = sheetReadPort({ readableFieldIds: ['fld_code', 'fld_quantity'], hiddenFieldIds: ['fld_name'] })
    for (const rows of [[{ id: 'r1', sheetId: 'sheet_materials', version: 1, data: { fld_code: 'MAT-001' } }], []]) {
      const world = readWorld({ port, rows })
      await refusal(world.read())
      assert.deepEqual(world.calls, [])
    }
    // Named by the id map the host resolves for the project.
    const { context, calls } = createContext({ port, provisioning: { async resolveFieldIds() { return { name: 'fld_name' } } } })
    const adapter = createMetaSheetStagingSourceAdapter({ system: createSystem({ projectId: 'default:integration-core' }), context, operatorId })
    await refusal(adapter.read({ object: 'standard_materials', limit: 10 }))
    assert.deepEqual(calls, [])
  },
  async 'source configuration and generic error messages'() {
    const answer = { readableFieldIds: ['fld_code'], hiddenFieldIds: ['fld_name'] }
    for (const request of [{}, { filters: { fld_name: 'x' } }]) {
      const named = await refusal(readWorld({ port: sheetReadPort(answer) }).read(request))
      assert.match(named.message, /Check the source fields and field ID map/)
    }
    const denied = await refusal(readWorld({ port: sheetReadPort(null) }).read())
    assert.match(denied.message, /Refresh and try again/)
  },
  async 'a hidden column the config does not name: left out, the read goes on'() {
    const rows = [{ id: 'r1', sheetId: 'sheet_materials', version: 1, data: { fld_code: 'MAT-001', fld_other: 'not for this reader' } }]
    const page = await readWorld({ rows, port: sheetReadPort({ ...READABLE, hiddenFieldIds: ['fld_other'] }) }).read()
    assert.deepEqual(page.records, [{ fld_code: 'MAT-001', code: 'MAT-001', _metaRecordId: 'r1', _metaRecordVersion: 1, _metaSheetId: 'sheet_materials' }])
  },
  // A row restored after a column was deleted still stores that column's key.
  async 'a stored key that is no column of the sheet: left out, also when the config names it'() {
    const port = sheetReadPort({ readableFieldIds: ['fld_code'], hiddenFieldIds: [] })
    const page = await readWorld({ port }).read()
    assert.deepEqual(page.records.map((record) => [record.code, 'name' in record, 'fld_name' in record]), [['MAT-001', false, false], ['MAT-002', false, false], ['MAT-003', false, false]])
  },
  async 'a row that carries no data object yields only its record fields'() {
    const page = await readWorld({ rows: [{ id: 'r1', sheetId: 'sheet_materials', version: 1, fld_other: 'not for this reader' }] }).read()
    assert.deepEqual(page.records, [{ _metaRecordId: 'r1', _metaRecordVersion: 1, _metaSheetId: 'sheet_materials' }])
  },
  async 'the registry factory takes the operator from the per-call deps'() {
    const { context, calls } = createContext({ rows: ROWS, port: sheetReadPort(READABLE) })
    const registry = createAdapterRegistry().registerAdapter('metasheet:staging', createMetaSheetStagingSourceAdapterFactory({ context }))
    const system = createSystem()
    system.config.objects.standard_materials.fieldIdMap = FIELD_ID_MAP
    const read = (deps) => registry.createAdapter(system, deps).read({ object: 'standard_materials', limit: 10 })
    assert.equal((await read({ principal: 'u_creator', operatorId })).records.length, 3)
    assert.deepEqual(context.services.multitableSheetReadAuthority.calls, [{ userId: operatorId, sheetId: 'sheet_materials' }])
    await refusal(read({ principal: 'u_creator' }))
    assert.equal(calls.length, 1)
  },
}

async function runReadTests() {
  let failed = 0
  for (const [name, run] of Object.entries(readTests)) {
    try {
      await run()
      console.log(`  ✓ ${name}`)
    } catch (error) {
      failed += 1
      console.error(`  ✗ ${name}\n${error && error.stack}`)
    }
  }
  if (failed > 0) throw new Error(`${failed} sheet read test(s) failed`)
}

main().then(runReadTests).catch((err) => {
  console.error('✗ metasheet-staging-source-adapter FAILED')
  console.error(err)
  process.exit(1)
})

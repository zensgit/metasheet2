'use strict'

// Self-service read configuration for `data-source:sql-readonly`: its own config shape, a draft probe that
// runs the plane the configured read runs, and save -> probe -> approve -> read through the real routes.
// Synthetic data only: the real SQL adapter over a fake host facade, a mock db, no network.

const assert = require('node:assert/strict')
const path = require('node:path')

const lib = (name) => require(path.join(__dirname, '..', 'lib', name))
const { SQL_READONLY_KIND, validateReadSourceConfig } = lib('read-source-config.cjs')
const { contentKeyFor, createReadSourceConfigStore } = lib('read-source-config-store.cjs')
const { prepareReadSourceProbe, executeReadSourceProbe } = lib('read-source-probe-runtime.cjs')
const { prepareConfiguredRead, executeConfiguredRead } = lib('read-source-read-runtime.cjs')
const { ADAPTER_KIND, createDataSourceSqlReadonlySourceAdapter, createDataSourceSqlReadonlySourceAdapterFactory } = lib('adapters/data-source-sql-readonly-source-adapter.cjs')
const { registerIntegrationRoutes } = lib('http-routes.cjs')

const SYSTEM_ID = 'sys_sql'
const CELL = 'SYNTHETIC-CELL-VALUE'
const authoring = { authoring: true }

const sqlConfig = (extra = {}) => ({
  version: 1,
  systemId: SYSTEM_ID,
  requiredKind: SQL_READONLY_KIND,
  object: 'dbo.orders',
  mode: 'single_record',
  operations: ['read'],
  keyField: 'order_no',
  fieldMap: [{ source: 'order_no', target: 'orderNo' }, { source: 'item_name', target: 'itemName' }],
  ...extra,
})
const listConfig = (extra = {}) => {
  const { keyField, ...config } = sqlConfig({ mode: 'list_page' })
  return { ...config, ...extra }
}
// The placeholder shape a SQL config needed before it had one of its own; approved rows like it exist.
const placeholderConfig = (extra = {}) => listConfig({
  readPath: '/readonly/orders', readMethod: 'POST', containerPaths: ['Rows'], ...extra,
})
const errorsOf = (config, options = authoring) => validateReadSourceConfig(config, options).errors
const triples = (config, options) => (errorsOf(config, options) || []).map((e) => `${e.code}/${e.field}/${e.reason}`)

// Captured from the commit BEFORE the SQL shape existed (validator output and store content key), never from
// the code under test.
const BASELINE = {
  'http': [
    '{"version":1,"systemId":"sys_a","requiredKind":"http","object":"orders","mode":"list_page","readPath":"/api/orders","readMethod":"GET","operations":["read"],"orderingKeySpec":[{"fieldId":"code","direction":"ASC"}],"actionProfileVersion":"orders.read.v1","containerPaths":["Data.Rows"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    '8e8201503d996939da0519b4fe079818ec06c44e4a6fd2342d7917e20ce438fc',
  ],
  'plm:yuantus-wrapper': [
    '{"version":1,"systemId":"sys_a","requiredKind":"plm:yuantus-wrapper","object":"orders","mode":"detail_with_lines","readPath":"/api/orders","readMethod":"GET","operations":["read"],"keyField":"id","headerContainerPaths":["Head"],"lineContainerPaths":["Lines"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    '6f8591610a27c455b179a2e310705cd808ae43cff8244c6ab008ca46d87bf276',
  ],
  'erp:k3-wise-webapi': [
    '{"version":1,"systemId":"sys_a","requiredKind":"erp:k3-wise-webapi","object":"orders","mode":"resolver_lookup","readPath":"/api/orders","readMethod":"GET","operations":["read"],"keyField":"FNumber","keyEncoding":"numeric_id","multiplicityRuleField":"FDate","resolverRule":"first_when_sorted","resolverSortDirection":"desc","containerPaths":["Data"],"fieldMap":[{"source":"Data.code","target":"code"}]}',
    '75480bf6c1138fd5248a2a3e5b6fd1d56ae9c2a5ba8dc136b313f87df9c87a2a',
  ],
  'erp:k3-wise-sqlserver': [
    '{"version":1,"systemId":"sys_a","requiredKind":"erp:k3-wise-sqlserver","object":"orders","mode":"single_record","readPath":"/api/orders","readMethod":"GET","operations":["read"],"keyField":"FNumber","containerPaths":["Data"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    'e58a06bf4fb7ef3b628aa2071eb0e77d489336d5d2917fcc11c0c77e7f376527',
  ],
  'bridge:legacy-sql-readonly': [
    '{"version":1,"systemId":"sys_a","requiredKind":"bridge:legacy-sql-readonly","object":"orders","mode":"list_page","readPath":"/api/orders","readMethod":"GET","operations":["read"],"containerPaths":["Rows"]}',
    '68a0a55bbab70d42736db185d95f7d0e74f6e0791c83bbd368a499e23b320843',
  ],
  'metasheet:staging': [
    '{"version":1,"systemId":"sys_a","requiredKind":"metasheet:staging","object":"orders","mode":"list_page","readPath":"/api/orders","readMethod":"GET","operations":["read"],"keyField":"code","containerPaths":["Rows"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    '8f842d427368f5c0d98d59cdd5ed68930dec1e039378aea61f29a864203c1b92',
  ],
  'data-source:sql-readonly': [
    '{"version":1,"systemId":"sys_a","requiredKind":"data-source:sql-readonly","object":"orders","mode":"list_page","readPath":"/api/orders","readMethod":"POST","operations":["read"],"containerPaths":["Rows"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    '49f3ca4967d9b15cf109753442bd6e516eef6e06a21f6afe34ef906b38bb194f',
  ],
}

function testExistingKindsAreUnchanged() {
  const map = [{ source: ' Data.code ', target: ' code ' }, { source: 'qty', target: 'line:qty' }]
  const inputs = {
    http: { mode: 'list_page', containerPaths: [' Data.Rows '], fieldMap: map, orderingKeySpec: [{ fieldId: ' code ', direction: 'ASC' }], actionProfileVersion: 'orders.read.v1' },
    'plm:yuantus-wrapper': { mode: 'detail_with_lines', headerContainerPaths: ['Head'], lineContainerPaths: ['Lines'], keyField: ' id ', fieldMap: map },
    'erp:k3-wise-webapi': { mode: 'resolver_lookup', keyField: 'FNumber', keyEncoding: 'numeric_id', containerPaths: ['Data'], resolverRule: 'first_when_sorted', resolverSortDirection: 'desc', multiplicityRuleField: 'FDate', fieldMap: [map[0]] },
    'erp:k3-wise-sqlserver': { mode: 'single_record', keyField: 'FNumber', containerPaths: ['Data'], fieldMap: map },
    'bridge:legacy-sql-readonly': { mode: 'list_page', containerPaths: ['Rows'] },
    'metasheet:staging': { mode: 'list_page', keyField: 'code', containerPaths: ['Rows'], fieldMap: map },
    [SQL_READONLY_KIND]: { mode: 'list_page', readMethod: 'POST', containerPaths: ['Rows'], fieldMap: map },
  }
  assert.deepEqual(Object.keys(inputs), Object.keys(BASELINE))
  for (const [kind, extra] of Object.entries(inputs)) {
    const config = { version: 1, systemId: ' sys_a ', requiredKind: kind, object: ' orders ', readPath: 'api/orders', readMethod: 'GET', operations: ['read'], ...extra }
    // The last one is an already-approved placeholder row: replayed as is, but no longer authorable.
    for (const options of kind === SQL_READONLY_KIND ? [undefined] : [undefined, authoring]) {
      const { valid, normalized } = validateReadSourceConfig(config, options)
      assert.equal(valid, true, kind)
      assert.equal(JSON.stringify(normalized), BASELINE[kind][0], kind)
      assert.equal(contentKeyFor(normalized), BASELINE[kind][1], kind)
    }
    // A kind that is not SQL still needs its path and method.
    if (kind === SQL_READONLY_KIND) continue
    const { readPath, readMethod, ...pathless } = config
    assert.deepEqual(triples(pathless), [
      'READ_SOURCE_METHOD_NOT_ALLOWED/readMethod/not_allowlisted',
      'READ_SOURCE_ENDPOINT_NOT_RELATIVE/readPath/not_safe_relative_path',
    ], kind)
  }
}

function testAcceptedShape() {
  assert.equal(SQL_READONLY_KIND, ADAPTER_KIND)
  const padded = sqlConfig({ object: ' dbo.orders ', keyField: ' order_no ', requiredKind: ` ${SQL_READONLY_KIND} ` })
  for (const options of [undefined, authoring]) {
    assert.deepEqual(validateReadSourceConfig(padded, options), { valid: true, normalized: sqlConfig() })
    assert.deepEqual(validateReadSourceConfig(listConfig(), options), { valid: true, normalized: listConfig() })
  }
  assert.equal(validateReadSourceConfig(listConfig({ keyField: 'order_no' }), authoring).valid, true)
  assert.equal(validateReadSourceConfig(sqlConfig({ object: 'orders' }), authoring).valid, true)
  // Names a database allows and the other kinds' identifiers do not: a leading underscore, a long key column.
  for (const name of ['_id', `k${'x'.repeat(127)}`]) {
    const config = sqlConfig({ object: '_old.orders', keyField: name, fieldMap: [{ source: name, target: '_id' }] })
    assert.deepEqual(validateReadSourceConfig(config, authoring), { valid: true, normalized: config }, name)
  }
}

function testRefusedKeysAndNames() {
  const refusedKeys = {
    readPath: '/api/orders', readMethod: 'GET', keyEncoding: 'numeric_id', containerPaths: ['Rows'],
    headerContainerPaths: ['Head'], lineContainerPaths: ['Lines'], multiplicityRuleField: 'order_no',
    resolverRule: 'exactly_one', resolverSortDirection: 'asc', resolverDiscriminatorValue: 'A',
    orderingKeySpec: [{ fieldId: 'orderNo', direction: 'ASC' }], actionProfileVersion: 'orders.read.v1',
  }
  for (const [key, value] of Object.entries(refusedKeys)) {
    assert.deepEqual(triples(sqlConfig({ [key]: value })), [`READ_SOURCE_SQL_KEY_NOT_ALLOWED/${key}/not_allowed_for_sql`])
    // Replayed from a stored row, a half-placeholder shape is refused too, never read with the key ignored.
    assert.equal(validateReadSourceConfig(sqlConfig({ [key]: value })).valid, false, key)
  }
  for (const key of ['sql', 'where', 'orderBy', 'limit', 'rowCap', 'timeoutMs', 'rowSource']) {
    assert.deepEqual(triples(sqlConfig({ [key]: 1 })), [`READ_SOURCE_UNEXPECTED_FIELD/${key}/not_allowlisted`])
  }
  assert.deepEqual(triples(placeholderConfig()), ['readPath', 'readMethod', 'containerPaths']
    .map((key) => `READ_SOURCE_SQL_KEY_NOT_ALLOWED/${key}/not_allowed_for_sql`))

  for (const mode of ['detail_with_lines', 'resolver_lookup', undefined]) {
    assert.deepEqual(triples(sqlConfig({ mode })), ['READ_SOURCE_MODE_NOT_ALLOWED/mode/not_allowlisted'])
  }
  for (const object of ['dbo . orders', 'a.b.c', `dbo.${'x'.repeat(61)}`, 'orders;drop', 'orders where 1=1', 'or-ders', 'dbo:orders', '1orders', 'dbo.__proto__', 'constructor', '', undefined]) {
    assert.deepEqual(triples(sqlConfig({ object })), ['READ_SOURCE_OBJECT_INVALID/object/invalid_object'], String(object))
  }
  for (const keyField of ['dbo.order_no', 'order-no', 'order_no desc', 'constructor', '__proto__', 'x'.repeat(129), '', null]) {
    assert.deepEqual(triples(sqlConfig({ keyField })), ['READ_SOURCE_KEY_FIELD_INVALID/keyField/invalid_identifier'], String(keyField))
  }
  assert.deepEqual(triples(sqlConfig({ keyField: undefined })), ['READ_SOURCE_MODE_FIELD_REQUIRED/keyField/required_for_single_record'])
  assert.deepEqual(triples(sqlConfig({ fieldMap: undefined })), ['READ_SOURCE_MODE_FIELD_REQUIRED/fieldMap/required_for_single_record'])
  assert.deepEqual(triples(sqlConfig({ version: 0 })), ['READ_SOURCE_VERSION_INVALID/version/must_be_positive_integer'])

  const mapError = (fieldMap) => triples(sqlConfig({ fieldMap }))
  const invalidMap = ['READ_SOURCE_FIELD_MAP_INVALID/fieldMap/invalid_field_map']
  for (const target of ['line:qty', 'a.b', 'a-b', '1a', 'x'.repeat(65), '__proto__', 'prototype', 'constructor']) {
    assert.deepEqual(mapError([{ source: 'qty', target }]), invalidMap, target)
  }
  for (const source of ['dbo.qty', 'qty + 1', '*', '__proto__', 'constructor', 'x'.repeat(129)]) {
    assert.deepEqual(mapError([{ source, target: 'qty' }]), invalidMap, source)
  }
  assert.deepEqual(mapError([]), invalidMap)
  assert.deepEqual(mapError([{ source: 'a', target: 'x', note: 'y' }]), invalidMap)
  assert.deepEqual(mapError([{ source: 'a', target: 'x' }, { source: 'b', target: ' x ' }]), ['READ_SOURCE_FIELD_MAP_INVALID/fieldMap/duplicate_target'])
  assert.deepEqual(mapError(wideMap(51)), ['READ_SOURCE_FIELD_MAP_INVALID/fieldMap/too_many_entries'])
}

const wideMap = (count) => Array.from({ length: count }, (_, i) => ({ source: `c${i}`, target: `t${i}` }))

// --- the real adapter over a fake host facade -------------------------------------------------------

const ROWS = Array.from({ length: 25 }, (_, i) => ({ order_no: `SO-${i}`, item_name: `${CELL}-${i}`, unmapped: 'UNMAPPED' }))

function sqlSource({ rows = ROWS, onSelect } = {}) {
  const selects = []
  const context = {
    api: {
      dataSources: {
        async test() { return { success: true } },
        async getSchema() { return { tables: [{ name: 'orders', schema: 'dbo', columns: [{ name: 'order_no', type: 'varchar', nullable: false }] }], views: [] } },
        async getTableInfo() { return { columns: [{ name: 'order_no', type: 'varchar', nullable: false }, { name: 'item_name', type: 'varchar', nullable: true }] } },
        async select(dataSourceId, table, options, principal) {
          selects.push({ dataSourceId, table, options, principal })
          if (onSelect) return onSelect()
          const matched = rows.filter((row) => Object.entries(options.where || {}).every(([key, value]) => row[key] === value))
          return { data: matched.slice(options.offset, options.offset + options.limit) }
        },
      },
    },
  }
  const system = { id: SYSTEM_ID, tenantId: 'tenant_1', kind: SQL_READONLY_KIND, role: 'source', status: 'active', config: { dataSourceId: 'ds_1' }, credentials: {} }
  const createAdapter = (adapterSystem, options = {}) => createDataSourceSqlReadonlySourceAdapter({ system: adapterSystem, context, principal: options.principal || 'owner_1' })
  return { selects, context, system, createAdapter }
}

const probe = (source, body, deps = {}) => executeReadSourceProbe(prepareReadSourceProbe(body), { ...source, ...deps })
const read = (source, config, inputs, execution) => executeConfiguredRead(prepareConfiguredRead({ config, inputs }), source, execution)
const reason = (expected) => (error) => error.reason === expected

async function testProbeRunsTheRecordPlane() {
  const single = sqlSource()
  const evidence = await probe(single, { config: sqlConfig(), boundedSmoke: true, inputs: { key: 'SO-3' } })
  assert.deepEqual(evidence, {
    ok: true, object: 'dbo.orders', mode: 'single_record', boundedSmoke: true,
    containers: { primary: { type: 'array', arrayLength: 1 } }, containerLocated: true,
    recordCount: 1, boundedSmokeExecuted: true, timeoutReached: false, capReached: false,
  })
  // The names came from the source's own lists: they are read as spelled there.
  assert.deepEqual(single.selects[0].options, { limit: 10, offset: 0, where: { order_no: 'SO-3' }, exactNames: true })

  // The configured read sends the same request and reports the same evidence; only it returns values.
  const outcome = await read(single, sqlConfig(), { key: 'SO-3' })
  assert.deepEqual(single.selects[1], single.selects[0])
  assert.deepEqual(outcome.evidence, evidence)
  assert.deepEqual(outcome.data, { containers: { primary: { records: [{ orderNo: 'SO-3', itemName: `${CELL}-3` }] } }, recordCount: 1 })
  assert.deepEqual((await read(single, sqlConfig(), { key: 'SO-3' }, { rowSource: 'adapter_records' })).data, outcome.data)

  // Two rows under one key: not a record, whichever way it is read. A list may have them.
  const twins = sqlSource({ rows: [ROWS[3], ROWS[3]] })
  const twin = await probe(twins, { config: sqlConfig(), boundedSmoke: true, inputs: { key: 'SO-3' } })
  assert.deepEqual([twin.ok, twin.errorCode, twin.containers.primary.arrayLength], [false, 'READ_SOURCE_PROBE_SHAPE_MISMATCH', 2])
  const twinRead = await read(twins, sqlConfig(), { key: 'SO-3' })
  assert.deepEqual([twinRead.evidence.errorCode, twinRead.data], ['READ_SOURCE_PROBE_SHAPE_MISMATCH', null])
  assert.equal((await read(twins, listConfig({ keyField: 'order_no' }), { key: 'SO-3' })).data.recordCount, 2)

  // A bare table name is read from the schema whose columns were picked.
  const scoped = sqlSource()
  scoped.system.config.schema = 'sales'
  await probe(scoped, { config: listConfig({ object: 'orders' }), boundedSmoke: true })
  await read(scoped, listConfig({ object: 'orders' }))
  await read(scoped, listConfig({ object: 'dbo.orders' }))
  assert.deepEqual(scoped.selects.map(({ table }) => table), ['sales.orders', 'sales.orders', 'dbo.orders'])

  const list = sqlSource()
  const listed = await probe(list, { config: listConfig(), boundedSmoke: true })
  assert.deepEqual([listed.ok, listed.recordCount, listed.capReached], [true, 10, true])
  assert.deepEqual(list.selects[0].options, { limit: 10, offset: 0, exactNames: true })
  assert.deepEqual((await read(list, listConfig())).evidence, listed)

  // The cells as the source shows them: decided where the adapter is made, never by a read request.
  for (const cellsAsShown of [true, 'true', undefined]) {
    const adapter = createDataSourceSqlReadonlySourceAdapterFactory({ context: list.context })({ system: list.system, principal: 'owner_1', cellsAsShown })
    await adapter.read({ object: 'dbo.orders', limit: 5, options: { cellsAsShown: true } })
  }
  assert.deepEqual(list.selects.slice(-3).map(({ options }) => options.cellsAsShown), [true, undefined, undefined])
  const request = { deadlineMs: 1, columns: ['item_name'], select: ['order_no'] }
  await list.createAdapter(list.system).read({ object: 'dbo.orders', limit: 5, ...request, options: request })
  assert.deepEqual(list.selects.at(-1).options, { limit: 5, offset: 0 })

  // The whole row is turned into text only for a caller that asks for its fingerprint: it can hold pictures nobody chose.
  let texts = 0
  const picture = { toJSON() { texts += 1; return 'picture' } }
  const page = await read({ ...list, createAdapter: () => ({ read: async () => ({ records: [{ order_no: 'SO-1', picture }] }) }) }, listConfig())
  assert.deepEqual([page.data.recordCount, texts], [1, 0])
  assert.match(page.page.rowFingerprints.primary, /^[0-9a-f]{64}$/)
  assert.equal(texts, 1)

  // A list with a key column is filtered by it, and says so by requiring the key.
  assert.equal((await read(list, listConfig({ keyField: 'order_no' }), { key: 'SO-3' })).data.recordCount, 1)
  assert.throws(() => prepareConfiguredRead({ config: listConfig({ keyField: 'order_no' }) }), reason('key_required'))
}

async function testProbeFailures() {
  const failing = async (options, deps) => {
    const evidence = await probe(sqlSource(options), { config: listConfig(), boundedSmoke: true }, deps)
    assert.equal(evidence.ok, false)
    for (const leak of [CELL, 'example.test', 'ds_1', 'order_no']) assert.ok(!JSON.stringify(evidence).includes(leak), leak)
    return evidence.errorCode
  }
  const refuse = (extra) => () => { throw Object.assign(new Error(`${CELL} at db.example.test`), extra) }
  assert.equal(await failing({ onSelect: refuse({}) }), 'READ_SOURCE_PROBE_FAILED')
  assert.equal(await failing({ onSelect: refuse({ code: 'ECONNREFUSED' }) }), 'READ_SOURCE_PROBE_NETWORK_FAILED')
  assert.equal(await failing({ onSelect: () => new Promise(() => {}) }, { timeoutMs: 5 }), 'READ_SOURCE_PROBE_TIMEOUT')
  assert.equal(await failing({ onSelect: () => ({ data: [CELL] }) }), 'READ_SOURCE_PROBE_SHAPE_MISMATCH')
  assert.equal(await failing({}, { createAdapter: () => ({ async read() { return {} } }) }), 'READ_SOURCE_PROBE_RESPONSE_UNRECOGNIZED')
  const empty = await probe(sqlSource({ rows: [] }), { config: listConfig(), boundedSmoke: true })
  assert.deepEqual([empty.ok, empty.recordCount], [true, 0], 'an empty table is readable')

  assert.throws(() => prepareReadSourceProbe({ config: placeholderConfig() }), reason('config_invalid'))
  // Losing the path is only legitimate for the SQL shape.
  const prepared = prepareConfiguredRead({ config: validateReadSourceConfig({ ...placeholderConfig(), requiredKind: 'http' }).normalized })
  const { readPath, ...pathless } = prepared.plan
  const http = { system: { id: SYSTEM_ID, kind: 'http' }, createAdapter() { throw new Error('no adapter without a safe path') } }
  assert.equal((await executeConfiguredRead({ ...prepared, plan: pathless }, http)).evidence.errorCode, 'READ_SOURCE_PROBE_REJECTED')
  assert.equal((await executeReadSourceProbe({ plan: pathless, inputs: {} }, http)).errorCode, 'READ_SOURCE_PROBE_REJECTED')
}

async function testPageIndexAndRowSourceRefusals() {
  const source = sqlSource()
  for (const config of [listConfig(), placeholderConfig()]) {
    assert.throws(() => prepareConfiguredRead({ config, inputs: { pageIndex: 2 } }), reason('page_index_not_supported_for_kind'))
    await assert.rejects(read(source, config, undefined, { pageIndex: 2 }), reason('execution_page_index_not_supported_for_kind'))
    await assert.rejects(read(source, config, undefined, { rowSource: 'raw_containers' }), reason('execution_row_source_not_supported_for_kind'))
  }
  assert.throws(() => prepareReadSourceProbe({ config: listConfig(), inputs: { pageIndex: 2 } }), reason('page_index_not_supported_for_kind'))
  assert.throws(() => prepareReadSourceProbe({ config: listConfig(), inputs: { pageIndex: 0 } }), reason('page_index_invalid'))
  assert.equal(source.selects.length, 0, 'every refusal happens before the source is contacted')
  assert.equal((await read(source, listConfig(), { pageIndex: 1 })).evidence.ok, true)
  // A row approved under the placeholder shape keeps reading, now without naming the plane.
  assert.equal((await read(source, placeholderConfig())).data.recordCount, 10)
  // ... except a keyed list in that shape: its request cannot carry the key, so nothing is handed back.
  const keyedList = validateReadSourceConfig({ ...placeholderConfig(), keyField: 'order_no' }).normalized
  const refused = await read(source, keyedList, { key: 'SO-13' })
  assert.deepEqual([refused.evidence.errorCode, refused.data], ['READ_SOURCE_PROBE_RESPONSE_UNRECOGNIZED', null])
  // A keyed record in that shape is bounded at the source.
  const oldRecord = validateReadSourceConfig({ ...placeholderConfig(), mode: 'single_record', keyField: 'order_no' }).normalized
  assert.equal((await read(source, oldRecord, { key: 'SO-3' })).data.recordCount, 1)
  assert.equal(source.selects.at(-1).options.limit, 10)
  // Offset cursors, the paging this adapter does have, still advance.
  const next = await read(source, listConfig(), undefined, { rowCap: 10, cursor: '10' })
  assert.equal(next.data.containers.primary.records[0].orderNo, 'SO-10')

  // Another kind still defaults to the raw plane.
  const http = validateReadSourceConfig({ ...placeholderConfig(), requiredKind: 'http' }).normalized
  const outcome = await read({ system: { id: SYSTEM_ID, kind: 'http' }, createAdapter: () => ({ async read() { return { records: ROWS } } }) }, http, { pageIndex: 2 })
  assert.equal(outcome.evidence.errorCode, 'READ_SOURCE_PROBE_RESPONSE_UNRECOGNIZED')
}

async function testLargeReadCapIsReserved() {
  const source = sqlSource()
  const large = { rowCap: 1001, automationLargeRead: true }
  const invalid = reason('execution_row_cap_invalid')
  for (const execution of [
    { rowCap: 1001 }, { ...large, rowCap: 1002 }, { ...large, rowCap: '1001' },
    { ...large, automationLargeRead: 'true' }, { ...large, cursor: '10' }, { ...large, pageIndex: 1 },
  ]) {
    await assert.rejects(read(source, listConfig(), undefined, execution), invalid)
  }
  await assert.rejects(read(source, placeholderConfig(), undefined, large), invalid)
  await assert.rejects(read(source, sqlConfig(), { key: 'SO-3' }, large), invalid)
  assert.equal(source.selects.length, 0)
  assert.equal((await read(source, listConfig(), undefined, large)).evidence.ok, true)
  assert.equal(source.selects[0].options.limit, 1001)
}

// --- routes -----------------------------------------------------------------------------------------

function mount() {
  const source = sqlSource()
  const tables = {}
  const table = (name) => (tables[name] = tables[name] || [])
  const matches = (row, where) => Object.entries(where || {}).every(([key, value]) => (row[key] ?? null) === (value ?? null))
  const db = {
    async selectOne(name, where) { return table(name).find((row) => matches(row, where)) || null },
    async select(name, options = {}) { return table(name).filter((row) => matches(row, options.where)) },
    async selectOneForKeyShare(_name, where) { return { id: where.id } },
    async setTransactionIsolationLevel() {},
    async insertOne(name, row) { table(name).push({ ...row }); return [row] },
    async updateRow(name, set, where) {
      const row = table(name).find((candidate) => matches(candidate, where))
      return row ? [Object.assign(row, set)] : []
    },
    async transaction(fn) { return fn(db) },
  }
  let seq = 0
  const stub = (...methods) => Object.fromEntries(methods.map((name) => [name, async () => { throw new Error(`${name} is not part of this flow`) }]))
  const routes = new Map()
  registerIntegrationRoutes({
    context: { api: { ...source.context.api, http: { addRoute: (method, route, handler) => routes.set(`${method} ${route}`, handler) } }, config: {} },
    logger: { info() {}, warn() {}, error() {} },
    services: {
      externalSystemRegistry: {
        ...stub('upsertExternalSystem', 'getExternalSystem', 'deleteExternalSystem', 'listExternalSystems'),
        async getExternalSystemForAdapter() { return source.system },
      },
      adapterRegistry: { listAdapterKinds: () => [SQL_READONLY_KIND], createAdapter: source.createAdapter },
      readSourceConfigStore: createReadSourceConfigStore({ db, idGenerator: () => `id_${++seq}` }),
      readSourceCompositionConfigStore: stub('saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime'),
      bridgeAgentChecklistStore: stub('saveVersion', 'approve', 'retire', 'getForApply'),
      pipelineRegistry: stub('upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns'),
      pipelineRunner: stub('runPipeline'),
      deadLetterStore: stub('listDeadLetters'),
      stagingInstaller: stub('installStaging', 'listStagingDescriptors'),
      templateRegistry: stub('upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate'),
    },
  })
  const call = async (key, { params = {}, body = {}, query = {}, permission = 'integration:write' } = {}) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this }, json(payload) { this.body = payload; return this } }
    await routes.get(key)({ user: { id: 'owner_1', tenantId: 'tenant_1', permissions: [permission] }, params, body, query }, res)
    return { status: res.statusCode, data: res.body.data, error: res.body.error }
  }
  return { ...source, call }
}

const SAVE = 'POST /api/integration/read-source-configs'
const APPROVE = 'POST /api/integration/read-source-configs/:id/approve'
const READ = 'POST /api/integration/read-source-configs/:id/read'
const PROBE = 'POST /api/integration/external-systems/:id/read-source-probe'

async function testAuthoringEndToEnd() {
  const { call, selects, system } = mount()
  const params = { id: SYSTEM_ID }

  // The panel's pickers are the existing routes; nothing was added for them.
  const objects = await call('GET /api/integration/external-systems/:id/objects', { params, permission: 'integration:read' })
  assert.equal(objects.data[0].name, 'dbo.orders')
  const schema = await call('GET /api/integration/external-systems/:id/schema', { params, query: { object: 'dbo.orders' }, permission: 'integration:read' })
  assert.deepEqual(schema.data.fields.map((field) => field.name), ['order_no', 'item_name'])

  const saved = await call(SAVE, { body: { config: sqlConfig() } })
  assert.equal(saved.status, 201)
  assert.equal(saved.data.status, 'draft')
  const draft = saved.data.config
  assert.equal((await call(SAVE, { body: { config: sqlConfig() } })).data.reused, true)

  const probed = await call(PROBE, { params, body: { config: draft, boundedSmoke: true, inputs: { key: 'SO-3' } } })
  assert.deepEqual([probed.status, probed.data.ok, probed.data.recordCount], [200, true, 1])
  assert.ok(!JSON.stringify(probed.data).includes(CELL))

  const byId = { id: saved.data.id }
  const early = await call(READ, { params: byId, body: { inputs: { key: 'SO-3' } } })
  assert.deepEqual([early.status, early.error.code], [409, 'READ_SOURCE_CONFIG_NOT_APPROVED'])
  assert.equal((await call(APPROVE, { params: byId })).data.status, 'approved')

  const done = await call(READ, { params: byId, body: { inputs: { key: 'SO-3' } }, permission: 'integration:read' })
  assert.equal(done.status, 200)
  assert.deepEqual(done.data.data.containers.primary.records, [{ orderNo: 'SO-3', itemName: `${CELL}-3` }])
  assert.deepEqual(selects[1], selects[0], 'what was tried is what ran')

  const refusals = [
    [SAVE, { body: { config: placeholderConfig() } }, 400, 'READ_SOURCE_CONFIG_INVALID'],
    [PROBE, { params, body: { config: placeholderConfig() } }, 400, 'READ_SOURCE_PROBE_CONTRACT_INVALID', 'config_invalid'],
    [PROBE, { params, body: { config: listConfig(), inputs: { pageIndex: 2 } } }, 400, 'READ_SOURCE_PROBE_CONTRACT_INVALID', 'page_index_not_supported_for_kind'],
    [READ, { params: byId, body: { inputs: { key: 'SO-3' }, rowSource: 'raw_containers' } }, 400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'execution_row_source_not_supported_for_kind'],
    [READ, { params: byId, body: { inputs: { key: 'SO-3' }, largeRead: true } }, 400, 'READ_SOURCE_READ_CONTRACT_INVALID', 'unexpected_field'],
  ]
  for (const [route, request, status, code, why] of refusals) {
    const res = await call(route, request)
    assert.deepEqual([res.status, res.error.code, res.error.details.reason], [status, code, why])
  }

  system.status = 'inactive'
  for (const [route, request] of [
    [PROBE, { params, body: { config: draft, inputs: { key: 'SO-3' } } }],
    [READ, { params: byId, body: { inputs: { key: 'SO-3' } } }],
  ]) {
    const res = await call(route, request)
    assert.deepEqual([res.status, res.error.code], [409, 'READ_SOURCE_SYSTEM_INACTIVE'])
  }
  assert.equal(selects.length, 2, 'no refused call reached the source')
}

// The longest accepted fieldMap survives storage and is readable; one more would be cut by the store's
// payload sanitizer (which is why the validator stops at 50).
async function testWidestFieldMapStaysReadable() {
  const { call } = mount()
  const saved = await call(SAVE, { body: { config: listConfig({ fieldMap: wideMap(50) }) } })
  await call(APPROVE, { params: { id: saved.data.id } })
  const res = await call(READ, { params: { id: saved.data.id } })
  assert.equal(res.status, 200)
  assert.equal(Object.keys(res.data.data.containers.primary.records[0]).length, 50)
}

// A table wider than the payload default: every column can be picked, as a value or as the key.
async function testEveryColumnOfAWideTableIsListed() {
  const { call, context, system } = mount()
  context.api.dataSources.getTableInfo = async () => ({ columns: Array.from({ length: 60 }, (_, i) => ({ name: `c${i}`, type: 'int', nullable: true })) })
  const columns = () => call('GET /api/integration/external-systems/:id/schema', { params: { id: SYSTEM_ID }, query: { object: 'dbo.wide' }, permission: 'integration:read' })
  const { fields } = (await columns()).data
  assert.deepEqual([fields.length, fields.at(-1).name], [60, 'c59'])
  // Another kind of connection keeps the default.
  system.kind = 'http'
  const other = (await columns()).data.fields
  assert.deepEqual([other.length, other.at(-1)], [51, '[10 more items truncated]'])
}

async function main() {
  testExistingKindsAreUnchanged()
  testAcceptedShape()
  testRefusedKeysAndNames()
  await testProbeRunsTheRecordPlane()
  await testProbeFailures()
  await testPageIndexAndRowSourceRefusals()
  await testLargeReadCapIsReserved()
  await testAuthoringEndToEnd()
  await testWidestFieldMapStaysReadable()
  await testEveryColumnOfAWideTableIsListed()
  console.log('read-source-sql-config tests OK')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

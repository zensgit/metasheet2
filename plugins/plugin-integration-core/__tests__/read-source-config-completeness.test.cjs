'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const lib = (name) => require(path.join(__dirname, '..', 'lib', name))
const { validateReadSourceConfig } = lib('read-source-config.cjs')
const { contentKeyFor } = lib('read-source-config-store.cjs')
const { normalizeReadSourceProbeContract } = lib('read-source-probe-contract.cjs')
const { prepareConfiguredRead, executeConfiguredRead } = lib('read-source-read-runtime.cjs')
const { createHttpAdapter } = lib('adapters/http-adapter.cjs')

const COMPLETENESS_KEYS = ['nextCursorPath', 'donePath']
const map = [{ source: ' Data.code ', target: ' code ' }, { source: 'qty', target: 'line:qty' }]

// Captured by running the unmodified validator and store contentKeyFor on these fixtures.
const BASELINE = {
  sql: {
    normalized: '{"version":1,"systemId":"sys_a","requiredKind":"data-source:sql-readonly","object":"orders","mode":"list_page","readPath":"/api/orders","readMethod":"POST","operations":["read"],"containerPaths":["Rows"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    contentKey: '49f3ca4967d9b15cf109753442bd6e516eef6e06a21f6afe34ef906b38bb194f',
  },
  k3: {
    normalized: '{"version":1,"systemId":"sys_a","requiredKind":"erp:k3-wise-webapi","object":"orders","mode":"resolver_lookup","readPath":"/api/orders","readMethod":"GET","operations":["read"],"keyField":"FNumber","keyEncoding":"numeric_id","multiplicityRuleField":"FDate","resolverRule":"first_when_sorted","resolverSortDirection":"desc","containerPaths":["Data"],"fieldMap":[{"source":"Data.code","target":"code"}]}',
    contentKey: '75480bf6c1138fd5248a2a3e5b6fd1d56ae9c2a5ba8dc136b313f87df9c87a2a',
  },
  http: {
    normalized: '{"version":1,"systemId":"sys_a","requiredKind":"http","object":"orders","mode":"list_page","readPath":"/api/orders","readMethod":"GET","operations":["read"],"orderingKeySpec":[{"fieldId":"code","direction":"ASC"}],"actionProfileVersion":"orders.read.v1","containerPaths":["Data.Rows"],"fieldMap":[{"source":"Data.code","target":"code"},{"source":"qty","target":"line:qty"}]}',
    contentKey: '8e8201503d996939da0519b4fe079818ec06c44e4a6fd2342d7917e20ce438fc',
  },
}

function baselineConfigs() {
  return {
    sql: { version: 1, systemId: ' sys_a ', requiredKind: 'data-source:sql-readonly', object: ' orders ', readPath: 'api/orders', readMethod: 'POST', operations: ['read'], mode: 'list_page', containerPaths: ['Rows'], fieldMap: map },
    k3: { version: 1, systemId: ' sys_a ', requiredKind: 'erp:k3-wise-webapi', object: ' orders ', readPath: 'api/orders', readMethod: 'GET', operations: ['read'], mode: 'resolver_lookup', keyField: 'FNumber', keyEncoding: 'numeric_id', containerPaths: ['Data'], resolverRule: 'first_when_sorted', resolverSortDirection: 'desc', multiplicityRuleField: 'FDate', fieldMap: [map[0]] },
    http: { version: 1, systemId: ' sys_a ', requiredKind: 'http', object: ' orders ', readPath: 'api/orders', readMethod: 'GET', operations: ['read'], mode: 'list_page', containerPaths: [' Data.Rows '], fieldMap: map, orderingKeySpec: [{ fieldId: ' code ', direction: 'ASC' }], actionProfileVersion: 'orders.read.v1' },
  }
}

function httpConfig(extra = {}) {
  return {
    version: 1,
    systemId: 'sys_http',
    requiredKind: 'http',
    object: 'orders',
    mode: 'list_page',
    readPath: '/api/orders',
    readMethod: 'GET',
    operations: ['read'],
    containerPaths: ['Data.Rows'],
    fieldMap: [{ source: 'code', target: 'code' }],
    ...extra,
  }
}

function sqlConfig(extra = {}) {
  return {
    version: 1,
    systemId: 'sys_sql',
    requiredKind: 'data-source:sql-readonly',
    object: 'orders',
    mode: 'list_page',
    operations: ['read'],
    fieldMap: [{ source: 'code', target: 'code' }],
    ...extra,
  }
}

function testExistingConfigsAreByteStable() {
  const configs = baselineConfigs()
  for (const [name, config] of Object.entries(configs)) {
    const result = validateReadSourceConfig(config)
    assert.equal(result.valid, true, `${name}: ${JSON.stringify(result.errors)}`)
    assert.equal(JSON.stringify(result.normalized), BASELINE[name].normalized, name)
    assert.equal(contentKeyFor(result.normalized), BASELINE[name].contentKey, name)
    for (const key of COMPLETENESS_KEYS) {
      assert.equal(Object.hasOwn(result.normalized, key), false, `${name} must not gain ${key}`)
    }
  }
}

function testKindAndPathValidation() {
  const nonHttp = [
    { config: httpConfig({ requiredKind: 'erp:k3-wise-webapi' }), options: undefined, code: 'READ_SOURCE_HTTP_KEY_NOT_ALLOWED', reason: 'http_only_key' },
    { config: sqlConfig(), options: { authoring: true }, code: 'READ_SOURCE_SQL_KEY_NOT_ALLOWED', reason: 'not_allowed_for_sql' },
  ]
  for (const { config, options, code, reason } of nonHttp) {
    for (const key of COMPLETENESS_KEYS) {
      const result = validateReadSourceConfig({ ...config, [key]: 'Data.next' }, options)
      assert.equal(result.valid, false, `${config.requiredKind} must reject ${key}`)
      assert.deepEqual(result.errors, [{ code, field: key, reason }])
    }
  }

  for (const key of COMPLETENESS_KEYS) {
    for (const value of ['a[0].b', '../x', 7, { path: 'DO_NOT_ECHO' }, null, '']) {
      const result = validateReadSourceConfig(httpConfig({ [key]: value }))
      assert.equal(result.valid, false, `${key} must reject ${JSON.stringify(value)}`)
      assert.deepEqual(result.errors, [{
        code: 'READ_SOURCE_CONTAINER_PATH_INVALID',
        field: key,
        reason: 'invalid_container_path',
      }])
      assert.equal(JSON.stringify(result.errors).includes('DO_NOT_ECHO'), false)
    }
  }
}

function testNormalizationAndContentKeys() {
  const base = validateReadSourceConfig(httpConfig())
  assert.equal(base.valid, true)
  const baseContentKey = contentKeyFor(base.normalized)
  for (const key of COMPLETENESS_KEYS) {
    const result = validateReadSourceConfig(httpConfig({ [key]: ' Data.Page.value ' }))
    assert.equal(result.valid, true, `${key}: ${JSON.stringify(result.errors)}`)
    assert.equal(result.normalized[key], 'Data.Page.value', `${key} must survive normalization`)
    const otherKey = COMPLETENESS_KEYS.find((candidate) => candidate !== key)
    assert.equal(Object.hasOwn(result.normalized, otherKey), false)
    assert.notEqual(contentKeyFor(result.normalized), baseContentKey, `${key} must change the content key`)
  }
}

function testProbePlanProjection() {
  const without = normalizeReadSourceProbeContract({ config: validateReadSourceConfig(httpConfig()).normalized })
  for (const key of COMPLETENESS_KEYS) assert.equal(Object.hasOwn(without, key), false)

  const config = validateReadSourceConfig(httpConfig({
    nextCursorPath: 'Data.Page.next',
    donePath: 'Data.Page.done',
  })).normalized
  const plan = normalizeReadSourceProbeContract({ config })
  assert.equal(plan.nextCursorPath, 'Data.Page.next')
  assert.equal(plan.donePath, 'Data.Page.done')
}

const HTTP_SYSTEM = {
  id: 'sys_http',
  name: 'Synthetic HTTP',
  kind: 'http',
  role: 'source',
  config: {
    baseUrl: 'https://synthetic.invalid',
    objects: {
      orders: {
        path: '/api/orders',
        recordsPath: 'Data.Rows',
        nextCursorPath: 'System.next',
        donePath: 'System.done',
        operations: ['read'],
      },
    },
  },
}

async function runHttpRead(extra, responseBody) {
  const result = validateReadSourceConfig(httpConfig(extra))
  assert.equal(result.valid, true, JSON.stringify(result.errors))
  const prepared = prepareConfiguredRead({ config: result.normalized })
  const calls = []
  let adapterObject
  const outcome = await executeConfiguredRead(prepared, {
    system: HTTP_SYSTEM,
    createAdapter(adapterSystem) {
      adapterObject = adapterSystem.config.objects.orders
      return createHttpAdapter({
        system: adapterSystem,
        async fetchImpl(url, options) {
          calls.push({ url, options })
          return {
            ok: true,
            status: 200,
            async text() { return JSON.stringify(responseBody) },
          }
        },
      })
    },
  })
  assert.equal(outcome.evidence.ok, true, JSON.stringify(outcome.evidence))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.method, 'GET')
  return { page: outcome.page, adapterObject }
}

async function testRealHttpAdapterCompleteness() {
  const cursor = await runHttpRead(
    { nextCursorPath: 'Data.Page.next' },
    { Data: { Rows: [{ code: 'A-1' }], Page: { next: 'cursor-2' } }, System: { next: 'ignored-cursor' } },
  )
  assert.equal(cursor.adapterObject.nextCursorPath, 'Data.Page.next')
  assert.equal(cursor.page.nextCursor, 'cursor-2')
  assert.equal(cursor.page.done, false)

  const unfinished = await runHttpRead(
    { donePath: 'Data.Page.done' },
    { Data: { Rows: [{ code: 'A-1' }], Page: { done: false } }, System: { done: true } },
  )
  assert.equal(unfinished.adapterObject.donePath, 'Data.Page.done')
  assert.equal(unfinished.page.nextCursor, null)
  assert.equal(unfinished.page.done, false)

  // The stored object's half would say "done" for the first and hide the cursor of the second.
  const noStoredDone = await runHttpRead(
    { nextCursorPath: 'Data.Page.next' },
    { Data: { Rows: [{ code: 'A-1' }], Page: { next: 'cursor-2' } }, System: { done: true } },
  )
  assert.equal(noStoredDone.page.done, false)
  const noStoredCursor = await runHttpRead(
    { donePath: 'Data.Page.done' },
    { Data: { Rows: [{ code: 'A-1' }], Page: { done: false } }, nextCursor: 'top-cursor' },
  )
  assert.equal(noStoredCursor.page.nextCursor, 'top-cursor')

  const legacy = await runHttpRead(
    {},
    { Data: { Rows: [{ code: 'A-1' }] }, System: { next: 'system-cursor', done: true } },
  )
  assert.equal(legacy.adapterObject.nextCursorPath, 'System.next')
  assert.equal(legacy.adapterObject.donePath, 'System.done')
  assert.equal(legacy.page.nextCursor, 'system-cursor')
  assert.equal(legacy.page.done, true)
}

async function main() {
  testExistingConfigsAreByteStable()
  testKindAndPathValidation()
  testNormalizationAndContentKeys()
  testProbePlanProjection()
  await testRealHttpAdapterCompleteness()
  console.log('read-source config completeness tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})

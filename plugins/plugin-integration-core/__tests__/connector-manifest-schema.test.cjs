'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { validateConnectorManifest } = require(path.join(__dirname, '..', 'lib', 'connectors', 'manifest-schema.cjs'))

const sample = require(path.join(__dirname, '..', 'lib', 'connectors', 'manifests', 'sample-rest.json'))
const valid = () => JSON.parse(JSON.stringify(sample))

function expectInvalid(manifest, location) {
  let error
  try {
    validateConnectorManifest(manifest)
  } catch (caught) {
    error = caught
  }
  assert.ok(error, `expected ${location} to be rejected`)
  assert.equal(error.code, 'CONNECTOR_MANIFEST_INVALID')
  assert.equal(error.message, location)
  return error
}

function main() {
  const input = valid()
  const before = JSON.stringify(input)
  const result = validateConnectorManifest(input)
  assert.equal(JSON.stringify(input), before)
  assert.notEqual(result, input)
  assert.notEqual(result.operations[0], input.operations[0])
  assert.ok(Object.isFrozen(result))
  assert.ok(Object.isFrozen(result.connection.auth))
  assert.ok(Object.isFrozen(result.operations))
  assert.ok(Object.isFrozen(result.operations[0].fields[0].label))
  assert.throws(() => { result.operations[0].method = 'POST' }, TypeError)

  for (const [location, mutate] of [
    ['manifest', (m) => { m.extra = true }],
    ['manifest.label', (m) => { m.label.extra = true }],
    ['manifest.connection', (m) => { m.connection.extra = true }],
    ['manifest.connection.auth', (m) => { m.connection.auth.extra = true }],
    ['manifest.rateLimit', (m) => { m.rateLimit.extra = true }],
    ['manifest.operations[0]', (m) => { m.operations[0].extra = true }],
    ['manifest.operations[0].label', (m) => { m.operations[0].label.extra = true }],
    ['manifest.operations[0].completeness', (m) => { m.operations[0].completeness.extra = true }],
    ['manifest.operations[0].fields[0]', (m) => { m.operations[0].fields[0].extra = true }],
    ['manifest.operations[0].fields[0].label', (m) => { m.operations[0].fields[0].label.extra = true }],
  ]) {
    const manifest = valid()
    mutate(manifest)
    expectInvalid(manifest, location)
  }

  for (const method of ['POST', 'get', null]) {
    const manifest = valid()
    manifest.operations[0].method = method
    expectInvalid(manifest, 'manifest.operations[0].method')
  }

  for (const badPath of [
    'https://invalid.example/orders', '//invalid.example/orders', '/sample/../orders', '/sample/./orders',
    '/sample/%2e%2e/orders', '/sample\\orders', '/sample/orders?full=true', '/sample/orders#top',
  ]) {
    const manifest = valid()
    manifest.operations[0].path = badPath
    expectInvalid(manifest, 'manifest.operations[0].path')
  }
  for (const authType of ['app_token', 'oauth2', null]) {
    const manifest = valid()
    manifest.connection.auth.type = authType
    expectInvalid(manifest, 'manifest.connection.auth.type')
  }

  for (const [location, mutate] of [
    ['manifest', (m) => { m.headers = {} }],
    ['manifest.operations[0]', (m) => { m.operations[0].query = {} }],
    ['manifest.operations[0].fields[0]', (m) => { m.operations[0].fields[0].body = {} }],
  ]) {
    const manifest = valid()
    mutate(manifest)
    expectInvalid(manifest, location)
  }

  {
    const manifest = valid()
    manifest.operations[0].fields[0].target = '__proto__'
    expectInvalid(manifest, 'manifest.operations[0].fields[0].target')
    const duplicated = valid()
    duplicated.operations[1].id = duplicated.operations[0].id
    expectInvalid(duplicated, 'manifest.operations[1].id')
    const sameTarget = valid()
    sameTarget.operations[0].fields[1].target = sameTarget.operations[0].fields[0].target
    expectInvalid(sameTarget, 'manifest.operations[0].fields[1].target')
    const badHealthPath = valid()
    badHealthPath.connection.healthPath = '//invalid.example/health'
    expectInvalid(badHealthPath, 'manifest.connection.healthPath')
    const badVersion = valid()
    for (const version of [0, 1.5, 2 ** 53]) {
      badVersion.version = version
      expectInvalid(badVersion, 'manifest.version')
    }
  }

  {
    const customPrototype = Object.assign(Object.create({ inherited: true }), valid())
    expectInvalid(customPrototype, 'manifest')
    const nullPrototype = Object.assign(Object.create(null), valid())
    expectInvalid(nullPrototype, 'manifest')
    const manifest = valid()
    Object.defineProperty(manifest.label, 'en', { get: () => 'Sample order API', enumerable: true })
    expectInvalid(manifest, 'manifest.label')
    const withProtoKey = valid()
    withProtoKey.label = JSON.parse('{"zh":"虚构订单接口","en":"Sample order API","__proto__":{}}')
    expectInvalid(withProtoKey, 'manifest.label')
  }

  {
    const manifest = valid()
    manifest.label.en = 'Orders: open'
    validateConnectorManifest(manifest)
    manifest.label.zh = '见 https://invalid.example'
    expectInvalid(manifest, 'manifest.label.zh')
    manifest.label.zh = 'Sample {template}'
    expectInvalid(manifest, 'manifest.label.zh')
  }

  {
    const manifest = valid()
    manifest.operations[0].containerPath = 'data[0].items'
    expectInvalid(manifest, 'manifest.operations[0].containerPath')
    const badDonePath = valid()
    badDonePath.operations[0].completeness.donePath = '../done'
    expectInvalid(badDonePath, 'manifest.operations[0].completeness.donePath')
    const missingKey = valid()
    missingKey.operations[1].keyField = null
    expectInvalid(missingKey, 'manifest.operations[1].keyField')
  }

  for (const [key, value] of [['maxRetries', 2], ['maxWaitMs', 10000], ['minIntervalMs', 1000]]) {
    const manifest = valid()
    manifest.rateLimit[key] = value
    validateConnectorManifest(manifest)
    manifest.rateLimit[key] = -1
    expectInvalid(manifest, `manifest.rateLimit.${key}`)
  }
  for (const headerName of ['Host', 'content-length', 'Transfer-Encoding', 'X Key', '']) {
    const manifest = valid()
    manifest.connection.auth = { type: 'api_key', headerName }
    expectInvalid(manifest, 'manifest.connection.auth.headerName')
    manifest.connection.auth.headerName = 'X_API-KEY'
    validateConnectorManifest(manifest)
  }
  for (const keyField of ['__proto__', 'constructor', 'a b', 'a&b']) {
    const manifest = valid()
    manifest.operations[1].keyField = keyField
    expectInvalid(manifest, 'manifest.operations[1].keyField')
    manifest.operations[1].keyField = 'order-id'
    validateConnectorManifest(manifest)
  }
  for (const [key, value] of [['maxRetries', 3], ['maxWaitMs', 10001], ['minIntervalMs', 1001]]) {
    const manifest = valid()
    manifest.rateLimit[key] = value
    expectInvalid(manifest, `manifest.rateLimit.${key}`)
  }
  {
    const manifest = valid()
    manifest.operations = Array.from({ length: 33 }, (_, index) => ({
      ...manifest.operations[0],
      id: `operation_${index}`,
    }))
    expectInvalid(manifest, 'manifest.operations')
    const tooManyFields = valid()
    tooManyFields.operations[0].fields = Array.from({ length: 51 }, (_, index) => ({
      ...tooManyFields.operations[0].fields[0],
      source: `field_${index}`,
      target: `field_${index}`,
    }))
    expectInvalid(tooManyFields, 'manifest.operations[0].fields')
    const tooLarge = valid()
    tooLarge.label.en = 'x'.repeat(64 * 1024)
    expectInvalid(tooLarge, 'manifest')
  }

  {
    const manifest = valid()
    manifest.operations[0].path = '/PRIVATE-MANIFEST-VALUE?x=1'
    const error = expectInvalid(manifest, 'manifest.operations[0].path')
    assert.equal(JSON.stringify(error).includes('PRIVATE-MANIFEST-VALUE'), false)
    assert.equal(error.message.includes('PRIVATE-MANIFEST-VALUE'), false)
  }

  console.log('connector-manifest-schema.test.cjs OK')
}

main()

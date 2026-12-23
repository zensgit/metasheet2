'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {
  CONNECTOR_MANIFEST_FILES,
  listConnectorManifests,
} = require(path.join(__dirname, '..', 'lib', 'connectors', 'index.cjs'))

const manifestDir = path.join(__dirname, '..', 'lib', 'connectors', 'manifests')
const fixtureDir = path.join(__dirname, 'fixtures', 'connectors')
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function deriveRequest(operation, input) {
  const query = {}
  if (operation.mode === 'single_record') query[operation.keyField] = input[operation.keyField]
  return {
    method: operation.method,
    path: operation.path.startsWith('/') ? operation.path : `/${operation.path}`,
    query,
  }
}

function atPath(value, containerPath) {
  let current = value
  for (const key of containerPath.split('.')) {
    if (!current || typeof current !== 'object' || !hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

function deriveRows(operation, response) {
  const container = atPath(response, operation.containerPath)
  const records = operation.mode === 'list_page' ? container : [container]
  assert.ok(Array.isArray(records), `${operation.id}: response container has the wrong shape`)
  for (const declared of Object.values(operation.completeness)) {
    assert.ok(declared === null || atPath(response, declared) !== undefined, `${operation.id}: the response lacks a declared completeness path`)
  }
  return records.map((record) => Object.fromEntries(operation.fields.map((field) => {
    const value = atPath(record, field.source)
    assert.equal(typeof value, field.type, `${operation.id}: ${field.target} has another type than declared`)
    return [field.target, value]
  })))
}

function checkFixture(manifest, fixture) {
  assert.deepEqual(
    fixture.operations.map((operation) => operation.id).sort(),
    manifest.operations.map((operation) => operation.id).sort(),
    `${manifest.id}: fixture must cover every operation exactly once`,
  )
  for (const operation of manifest.operations) {
    const example = fixture.operations.find((candidate) => candidate.id === operation.id)
    assert.deepEqual(
      deriveRequest(operation, example.input),
      example.request,
      `${manifest.id}/${operation.id}: fixture request differs from the manifest-derived request`,
    )
    assert.deepEqual(
      deriveRows(operation, example.response),
      example.rows,
      `${manifest.id}/${operation.id}: fixture rows differ from the mapped response`,
    )
  }
}

function checkCatalog(files, manifests, fixtures) {
  const ids = manifests.map((manifest) => manifest.id)
  assert.equal(new Set(ids).size, ids.length, 'connector manifest ids must be unique')
  assert.deepEqual(
    [...files].sort(),
    ids.map((id) => `${id}.json`).sort(),
    'every manifest file must be statically listed in the index',
  )
  assert.deepEqual(Object.keys(fixtures).sort(), [...ids].sort(), 'every manifest must have one fixture')
  for (const manifest of manifests) checkFixture(manifest, fixtures[manifest.id])
}

function main() {
  const files = fs.readdirSync(manifestDir).filter((file) => file.endsWith('.json')).sort()
  assert.deepEqual(files, [...CONNECTOR_MANIFEST_FILES].sort())
  const manifests = listConnectorManifests({ includeSamples: true })
  assert.equal(manifests.length, files.length, 'an invalid indexed manifest must fail this suite')
  assert.ok(listConnectorManifests().every((manifest) => !manifest.sample), 'sample manifests must be absent from the default catalog')
  assert.ok(manifests.some((manifest) => manifest.id === 'sample-rest' && manifest.sample === true))

  const fixtures = {}
  for (const manifest of manifests) {
    const fixturePath = path.join(fixtureDir, `${manifest.id}.fixture.json`)
    assert.ok(fs.existsSync(fixturePath), `${manifest.id}: missing connector fixture`)
    fixtures[manifest.id] = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
  }
  checkCatalog(files, manifests, fixtures)

  assert.throws(
    () => checkCatalog([...files, 'unlisted.json'], manifests, fixtures),
    /statically listed/,
    'an unindexed manifest file must be red',
  )
  assert.throws(
    () => checkCatalog(files, manifests, {}),
    /one fixture/,
    'a missing fixture must be red',
  )
  assert.throws(
    () => checkCatalog(files, [manifests[0], manifests[0]], fixtures),
    /unique/,
    'a duplicate id must be red',
  )
  {
    const broken = JSON.parse(JSON.stringify(fixtures['sample-rest']))
    broken.operations[0].request.path = '/sample/different'
    assert.throws(
      () => checkFixture(manifests.find((manifest) => manifest.id === 'sample-rest'), broken),
      /fixture request differs/,
      'a request mismatch must be red',
    )
  }

  for (const [change, expected] of [
    [(operation) => { operation.completeness.donePath = 'data.dnoe' }, /completeness path/],
    [(operation) => { operation.fields[0].type = 'number' }, /another type/],
  ]) {
    const [operation] = JSON.parse(JSON.stringify(manifests.find((manifest) => manifest.id === 'sample-rest').operations))
    change(operation)
    assert.throws(() => deriveRows(operation, fixtures['sample-rest'].operations[0].response), expected)
  }

  console.log('connector-manifests-conformance.test.cjs OK')
}

main()

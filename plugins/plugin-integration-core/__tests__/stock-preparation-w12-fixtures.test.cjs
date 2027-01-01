'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require('../lib/stock-preparation-templates.cjs')

const FIXTURE_DIRECTORY = path.join(__dirname, 'fixtures', 'stock-preparation', 'w12')
const FIXTURE_NAMES = Object.freeze(['fields-observed.json', 'pipeline-cases.json', 'shortage-cases.json'])
const PRODUCT_DEFAULT = '产品默认'
const OBSERVED_COMMIT = '0e4df8e35caf97664ab00b931813279741a1423b'
const OBSERVED_ORIGIN = 'plugins/plugin-integration-core/lib/stock-preparation-templates.cjs'
const DECIMAL_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function readJson(directory, name) {
  return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'))
}

function writeJson(directory, name, value) {
  fs.writeFileSync(path.join(directory, name), `${JSON.stringify(value, null, 2)}\n`)
}

function assertText(value, at) {
  assert.ok(typeof value === 'string' && value.trim().length > 0, `${at} must be a non-empty string`)
}

function assertRequiredKeys(value, keys, at) {
  assert.ok(isPlainObject(value), `${at} must be an object`)
  for (const key of keys) {
    assert.ok(Object.prototype.hasOwnProperty.call(value, key), `${at}.${key} is required`)
  }
}

function assertDecimal(value, at) {
  assert.ok(typeof value === 'string' && DECIMAL_PATTERN.test(value), `${at} must be explicit decimal text`)
}

function validateFields(document) {
  assert.ok(isPlainObject(document), 'fields-observed.json must be an object')
  assert.equal(document.commit, OBSERVED_COMMIT, 'the observed source commit is explicit')
  assert.equal(document.origin, OBSERVED_ORIGIN, 'the observed source file is explicit')
  assert.equal(document.status, 'observation-only')
  assert.ok(Array.isArray(document.fields), 'fields must be an array')
  assert.equal(document.fields.length, 35, 'the fixture must contain 35 field definitions')

  const ids = new Set()
  for (const [index, field] of document.fields.entries()) {
    const at = `fields[${index}]`
    assertRequiredKeys(field, ['id', 'type', 'ownership', 'required', 'labelZh'], at)
    assertText(field.id, `${at}.id`)
    assert.ok(!ids.has(field.id), `field ids must be unique: ${field.id}`)
    ids.add(field.id)
    assert.ok(['string', 'number', 'boolean', 'date', 'select'].includes(field.type), `${at}.type is invalid`)
    assert.ok(['plm_system', 'human_preserved'].includes(field.ownership), `${at}.ownership is invalid`)
    assert.equal(typeof field.required, 'boolean', `${at}.required must be boolean`)
    assertText(field.labelZh, `${at}.labelZh`)
  }

  const current = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map(field => ({
    id: field.id,
    type: field.type,
    ownership: field.ownership,
    required: field.required === true,
    labelZh: field.labelZh,
  }))
  assert.deepEqual(current, [
    ...document.fields,
    { id: 'designUnit', type: 'string', ownership: 'plm_system', required: false, labelZh: '单位' },
  ], 'the frozen field expectation differs from the current template')
}

function validatePipeline(document) {
  assert.ok(isPlainObject(document), 'pipeline-cases.json must be an object')
  assert.equal(document.status, 'proposed-not-run')
  assert.equal(document.expectationStatus, PRODUCT_DEFAULT, 'pipeline expectations must be product defaults')
  assert.ok(Array.isArray(document.cases), 'pipeline cases must be an array')
  assert.equal(document.cases.length, 20, 'the pipeline fixture must contain 20 cases')

  for (const [index, testCase] of document.cases.entries()) {
    const at = `pipeline.cases[${index}]`
    assertRequiredKeys(testCase, ['id', 'pr', 'expectationStatus', 'expected'], at)
    assert.match(testCase.id, /^R[0-9]{2}$/, `${at}.id must be a pipeline case id`)
    assert.ok(['A1', 'A2'].includes(testCase.pr), `${at}.pr is outside the declared task scope`)
    assert.equal(testCase.expectationStatus, PRODUCT_DEFAULT, `${at} must be a product default`)
    assertText(testCase.expected, `${at}.expected`)

    if (testCase.mode !== undefined) {
      assertRequiredKeys(testCase, ['mode', 'kind', 'sourceRows', 'limit', 'returned', 'done', 'hasMore', 'nextCursor'], at)
      assert.equal(testCase.mode, 'full', `${at}.mode is invalid`)
      assertText(testCase.kind, `${at}.kind`)
      for (const key of ['sourceRows', 'returned']) {
        assert.ok(Number.isSafeInteger(testCase[key]) && testCase[key] >= 0, `${at}.${key} must be a non-negative integer`)
      }
      assert.ok(Number.isSafeInteger(testCase.limit) && testCase.limit > 0, `${at}.limit must be positive`)
      assert.equal(typeof testCase.done, 'boolean', `${at}.done must be boolean`)
      assert.equal(typeof testCase.hasMore, 'boolean', `${at}.hasMore must be boolean`)
      assert.ok(testCase.nextCursor === null || typeof testCase.nextCursor === 'string', `${at}.nextCursor must be explicit`)
    } else {
      assertText(testCase.input, `${at}.input`)
    }
  }
}

function validateScope(input, expected, at) {
  const rows = [...input.lines, ...input.inventory]
  let mismatch = false
  for (const [index, row] of rows.entries()) {
    for (const key of ['tenant', 'ledger', 'inventorySnapshot']) {
      if (row[key] === undefined) continue
      assertText(row[key], `${at}.rows[${index}].${key}`)
      if (row[key] !== input[key]) mismatch = true
    }
  }
  assert.equal(expected.reason === 'scope_mismatch', mismatch, `${at} scope mismatch must have an explicit matching expectation`)
}

function validateShortageExpected(expected, at) {
  assertRequiredKeys(expected, ['status', 'groups'], at)
  assert.ok(['ready', 'review'].includes(expected.status), `${at}.status is invalid`)
  if (expected.status === 'review') {
    assertText(expected.reason, `${at}.reason`)
    assert.equal(expected.groups, null, `${at}.groups must explicitly be null for review`)
    return
  }

  assert.ok(Number.isSafeInteger(expected.lineCount) && expected.lineCount > 0, `${at}.lineCount must be explicit`)
  assert.ok(Array.isArray(expected.groups) && expected.groups.length > 0, `${at}.groups must be explicit`)
  for (const [index, group] of expected.groups.entries()) {
    const groupAt = `${at}.groups[${index}]`
    assertRequiredKeys(group, [
      'erpMaterialInternalId', 'warehouse', 'issueUnit', 'demand', 'netAvailable', 'shortage', 'inTransit',
    ], groupAt)
    for (const key of ['erpMaterialInternalId', 'warehouse', 'issueUnit']) assertText(group[key], `${groupAt}.${key}`)
    for (const key of ['demand', 'netAvailable', 'shortage', 'inTransit']) assertDecimal(group[key], `${groupAt}.${key}`)
  }
}

function validateShortage(document) {
  assert.ok(isPlainObject(document), 'shortage-cases.json must be an object')
  assert.equal(document.schema, 'suggested-synthetic-projection-v1')
  assert.equal(document.status, 'product-default')
  assert.equal(document.expectationStatus, PRODUCT_DEFAULT, 'shortage expectations must be product defaults')
  assert.ok(Array.isArray(document.cases), 'shortage cases must be an array')
  assert.equal(document.cases.length, 20, 'the shortage fixture must contain 20 cases')

  for (const [index, testCase] of document.cases.entries()) {
    const at = `shortage.cases[${index}]`
    assertRequiredKeys(testCase, ['id', 'note', 'input', 'expectationStatus', 'expected'], at)
    assert.match(testCase.id, /^S[0-9]{2}$/, `${at}.id must be a shortage case id`)
    assertText(testCase.note, `${at}.note`)
    assert.equal(testCase.expectationStatus, PRODUCT_DEFAULT, `${at} must be a product default`)
    validateShortageExpected(testCase.expected, `${at}.expected`)

    const { input, expected } = testCase
    assertRequiredKeys(input, ['tenant', 'ledger', 'inventorySnapshot', 'completeScope', 'upstream', 'lines', 'inventory'], `${at}.input`)
    for (const key of ['tenant', 'ledger', 'inventorySnapshot']) assertText(input[key], `${at}.input.${key}`)
    assert.equal(typeof input.completeScope, 'boolean', `${at}.input.completeScope must be boolean`)
    assert.ok(['ready', 'partial'].includes(input.upstream), `${at}.input.upstream is invalid`)
    assert.ok(Array.isArray(input.lines) && input.lines.length > 0, `${at}.input.lines must be non-empty`)
    assert.ok(Array.isArray(input.inventory), `${at}.input.inventory must be an array`)

    for (const [lineIndex, line] of input.lines.entries()) {
      const lineAt = `${at}.input.lines[${lineIndex}]`
      assertRequiredKeys(line, [
        'projectInstance', 'snapshotBatchId', 'stockPrepLineId', 'erpMaterialInternalId', 'warehouse', 'issueUnit', 'issueQtyFinal',
      ], lineAt)
      for (const key of ['projectInstance', 'snapshotBatchId', 'stockPrepLineId', 'erpMaterialInternalId', 'warehouse']) {
        assertText(line[key], `${lineAt}.${key}`)
      }
      assert.equal(typeof line.issueUnit, 'string', `${lineAt}.issueUnit must be explicit`)
      if (!line.issueUnit) assert.equal(expected.reason, 'missing_unit', `${lineAt}.issueUnit requires an explicit missing-unit expectation`)
      assertDecimal(line.issueQtyFinal, `${lineAt}.issueQtyFinal`)
    }

    for (const [stockIndex, stock] of input.inventory.entries()) {
      const stockAt = `${at}.input.inventory[${stockIndex}]`
      assertRequiredKeys(stock, ['erpMaterialInternalId', 'warehouse', 'issueUnit', 'netAvailable', 'inTransit', 'fresh'], stockAt)
      for (const key of ['erpMaterialInternalId', 'warehouse', 'issueUnit']) assertText(stock[key], `${stockAt}.${key}`)
      for (const key of ['netAvailable', 'inTransit']) assertDecimal(stock[key], `${stockAt}.${key}`)
      assert.equal(typeof stock.fresh, 'boolean', `${stockAt}.fresh must be boolean`)
      if (stock.reservedAlreadyDeducted !== undefined) assertDecimal(stock.reservedAlreadyDeducted, `${stockAt}.reservedAlreadyDeducted`)
    }

    validateScope(input, expected, `${at}.input`)
  }
}

function assertUniqueCaseIds(pipeline, shortage) {
  const ids = [...pipeline.cases, ...shortage.cases].map(testCase => testCase.id)
  assert.equal(new Set(ids).size, ids.length, 'case ids must be unique across all W12 fixtures')
}

function validateFixtureDirectory(directory = FIXTURE_DIRECTORY) {
  const fields = readJson(directory, FIXTURE_NAMES[0])
  const pipeline = readJson(directory, FIXTURE_NAMES[1])
  const shortage = readJson(directory, FIXTURE_NAMES[2])
  validateFields(fields)
  validatePipeline(pipeline)
  validateShortage(shortage)
  assertUniqueCaseIds(pipeline, shortage)
}

function assertMutationRejected(name, expectedMessage, mutate) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'w12-fixtures-'))
  try {
    for (const fixtureName of FIXTURE_NAMES) {
      fs.copyFileSync(path.join(FIXTURE_DIRECTORY, fixtureName), path.join(temporary, fixtureName))
    }
    mutate(temporary)
    assert.throws(() => validateFixtureDirectory(temporary), expectedMessage, name)
    console.log(`${name}: rejected in an isolated fixture copy`)
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

function main() {
  validateFixtureDirectory()
  console.log('W12 fixture contract OK: 35 fields, 40 unique cases, explicit product-default expectations')

  assertMutationRejected('missing required field', /35 field definitions/, temporary => {
    const document = readJson(temporary, 'fields-observed.json')
    document.fields = document.fields.filter(field => field.id !== 'projectNo')
    writeJson(temporary, 'fields-observed.json', document)
  })

  assertMutationRejected('human ownership changed to system', /frozen field expectation differs/, temporary => {
    const document = readJson(temporary, 'fields-observed.json')
    document.fields.find(field => field.id === 'notes').ownership = 'plm_system'
    writeJson(temporary, 'fields-observed.json', document)
  })

  assertMutationRejected('duplicate case id', /case ids must be unique/, temporary => {
    const document = readJson(temporary, 'shortage-cases.json')
    document.cases[1].id = document.cases[0].id
    writeJson(temporary, 'shortage-cases.json', document)
  })

  console.log('W12 mutation checks OK: 3/3 rejected')
}

if (require.main === module) main()

module.exports = { validateFixtureDirectory }

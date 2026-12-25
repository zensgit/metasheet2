'use strict'

// Catalog read-setup is a server field, not a guess from the kind name.
// describeAdapterKind publishes readSetup only for sql_table and http_path.

const assert = require('node:assert/strict')

const { HTTP_ADAPTER_METADATA } = require('../lib/adapters/http-adapter.cjs')
const {
  DATA_SOURCE_SQL_READONLY_ADAPTER_METADATA,
} = require('../lib/adapters/data-source-sql-readonly-source-adapter.cjs')
const { __internals } = require('../lib/http-routes.cjs')

const { describeAdapterKind } = __internals

function hasReadSetup(value) {
  return Object.hasOwn(value, 'readSetup')
}

function main() {
  assert.equal(typeof describeAdapterKind, 'function')

  assert.equal(DATA_SOURCE_SQL_READONLY_ADAPTER_METADATA.readSetup, 'sql_table')
  const sqlDescribed = describeAdapterKind(
    'data-source:sql-readonly',
    DATA_SOURCE_SQL_READONLY_ADAPTER_METADATA,
  )
  assert.equal(sqlDescribed.readSetup, 'sql_table')
  assert.equal(sqlDescribed.kind, 'data-source:sql-readonly')
  assert.equal(sqlDescribed.label, 'Read-only SQL data source')

  assert.equal(hasReadSetup(HTTP_ADAPTER_METADATA), false, 'http metadata must not name a read-setup panel')
  const httpDescribed = describeAdapterKind('http', HTTP_ADAPTER_METADATA)
  assert.equal(hasReadSetup(httpDescribed), false, 'http description must omit readSetup')

  const rejected = [
    'sql',
    'SQL_TABLE',
    'http',
    'table',
    'sql_table ',
    'http_path ',
    '',
    true,
    false,
    0,
    1,
    null,
    ['sql_table'],
    { value: 'sql_table' },
  ]
  for (const value of rejected) {
    const described = describeAdapterKind('data-source:sql-readonly', {
      label: 'x',
      readSetup: value,
    })
    assert.equal(
      hasReadSetup(described),
      false,
      `readSetup ${JSON.stringify(value)} must not be published`,
    )
  }

  const unnamed = describeAdapterKind('data-source:sql-readonly', { label: 'x' })
  assert.equal(hasReadSetup(unnamed), false, 'a missing readSetup must not be invented from the kind name')

  assert.equal(describeAdapterKind('anything', { readSetup: 'http_path' }).readSetup, 'http_path')
  assert.equal(describeAdapterKind('anything', { readSetup: 'sql_table' }).readSetup, 'sql_table')

  const kept = describeAdapterKind('data-source:sql-readonly', {
    label: 'Named',
    advanced: true,
    readSetup: 'nope',
    guardrails: { read: { noRawSql: true } },
  })
  assert.equal(kept.label, 'Named')
  assert.equal(kept.advanced, true)
  assert.equal(hasReadSetup(kept), false)
  assert.deepEqual(kept.guardrails, { read: { noRawSql: true } })

  console.log('adapter-read-setup-describe.test.cjs: all assertions passed')
}

main()

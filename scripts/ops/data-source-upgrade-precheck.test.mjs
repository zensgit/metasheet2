import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  QUERY_ALLOWLIST,
  BEGIN_READ_ONLY,
  ROLLBACK,
  assertReadOnlyAllowlist,
  runTransaction,
  inspectProcessTimezone,
  databaseSsl,
  buildReport,
  renderHumanSummary,
  parseArgs,
  main,
} from './data-source-upgrade-precheck.mjs'

const SQL_TO_TAG = new Map(Object.entries(QUERY_ALLOWLIST).map(([tag, entry]) => [entry.sql, tag]))
const TRANSACTIONS = new Set([BEGIN_READ_ONLY, ROLLBACK])

const FULL_SCHEMA = Object.freeze({
  data_sources: { exists: true, columns: ['id', 'type', 'config', 'deleted_at'] },
  integration_external_systems: { exists: true, columns: ['id', 'status', 'config', 'connection_id'] },
  integration_pipelines: { exists: true, columns: ['id', 'source_system_id', 'idempotency_key_fields'] },
  integration_stock_prep_source_binding: { exists: true, columns: ['id', 'action_id', 'external_system_id'] },
  integration_read_source_configs: { exists: true, columns: ['id', 'system_id', 'status'] },
})

const ZERO_ROWS = Object.freeze({
  'session.timezone': [{ offset_seconds: 0 }],
  'count.data_sources.with_deleted_at': [],
  'count.data_sources.without_deleted_at': [],
  'list.pipelines.with_connection_id': [],
  'list.pipelines.without_connection_id': [],
  'list.stock_prep_bindings.with_connection_id': [],
  'list.stock_prep_bindings.without_connection_id': [],
  'select.stock_prep_default.with_connection_id': [],
  'select.stock_prep_default.without_connection_id': [],
  'list.error_connections': [],
  'list.inactive_sources': [],
  'list.approved_read_sources': [],
  'list.stock_prep_binding_sources': [],
})

function cloneSchema(overrides = {}) {
  const schema = JSON.parse(JSON.stringify(FULL_SCHEMA))
  for (const [table, patch] of Object.entries(overrides)) schema[table] = { ...schema[table], ...patch }
  return schema
}

function createFakeExec({ schema = FULL_SCHEMA, rows = {}, calls = [] } = {}) {
  const fixtures = { ...ZERO_ROWS, ...rows }
  return async (sql, params = []) => {
    if (TRANSACTIONS.has(sql)) {
      calls.push({ tag: 'transaction', sql, params })
      return { rows: [] }
    }
    const tag = SQL_TO_TAG.get(sql)
    if (!tag) throw new Error(`unexpected SQL: ${sql}`)
    calls.push({ tag, sql, params })
    if (tag === 'probe.table_exists') {
      const table = schema[params[0]]
      return { rows: table?.exists ? [{ present: 1 }] : [] }
    }
    if (tag === 'probe.columns') {
      const table = schema[params[0]]
      return { rows: table?.exists ? table.columns.map(column_name => ({ column_name })) : [] }
    }
    const fixture = fixtures[tag]
    if (!fixture) throw new Error(`missing fixture for ${tag}`)
    return { rows: typeof fixture === 'function' ? fixture(params) : fixture }
  }
}

async function captureWrites(callback) {
  const originalStdout = process.stdout.write
  const originalStderr = process.stderr.write
  let stdout = ''
  let stderr = ''
  process.stdout.write = chunk => {
    stdout += String(chunk)
    return true
  }
  process.stderr.write = chunk => {
    stderr += String(chunk)
    return true
  }
  try {
    return { result: await callback(), stdout, stderr }
  } finally {
    process.stdout.write = originalStdout
    process.stderr.write = originalStderr
  }
}

function actionConfig(createTimeField = 'Createtime', mapped = true) {
  return JSON.stringify([{
    actionId: 'plm.stock-preparation.pull-bom.v1',
    source: {
      externalSystemId: 'system-default',
      readPlan: { part: mapped ? { createTimeField } : {} },
    },
  }])
}

async function runMain({ argv = ['--json'], env = {}, rows = {}, schema = FULL_SCHEMA } = {}) {
  const calls = []
  const exec = createFakeExec({ schema, rows, calls })
  const captured = await captureWrites(() => main(argv, { DATABASE_URL: 'postgres://fake.invalid/db', ...env }, {
    executorFactory: async () => ({ exec, close: async () => {} }),
  }))
  return { ...captured, calls }
}

describe('read-only statement guards', () => {
  test('the shipped queries are SELECT-only and transaction control is exact', async () => {
    assert.doesNotThrow(() => assertReadOnlyAllowlist(QUERY_ALLOWLIST))
    const calls = []
    const exec = async sql => {
      calls.push(sql)
      return { rows: [] }
    }
    await runTransaction(exec, BEGIN_READ_ONLY)
    await runTransaction(exec, ROLLBACK)
    // Spelled out: compared with the script's own constant, a writable transaction would pass.
    assert.deepEqual(calls, ['BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY', 'ROLLBACK'])
  })

  test('every non-SELECT or stacked query is rejected', () => {
    for (const sql of [
      'UPDATE data_sources SET type = $1',
      'INSERT INTO data_sources VALUES ($1)',
      'DELETE FROM data_sources',
      'DROP TABLE data_sources',
      'BEGIN TRANSACTION READ ONLY',
      'ROLLBACK',
      'SELECT 1; DROP TABLE data_sources',
    ]) {
      assert.throws(() => assertReadOnlyAllowlist({ bad: { sql } }))
    }
  })

  test('arbitrary transaction-control statements are rejected', async () => {
    for (const statement of ['COMMIT', 'BEGIN', 'ROLLBACK TO SAVEPOINT x', 'SELECT 1']) {
      await assert.rejects(() => runTransaction(async () => ({ rows: [] }), statement))
    }
  })
})

describe('timezone classification', () => {
  test('UTC and non-UTC process timezones reach different conclusions', () => {
    const original = process.env.TZ
    try {
      process.env.TZ = 'UTC'
      const utc = inspectProcessTimezone()
      process.env.TZ = 'Asia/Shanghai'
      const shanghai = inspectProcessTimezone()
      assert.equal(utc.status, 'UTC')
      assert.equal(utc.nonUtcDayCount, 0)
      assert.equal(shanghai.status, 'NON_UTC')
      assert.ok(shanghai.nonUtcDayCount > 0)
      assert.equal(shanghai.currentOffsetMinutes, 480)
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })
})

describe('report findings', () => {
  test('an empty deployment needs no action', async () => {
    const report = await buildReport({ exec: createFakeExec(), env: {} })
    assert.equal(report.status, 'NO_ACTION_REQUIRED')
    assert.equal(report.exitCode, 0)
    assert.deepEqual(report.manualItems, [])
    assert.deepEqual(report.incompleteItems, [])
  })

  test('SQL Server is counted separately and is not affected by #7395', async () => {
    const report = await buildReport({
      exec: createFakeExec({
        rows: {
          'count.data_sources.with_deleted_at': [
            { type: 'sqlserver', n: '4', own_timezone: 0 },
            { type: 'http', n: 2, own_timezone: 0 },
          ],
        },
      }),
      env: {},
    })
    assert.equal(report.checks.dataSources.counts.sqlserver, 4)
    assert.equal(report.checks.dataSources.counts.other, 2)
    assert.equal(report.checks.dataSources.counts.affectedTotal, 0)
    assert.equal(report.exitCode, 0)
    assert.match(QUERY_ALLOWLIST['list.pipelines.with_connection_id'].sql, /lower\(d\.type\) IN \('postgres', 'postgresql', 'mysql'\)/)
    assert.doesNotMatch(QUERY_ALLOWLIST['list.pipelines.with_connection_id'].sql, /lower\(d\.type\) IN \([^)]*sqlserver/)
  })

  test('pipeline ids and idempotency-key field counts require manual confirmation', async () => {
    const report = await buildReport({
      exec: createFakeExec({
        rows: {
          'list.pipelines.with_connection_id': [
            { pipeline_id: 'pipeline-b', field_count: 2 },
            { pipeline_id: 'pipeline-a', field_count: 1 },
          ],
        },
      }),
      env: {},
    })
    assert.equal(report.checks.pipelines.conclusion, 'MANUAL_CONFIRMATION_REQUIRED')
    assert.equal(report.checks.pipelines.count, 2)
    assert.deepEqual(report.checks.pipelines.pipelines, [
      { id: 'pipeline-b', fieldCount: 2 },
      { id: 'pipeline-a', fieldCount: 1 },
    ])
    assert.equal(report.exitCode, 1)
    assert.match(renderHumanSummary(report), /pipeline id=pipeline-a; field count=1/)
  })

  test('stock-preparation date mapping on PostgreSQL/MySQL or unresolved sources requires review', async () => {
    const report = await buildReport({
      exec: createFakeExec({
        rows: {
          'select.stock_prep_default.with_connection_id': [{ source_type: 'POSTGRESQL_MYSQL' }],
          'list.stock_prep_bindings.with_connection_id': [
            { binding_id: 'binding-1', source_type: 'SQLSERVER' },
            { binding_id: 'binding-2', source_type: 'UNRESOLVED' },
          ],
        },
      }),
      env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: actionConfig() },
    })
    const check = report.checks.stockPreparation
    assert.equal(check.mappingStatus, 'PRESENT')
    assert.equal(check.defaultSource.sourceType, 'POSTGRESQL_MYSQL')
    assert.equal(check.bindingCounts.sqlserver, 1)
    assert.equal(check.bindingCounts.unresolved, 1)
    assert.equal(check.conclusion, 'MANUAL_CONFIRMATION_REQUIRED')
    assert.equal(report.exitCode, 1)
    assert.match(renderHumanSummary(report), /binding id=binding-2; source type=UNRESOLVED/)
  })

  test('no createTimeField mapping means no stock-preparation date review', async () => {
    const report = await buildReport({
      exec: createFakeExec({
        rows: { 'select.stock_prep_default.with_connection_id': [{ source_type: 'POSTGRESQL_MYSQL' }] },
      }),
      env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: actionConfig(undefined, false) },
    })
    assert.equal(report.checks.stockPreparation.mappingStatus, 'ABSENT')
    assert.equal(report.checks.stockPreparation.conclusion, 'NO_DATE_MAPPING')
    assert.equal(report.exitCode, 0)
  })

  test('error connections are listed by id and require an inactive-intent review', async () => {
    const report = await buildReport({
      exec: createFakeExec({ rows: { 'list.error_connections': [{ id: 'system-error-1' }, { id: 'system-error-2' }] } }),
      env: {},
    })
    assert.equal(report.checks.errorConnections.count, 2)
    assert.deepEqual(report.checks.errorConnections.ids, ['system-error-1', 'system-error-2'])
    assert.equal(report.checks.errorConnections.conclusion, 'REVIEW_INACTIVE_INTENT')
    assert.equal(report.exitCode, 1)
    assert.match(renderHumanSummary(report), /connection id=system-error-1; status=error/)
  })

  const inactiveRows = {
    'list.inactive_sources': [{ id: 'system-bound' }, { id: 'system-default' }, { id: 'system-read' }, { id: 'system-unused' }],
    'list.approved_read_sources': [{ id: 'system-active' }, { id: 'system-bound' }, { id: 'system-read' }],
    'list.stock_prep_binding_sources': [{ id: 'system-active' }, { id: 'system-bound' }],
  }

  test('inactive sources are listed by id with what still uses them', async () => {
    const report = await buildReport({
      exec: createFakeExec({ rows: inactiveRows }),
      env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: actionConfig(undefined, false) },
    })
    assert.deepEqual(report.checks.inactiveSources.sources, [
      { id: 'system-bound', usedBy: ['APPROVED_READ', 'STOCK_PREP_BINDING'] },
      { id: 'system-default', usedBy: ['STOCK_PREP_SETTINGS'] },
      { id: 'system-read', usedBy: ['APPROVED_READ'] },
    ])
    assert.deepEqual([report.exitCode, report.manualItems], [1, [6]])
    const summary = renderHumanSummary(report)
    assert.match(summary, /source id=system-bound; status=inactive; used by=APPROVED_READ,STOCK_PREP_BINDING/)
    assert.doesNotMatch(summary, /UNKNOWN/)
  })

  test('without the stock-preparation settings the other inactive sources are listed for a comparison by hand', async () => {
    const report = await buildReport({ exec: createFakeExec({ rows: inactiveRows }), env: {} })
    assert.deepEqual(report.checks.inactiveSources.sources.map(source => source.usedBy.join()), [
      'APPROVED_READ,STOCK_PREP_BINDING', 'UNKNOWN', 'APPROVED_READ', 'UNKNOWN',
    ])
    assert.equal(report.exitCode, 1)
    assert.match(renderHumanSummary(report), /marked UNKNOWN with source\.externalSystemId in the backend's INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON/)
  })

  test('a non-UTC backend with affected source types needs review even without pipelines', async () => {
    const original = process.env.TZ
    try {
      process.env.TZ = 'Asia/Shanghai'
      const report = await buildReport({
        exec: createFakeExec({ rows: { 'count.data_sources.with_deleted_at': [{ type: 'mysql', n: 1, own_timezone: 0 }] } }),
        env: {},
      })
      assert.equal(report.checks.timezone.process.status, 'NON_UTC')
      assert.equal(report.checks.dataSources.counts.affectedTotal, 1)
      assert.deepEqual(report.manualItems, [2])
      assert.equal(report.exitCode, 1)
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
  })
})

describe('incomplete coverage', () => {
  const missing = [
    ['data_sources', 2],
    ['integration_pipelines', 3],
    ['integration_stock_prep_source_binding', 4],
    ['integration_external_systems', 5],
    ['integration_external_systems', 6],
  ]
  for (const [table, item] of missing) {
    test(`a missing required table marks item ${item} incomplete`, async () => {
      const report = await buildReport({
        exec: createFakeExec({ schema: cloneSchema({ [table]: { exists: false, columns: [] } }) }),
        env: {},
      })
      assert.equal(report.status, 'INCOMPLETE')
      assert.equal(report.exitCode, 2)
      assert.ok(report.incompleteItems.includes(item))
      assert.match(renderHumanSummary(report), new RegExp(`${item}\\..*INCOMPLETE`))
    })
  }

  test('an older installation without the tables that name a source still gets its inactive sources checked', async () => {
    const gone = { exists: false, columns: [] }
    const missing = () => { throw new Error('a missing table was read') }
    const report = await buildReport({
      exec: createFakeExec({
        schema: cloneSchema({ integration_read_source_configs: gone, integration_stock_prep_source_binding: gone }),
        rows: {
          'list.inactive_sources': [{ id: 'system-default' }, { id: 'system-unused' }],
          'list.approved_read_sources': missing,
          'list.stock_prep_binding_sources': missing,
        },
      }),
      env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: actionConfig(undefined, false) },
    })
    assert.deepEqual(report.incompleteItems, [4])
    assert.deepEqual(report.checks.inactiveSources.sources, [{ id: 'system-default', usedBy: ['STOCK_PREP_SETTINGS'] }])
  })

  test('the last of several actions counts, and one the backend refuses is incomplete', async () => {
    const [action] = JSON.parse(actionConfig())
    const [unmapped] = JSON.parse(actionConfig('', false))
    const item = async actions => (await buildReport({
      exec: createFakeExec({ rows: { 'select.stock_prep_default.with_connection_id': [{ source_type: 'POSTGRESQL_MYSQL' }] } }),
      env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify(actions) },
    })).checks.stockPreparation
    assert.equal((await item([unmapped, action])).conclusion, 'MANUAL_CONFIRMATION_REQUIRED')
    assert.equal((await item([action, unmapped])).conclusion, 'NO_DATE_MAPPING')
    assert.equal((await item([{ ...action, actionId: 'plm.stock-preparation.pul-bom.v1' }])).status, 'INCOMPLETE')
  })

  test('malformed stock-preparation JSON marks item 4 without echoing configuration', async () => {
    const secret = 'FAKE_CONFIG_SECRET_7f4d19'
    const report = await buildReport({
      exec: createFakeExec(),
      env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: secret },
    })
    assert.equal(report.exitCode, 2)
    assert.deepEqual(report.incompleteItems, [4])
    assert.doesNotMatch(JSON.stringify(report), new RegExp(secret))
  })
})

describe('legacy schema variants and CLI', () => {
  test('legacy schemas without deleted_at or connection_id use their verified fallbacks', async () => {
    const calls = []
    const schema = cloneSchema({
      data_sources: { columns: ['id', 'type', 'config'] },
      integration_external_systems: { columns: ['id', 'status', 'config'] },
    })
    const report = await buildReport({ exec: createFakeExec({ schema, calls }), env: {} })
    assert.equal(report.exitCode, 0)
    const tags = calls.map(call => call.tag)
    assert.ok(tags.includes('count.data_sources.without_deleted_at'))
    assert.ok(tags.includes('list.pipelines.without_connection_id'))
    assert.ok(tags.includes('list.stock_prep_bindings.without_connection_id'))
    assert.ok(!tags.includes('count.data_sources.with_deleted_at'))
    assert.ok(!tags.includes('list.pipelines.with_connection_id'))
  })

  test('--json emits one parseable report and wraps every query in a rolled-back READ ONLY transaction', async () => {
    const { result, stdout, stderr, calls } = await runMain()
    assert.equal(result, 0)
    assert.equal(stderr, '')
    assert.equal(JSON.parse(stdout).status, 'NO_ACTION_REQUIRED')
    assert.equal(calls[0].sql, BEGIN_READ_ONLY)
    assert.equal(calls.at(-1).sql, ROLLBACK)
    assert.ok(calls.slice(1, -1).every(call => call.tag !== 'transaction'))
  })

  test('argument and connection-input failures use exit code 2', async () => {
    assert.deepEqual(parseArgs(['--json']), { json: true, help: false })
    assert.throws(() => parseArgs(['--unknown-private-value']))
    const invalid = await captureWrites(() => main(['--unknown-private-value'], {}))
    assert.equal(invalid.result, 2)
    assert.doesNotMatch(invalid.stderr, /unknown-private-value/)
    const missing = await captureWrites(() => main([], {}))
    assert.equal(missing.result, 2)
    assert.match(missing.stderr, /PRECHECK_DATABASE_URL_REQUIRED/)
  })
})

describe('values-free output and failure closure', () => {
  test('fake hosts, passwords, raw configuration and column names never reach JSON or human output', async () => {
    const sentinels = [
      'fake-host-sensitive.internal',
      'fake-password-9d731c',
      'fake-column-sensitive-18b2f0',
    ]
    const config = JSON.stringify([{
      actionId: 'plm.stock-preparation.pull-bom.v1',
      host: sentinels[0],
      password: sentinels[1],
      source: {
        externalSystemId: 'system-default',
        readPlan: { part: { createTimeField: sentinels[2] } },
      },
    }])
    const rows = {
      'count.data_sources.with_deleted_at': [{ type: 'mysql', n: 1, own_timezone: 0, host: sentinels[0], password: sentinels[1] }],
      'select.stock_prep_default.with_connection_id': [{ source_type: 'POSTGRESQL_MYSQL', config: sentinels.join(':') }],
      'list.error_connections': [{ id: 'error-id', raw_config: sentinels.join(':') }],
      'list.inactive_sources': [{ id: 'system-default', raw_config: sentinels.join(':') }],
    }
    const jsonRun = await runMain({ env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: config }, rows })
    const humanRun = await runMain({ argv: [], env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: config }, rows })
    const output = jsonRun.stdout + jsonRun.stderr + humanRun.stdout + humanRun.stderr
    for (const sentinel of sentinels) assert.doesNotMatch(output, new RegExp(sentinel))
    assert.doesNotMatch(output, /fake\.invalid/)
    assert.equal(jsonRun.result, 1)
    assert.equal(JSON.parse(jsonRun.stdout).checks.stockPreparation.mappingStatus, 'PRESENT')
  })

  test('a query failure exits 2, rolls back, reports only SQLSTATE and hides the original error', async () => {
    const secret = 'fake-database-host-and-password-46a901'
    const calls = []
    const baseExec = createFakeExec({ calls })
    const exec = async (sql, params) => {
      const tag = SQL_TO_TAG.get(sql)
      if (tag === 'session.timezone') {
        const error = new Error(secret)
        error.code = '28P01'
        throw error
      }
      return baseExec(sql, params)
    }
    const captured = await captureWrites(() => main(['--json'], {
      DATABASE_URL: 'postgres://fake-user:fake-password@fake-host-sensitive.internal/db',
    }, {
      executorFactory: async () => ({ exec, close: async () => {} }),
    }))
    assert.equal(captured.result, 2)
    assert.equal(captured.stdout, '')
    assert.match(captured.stderr, /28P01/)
    assert.doesNotMatch(captured.stderr, new RegExp(secret))
    assert.doesNotMatch(captured.stderr, /fake-host-sensitive|fake-password|fake-user/)
    assert.deepEqual(JSON.parse(captured.stderr), { status: 'INCOMPLETE', reason: 'PRECHECK_FAILED', sqlstate: '28P01' })
    assert.equal(calls.at(-1).sql, ROLLBACK)
  })
})

describe('the same database as the backend', () => {
  test('TLS follows the backend settings', () => {
    assert.equal(databaseSsl({ DB_SSL: 'true' }), false)
    assert.equal(databaseSsl({ NODE_ENV: 'production', DB_SSL: ' Off ' }), false)
    assert.deepEqual(databaseSsl({ NODE_ENV: 'production', DB_SSL_CA: 'ca' }), { rejectUnauthorized: true, ca: 'ca', cert: undefined, key: undefined })
  })

  test('a database named in a secret file is not guessed from DATABASE_URL', async () => {
    const { result, stderr, calls } = await runMain({ env: { SECRET_PROVIDER: 'file', SECRET_FILE_PATH: '/private/secret-path' } })
    assert.deepEqual([result, calls], [2, []])
    assert.match(stderr, /^PRECHECK_DATABASE_URL_IN_SECRET_FILE/)
    assert.doesNotMatch(stderr, /secret-path/)
  })
})

/** The shipped queries against PostgreSQL, run through the command line. Needs PRECHECK_TEST_DATABASE_URL (a throwaway database, superuser). */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DATABASE_URL = process.env.PRECHECK_TEST_DATABASE_URL
const skip = DATABASE_URL ? false : 'PRECHECK_TEST_DATABASE_URL is not set'
if (skip && process.env.EXPECT_DB === '1') throw new Error('EXPECT_DB=1 without PRECHECK_TEST_DATABASE_URL')

const SCRIPT = fileURLToPath(new URL('./data-source-upgrade-precheck.mjs', import.meta.url))
const SCHEMA = `precheck_${process.pid}`
const ROLE = `${SCHEMA}_reader`
const TABLES = {
  data_sources: 'id text, type text, config jsonb, deleted_at timestamptz',
  integration_external_systems: 'id text, status text, config jsonb, connection_id text',
  integration_pipelines: 'id text, source_system_id text, idempotency_key_fields jsonb',
  integration_stock_prep_source_binding: 'id text, action_id text, external_system_id text',
  integration_read_source_configs: 'id text, system_id text, status text',
}
let client
let folder

function childEnv(role, env = {}) {
  const url = new URL(DATABASE_URL)
  url.searchParams.set('options', `-c search_path=${SCHEMA}${role ? ` -c role=${role}` : ''}`)
  return { PATH: process.env.PATH, TZ: 'UTC', DATABASE_URL: url.href, ...env }
}
function run({ role, env, script = SCRIPT } = {}) {
  const child = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', env: childEnv(role, env) })
  return { code: child.status, stderr: child.stderr, report: child.stdout ? JSON.parse(child.stdout) : null }
}
const source = (id, type, config = {}) => client.query('INSERT INTO data_sources VALUES ($1, $2, $3)', [id, type, config])
const system = (id, { config = {}, connectionId = null, status = 'active' }) => client.query('INSERT INTO integration_external_systems VALUES ($1, $2, $3, $4)', [id, status, config, connectionId])
const pipeline = (id, systemId) => client.query('INSERT INTO integration_pipelines VALUES ($1, $2, $3)', [id, systemId, JSON.stringify(['a', 'b'])])

before(async () => {
  if (skip) return
  folder = mkdtempSync(path.join(tmpdir(), 'precheck-'))
  const { Client } = createRequire(new URL('../../packages/core-backend/package.json', import.meta.url))('pg')
  client = new Client({ connectionString: DATABASE_URL })
  await client.connect()
  await client.query(`CREATE SCHEMA ${SCHEMA}; CREATE ROLE ${ROLE}; GRANT USAGE ON SCHEMA ${SCHEMA} TO ${ROLE}; SET search_path = ${SCHEMA}`)
  for (const [name, columns] of Object.entries(TABLES)) await client.query(`CREATE TABLE ${name} (${columns})`)
})
after(async () => {
  if (skip) return
  await client.query(`DROP SCHEMA ${SCHEMA} CASCADE; DROP ROLE ${ROLE}`)
  await client.end()
  rmSync(folder, { recursive: true, force: true })
})
beforeEach(async () => {
  if (!skip) await client.query(`TRUNCATE ${Object.keys(TABLES).join(', ')}`)
})

test('nothing stored needs no action, and a symbolic link still runs the check', { skip }, () => {
  const link = path.join(folder, 'link.mjs')
  symlinkSync(SCRIPT, link)
  for (const script of [SCRIPT, link]) {
    const { code, report } = run({ script })
    assert.deepEqual([code, report?.status], [0, 'NO_ACTION_REQUIRED'])
  }
})

test('pipelines are found through either pointer, whatever the case and padding; others are not', { skip }, async () => {
  await source('pg', 'PostgreSQL')
  await source('vendor', 'MySQL')
  await source('ms', 'sqlserver')
  await system('by-id', { connectionId: 'pg' })
  await system('by-config', { config: { dataSourceId: ' \t\u000bvendor\n' } })
  await system('ms-system', { connectionId: 'ms' })
  await pipeline('p1', 'by-id')
  await pipeline('p2', 'by-config')
  await pipeline('p3', 'ms-system')
  const { code, report } = run()
  assert.equal(code, 1)
  assert.deepEqual(report.checks.pipelines.pipelines, [{ id: 'p1', fieldCount: 2 }, { id: 'p2', fieldCount: 2 }])
  assert.deepEqual(report.checks.dataSources.counts, { postgresql: 1, mysql: 1, sqlserver: 1, other: 0, affectedTotal: 2, ownTimezone: 0 })
})

test('a MySQL source with a timezone of its own needs review on a UTC server', { skip }, async () => {
  await source('utc', 'mysql', { options: { timezone: 'Z' } })
  assert.equal(run().code, 0)
  await source('own', 'mysql', { options: { timezone: '+08:00' } })
  const { code, report } = run()
  assert.deepEqual([code, report.manualItems, report.checks.dataSources.counts.ownTimezone], [1, [2], 1])
})

test('an action without an id is the stock-preparation one, as in the backend', { skip }, async () => {
  await source('pg', 'postgres')
  await system('s', { connectionId: 'pg' })
  for (const actionId of [undefined, '  plm.stock-preparation.pull-bom.v1 ']) {
    const action = { actionId, source: { externalSystemId: 's', readPlan: { part: { createTimeField: 'x' } } } }
    const { report } = run({ env: { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([action]) } })
    assert.equal(report.checks.stockPreparation.conclusion, 'MANUAL_CONFIRMATION_REQUIRED')
  }
})

test('only connections whose last test failed are listed', { skip }, async () => {
  for (const status of ['active', 'inactive', 'error']) await system(status, { status })
  const { code, report } = run()
  assert.deepEqual([code, report.manualItems, report.checks.errorConnections.ids], [1, [5, 6], ['error']])
})

test('an inactive source is listed while an approved read, a binding or the settings name it', { skip }, async () => {
  for (const id of ['bound', 'drafted', 'read', 'set']) await system(id, { status: 'inactive' })
  await system('on', {})
  await client.query("INSERT INTO integration_read_source_configs VALUES ('c1', 'read', 'approved'), ('c2', 'read', 'approved'), ('c3', 'drafted', 'draft'), ('c4', 'on', 'approved')")
  await client.query("INSERT INTO integration_stock_prep_source_binding VALUES ('b1', 'plm.stock-preparation.pull-bom.v1', 'bound')")
  const env = { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([{ source: { externalSystemId: 'set' } }]) }
  const { code, report } = run({ env })
  assert.deepEqual([code, report.manualItems, report.checks.inactiveSources.sources], [1, [6], [
    { id: 'bound', usedBy: ['STOCK_PREP_BINDING'] },
    { id: 'read', usedBy: ['APPROVED_READ'] },
    { id: 'set', usedBy: ['STOCK_PREP_SETTINGS'] },
  ]])
  await client.query('ALTER TABLE integration_read_source_configs RENAME TO read_source_configs_away')
  try {
    const older = run({ env })
    assert.deepEqual([older.code, older.report.checks.inactiveSources.sources.map(({ id }) => id)], [1, ['bound', 'set']])
  } finally {
    await client.query('ALTER TABLE read_source_configs_away RENAME TO integration_read_source_configs')
  }
})

test('a login that may not read a column fails; it does not report an older database', { skip }, async () => {
  await client.query(`GRANT SELECT ON data_sources, integration_pipelines, integration_stock_prep_source_binding TO ${ROLE}; GRANT SELECT (id, status, config) ON integration_external_systems TO ${ROLE}`)
  const { code, stderr, report } = run({ role: ROLE })
  assert.deepEqual([code, report], [2, null])
  assert.match(stderr, /"sqlstate":"42501"/)
})

test('a workspace binding asks for review by itself, and a database without connection_id is read by its config', { skip }, async () => {
  await source('ms', 'sqlserver')
  await source('pg', 'postgres')
  await system('default', { config: { dataSourceId: 'ms' } })
  await system('bound', { config: { dataSourceId: ' pg ' } })
  await pipeline('p1', 'bound')
  const action = { source: { externalSystemId: 'default', readPlan: { part: { createTimeField: 'x' } } } }
  const env = { INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON: JSON.stringify([action]) }
  const conclusion = () => run({ env }).report.checks.stockPreparation.conclusion
  assert.equal(conclusion(), 'NO_AFFECTED_SOURCE')
  await client.query("INSERT INTO integration_stock_prep_source_binding VALUES ('b1', 'plm.stock-preparation.pull-bom.v1', 'bound')")
  assert.equal(conclusion(), 'MANUAL_CONFIRMATION_REQUIRED')
  await client.query('ALTER TABLE integration_external_systems DROP COLUMN connection_id; ALTER TABLE data_sources DROP COLUMN deleted_at')
  try {
    const { report } = run({ env })
    assert.deepEqual([report.checks.stockPreparation.conclusion, report.checks.pipelines.count, report.incompleteItems], ['MANUAL_CONFIRMATION_REQUIRED', 1, []])
  } finally {
    await client.query('ALTER TABLE integration_external_systems ADD COLUMN connection_id text; ALTER TABLE data_sources ADD COLUMN deleted_at timestamptz')
  }
})

test('a connection dropped during the check is a check that did not finish', { skip }, async () => {
  await client.query('BEGIN; LOCK TABLE integration_external_systems IN ACCESS EXCLUSIVE MODE')
  const child = spawn(process.execPath, [SCRIPT, '--json'], { env: childEnv() })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const closed = new Promise((resolve) => { child.on('close', resolve) })
  try {
    for (;;) {
      const { rows } = await client.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE NOT granted AND relation = 'integration_external_systems'::regclass")
      if (rows.length > 0 || child.exitCode !== null) break
      await new Promise((resolve) => { setTimeout(resolve, 50) })
    }
    assert.equal(await closed, 2)
    assert.match(stderr, /^\{"status":"INCOMPLETE"[^\n]*\}\n$/)
  } finally {
    await client.query('ROLLBACK')
  }
})

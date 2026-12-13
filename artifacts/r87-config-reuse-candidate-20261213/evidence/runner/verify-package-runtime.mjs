import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { createHash } from 'node:crypto'

const source = resolve(process.env.R87_SOURCE_ROOT ?? new URL('../..', import.meta.url).pathname)
const packageRoot = process.env.R87_PACKAGE_ROOT
assert.ok(packageRoot && process.env.R87_REUSE_MANIFEST)
const require = createRequire(join(packageRoot, 'packages/core-backend/package.json'))
const { Pool } = require('pg')
const connection = new URL(process.env.DATABASE_URL)
assert.ok(['127.0.0.1', 'localhost'].includes(connection.hostname))
assert.match(connection.pathname, /^\/r87_config_reuse_/)
const pool = new Pool({ connectionString: connection.href })
const manifest = JSON.parse(readFileSync(process.env.R87_REUSE_MANIFEST, 'utf8'))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function inventory(root) {
  const found = []
  const visit = path => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(path, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) found.push([relative(root, full), hash(readFileSync(full))])
    }
  }
  visit(root)
  return found.sort(([a], [b]) => a.localeCompare(b))
}
try {
  const payload = {}
  for (const path of ['apps/web/dist', 'packages/core-backend/dist', 'packages/core-backend/src/db/migrations', 'packages/openapi/dist-sdk']) {
    const expected = inventory(join(source, path))
    const actual = inventory(join(packageRoot, path))
    assert.deepEqual(actual, expected, `Packaged bytes differ: ${path}`)
    if (process.env.R87_ZIP_ROOT) assert.deepEqual(inventory(join(process.env.R87_ZIP_ROOT, path)), expected, `ZIP payload differs: ${path}`)
    payload[path] = { files: actual.length, inventorySha256: hash(JSON.stringify(actual)) }
  }
  const guidePath = 'docs/operations/multitable-batch-configuration-reuse.md'
  const guide = readFileSync(join(source, guidePath))
  assert.deepEqual(readFileSync(join(packageRoot, guidePath)), guide)
  if (process.env.R87_ZIP_ROOT) assert.deepEqual(readFileSync(join(process.env.R87_ZIP_ROOT, guidePath)), guide)
  payload[guidePath] = { bytes: guide.length, sha256: hash(guide) }
  const migrations = (await pool.query('SELECT count(*)::int AS total FROM kysely_migration')).rows[0].total
  assert.equal(migrations, Number(process.env.R87_EXPECT_MIGRATIONS))
  assert.equal(manifest.scenarios.length, 3)
  const scenarios = []
  for (const entry of manifest.scenarios) {
    const setup = JSON.parse(readFileSync(entry.setup, 'utf8'))
    const flow = JSON.parse(readFileSync(entry.workflow, 'utf8'))
    assert.equal(setup.status, 'passed'); assert.equal(flow.status, 'passed')
    assert.deepEqual(setup.pageErrors, []); assert.deepEqual(setup.blockedExternal, [])
    assert.deepEqual(flow.pageErrors, []); assert.deepEqual(flow.external, [])
    assert.equal(flow.sheetId, setup.context.sheetId)
    assert.equal(flow.templateId, setup.config.workflow.templateId)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM multitable_batch_config_proposals WHERE sheet_id=$1', [flow.sheetId])).rows[0].n, 0)
    const sourceRows = (await pool.query('SELECT id,data FROM meta_records WHERE sheet_id=$1 ORDER BY id', [setup.source.sheetId])).rows
    assert.deepEqual(sourceRows, setup.sourceView.rows.map(({ id, data }) => ({ id, data })).sort((a, b) => a.id.localeCompare(b.id)))
    const groups = []
    for (const group of flow.finalPlan.groups) {
      assert.equal(group.status, 'approved')
      const instance = (await pool.query('SELECT status FROM approval_instances WHERE id=$1', [group.instanceId])).rows[0]
      assert.equal(instance.status, 'approved')
      const actual = (await pool.query('SELECT id,records FROM multitable_batch_push_groups WHERE instance_id=$1', [group.instanceId])).rows
      assert.equal(actual.length, 1); assert.equal(actual[0].records.length, group.records.length)
      const results = (await pool.query('SELECT node_key,count(*)::int AS total FROM multitable_batch_results WHERE group_id=$1 GROUP BY node_key ORDER BY node_key', [actual[0].id])).rows
      assert.equal(results.length, entry.scenario === 'inspection' ? 2 : 1)
      assert.ok(results.every(result => result.total === group.records.length))
      groups.push({ status: instance.status, recordCount: group.records.length, resultCounts: results.map(result => result.total) })
    }
    assert.equal(groups.length, entry.scenario === 'dispatch' ? 2 : 1)
    scenarios.push({ scenario: entry.scenario, groups, setupReceiptSha256: hash(readFileSync(entry.setup)), workflowReceiptSha256: hash(readFileSync(entry.workflow)) })
  }
  const healthOrigin = new URL(process.env.R87_BACKEND_ORIGIN ?? 'http://127.0.0.1:7898')
  assert.ok(['127.0.0.1', 'localhost'].includes(healthOrigin.hostname))
  const health = await (await fetch(new URL('/health', healthOrigin))).json()
  assert.equal(health.ok, true)
  const result = { ok: true, migrations, payload, zipPayloadMatched: Boolean(process.env.R87_ZIP_ROOT), scenarios, healthBuild: health.build,
    isolation: 'Extracted candidate package, fresh frozen-lockfile dependency install, separate synthetic PostgreSQL database, loopback only; source scenarios preserved.' }
  writeFileSync(new URL('package-runtime-receipt.json', import.meta.url), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
} finally { await pool.end() }

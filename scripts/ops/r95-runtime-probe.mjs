// Disposable Windows rehearsal. Only synthetic in-memory responses are accepted.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { verifyMigrationInventory } from './onprem-migration-inventory.mjs'

const [mode, archive, root, kit, previous, commit] = process.argv.slice(2)
const read = (...p) => JSON.parse(fs.readFileSync(path.join(...p), 'utf8').replace(/^\uFEFF/, ''))
const r94 = '6319565d143b6f956375f1ff3e58d735c9ef2fd5'
const old = read(previous, 'R94-migrations.json')
const next = read(kit, 'R95-migrations.json')
assert.match(commit, /^[a-f0-9]{40}$/)
assert.equal(read(archive, 'BUILD_PROVENANCE.json').gitCommit, commit)
assert.equal(old.gitCommit, r94)
assert.equal(old.freshCount, 573)
assert.equal(next.gitCommit, commit)
for (const manifest of [old, next]) {
  assert.equal(manifest.freshCount, manifest.freshMigrations.length)
  assert.equal(manifest.freshCount, new Set(manifest.freshMigrations).size)
  assert(manifest.freshMigrations.every(n => typeof n === 'string' && n.length))
}
const pending = next.freshMigrations.filter(n => !old.freshMigrations.includes(n))
assert(pending.length > 0)
assert.equal(next.freshCount, old.freshCount + pending.length)
assert.deepEqual(next.pendingFrom[r94.slice(0, 10)].slice().sort(), pending.slice().sort())
assert(pending.includes('zzzz20261230100000_stock_prep_inventory_snapshot'))
assert(pending.includes('zzzz20261230120000_stock_prep_default_warehouse'))

if (mode === 'archive') {
  // Check the archive, not files that a previous installation may have left.
  verifyMigrationInventory(path.join(archive, 'packages/core-backend'))
  assert(fs.statSync(path.join(archive, 'packages/core-backend/scripts/smoke-sqlserver.mjs')).isFile())
  assert(!fs.existsSync(path.join(archive, 'packages/core-backend/scripts/smoke-sqlserver.ts')))
  console.log('OK compiled migrations and complete R94 -> R95 manifest')
} else if (mode === 'installed') {
  assert.equal(read(root, 'BUILD_PROVENANCE.json').gitCommit, commit)
  const lib = 'plugins/plugin-integration-core/lib'
  for (const rel of [
    'apps/web/dist/index.html', 'packages/core-backend/dist/src/index.js',
    'packages/core-backend/dist/onprem-migrations.json', 'scripts/ops/Restore-Backup.ps1',
    ...['stock-preparation-inventory-snapshot.cjs', 'stock-preparation-org-shortage.cjs',
      'yida-form-readback.cjs', 'yida-reconciliation-port.mjs', 'yida-send-authority-primitives.mjs'
    ].map(name => path.join(lib, name)),
  ]) {
    assert(fs.readFileSync(path.join(root, rel)).equals(fs.readFileSync(path.join(archive, rel))), rel)
  }
  globalThis.fetch = async () => { throw new Error('External requests are prohibited during package probes') }
  const require = createRequire(path.join(root, lib, 'r95-probe.cjs'))
  const { inventorySnapshotRemainingMs } = require('./stock-preparation-inventory-snapshot.cjs')
  const snapshot = { complete: true, dataAsOf: '2026-12-29T00:00:00.000Z',
    startedAt: '2026-12-29T00:10:00.000Z', finishedAt: '2026-12-29T00:11:00.000Z' }
  assert.equal(inventorySnapshotRemainingMs(snapshot, { now: '2026-12-29T23:59:59.999Z' }), 1)
  assert.equal(inventorySnapshotRemainingMs(snapshot, { now: '2026-12-30T00:00:00.000Z' }), 0)
  const { createYidaFormReadback, createYidaFormSearchReadback } = require('./yida-form-readback.cjs')
  const formUuid = 'fixture-form'
  const input = { appType: 'fixture-app', accessToken: 'fixture-access', systemToken: 'fixture-system', userId: 'fixture-user' }
  const signal = new AbortController().signal
  const readEnablement = () => 'true'
  let calls = 0
  const reader = createYidaFormReadback({ formUuid, readEnablement, fetch: async (url, options) => {
    calls++
    if (calls === 1) {
      assert.equal(options.method, 'GET')
      return new Response('{}')
    }
    assert.equal(options.method, 'POST')
    assert.equal(new URL(url).pathname, '/v1.0/yida/forms/instances/ids/query')
    return new Response(JSON.stringify({ result: [{ formInstanceId: 'synthetic-instance',
      instanceValue: JSON.stringify({ project: 'DEMO-P1', quantity: 1 }) }] }))
  } })
  const result = await reader.read({ ...input, instanceId: 'synthetic-instance' }, { signal })
  assert.equal(result.formData.project, 'DEMO-P1')
  assert.equal(calls, 2)
  const searcher = createYidaFormSearchReadback({ readEnablement, fetch: async () => new Response(JSON.stringify({
    pageNumber: 1, totalCount: 1, data: [{ formInstanceId: 'FINST-1', formUuid, instanceValue: JSON.stringify([
      { fieldId: 'project', fieldData: { value: 'DEMO-P1' } }, { fieldId: 'quantity', fieldData: { value: 1 } },
    ]) }],
  })) })
  const page = await searcher.search({ ...input, formUuid, pageNumber: 1, pageSize: 2,
    searchCondition: '[{"key":"project","value":"DEMO-P1","type":"TEXT","operator":"eq","componentName":"TextField"}]' }, { signal })
  assert.equal(page.records[0].formData.project, 'DEMO-P1')
  assert.equal(page.records[0].formData.quantity, 1)
  console.log('OK installed bytes, 24-hour stock cutoff and YiDa readback fixtures')
} else {
  throw new Error('Unexpected probe stage')
}

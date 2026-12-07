import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FROZEN_COMMIT, applyPackage, verifyPackage } from './metasheet-r87-test-package.mjs'
import { buildBundle } from './metasheet-r87-test-build.mjs'

const index = 'apps/web/dist/index.html'
const assets = 'apps/web/dist/assets/'
const backendEntry = 'packages/core-backend/dist/src/index.js'
const ownerRoute = 'packages/core-backend/dist/src/routes/integration-yida-owner.js'
const html = asset => '<script type="module" src="/assets/' + asset + '"></script>'
const serverFiles = [backendEntry, ownerRoute, 'plugins/plugin-integration-core/lib/yida-connection-probe.cjs',
  'scripts/ops/multitable-onprem-network-selfcheck.ps1']

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'metasheet-r87-test-'))
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(temp)), fs.realpathSync.native(os.tmpdir()))
    fs.rmSync(temp, { recursive: true, force: true })
  })
  const root = path.join(temp, 'install'), staging = path.join(temp, 'staging'), bundle = path.join(temp, 'bundle')
  function write(dir, rel, value) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, value)
  }
  write(root, index, html('old-11111111.js'))
  write(root, assets + 'old-11111111.js', 'old asset')
  for (const rel of serverFiles) write(root, rel, 'old-' + rel)
  write(staging, index, html('new-22222222.js'))
  write(staging, assets + 'new-22222222.js', 'new asset')
  for (const rel of serverFiles) write(staging, rel, 'new-' + rel)
  buildBundle(staging, bundle)
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
  const pm2 = () => JSON.stringify([{
    name: 'metasheet-backend',
    pm_id: 0,
    pid: 4242,
    status: 'online',
    pm2_env: { pm_cwd: root, pm_exec_path: path.join(root, backendEntry), restart_time: 1 },
  }])
  const run = (mode, { restart = async () => {}, prepareRestart = () => restart, ...options } = {}) =>
    applyPackage({ root, bundle, mode, pm2, prepareRestart, ...options })
  return { root, bundle, run, read, write }
}

test('check reports the install without writing, and install moves the web entry only after a healthy restart', async t => {
  const { root, read, run } = fixture(t)
  const checked = await run('check')
  assert.equal(checked.checked, true)
  assert.equal(checked.pm2.id, 0)
  assert.equal(checked.currentIndex, createHash('sha256').update(html('old-11111111.js')).digest('hex'))
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
  const restart = async () => {
    assert.equal(read(index), html('old-11111111.js'))
    for (const rel of serverFiles) assert.match(read(rel), /^new-/)
    assert.equal(read(assets + 'new-22222222.js'), 'new asset')
  }
  const installed = await run('install', { restart })
  assert.equal(read(index), html('new-22222222.js'))
  assert.equal(read(assets + 'old-11111111.js'), 'old asset')
  assert.equal(fs.readFileSync(path.join(installed.backup, index), 'utf8'), html('old-11111111.js'))
  assert.equal(fs.readFileSync(path.join(installed.backup, ownerRoute), 'utf8'), 'old-' + ownerRoute)
  await run('rollback', { dryRun: true })
  assert.equal(read(index), html('new-22222222.js'))
  await run('rollback')
  assert.equal(read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.match(read(rel), /^old-/)
  assert.equal(read(assets + 'new-22222222.js'), 'new asset')
  await run('install', { restart })
  assert.equal(read(index), html('new-22222222.js'))
})

test('a failed health check restores every server file and never publishes the new entry', async t => {
  const { read, run } = fixture(t)
  let restarts = 0
  await assert.rejects(run('install', { restart: async () => {
    if (++restarts === 1) throw new Error('synthetic failed health check')
  } }), /restored the previous release/)
  assert.equal(restarts, 2)
  assert.equal(read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.match(read(rel), /^old-/)
})

test('refuses a colliding asset and a tampered payload before any live write', async t => {
  const { root, bundle, read, run, write } = fixture(t)
  write(root, assets + 'new-22222222.js', 'local content')
  await assert.rejects(run('install'), /collision/)
  assert.equal(read(assets + 'new-22222222.js'), 'local content')
  assert.equal(fs.existsSync(path.join(root, 'output')), false)

  fs.unlinkSync(path.join(root, assets + 'new-22222222.js'))
  fs.writeFileSync(path.join(bundle, 'payload', ownerRoute), 'tampered')
  await assert.rejects(run('install'), /File hash mismatch/)
  assert.equal(read(ownerRoute), 'old-' + ownerRoute)
  assert.equal(read(index), html('old-11111111.js'))
})

test('refuses a PM2 backend started from another directory or entry script', async t => {
  const { root, bundle } = fixture(t)
  const other = () => JSON.stringify([{
    name: 'metasheet-backend',
    pm_id: 0,
    pid: 4242,
    status: 'online',
    pm2_env: { pm_cwd: path.dirname(root), pm_exec_path: path.join(path.dirname(root), backendEntry), restart_time: 1 },
  }])
  await assert.rejects(applyPackage({ root, bundle, mode: 'check', pm2: other }),
    /PM2 backend does not match the installation directory and entry script/)
})

test('rollback without a backup is refused', async t => {
  const { run } = fixture(t)
  await assert.rejects(run('rollback'), /Missing backup for rollback/)
})

test('verify checks the package offline, before an installation is named', async t => {
  const { bundle } = fixture(t)
  const result = verifyPackage(bundle)
  assert.equal(result.verified, true)
  assert.equal(result.frozenCommit, FROZEN_COMMIT)
  assert.equal(result.files, serverFiles.length + 2)
})

test('a bundle built for another frozen commit is refused', async t => {
  const { root, bundle } = fixture(t)
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'))
  fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ ...manifest, frozenCommit: 'deadbeef' }))
  await assert.rejects(applyPackage({ root, bundle, mode: 'check', pm2: () => '[]' }), /Invalid package manifest/)
})

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FROZEN_COMMIT, MIGRATIONS_NOT_RUN, applyPackage, preparePm2Restart, verifyPackage } from './metasheet-r88-test-package.mjs'
import { buildBundle } from './metasheet-r88-test-build.mjs'

const index = 'apps/web/dist/index.html'
const assets = 'apps/web/dist/assets/'
const backendEntry = 'packages/core-backend/dist/src/index.js'
const ownerRoute = 'packages/core-backend/dist/src/routes/integration-yida-owner.js'
const html = asset => '<script type="module" src="/assets/' + asset + '"></script>'
const serverFiles = [backendEntry, ownerRoute, 'plugins/plugin-integration-core/lib/yida-connection-probe.cjs',
  'scripts/ops/multitable-onprem-network-selfcheck.ps1']

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'metasheet-r88-test-'))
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
  // Shaped like real `pm2 jlist` output: the state lives in pm2_env.status, with no top-level status.
  const instance = ({ pid = 4242, restarts = 1, top, ...rest } = {}) => {
    const status = 'status' in rest ? rest.status : 'online'
    return {
      name: 'metasheet-backend',
      pm_id: 0,
      pid,
      ...(top === undefined ? {} : { status: top }),
      pm2_env: {
        pm_cwd: root,
        pm_exec_path: path.join(root, backendEntry),
        restart_time: restarts,
        ...(status === undefined ? {} : { status }),
      },
    }
  }
  const pm2 = () => JSON.stringify([instance()])
  const run = (mode, { restart = async () => {}, prepareRestart = () => restart, ...options } = {}) =>
    applyPackage({ root, bundle, mode, pm2, prepareRestart, ...options })
  return { root, bundle, run, read, write, instance }
}

test('check reports the install without writing, and install moves the web entry only after a healthy restart', async t => {
  const { root, read, run } = fixture(t)
  const checked = await run('check')
  assert.equal(checked.checked, true)
  assert.equal(checked.pm2.id, 0)
  assert.equal(checked.pm2.online, true)
  assert.equal(checked.currentIndex, createHash('sha256').update(html('old-11111111.js')).digest('hex'))
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
  assert.deepEqual(checked.migrationsNotRunByInstaller, MIGRATIONS_NOT_RUN)
  const restart = async () => {
    assert.equal(read(index), html('old-11111111.js'))
    for (const rel of serverFiles) assert.match(read(rel), /^new-/)
    assert.equal(read(assets + 'new-22222222.js'), 'new asset')
  }
  const installed = await run('install', { restart })
  assert.deepEqual(installed.migrationsNotRunByInstaller, MIGRATIONS_NOT_RUN)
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
    pm2_env: {
      pm_cwd: path.dirname(root),
      pm_exec_path: path.join(path.dirname(root), backendEntry),
      restart_time: 1,
      status: 'online',
    },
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

test('online is read from pm2_env.status, the field pm2 jlist and pm2 describe report', async t => {
  const { run, instance } = fixture(t)
  const online = async jlist => {
    const pm2 = () => JSON.stringify([jlist])
    const checked = await run('check', { pm2 })
    const dryRun = await run('install', { pm2, dryRun: true })
    assert.equal(dryRun.pm2.online, checked.pm2.online)
    return checked.pm2.online
  }
  assert.equal(await online(instance()), true)
  assert.equal(await online(instance({ status: 'stopped' })), false)
  assert.equal(await online(instance({ status: 'errored' })), false)
  assert.equal(await online(instance({ status: 'stopped', top: 'online' })), false)
  assert.equal(await online(instance({ status: undefined, top: 'online' })), true)
  assert.equal(await online(instance({ status: undefined })), false)
  // A present but malformed pm2_env.status never falls back to the top-level value.
  for (const status of [null, 0, false, '', 'ONLINE', {}, ['online']]) {
    assert.equal(await online(instance({ status, top: 'online' })), false, JSON.stringify(status))
  }
})

test('a restart is confirmed from pm2_env.status with a new PID and a healthy /health', async t => {
  const { root, instance } = fixture(t)
  const restart = async ({ after, health = async () => true }) => {
    const calls = [], checked = []
    let restarted = false
    const pm2 = (...args) => {
      calls.push(args[0])
      if (args[0] === 'restart') restarted = true
      return JSON.stringify([restarted ? after : instance({ pid: 4242, restarts: 1 })])
    }
    const confirm = preparePm2Restart(root, 8900, {
      pm2,
      health: async (port, pid) => { checked.push(pid); return health(port, pid) },
      wait: async () => {},
    })
    await confirm()
    return { calls, checked }
  }

  const ok = await restart({ after: instance({ pid: 5151, restarts: 2 }) })
  assert.deepEqual(ok.checked, [5151])
  assert.equal(ok.calls.filter(call => call === 'restart').length, 1)

  await assert.rejects(restart({ after: instance({ pid: 5151, restarts: 2, status: 'stopped' }) }),
    /Could not confirm \/health/)
  await assert.rejects(restart({ after: instance({ pid: 0, restarts: 2, status: 'errored' }) }),
    /Could not confirm \/health/)
  await assert.rejects(restart({ after: instance({ pid: 5151, restarts: 2 }), health: async () => false }),
    /Could not confirm \/health/)
  await assert.rejects(restart({ after: instance({ pid: 5151, restarts: 2, status: null, top: 'online' }) }),
    /Could not confirm \/health/)
})

test('the migration reminder names every migration the frozen backend adds over the 222 baseline', () => {
  assert.equal(FROZEN_COMMIT, 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92')
  assert.equal(new Set(MIGRATIONS_NOT_RUN).size, 7)
  for (const name of MIGRATIONS_NOT_RUN) assert.match(name, /^zzzz\d{14}_[a-z0-9_]+$/)
})

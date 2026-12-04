import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { applyHotfix, baseline, preparePm2Restart } from './yida-r86-hotfix.mjs'
import { buildBundle } from './yida-r86-hotfix-build.mjs'

const controls = Object.keys(baseline)
const index = 'apps/web/dist/index.html'
const backendEntry = 'packages/core-backend/dist/src/index.js'
const ownerRoute = 'packages/core-backend/dist/src/routes/integration-yida-owner.js'
const assets = 'apps/web/dist/assets/'
const html = asset => '<script type="module" src="/assets/' + asset + '"></script>'

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'yida-r86-test-'))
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
  const before = {}
  for (const rel of controls) {
    const old = rel === index ? html('old-11111111.js') : 'old-' + rel
    write(root, rel, old)
    before[rel] = createHash('sha256').update(old).digest('hex')
    write(staging, rel, rel === index ? html('new-22222222.js') : 'new-' + rel)
  }
  write(root, assets + 'old-11111111.js', 'old asset')
  write(root, backendEntry, 'backend entry')
  write(staging, assets + 'new-22222222.js', 'new asset')
  buildBundle(staging, bundle)
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
  const run = (mode, { restart = async () => {}, prepareRestart = () => restart, ...options } = {}) =>
    applyHotfix({ root, bundle, before, mode, prepareRestart, ...options })
  return { root, bundle, run, read, write }
}

test('dry run, install, rollback and re-install preserve old clients and publish index only after a healthy restart', async t => {
  const { root, read, run } = fixture(t)
  await run('install', { dryRun: true })
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
  const restart = async () => {
    assert.equal(read(index), html('old-11111111.js'))
    for (const rel of controls.filter(rel => rel !== index)) assert.match(read(rel), /^new-/)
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
  for (const rel of controls.filter(rel => rel !== index)) assert.match(read(rel), /^old-/)
  assert.equal(read(assets + 'new-22222222.js'), 'new asset')
  await run('install', { restart })
})

test('refuses a drifted active file or colliding immutable asset before any live write', async t => {
  const { root, read, run, write } = fixture(t)
  write(root, assets + 'new-22222222.js', 'local content')
  await assert.rejects(run('install'), /collision/)
  assert.equal(read(assets + 'new-22222222.js'), 'local content')
  write(root, ownerRoute, 'onsite increment')
  await assert.rejects(run('install'), /Unexpected live file/)
  assert.equal(read(index), html('old-11111111.js'))
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
})

test('a failed backend restart restores all server files and the previous index', async t => {
  const { read, run } = fixture(t)
  let restarts = 0
  await assert.rejects(run('install', { restart: async () => {
    if (++restarts === 1) throw new Error('synthetic failed health check')
  } }), /restored prior release/)
  assert.equal(restarts, 2)
  assert.equal(read(index), html('old-11111111.js'))
  for (const rel of controls.filter(rel => rel !== index)) assert.match(read(rel), /^old-/)
})

test('rollback refuses to overwrite a change deployed after this patch', async t => {
  const { root, read, run, write } = fixture(t)
  await run('install')
  write(root, ownerRoute, 'new onsite change')
  await assert.rejects(run('rollback'), /Unexpected live file/)
  assert.equal(read(ownerRoute), 'new onsite change')
  assert.equal(read(index), html('new-22222222.js'))
})

test('a modified payload cannot pass dry run', async t => {
  const { bundle, run, write } = fixture(t)
  write(path.join(bundle, 'payload'), index, 'tampered')
  await assert.rejects(run('check'), /hash mismatch/)
})

function pm2App(root) {
  return {
    name: 'metasheet-backend',
    pm_id: 7,
    pid: 100,
    pm2_env: {
      pm_cwd: root,
      pm_exec_path: path.join(root, backendEntry),
      status: 'online',
      restart_time: 1,
    },
  }
}

test('a matching process name in another installation is rejected before install or rollback writes', async t => {
  const { root, run, read } = fixture(t)
  const other = fixture(t).root
  const app = pm2App(other)
  const calls = []
  const pm2 = (...args) => {
    calls.push(args)
    return JSON.stringify([app])
  }
  const prepareRestart = (root, port) => preparePm2Restart(root, port, { pm2 })
  await assert.rejects(run('install', { prepareRestart }), /does not match the installation/)
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
  assert.equal(fs.existsSync(path.join(root, assets, 'new-22222222.js')), false)
  assert.equal(read(index), html('old-11111111.js'))
  await run('install')
  app.pm2_env.pm_cwd = root
  await assert.rejects(run('rollback', { prepareRestart }), /does not match the installation/)
  assert.equal(read(index), html('new-22222222.js'))
  assert.match(read(ownerRoute), /^new-/)
  assert.deepEqual(calls, [['jlist'], ['jlist']])
})

test('restarts by instance ID and waits for a new process and its own healthy response', async t => {
  const { root, run, read } = fixture(t)
  const app = pm2App(root)
  const calls = []
  const probes = []
  let waits = 0
  const pm2 = (...args) => {
    if (args[0] === 'jlist') return JSON.stringify([app])
    calls.push(args)
    return ''
  }
  const prepareRestart = (root, port) => preparePm2Restart(root, port, {
    pm2,
    wait: async () => {
      if (++waits === 1) {
        app.pid = 101
        app.pm2_env.restart_time++
      }
    },
    health: async (port, pid) => {
      assert.equal(read(index), html('old-11111111.js'))
      probes.push([port, pid])
      return probes.length === 2
    },
  })
  await run('install', { prepareRestart })
  assert.deepEqual(calls, [['restart', '7']])
  assert.deepEqual(probes, [[8900, 101], [8900, 101]])
  assert.equal(read(index), html('new-22222222.js'))
})

test('rejects a successful response when PM2 changes generation during the check', async t => {
  const { root } = fixture(t)
  const app = pm2App(root)
  const pm2 = command => {
    if (command === 'jlist') return JSON.stringify([app])
    app.pid++
    app.pm2_env.restart_time++
  }
  const restart = preparePm2Restart(root, 8900, {
    pm2,
    wait: async () => {},
    health: async () => {
      app.pid++
      app.pm2_env.restart_time++
      return true
    },
  })
  await assert.rejects(restart(), /Could not confirm/)
})

test('the delivered CLI rejects build without creating a directory', t => {
  const { root, bundle } = fixture(t)
  const destination = path.join(root, 'rebuilt')
  const result = spawnSync(process.execPath, [
    path.join(bundle, 'yida-r86-hotfix.mjs'), 'build', path.join(bundle, 'payload'), destination,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Usage: check\|install\|rollback/)
  assert.equal(fs.existsSync(destination), false)
  assert.equal(fs.existsSync(path.join(bundle, 'yida-r86-hotfix-build.mjs')), false)
})

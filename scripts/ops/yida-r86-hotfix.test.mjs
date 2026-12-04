import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { applyHotfix, baseline, buildBundle, optionalOrgBaseline } from './yida-r86-hotfix.mjs'

const controls = Object.keys(baseline)
const index = 'apps/web/dist/index.html'
const ownerRoute = 'packages/core-backend/dist/src/routes/integration-yida-owner.js'
const assets = 'apps/web/dist/assets/'
const html = asset => '<script type="module" src="/assets/' + asset + '"></script>'

function fixture(t, version = 1) {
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
  for (const rel of Object.keys(version === 1 ? baseline : optionalOrgBaseline)) {
    const old = rel === index ? html('old-11111111.js') : 'old-' + rel
    write(root, rel, old)
    before[rel] = createHash('sha256').update(old).digest('hex')
    write(staging, rel, rel === index ? html('new-22222222.js') : 'new-' + rel)
  }
  write(root, assets + 'old-11111111.js', 'old asset')
  write(staging, assets + 'new-22222222.js', 'new asset')
  buildBundle(staging, bundle, version)
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
  const run = (mode, options = {}) => applyHotfix({ root, bundle, before, mode, restart: async () => {}, ...options })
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

test('optional organization patch checks, installs and rolls back every affected runtime module', async t => {
  const { read, run } = fixture(t, 2)
  await run('check')
  const { backup } = await run('install')
  assert.match(path.basename(backup), /^r86-yida-optional-org-/)
  for (const rel of Object.keys(optionalOrgBaseline).filter(key => key !== index)) {
    assert.equal(read(rel), 'new-' + rel)
    assert.equal(fs.readFileSync(path.join(backup, rel), 'utf8'), 'old-' + rel)
  }
  await run('rollback')
  for (const rel of Object.keys(optionalOrgBaseline).filter(key => key !== index)) assert.equal(read(rel), 'old-' + rel)
  assert.equal(read(index), html('old-11111111.js'))
})

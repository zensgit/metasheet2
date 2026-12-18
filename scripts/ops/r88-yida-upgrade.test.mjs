import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { buildBundle } from './metasheet-r88-test-build.mjs'
import { hashFile, index, verifyPackage } from './metasheet-r88-test-package.mjs'
import { FROZEN_COMMIT, MIGRATIONS_NOT_RUN, V15_MANIFEST_SHA256 } from './r88-yida-upgrade-contract.mjs'
import { renderInstaller } from './r88-yida-upgrade-build.mjs'

const entry = 'packages/core-backend/dist/src/index.js'
const added = 'packages/core-backend/dist/src/integration/yida-target-settings.js'
const script = 'metasheet-r88-test-package.mjs'
const ops = path.dirname(fileURLToPath(import.meta.url))
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}

function fixture(base) {
  const v15 = path.join(base, 'v15')
  const bundle = path.join(base, 'bundle')
  for (const [tag, out] of [['old', v15], ['new', bundle]]) {
    const stage = path.join(base, tag)
    write(path.join(stage, index), '<script src="/assets/' + tag + '-11111111.js"></script>')
    write(path.join(stage, 'apps/web/dist/assets', tag + '-11111111.js'), tag)
    write(path.join(stage, entry), tag)
    if (out === bundle) write(path.join(stage, added), 'setting')
    buildBundle(stage, out, out === bundle ? { frozenCommit: FROZEN_COMMIT } : {})
  }
  const previous = path.join(bundle, 'v15-manifest.json')
  fs.copyFileSync(path.join(v15, 'manifest.json'), previous)
  const changed = path.join(base, 'changed-template.mjs')
  write(changed, fs.readFileSync(path.join(bundle, script), 'utf8') + '\n')
  assert.throws(() => renderInstaller(changed, hashFile(path.join(bundle, 'manifest.json'))), /Unexpected installer template/)
  // Only the synthetic fixture uses its own baseline. The full-package run
  // below loads the production files directly, with no substitutions.
  const contract = 'r88-yida-upgrade-contract.mjs'
  write(path.join(bundle, contract), fs.readFileSync(path.join(ops, contract), 'utf8')
    .replace(V15_MANIFEST_SHA256, hashFile(previous)))
  write(path.join(bundle, script), renderInstaller(path.join(bundle, script), hashFile(path.join(bundle, 'manifest.json'))))
  return { v15, bundle }
}

test('the rendered R88 upgrade rejects the R89 switch option before accessing the installation', async t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'r88-option-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const { bundle } = fixture(base)
  const installer = path.join(bundle, script)
  const pkg = await import(pathToFileURL(installer))
  const root = path.join(base, 'absent')
  const refused = /R88 upgrades do not support --enable-yida-push/
  for (const mode of ['check', 'install']) {
    await assert.rejects(pkg.applyPackage({ mode, root, bundle, yidaPush: true }), refused)
    const cli = spawnSync(process.execPath, [installer, mode, root, '--enable-yida-push'], { encoding: 'utf8' })
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, refused)
    const off = spawnSync(process.execPath, [installer, mode, root, '--no-yida-push'], { encoding: 'utf8' })
    assert.equal(off.status, 1)
    assert.match(off.stderr, /R88 upgrades do not support --no-yida-push/)
  }
  const help = spawnSync(process.execPath, [installer], { encoding: 'utf8' })
  assert.match(help.stderr, /Usage:/)
  assert.doesNotMatch(help.stderr, /--enable-yida-push/)
  assert.equal(fs.existsSync(root), false)
})

test('upgrade a v15 copy, fail safely, preserve settings and roll back to the original bytes', async t => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'r88-qa-')))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const full = Boolean(process.env.R88_TEST_V15_DIR && process.env.R88_TEST_UPGRADE_DIR)
  assert.equal(Boolean(process.env.R88_TEST_V15_DIR), Boolean(process.env.R88_TEST_UPGRADE_DIR))
  const { v15, bundle } = full
    ? { v15: fs.realpathSync.native(process.env.R88_TEST_V15_DIR), bundle: fs.realpathSync.native(process.env.R88_TEST_UPGRADE_DIR) }
    : fixture(base)
  const old = path.join(v15, 'manifest.json')
  if (full) assert.equal(hashFile(old), V15_MANIFEST_SHA256)
  const previous = json(old).files
  const files = json(path.join(bundle, 'manifest.json')).files
  const pkg = await import(pathToFileURL(path.join(bundle, script)))
  assert.equal(pkg.verifyPackage(bundle).frozenCommit, FROZEN_COMMIT)
  assert.throws(() => verifyPackage(bundle), /Invalid package manifest/)
  assert.deepEqual(pkg.MIGRATIONS_NOT_RUN, MIGRATIONS_NOT_RUN)
  const root = path.join(base, 'site')
  fs.cpSync(path.join(v15, 'payload'), root, { recursive: true })
  write(path.join(root, 'app.env'), 'INTEGRATION_YIDA_OWNER_SEND_ENABLED=false\nINTEGRATION_YIDA_MULTI_TARGET_ENABLED=true\n')
  const untouched = hashFile(path.join(root, 'app.env'))
  let restarts = 0
  const pm2 = op => {
    assert.equal(op, 'jlist')
    return JSON.stringify([{ name: 'metasheet-backend', pid: 123, pm_id: 1,
      pm2_env: { status: 'online', pm_cwd: root, pm_exec_path: path.join(root, entry), restart_time: restarts } }])
  }
  const run = (mode, options = {}) => pkg.applyPackage({ mode, bundle, root, pm2,
    prepareRestart: () => async () => { restarts++ }, ...options })
  function check(expected) {
    for (const [file, hash] of Object.entries(expected)) assert.equal(hashFile(path.join(root, file)), hash, file)
    assert.equal(hashFile(path.join(root, 'app.env')), untouched)
    if (expected === previous) assert.ok(!fs.existsSync(path.join(root, added)))
  }
  await run('check')
  await run('install', { dryRun: true })
  assert.ok(!fs.existsSync(path.join(root, 'output')))
  write(path.join(root, entry), 'other release')
  await assert.rejects(run('install', { pm2: () => assert.fail('expected rejection before PM2 lookup') }), /Unrecognized/)
  assert.ok(!fs.existsSync(path.join(root, 'output')))
  fs.copyFileSync(path.join(v15, 'payload', entry), path.join(root, entry))
  // Simulate a change during the second PM2 lookup, after the install lock was acquired.
  let lookups = 0
  await assert.rejects(run('install', { pm2: op => {
    if (++lookups === 2) write(path.join(root, entry), 'changed under lock')
    return pm2(op)
  } }), /Unrecognized/)
  assert.equal(lookups, 2)
  assert.equal(restarts, 0)
  assert.ok(!fs.existsSync(path.join(root, 'output')))
  fs.copyFileSync(path.join(v15, 'payload', entry), path.join(root, entry))
  await assert.rejects(run('install', { prepareRestart: () => async () => {
    assert.equal(hashFile(path.join(root, index)), previous[index])
    if (restarts++ === 0) throw new Error('health probe failed')
  } }), /restored the previous release/)
  check(previous)
  const installed = await run('install')
  check(files)
  assert.equal(restarts, 3)
  if (!full) {
    // R88 rollback must ignore R89-only settings metadata, even if it was left in the backup.
    write(path.join(installed.backup, 'app-env/app-env.json'), '{}')
  }
  if (full) {
    const req = createRequire(path.join(root, entry))
    assert.equal(req.resolve('jpeg-js'), path.join(root, 'packages/core-backend/dist/node_modules/jpeg-js/index.js'))
    assert.equal(typeof req('jpeg-js').decode, 'function')
  }
  assert.equal((await run('install')).alreadyInstalled, true)
  assert.equal(restarts, 3)
  const metadata = path.join(installed.backup, 'backup.json')
  const backup = json(metadata)
  write(metadata, JSON.stringify({ ...backup, files: { ...backup.files, 'app.env': null } }))
  await assert.rejects(run('rollback'), /Backup does not match/)
  write(metadata, JSON.stringify(backup))
  write(path.join(root, entry), 'later change')
  await assert.rejects(run('rollback'), /Unrecognized/)
  await assert.rejects(run('install'), /Unrecognized/)
  fs.copyFileSync(path.join(bundle, 'payload', entry), path.join(root, entry))
  await run('rollback', { dryRun: true })
  check(files)
  await run('rollback')
  check(previous)
  assert.equal(restarts, 4)
})

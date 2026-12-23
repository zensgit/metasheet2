import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildKit, migrationLedger } from './build-kit.mjs'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const commit = 'a'.repeat(40)
const name = 'metasheet-r90-synthetic'
const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash'

test('only a matching R90 tag selects forced-off policy and both guides explain recovery', () => {
  const build = fs.readFileSync(path.join(repo, 'scripts/ops/multitable-onprem-package-build.sh'), 'utf8').replace(/\r\n/g, '\n')
  const policy = build.slice(build.indexOf('PACKAGE_RUN_LABEL='), build.indexOf('REQUIRED_PATHS=('))
  for (const tag of ['R90', 'r90-test']) {
    const output = execFileSync(bash, ['--noprofile', '--norc', '-c', 'set -eu\n' + policy +
      '\necho "$r90 $windows_yida_push $windows_yida_policy"\nwindows_yida_guide full\nwindows_yida_guide short'], {
      env: { ...process.env, PACKAGE_TAG: tag }, encoding: 'utf8', windowsHide: true,
    })
    assert.match(output, /^true false "windowsYidaPolicy": "force-off",/)
    assert.equal(output.match(/force all seven YiDa switches off/g)?.length, 2)
    assert.doesNotMatch(output, /by default|preserves existing settings/)
  }
})

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'r90-kit-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const app = path.join(root, name)
  function write(rel, content) {
    const file = path.join(app, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  write('PACKAGE-METADATA.json', JSON.stringify({ name, tag: 'r90-test', windowsYidaPush: false,
    windowsYidaPolicy: 'force-off', artifactKind: 'deployable-onprem-app-package' }))
  write('BUILD_PROVENANCE.json', JSON.stringify({ packageName: name, gitCommit: commit }))
  write('scripts/ops/multitable-onprem-deploy-launcher.ps1', 'synthetic launcher')
  write('apps/web/dist/index.html', '<script src="/assets/entry.js"></script>')
  write('apps/web/dist/assets/entry.js', 'void 0')
  // Use the reviewed release inventory, not a date cutoff on today's checkout.
  // Later commits can introduce migrations whose timestamp sorts before the R90 tail.
  const backend = 'packages/core-backend/'
  const names = fs.readFileSync(new URL('./fixtures/migration-names.txt', import.meta.url), 'utf8').trimEnd().split(/\r?\n/)
  assert.equal(names.length, 551)
  assert.deepEqual(names, [...new Set(names)].sort())
  for (const dir of ['migrations', 'src/db/migrations']) fs.mkdirSync(path.join(app, backend, dir), { recursive: true })
  for (const migration of names) {
    assert.match(migration, /^[\w.-]+$/)
    write(backend + 'dist/src/db/migrations/' + migration + '.js', '')
  }
  for (const [suffix, data] of [['.zip', 'synthetic archive'], ['-deploy-bootstrap.ps1', 'synthetic launcher'],
    ['-deploy-bootstrap.bat', 'synthetic wrapper']]) {
    const file = path.join(root, name + suffix)
    fs.writeFileSync(file, data)
    fs.writeFileSync(file + '.sha256', createHash('sha256').update(data).digest('hex') + '  ' + name + suffix + '\n')
  }
  fs.writeFileSync(path.join(root, 'unrelated.tmp'), 'outside the kit')
  return { root, app, write }
}

test('a new kit binds the companion, validators and sidecars to one application', async t => {
  const { root, app } = fixture(t)
  const kit = buildKit(app, root, commit)
  const helper = await import(pathToFileURL(path.join(kit, 'R90-YiDa/metasheet-r88-test-package.mjs')).href)
  assert.equal(helper.FROZEN_COMMIT, commit)
  assert.equal(helper.MIGRATIONS_NOT_RUN.length, 12)
  assert.equal(helper.verifyPackage(path.join(kit, 'R90-YiDa')).verified, true)
  await assert.rejects(helper.applyPackage({ mode: 'install' }), /R90_READ_ONLY/)
  assert.equal(fs.existsSync(path.join(kit, 'unrelated.tmp')), false)
  assert.equal(fs.existsSync(path.join(kit, 'yida/yida-mode.test.mjs')), false)
  assert.throws(() => buildKit(app, root, commit), { code: 'EEXIST' })
  fs.appendFileSync(path.join(kit, 'yida/yida-mode.mjs'), 'changed')
  assert.equal(spawnSync(process.execPath, [path.join(kit, 'Verify-R90-Kit.mjs')]).status, 1)
})

test('reject mismatched provenance, an altered ledger and bad transport checksums', t => {
  const { app, root, write } = fixture(t)
  assert.throws(() => buildKit(app, root, 'b'.repeat(40)), assert.AssertionError)
  fs.appendFileSync(path.join(root, name + '.zip'), 'changed')
  assert.throws(() => buildKit(app, root, commit), assert.AssertionError)
  write('packages/core-backend/dist/src/db/migrations/unknown.js', '')
  assert.throws(() => migrationLedger(app, commit), /Unexpected R90 migration set/)
  fs.unlinkSync(path.join(app, 'packages/core-backend/dist/src/db/migrations/unknown.js'))
  write('packages/core-backend/dist/src/db/migrations/zzzz20261217100000_later_registration.js', '')
  assert.throws(() => migrationLedger(app, commit), /Unexpected R90 migration set/)
})

// Run only from the package builder, against its freshly staged application and
// archives. Never collect a site directory, an existing kit or a migration plan.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { copyNew, hashFile, regularFile } from '../metasheet-r88-test-package.mjs'
import { buildWindowsCompanion } from '../r89-windows-yida-build.mjs'
import { renderR90ReadOnlyCompanion } from './installer-profile.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const baselineCommit = '786ad0f144ca67bcc59a976eb72f40c49d581bb3'
// SHA-256 of the sorted migration names, encoded as a compact JSON array.
// This is the reviewed R89 + 12 release boundary. A new ledger needs its own review.
const ledgerDigest = 'be90b771e22fa17b100a9ce8e240670b2296b242203b250583a1fa8b91ed5db1'
const read = file => fs.readFileSync(regularFile(file), 'utf8')
const json = value => JSON.stringify(value, null, 2) + '\n'

export function migrationLedger(app, gitCommit) {
  assert.match(gitCommit, /^[0-9a-f]{40}$/)
  assert.notEqual(gitCommit, baselineCommit)
  const backend = path.join(app, 'packages/core-backend')
  const names = new Set()
  for (const dir of ['migrations', 'src/db/migrations', 'dist/src/db/migrations']) {
    const root = path.join(backend, dir)
    for (const file of fs.readdirSync(root)) {
      if (['_ensure-user-orgs.js', '_patterns.js', '_template.js'].includes(file)) continue
      if (!/\.(sql|m?js)$/.test(file)) continue
      regularFile(path.join(root, file))
      names.add(path.parse(file).name)
    }
  }
  const freshMigrations = [...names].sort()
  assert.equal(createHash('sha256').update(JSON.stringify(freshMigrations)).digest('hex'),
    ledgerDigest, 'Unexpected R90 migration set')
  const upgradeMigrations = freshMigrations.slice(539)
  for (const name of upgradeMigrations) regularFile(path.join(backend, 'dist/src/db/migrations', name + '.js'))
  return { gitCommit, baselineCommit, baselineCount: 539, upgradeCount: 12, upgradeMigrations,
    freshCount: freshMigrations.length, freshMigrations }
}

function fileList(root, prefix = '') {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap(entry => {
    const name = prefix + entry.name
    if (entry.isDirectory()) return fileList(root, name + '/')
    assert.ok(entry.isFile(), 'Unexpected verification kit entry')
    return [name]
  })
}

export function buildKit(app, staging, commit) {
  const meta = JSON.parse(read(path.join(app, 'PACKAGE-METADATA.json')))
  const provenance = JSON.parse(read(path.join(app, 'BUILD_PROVENANCE.json')))
  assert.equal(meta.artifactKind, 'deployable-onprem-app-package')
  assert.match(meta.tag, /^r90(?:-|$)/i)
  assert.equal(meta.windowsYidaPolicy, 'force-off')
  assert.equal(meta.windowsYidaPush, false)
  assert.equal(meta.name, path.basename(app))
  assert.match(meta.name, /^[\w.-]+$/)
  assert.equal(provenance.packageName, meta.name)
  assert.equal(provenance.gitCommit, commit)
  const ledger = migrationLedger(app, commit)
  const kit = path.join(staging, 'verification')
  fs.mkdirSync(kit)
  const write = (name, content) => fs.writeFileSync(path.join(kit, name), content, { flag: 'wx' })
  const digest = name => hashFile(path.join(kit, name))
  const sidecar = name => write(name + '.sha256', digest(name) + '  ' + name + '\n')
  const sums = []
  for (const suffix of ['.zip', '-deploy-bootstrap.ps1', '-deploy-bootstrap.bat']) {
    const name = meta.name + suffix
    copyNew(regularFile(path.join(staging, name)), path.join(kit, name))
    const expected = digest(name) + '  ' + name
    assert.equal(read(path.join(staging, name + '.sha256')).trim(), expected)
    if (suffix.endsWith('.ps1')) {
      assert.equal(digest(name), hashFile(path.join(app, 'scripts/ops/multitable-onprem-deploy-launcher.ps1')))
    }
    sidecar(name)
    sums.push(expected)
  }
  write('SHA256SUMS', sums.join('\n') + '\n')
  write('R90-migrations.json', json(ledger))
  sidecar('R90-migrations.json')

  const bundle = path.join(kit, 'R90-YiDa')
  buildWindowsCompanion(app, bundle, commit, ledger.upgradeMigrations)
  const helper = path.join(bundle, 'metasheet-r88-test-package.mjs')
  fs.writeFileSync(helper, renderR90ReadOnlyCompanion(read(helper)))
  for (const name of ['yida-mode.mjs', 'yida-profile.mjs', 'replace-env.ps1', 'README.md']) {
    copyNew(regularFile(path.join(here, 'yida', name)), path.join(kit, 'yida', name))
  }
  write('R90-Windows.md', read(path.join(here, 'README.md')))
  write('ACCEPTANCE.txt', read(path.join(here, 'verify/ACCEPTANCE.txt')))

  function render(name, values) {
    let text = read(path.join(here, 'verify', name))
    for (const [key, value] of Object.entries(values)) {
      const token = '__R90_' + key + '__'
      assert.equal(text.split(token).length, 2)
      text = text.replace(token, value)
    }
    assert.doesNotMatch(text, /__R90_\w+__/)
    write(name, text)
    sidecar(name)
  }
  const versions = { BASELINE_COMMIT: baselineCommit, TARGET_COMMIT: commit }
  render('Verify-R90-Plan.mjs', { ...versions, MIGRATIONS_SHA256: digest('R90-migrations.json') })
  render('Verify-R90-Runtime.mjs', versions)
  const files = Object.fromEntries(fileList(kit).sort().map(name => [name, digest(name)]))
  write('R90-FILES.json', json(files))
  render('Verify-R90-Kit.mjs', { FILES_SHA256: digest('R90-FILES.json') })
  execFileSync(process.execPath, [path.join(kit, 'Verify-R90-Kit.mjs')], { stdio: 'inherit' })
  return kit
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 4)
  const git = (...args) => execFileSync('git', args, { cwd: here, encoding: 'utf8' }).trim()
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Build R90 from a clean checkout')
  buildKit(fs.realpathSync.native(process.argv[2]), fs.realpathSync.native(process.argv[3]), git('rev-parse', 'HEAD'))
}

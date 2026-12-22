import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const tool = 'scripts/ops/stock-preparation-phase2-source.mjs'
const root = fileURLToPath(new URL('../../', import.meta.url))
const output = 'artifacts/prep-phase2-48h'
const hash = data => createHash('sha256').update(data).digest('hex')
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '',
}

function run(cwd, cmd, args, error) {
  const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true })
  assert.ifError(result.error)
  if (error) {
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, error)
  } else {
    assert.equal(result.status, 0, result.stderr)
  }
  return result.stdout.trim()
}

function put(dir, name, data) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}

test('offline phase-2 source package', async t => {
  const parent = path.join(root, output)
  fs.mkdirSync(parent, { recursive: true })
  const sandbox = fs.mkdtempSync(path.join(parent, '.source-test-'))
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 }))
  const repo = path.join(sandbox, 'build')
  const receiver = path.join(sandbox, 'offline')
  fs.mkdirSync(repo)
  const git = (...args) => run(repo, 'git', ['-c', 'core.autocrlf=false', ...args])
  const commit = () => {
    git('add', '--', '.github', 'apps', 'packages', 'scripts')
    git('update-index', '--chmod=+x', runtime, webRunner)
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture')
    return git('rev-parse', 'HEAD')
  }
  git('init', '--quiet', '--template=', '--object-format=sha1')
  const src = 'apps/web/src/example.ts'
  const runtime = 'scripts/ops/multitable-onprem-package-build.sh'
  const verificationInputs = [
    '.github/workflows/stock-prep-browser-verify.yml',
    'apps/web/verification/stock-prep-workbench-harness.html',
    'packages/core-backend/tsconfig.cache.tests.json',
    'scripts/ops/__tests__/stock-preparation-scheduled-pull.test.mjs',
  ]
  for (const file of verificationInputs) put(repo, file, 'baseline\n')
  const webRunner = 'apps/web/scripts/run-required-web-tests.sh'
  const webTokens = 'apps/web/scripts/run-required-web-tests.tokens'
  put(repo, webRunner, '#!/usr/bin/env bash\necho base\n')
  fs.chmodSync(path.join(repo, webRunner), 0o755)
  put(repo, webTokens, 'base\n')
  const existing = 'packages/core-backend/src/db/migrations/zzzz20261201120000_stock_prep_prior.ts'
  const migration = 'packages/core-backend/src/db/migrations/zzzz20261221080000_stock_prep_example.ts'
  put(repo, src, 'export const label = "原始"\n')
  put(repo, 'packages/base.txt', 'baseline\n')
  put(repo, existing, 'export const prior = 1\n')
  put(repo, runtime, '#!/usr/bin/env bash\necho baseline\n')
  fs.chmodSync(path.join(repo, runtime), 0o755)
  const flags = 'scripts/ops/global-history-flag-manifest.mjs'
  const flagTest = 'scripts/ops/global-history-flag-manifest.test.mjs'
  for (const file of [flags, flagTest]) put(repo, file, 'export const gates = []\n')
  const base = commit()
  // Materialize the receiver through Git so its index stat data and executable
  // bits match the new filesystem, including Windows filesystems without chmod.
  fs.mkdirSync(receiver)
  fs.cpSync(path.join(repo, '.git'), path.join(receiver, '.git'), { recursive: true })
  run(receiver, 'git', ['-c', 'core.autocrlf=false', 'checkout-index', '--all', '--index'])
  put(repo, migration, 'export const schema = 1\n')
  const first = commit()
  // Pin the fixture copy exactly like the real branch, without a runtime bypass.
  const source = fs.readFileSync(path.join(root, tool), 'utf8')
    .replace(/const baseCommit = '[a-f0-9]{40}'/, "const baseCommit = '" + base + "'")
    .replace(/const firstChange = '[a-f0-9]{40}'/, "const firstChange = '" + first + "'")
  put(repo, tool, source)
  for (const file of verificationInputs) put(repo, file, 'reviewed\n')
  put(repo, webRunner, '#!/usr/bin/env bash\necho prep\n')
  put(repo, webTokens, 'prep\n')
  put(repo, runtime, '#!/usr/bin/env bash\necho PREP2\n')
  put(repo, 'scripts/ops/stock-preparation-phase2-runtime.test.mjs', 'export const fixture = true\n')
  put(repo, src, 'export const label = "扣减"\n')
  for (const file of [flags, flagTest]) put(repo, file, 'export const gates = [1]\n')
  const target = commit()
  const pack = path.join(repo, output, 'delivery')
  const dir = path.join(pack, 'source')
  const verify = path.join(dir, 'verify.mjs')
  const build = (from, to, name, error) => run(repo, process.execPath, [tool, 'build', from, to, name], error)
  const check = (to, digest, error) => run(receiver, process.execPath,
    [verify, 'preflight', base, to, digest], error)
  const load = name => fs.readFileSync(path.join(dir, name))
  let receipt

  await t.test('packages the entire committed range and excludes local changes, staging and extra files', () => {
    put(repo, src, 'STAGED_DO_NOT_SHIP\n')
    git('add', src)
    put(repo, src, 'LOCAL_DO_NOT_SHIP\n')
    put(repo, 'apps/web/src/.env.local', 'UNTRACKED_DO_NOT_SHIP\n')
    const index = git('write-tree')
    receipt = JSON.parse(build(base, target, 'delivery'))
    assert.equal(git('write-tree'), index)
    assert.equal(receipt.files, 13)
    const names = JSON.parse(load('manifest.json')).files.map(f => f.file)
    assert.ok(names.includes(flags) && names.includes(flagTest))
    assert.ok(verificationInputs.every(file => names.includes(file)))
    assert.ok(names.includes(webRunner) && names.includes(webTokens))
    assert.equal(receipt.migrations, 1)
    assert.equal(receipt.targetTree, git('rev-parse', target + '^{tree}'))
    assert.equal(hash(fs.readFileSync(path.join(pack, receipt.archive))), receipt.archiveSha256)
    assert.equal(hash(load('SHA256SUMS')), receipt.sumsSha256)
    assert.match(load('README.zh-CN.md').toString(), /zzzz20261221080000_stock_prep_example/)
    assert.doesNotMatch(load('changes.patch').toString(), /DO_NOT_SHIP|\.env\.local/)
    assert.equal(JSON.parse(load('manifest.json')).files.find(f => f.file === src).sha256,
      hash('export const label = "扣减"\n'))
    build(base, target, 'delivery', /EEXIST/)
  })

  await t.test('verifies on a baseline-only machine without writing its Git objects, index or files', () => {
    const before = run(receiver, 'git', ['count-objects', '-v'])
    const index = hash(fs.readFileSync(path.join(receiver, '.git/index')))
    const result = JSON.parse(check(target, receipt.sumsSha256))
    assert.equal(result.forwardAndReverseVerified, true)
    assert.equal(result.targetTree, receipt.targetTree)
    assert.equal(run(receiver, 'git', ['count-objects', '-v']), before)
    assert.equal(hash(fs.readFileSync(path.join(receiver, '.git/index'))), index)
    assert.equal(fs.readFileSync(path.join(receiver, src), 'utf8'), 'export const label = "原始"\n')
    assert.deepEqual(fs.readdirSync(path.join(receiver, output)), [])
  })

  await t.test('follows the documented git apply --index steps on the actual baseline checkout', () => {
    const apply = (...args) => run(receiver, 'git', ['apply', ...args, '--index', path.join(dir, 'changes.patch')])
    const writeTree = () => run(receiver, 'git', ['write-tree'])
    apply('--check')
    apply()
    assert.equal(writeTree(), receipt.targetTree)
    assert.equal(fs.readFileSync(path.join(receiver, runtime), 'utf8'), '#!/usr/bin/env bash\necho PREP2\n')
    assert.equal(run(receiver, 'git', ['ls-files', '--stage', runtime]).split(' ')[0], '100755')
    apply('--reverse', '--check')
    apply('--reverse')
    assert.equal(writeTree(), receipt.baseTree)
  })

  await t.test('refuses a shortened range, wrong target, unexpected path and untrusted checksum', () => {
    build(first, target, 'partial', /pre-phase-2 baseline/)
    build(base, 'HEAD', 'implicit', /full target commit/)
    build(base, target, '../escape', /directory name/)
    check(first, receipt.sumsSha256, /Wrong package/)
    check(target, '0'.repeat(64), /digest mismatch/)
    put(dir, '.env', 'fixture')
    check(target, receipt.sumsSha256, /regular package files/)
    fs.unlinkSync(path.join(dir, '.env'))
  })

  await t.test('rejects both a damaged patch and a rehashed false target tree', () => {
    const patch = load('changes.patch')
    put(dir, 'changes.patch', Buffer.concat([patch, Buffer.from('damage')]))
    check(target, receipt.sumsSha256, /digest mismatch/)
    put(dir, 'changes.patch', patch)
    const manifest = JSON.parse(load('manifest.json'))
    for (const name of ['manifest.json', 'README.zh-CN.md']) {
      put(dir, name, load(name).toString().replace(manifest.targetTree, '0'.repeat(40)))
    }
    const altered = load('SHA256SUMS').toString().replace(/^[a-f0-9]{64}  (.*)$/gm,
      (_, name) => hash(load(name)) + '  ' + name)
    put(dir, 'SHA256SUMS', altered)
    check(target, hash(altered), /Applied tree differs/)
  })

  await t.test('refuses committed private configuration, credential-like values and migration rewrites', () => {
    const local = 'apps/web/src/.env.local'
    build(base, commit(), 'environment', /Unexpected source path/)
    fs.unlinkSync(path.join(repo, local))
    put(repo, src, 'export const password = "' + 'synthetic-configuration' + '"\n')
    build(base, commit(), 'sensitive', /private configuration/)
    put(repo, src, 'export const label = "扣减"\n')
    const extra = 'scripts/ops/global-history-flag-manifest.local.mjs'
    put(repo, extra, 'echo other\n')
    build(base, commit(), 'unrelated', /Unexpected source path/)
    fs.unlinkSync(path.join(repo, extra))
    const otherOpsTest = 'scripts/ops/__tests__/stock-preparation-unrelated.test.mjs'
    put(repo, otherOpsTest, 'unrelated\n')
    build(base, commit(), 'other-ops-test', /Unexpected source path/)
    fs.unlinkSync(path.join(repo, otherOpsTest))
    const otherWorkflow = '.github/workflows/unrelated.yml'
    put(repo, otherWorkflow, 'unrelated\n')
    build(base, commit(), 'other-workflow', /Unexpected source path/)
    fs.unlinkSync(path.join(repo, otherWorkflow))
    put(repo, existing, 'export const prior = 2\n')
    build(base, commit(), 'schema', /new stock-preparation migrations only/)
  })
})

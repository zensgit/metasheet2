import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const buildScriptPath = path.join(repoRoot, 'scripts/ops/multitable-onprem-package-build.sh')
const verifyScriptPath = path.join(repoRoot, 'scripts/ops/multitable-onprem-package-verify.sh')
const packageWorkflowPath = path.join(repoRoot, '.github/workflows/multitable-onprem-package-build.yml')
// The second, parallel lane that builds an on-prem package from a dispatch and
// hands the resulting zip to a human as a downloadable artifact. It inlines
// multitable-onprem-package-build.yml's build steps (its own header says so),
// so the front-end base-path guards have to hold on both lanes or the weaker
// one is the whole story.
const mainVerifyWorkflowPath = path.join(repoRoot, '.github/workflows/stock-prep-main-package-verify.yml')
const buildScript = fs.readFileSync(buildScriptPath, 'utf8')
const verifyScript = fs.readFileSync(verifyScriptPath, 'utf8')
const packageWorkflow = fs.readFileSync(packageWorkflowPath, 'utf8').replace(/\r\n/g, '\n')
const mainVerifyWorkflow = fs.readFileSync(mainVerifyWorkflowPath, 'utf8')

function linuxApplyFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms2-linux-migration-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const live = path.join(root, 'live')
  const candidate = path.join(root, 'candidate')
  const archive = path.join(root, 'candidate.tgz')
  const staging = path.join(root, 'stage')
  const report = path.join(root, 'events')
  const ledger = path.join(root, 'ledger')
  const bin = path.join(root, 'bin')
  const plan = path.join(root, 'approved-plan.json')
  const envFile = path.join(live, 'app.env')
  const ops = 'scripts/ops'
  const backend = 'packages/core-backend'
  const migration = `${backend}/dist/src/db/migrate.js`

  function write(directory, relative, text, mode = 0o644) {
    const target = path.join(directory, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, text, { mode })
  }

  function snapshot(directory) {
    return fs.readdirSync(directory, { recursive: true }).sort().map((name) => {
      const item = path.join(directory, name)
      const stat = fs.lstatSync(item)
      const value = stat.isSymbolicLink() ? fs.readlinkSync(item) : stat.isDirectory() ? null : fs.readFileSync(item, 'hex')
      return [name, stat.mode, value]
    })
  }

  write(live, 'release.txt', 'r88-v12')
  write(live, 'config/site.txt', 'keep local settings')
  write(live, 'app.env', 'RUN_MIGRATIONS=1\nDB_FOR_TEST=approved\nFIXTURE_INSTALLER_PID=$$\n', 0o600)
  write(live, 'apps/web/dist/index.html', 'old-ui')
  write(live, migration, 'throw new Error("old migration entrypoint invoked")')
  write(live, `${backend}/node_modules/fixture/receipt.cjs`, 'module.exports = "installed dependencies"')
  fs.symlinkSync('release.txt', path.join(live, 'site-version'))
  const baseline = snapshot(live)

  write(candidate, 'release.txt', 'corrected-package')
  write(candidate, 'new-file.txt', 'introduced by the corrected package')
  write(candidate, 'apps/web/dist/index.html', 'new-ui')
  for (const helper of ['multitable-onprem-package-upgrade.sh', 'attendance-onprem-package-upgrade.sh', 'attendance-onprem-update.sh']) {
    write(candidate, `${ops}/${helper}`, fs.readFileSync(path.join(repoRoot, ops, helper)), 0o755)
  }
  write(candidate, `${ops}/attendance-onprem-env-check.sh`, '#!/bin/bash\ntest -f "$ENV_FILE"\n', 0o755)
  write(candidate, `${ops}/attendance-onprem-publish-web-dist.sh`, '#!/bin/bash\nprintf "publish\\n" >> "$FIXTURE_REPORT"\n', 0o755)
  write(candidate, migration, String.raw`
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const [arg, plan, direction] = process.argv.slice(2)
if (arg === '--ledger') {
  fs.appendFileSync(process.env.FIXTURE_REPORT, 'ledger\n')
  console.log('MIGRATION_LEDGER_SHA256=' + fs.readFileSync(process.env.FIXTURE_LEDGER, 'utf8'))
  if (process.env.FIXTURE_FAIL === 'change-plan') fs.appendFileSync(process.env.FIXTURE_PLAN, ' ')
  if (process.env.FIXTURE_FAIL === 'ledger' ||
      (process.env.FIXTURE_FAIL === 'recheck' && fs.readFileSync(process.env.FIXTURE_REPORT, 'utf8').includes('migration\n'))) process.exit(56)
  process.exit(0)
}
function interrupt(stage) {
  if (process.env.FIXTURE_FAIL !== stage) return
  // The sourced fixture records the PID of the installer shell, not its migration subprocess.
  const pid = Number(process.env.FIXTURE_INSTALLER_PID)
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  process.kill(pid, 'SIGKILL')
  process.exit(0)
}
assert.deepEqual([arg, plan, direction], ['--apply-package-plan', process.env.FIXTURE_PLAN, 'up'])
assert.equal(process.env.DB_FOR_TEST, 'approved')
fs.appendFileSync(process.env.FIXTURE_REPORT, 'migration\n')
if (JSON.parse(fs.readFileSync(plan, 'utf8')).stale) {
  console.error('PACKAGE_MIGRATION_PLAN_CHANGED')
  process.exit(1)
}
assert.equal(process.cwd(), process.env.FIXTURE_LIVE)
assert.notEqual(__filename, path.join(process.cwd(), '${migration}'))
assert.equal(fs.readFileSync('release.txt', 'utf8'), 'r88-v12')
assert.equal(require('fixture/receipt.cjs'), process.env.FIXTURE_DEPS)
interrupt('before-commit')
fs.writeFileSync(process.env.FIXTURE_LEDGER, JSON.parse(fs.readFileSync(plan, 'utf8')).after)
interrupt('after-commit')
if (process.env.FIXTURE_FAIL === 'lost-response') process.exit(57)
`)
  write(bin, 'mv', `#!/bin/bash
if [[ "\${!#}" == "$FIXTURE_LIVE/.metasheet-package-activation" ]]; then
  if [[ "$FIXTURE_FAIL" == prepare && ! -f "\${!#}" ]]; then exit 54; fi
  if [[ "$FIXTURE_FAIL" == confirm && -f "\${!#}" ]]; then exit 55; fi
fi
PATH="\${PATH#*:}" exec mv "$@"
`, 0o755)
  write(bin, 'pnpm', `#!/bin/bash
set -eu
test "$*" = 'install --frozen-lockfile'
mkdir -p ${backend}/node_modules/fixture
printf 'module.exports = "staged dependencies"' > ${backend}/node_modules/fixture/receipt.cjs
if [[ "$PWD" != "$FIXTURE_LIVE" ]]; then
  printf 'preflight\n' >> "$FIXTURE_REPORT"
elif [[ "$FIXTURE_FAIL" == deps ]]; then
  exit 52
fi
`, 0o755)
  write(bin, 'pm2', `#!/bin/bash
if [[ "$1" == restart ]]; then
  printf 'restart\n' >> "$FIXTURE_REPORT"
  if [[ "$FIXTURE_FAIL" == restart ]]; then exit 53; fi
fi
exit 0
`, 0o755)
  fs.mkdirSync(staging)
  const tar = spawnSync('tar', ['-czf', archive, '-C', root, 'candidate'], { encoding: 'utf8' })
  assert.equal(tar.status, 0, tar.stderr)

  const originalLedger = '0'.repeat(64)
  const upgradedLedger = 'a'.repeat(64)
  fs.writeFileSync(ledger, originalLedger)
  const state = path.join(live, '.metasheet-package-activation')
  function run(installDeps, stale, { resume = false, fail = '', restart = false, migration = '1', archivePath = archive, after = upgradedLedger } = {}) {
    fs.writeFileSync(plan, JSON.stringify({ stale, direction: 'up', before: originalLedger, after }))
    fs.writeFileSync(report, '')
    return spawnSync('bash', [path.join(repoRoot, ops, 'multitable-onprem-apply-package.sh'), archivePath], {
      cwd: live, encoding: 'utf8', env: {
        ...process.env, PATH: bin + path.delimiter + process.env.PATH, DEPLOY_ROOT: live, ENV_FILE: envFile,
        EXTRACT_PARENT: staging, MIGRATION_PLAN: plan, RUN_MIGRATIONS: migration, INSTALL_DEPS: installDeps,
        BUILD_BACKEND: '0', BUILD_WEB: '0', RUN_HEALTHCHECK: '0', RESTART_SERVICE: restart ? '1' : '0',
        RELOAD_NGINX: '0', SERVICE_MANAGER: 'pm2', RESUME_ACTIVATION: resume ? '1' : '0',
        FIXTURE_LIVE: fs.realpathSync(live), FIXTURE_PLAN: plan, FIXTURE_REPORT: report, FIXTURE_LEDGER: ledger, FIXTURE_FAIL: fail,
        FIXTURE_DEPS: installDeps === '1' ? 'staged dependencies' : 'installed dependencies',
      },
    })
  }

  return { run, root, archive, live, baseline, backend, snapshot, write, ledger, originalLedger, upgradedLedger, report, staging, state }
}

test('Linux apply leaves the live tree intact on staged migration refusal and activates only after approval', { skip: process.platform === 'win32' }, (t) => {
  const { run, root, archive, live, baseline, backend, snapshot, write, ledger, originalLedger, upgradedLedger, report, staging, state } = linuxApplyFixture(t)
  for (const installDeps of ['0', '1']) {
    const denied = run(installDeps, true)
    assert.equal(denied.status, 1, denied.stderr)
    assert.match(denied.stderr, /PACKAGE_MIGRATION_PLAN_CHANGED/)
    assert.deepEqual(snapshot(live), baseline)
    assert.equal(fs.readFileSync(report, 'utf8'), (installDeps === '1' ? 'preflight\n' : '') + 'ledger\nmigration\nledger\n')
    assert.deepEqual(fs.readdirSync(staging), [])
  }
  const noRefresh = run('0', false)
  assert.equal(noRefresh.status, 0, noRefresh.stderr)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\nmigration\npublish\n')
  assert.equal(fs.readFileSync(path.join(live, `${backend}/node_modules/fixture/receipt.cjs`), 'utf8'), 'module.exports = "installed dependencies"')
  // Fixture-only reset so the dependency refresh path also starts from R88 files.
  fs.writeFileSync(ledger, originalLedger)
  write(live, 'release.txt', 'r88-v12')
  const accepted = run('1', false)
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.equal(fs.readFileSync(report, 'utf8'), 'preflight\nledger\nmigration\npublish\n')
  assert.equal(fs.readFileSync(path.join(live, 'release.txt'), 'utf8'), 'corrected-package')
  assert.equal(fs.readFileSync(path.join(live, 'new-file.txt'), 'utf8'), 'introduced by the corrected package')
  assert.deepEqual(fs.readdirSync(staging), [])

  const unrecorded = run('1', false, { resume: true })
  assert.equal(unrecorded.status, 1)
  assert.match(unrecorded.stderr, /No committed activation state/)

  for (const [fail, exitCode, events] of [
    ['deps', 52, 'preflight\nledger\nmigration\n'],
    ['restart', 53, 'preflight\nledger\nmigration\npublish\nrestart\n'],
  ]) {
    fs.writeFileSync(ledger, originalLedger)
    write(live, 'release.txt', 'r88-v12')
    const broken = run('1', false, { fail, restart: true })
    assert.equal(broken.status, exitCode, broken.stderr)
    assert.match(broken.stderr, /PACKAGE_ACTIVATION_INCOMPLETE/)
    assert.match(broken.stderr, /RESUME_ACTIVATION=1/)
    assert.equal(fs.readFileSync(report, 'utf8'), events)
    assert.equal(fs.readFileSync(path.join(live, 'release.txt'), 'utf8'), 'corrected-package')
    assert.match(fs.readFileSync(state, 'utf8'), /^[a-f0-9]{64}\n$/)

    for (const migration of ['0', '1']) {
      assert.match(run('1', false, { migration }).stderr, /Activation is incomplete/)
      assert.equal(fs.readFileSync(report, 'utf8'), '')
    }
    assert.match(run('1', true, { resume: true, restart: true }).stderr, /Activation inputs differ/)
    assert.match(run('1', false, { resume: true }).stderr, /Activation inputs differ/)
    const differentArchive = path.join(root, 'other.tgz')
    fs.writeFileSync(differentArchive, Buffer.concat([fs.readFileSync(archive), Buffer.from('different')]))
    assert.match(run('1', false, { resume: true, restart: true, archivePath: differentArchive }).stderr, /Activation inputs differ/)

    fs.writeFileSync(ledger, 'b'.repeat(64))
    const wrongTarget = run('1', false, { resume: true, restart: true })
    assert.equal(wrongTarget.status, 1, wrongTarget.stderr)
    assert.match(wrongTarget.stderr, /Current database ledger does not match/)
    assert.equal(fs.readFileSync(report, 'utf8'), 'preflight\nledger\n')
    assert.ok(fs.existsSync(state))

    fs.writeFileSync(ledger, upgradedLedger)
    const resumed = run('1', false, { resume: true, restart: true })
    assert.equal(resumed.status, 0, resumed.stderr)
    assert.equal(fs.readFileSync(report, 'utf8'), 'preflight\nledger\npublish\nrestart\n')
    assert.equal(fs.existsSync(state), false)
    assert.deepEqual(fs.readdirSync(staging), [])
  }
})

test('Linux apply stops at a read-only deployment directory and migrates once after write access returns', {
  // Root can write through the mode bits. The prepare failure below also covers privileged runners.
  skip: process.platform !== 'linux' || process.getuid() === 0,
}, (t) => {
  const { run, live, snapshot, baseline, ledger, originalLedger, upgradedLedger, report, staging, state } = linuxApplyFixture(t)
  const mode = fs.statSync(live).mode & 0o777
  fs.chmodSync(live, 0o555)
  try {
    const denied = run('1', false, { restart: true })
    assert.equal(denied.status, 1, denied.stderr)
    assert.match(denied.stderr, /Deployment directory is not writable.*retry the original command/)
    assert.doesNotMatch(denied.stderr, /RESUME_ACTIVATION=1/)
    assert.equal(fs.readFileSync(report, 'utf8'), '')
    assert.equal(fs.readFileSync(ledger, 'utf8'), originalLedger)
    assert.deepEqual(snapshot(live), baseline)
    assert.deepEqual(fs.readdirSync(staging), [])
  } finally {
    fs.chmodSync(live, mode)
  }

  const retry = run('1', false, { restart: true })
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(fs.readFileSync(report, 'utf8'), 'preflight\nledger\nmigration\npublish\nrestart\n')
  assert.equal(fs.readFileSync(ledger, 'utf8'), upgradedLedger)
  assert.equal(fs.existsSync(state), false)
})

for (const fail of ['after-commit', 'confirm', 'lost-response']) {
  test(`Linux apply resumes an interrupted commit without replaying migrations (${fail})`, { skip: process.platform === 'win32' }, (t) => {
    const { run, live, snapshot, baseline, ledger, upgradedLedger, report, state } = linuxApplyFixture(t)
    const broken = run('0', false, { fail })
    if (fail === 'after-commit') assert.equal(broken.signal, 'SIGKILL', broken.stderr)
    else assert.equal(broken.status, fail === 'confirm' ? 55 : 57, broken.stderr)
    assert.equal(fs.readFileSync(ledger, 'utf8'), upgradedLedger)
    assert.ok(fs.existsSync(state), 'the approval must survive a crash before confirmation')
    assert.deepEqual(snapshot(live).filter(([name]) => name !== path.basename(state)), baseline)
    assert.match(run('0', false).stderr, /Activation is incomplete/)
    assert.match(run('0', true, { resume: true }).stderr, /Activation inputs differ/)
    assert.equal(fs.readFileSync(report, 'utf8'), '')

    // A failed read printing the expected hash, or a different ledger, cannot authorize activation.
    const pending = fs.readFileSync(state)
    for (const readFail of ['ledger', 'change-plan', '']) {
      if (!readFail) fs.writeFileSync(ledger, 'c'.repeat(64))
      const refused = run('0', false, { resume: true, fail: readFail })
      assert.notEqual(refused.status, 0)
      assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\n')
      assert.deepEqual(fs.readFileSync(state), pending)
    }
    fs.writeFileSync(ledger, upgradedLedger)
    const resumed = run('0', false, { resume: true })
    assert.equal(resumed.status, 0, resumed.stderr)
    assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\npublish\n')
    assert.equal(fs.existsSync(state), false)
  })
}

test('Linux apply records approval before migration and permits a clean retry after a pre-commit interruption', { skip: process.platform === 'win32' }, (t) => {
  const { run, live, snapshot, baseline, ledger, originalLedger, report, state } = linuxApplyFixture(t)
  fs.writeFileSync(ledger, 'b'.repeat(64))
  assert.match(run('0', false).stderr, /PACKAGE_MIGRATION_PLAN_CHANGED/)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\n')
  assert.deepEqual(snapshot(live), baseline)
  fs.writeFileSync(ledger, originalLedger)
  const denied = run('0', false, { fail: 'prepare' })
  assert.equal(denied.status, 54, denied.stderr)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\n')
  assert.deepEqual(snapshot(live), baseline)
  const broken = run('0', false, { fail: 'before-commit' })
  assert.equal(broken.signal, 'SIGKILL', broken.stderr)
  assert.equal(fs.readFileSync(ledger, 'utf8'), originalLedger)
  assert.ok(fs.existsSync(state))
  const refused = run('0', false, { resume: true })
  assert.notEqual(refused.status, 0)
  assert.match(refused.stderr, /pre-migration ledger/)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\n')
  assert.deepEqual(snapshot(live), baseline)
  const fresh = run('0', false)
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\nmigration\npublish\n')
})

test('Linux apply keeps the pending attempt if the ledger cannot be read after a migration error', { skip: process.platform === 'win32' }, (t) => {
  const { run, live, snapshot, baseline, report, state } = linuxApplyFixture(t)
  const rejected = run('0', true, { fail: 'recheck' })
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /PACKAGE_MIGRATION_UNCONFIRMED/)
  assert.ok(fs.existsSync(state))
  assert.match(run('0', true, { resume: true }).stderr, /pre-migration ledger/)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\n')
  assert.deepEqual(snapshot(live), baseline)
})

test('Linux apply requires a confirmed success for plans with identical before and after ledgers', { skip: process.platform === 'win32' }, (t) => {
  const { run, live, snapshot, baseline, report, originalLedger } = linuxApplyFixture(t)
  const attempt = (options) => run('0', false, { after: originalLedger, ...options })
  assert.equal(attempt({ fail: 'before-commit' }).signal, 'SIGKILL')
  assert.match(attempt({ resume: true }).stderr, /pre-migration ledger/)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\n')
  assert.deepEqual(snapshot(live), baseline)
  const retried = attempt({})
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(fs.readFileSync(report, 'utf8'), 'ledger\nmigration\npublish\n')
})

test('on-prem verifier requires the superseded audit migration marker', () => {
  assert.match(
    verifyScript,
    /search_fixed_string '20250926_create_audit_tables' "\$provider"/,
    'the package verifier must reject builds that could replay the non-idempotent legacy audit SQL',
  )
})

function runVerifierFunction(functionName, listEntries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms2-package-list-'))
  const listPath = path.join(dir, 'archive-list.txt')
  fs.writeFileSync(listPath, `${listEntries.join('\n')}\n`)
  const result = spawnSync(
    'bash',
    ['-lc', 'source "$VERIFY"; "$VERIFY_FUNCTION" "$LIST"'],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        VERIFY: verifyScriptPath,
        VERIFY_FUNCTION: functionName,
        LIST: listPath,
      },
      encoding: 'utf8',
    },
  )
  fs.rmSync(dir, { recursive: true, force: true })
  return result
}

function runVerifierListCheck(listEntries) {
  return runVerifierFunction('verify_no_bundled_node_modules', listEntries)
}

function runVerifierMacMetadataCheck(listEntries) {
  return runVerifierFunction('verify_no_macos_metadata_entries', listEntries)
}

function runStockPreparationVerifier(root) {
  return spawnSync(
    'bash',
    ['-lc', 'source "$VERIFY"; verify_stock_preparation_mvp_contract "$PACKAGE_ROOT"'],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        VERIFY: verifyScriptPath,
        PACKAGE_ROOT: root,
      },
      encoding: 'utf8',
    },
  )
}

function runNativeBcryptVerifier(packageJson, lockfile) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms2-package-native-bcrypt-'))
  const backendRoot = path.join(root, 'packages/core-backend')
  fs.mkdirSync(backendRoot, { recursive: true })
  fs.writeFileSync(path.join(backendRoot, 'package.json'), JSON.stringify(packageJson, null, 2))
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), lockfile)
  const result = spawnSync(
    'bash',
    ['-lc', 'source "$VERIFY"; verify_no_native_bcrypt_dependency "$PACKAGE_ROOT"'],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        VERIFY: verifyScriptPath,
        PACKAGE_ROOT: root,
      },
      encoding: 'utf8',
    },
  )
  fs.rmSync(root, { recursive: true, force: true })
  return result
}

test('on-prem package build prunes copied workspace node_modules before archiving', () => {
  assert.match(
    buildScript,
    /function prune_node_modules\(\)/,
    'the build script must define an explicit node_modules pruning helper',
  )
  assert.match(
    buildScript,
    /find "\$root" -name node_modules -prune -print0/,
    'the pruning helper must find directories or symlinks named node_modules without traversing them',
  )
  assert.match(
    buildScript,
    /prune_node_modules "\$dst"/,
    'each copied directory should be pruned immediately',
  )
  assert.match(
    buildScript,
    /prune_node_modules "\$PACKAGE_ROOT"/,
    'the final package root should be swept before archive creation',
  )
})

test('on-prem package ships the verifier but keeps the builder repository-only', () => {
  assert.match(
    buildScript,
    /"scripts\/ops\/multitable-onprem-package-verify\.sh"/,
  )
  const requiredPaths = buildScript.match(
    /REQUIRED_PATHS=\(\n([\s\S]*?)\n\)/,
  )
  assert.ok(requiredPaths)
  assert.doesNotMatch(
    requiredPaths[1],
    /"scripts\/ops\/multitable-onprem-package-build\.sh"/,
  )
})

test('on-prem package ships plugin-elearning beside the other packaged plugins', () => {
  const requiredPaths = buildScript.match(
    /REQUIRED_PATHS=\(\n([\s\S]*?)\n\)/,
  )
  assert.ok(requiredPaths)
  const copied = requiredPaths[1].split('\n').map((line) => line.trim())
  for (const plugin of ['plugin-attendance', 'plugin-integration-core', 'plugin-elearning']) {
    assert.ok(
      copied.includes(`"plugins/${plugin}"`),
      `the build must copy plugins/${plugin} into the package`,
    )
  }
  assert.ok(
    buildScript.includes(
      '"includedPlugins": ["plugin-attendance", "plugin-integration-core", "plugin-elearning"],',
    ),
    'the release metadata must list plugin-elearning among the included plugins',
  )

  const verifyRequired = verifyScript.match(/\nrequired=\(\n([\s\S]*?)\n\)/)
  assert.ok(verifyRequired)
  const checked = verifyRequired[1].split('\n').map((line) => line.trim())
  for (const rel of ['plugin.json', 'app.manifest.json', 'index.cjs', 'lib/feature-flags.cjs']) {
    assert.ok(
      checked.includes(`"plugins/plugin-elearning/${rel}"`),
      `the verifier must require plugins/plugin-elearning/${rel} inside the package`,
    )
  }
})

test('on-prem verifier rejects native bcrypt build dependencies', () => {
  const clean = runNativeBcryptVerifier(
    {
      dependencies: { bcryptjs: '^3.0.3' },
      devDependencies: {},
    },
    "lockfileVersion: '9.0'\n",
  )
  assert.equal(clean.status, 0, clean.stderr)

  const nativeManifest = runNativeBcryptVerifier(
    {
      dependencies: { bcrypt: '^5.1.1', bcryptjs: '^3.0.3' },
      devDependencies: { '@types/bcrypt': '^5.0.2' },
    },
    "lockfileVersion: '9.0'\n",
  )
  assert.notEqual(nativeManifest.status, 0, 'native bcrypt manifest entries must fail verification')
  assert.match(nativeManifest.stderr, /must not depend on native bcrypt/)

  const nativeTypeManifest = runNativeBcryptVerifier(
    {
      dependencies: { bcryptjs: '^3.0.3' },
      devDependencies: { '@types/bcrypt': '^5.0.2' },
    },
    "lockfileVersion: '9.0'\n",
  )
  assert.notEqual(nativeTypeManifest.status, 0, 'unused native bcrypt type entries must fail verification')
  assert.match(nativeTypeManifest.stderr, /must not depend on native bcrypt/)

  const staleLock = runNativeBcryptVerifier(
    {
      dependencies: { bcryptjs: '^3.0.3' },
      devDependencies: {},
    },
    "lockfileVersion: '9.0'\n\npackages:\n\n  bcrypt@5.1.1:\n    resolution: {}\n",
  )
  assert.notEqual(staleLock.status, 0, 'native bcrypt lockfile entries must fail verification')
  assert.match(staleLock.stderr, /lockfile must not contain native bcrypt/)

  const staleTypeLock = runNativeBcryptVerifier(
    {
      dependencies: { bcryptjs: '^3.0.3' },
      devDependencies: {},
    },
    "lockfileVersion: '9.0'\n\npackages:\n\n  '@types/bcrypt@5.0.2':\n    resolution: {}\n",
  )
  assert.notEqual(staleTypeLock.status, 0, 'native bcrypt type lockfile entries must fail verification')
  assert.match(staleTypeLock.stderr, /lockfile must not contain native bcrypt/)
})

test('on-prem verifier rejects archive lists that contain node_modules entries', () => {
  const clean = runVerifierListCheck([
    'package/package.json',
    'package/packages/mssql-readonly-utils/package.json',
    'package/packages/mssql-readonly-utils/index.cjs',
  ])
  assert.equal(clean.status, 0, clean.stderr)

  const bad = runVerifierListCheck([
    'package/package.json',
    'package/packages/mssql-readonly-utils/node_modules/typescript/package.json',
  ])
  assert.notEqual(bad.status, 0, 'node_modules entries must fail package verification')
  assert.match(
    bad.stderr,
    /Package must not contain node_modules entries/,
    'failure should explain that dependencies are refreshed during apply',
  )
  assert.match(
    bad.stderr,
    /packages\/mssql-readonly-utils\/node_modules\/typescript/,
    'failure should show a sample offending entry for diagnostics',
  )
})

test('on-prem package build and verifier reject macOS AppleDouble metadata entries', () => {
  assert.match(
    buildScript,
    /export COPYFILE_DISABLE=1/,
    'the build script should disable macOS resource-fork sidecar generation',
  )
  assert.ok(
    buildScript.includes('find "$PACKAGE_ROOT" \\( -name \'._*\' -o -name \'__MACOSX\' \\) -prune -exec rm -rf {} +'),
    'the build script should prune copied AppleDouble metadata before archiving',
  )
  assert.match(
    buildScript,
    /tar --no-xattrs -czf "\$ARCHIVE_TGZ_TMP_PATH"/,
    'tgz creation should suppress extended attributes',
  )
  assert.match(
    buildScript,
    /zip -X -qr/,
    'zip creation should exclude extra file attributes',
  )
  assert.match(
    buildScript,
    /assert_no_macos_metadata_entries "\$ARCHIVE_TGZ_TMP_PATH" tgz "tgz package"/,
    'tgz archives should be inspected before publish',
  )
  assert.match(
    buildScript,
    /assert_no_macos_metadata_entries "\$ARCHIVE_ZIP_TMP_PATH" zip "zip package"/,
    'zip archives should be inspected before publish',
  )

  const clean = runVerifierMacMetadataCheck([
    'package/package.json',
    'package/packages/core-backend/migrations/057_create_integration_core_tables.sql',
  ])
  assert.equal(clean.status, 0, clean.stderr)

  const badAppleDouble = runVerifierMacMetadataCheck([
    'package/package.json',
    'package/packages/core-backend/migrations/._057_create_integration_core_tables.sql',
  ])
  assert.notEqual(badAppleDouble.status, 0, 'AppleDouble entries must fail package verification')
  assert.match(badAppleDouble.stderr, /AppleDouble\/resource-fork metadata entries/)
  assert.match(badAppleDouble.stderr, /migrations\/\._057_create_integration_core_tables\.sql/)

  const badMacosx = runVerifierMacMetadataCheck([
    'package/package.json',
    'package/__MACOSX/package/._package.json',
  ])
  assert.notEqual(badMacosx.status, 0, '__MACOSX entries must fail package verification')
  assert.match(badMacosx.stderr, /AppleDouble\/resource-fork metadata entries/)
  assert.match(badMacosx.stderr, /__MACOSX/)
})

test('on-prem zip verifier fallback lists full archive depth', () => {
  assert.match(
    verifyScript,
    /find "\$EXTRACT_ROOT" -mindepth 1 -print/,
    'zip fallback must scan the full extracted package tree',
  )
  assert.doesNotMatch(
    verifyScript,
    /find "\$EXTRACT_ROOT" -mindepth 1 -maxdepth 3/,
    'zip fallback must not stop before nested workspace node_modules paths',
  )
})

test('on-prem zip verifier smokes Windows ZipFile package-root layout', () => {
  assert.match(
    verifyScript,
    /function verify_windows_zip_zipfile_smoke\(\)/,
    'zip verification should include a Windows ZipFile smoke',
  )
  assert.match(
    verifyScript,
    /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\(\$env:PACKAGE_ARCHIVE, \$env:EXTRACT_ROOT\)/,
    'the smoke should use the same PowerShell extraction primitive as Windows deploy',
  )
  assert.match(
    verifyScript,
    /Expected exactly one Windows-expanded package root/,
    'the smoke should fail when package-root marker detection is ambiguous or absent',
  )
  assert.match(
    verifyScript,
    /pnpm-lock\.yaml/,
    'package-root detection should require pnpm-lock.yaml',
  )
  assert.match(
    verifyScript,
    /PACKAGE-METADATA\.json/,
    'package-root detection should require package metadata',
  )
  assert.match(
    verifyScript,
    /multitable-onprem-apply-package\.ps1/,
    'package-root detection should require the apply helper from the package',
  )
})

test('on-prem package build emits first-hop Windows bootstrap sidecar assets', () => {
  assert.match(
    buildScript,
    /BOOTSTRAP_PS1_PATH="\$\{OUTPUT_DIR\}\/\$\{PACKAGE_NAME\}-deploy-bootstrap\.ps1"/,
    'the build should emit a release-sidecar PowerShell bootstrap',
  )
  assert.match(
    buildScript,
    /BOOTSTRAP_BAT_PATH="\$\{OUTPUT_DIR\}\/\$\{PACKAGE_NAME\}-deploy-bootstrap\.bat"/,
    'the build should emit a release-sidecar batch wrapper',
  )
  assert.match(
    buildScript,
    /cp "\$\{PACKAGE_ROOT\}\/scripts\/ops\/multitable-onprem-deploy-launcher\.ps1" "\$BOOTSTRAP_PS1_TMP_PATH"/,
    'the bootstrap PowerShell sidecar must match the staged launcher, including its release policy',
  )
  assert.match(
    buildScript,
    /multitable-onprem-deploy-bootstrap/,
    'the bootstrap wrapper should emit its own parseable apply-exit marker',
  )
  assert.match(
    buildScript,
    /set "INSTALL_DEPS=%~3"[\s\S]*if "%INSTALL_DEPS%"=="" set "INSTALL_DEPS=1"/,
    'the bootstrap wrapper should accept an explicit dependency-install control while preserving its default',
  )
  assert.match(
    buildScript,
    /set "RUN_MIGRATIONS=%~4"[\s\S]*if "%RUN_MIGRATIONS%"=="" set "RUN_MIGRATIONS=1"/,
    'the bootstrap wrapper should accept an explicit migration control while preserving its default',
  )
  assert.match(
    buildScript,
    /-InstallDeps "%INSTALL_DEPS%" -RunMigrations "%RUN_MIGRATIONS%"/,
    'the bootstrap wrapper should forward both controls to the fresh launcher sidecar',
  )
  assert.match(
    buildScript,
    /write_sha_file "\$BOOTSTRAP_PS1_TMP_PATH"/,
    'the PowerShell sidecar should get a sha256 file',
  )
  assert.match(
    buildScript,
    /add_checksum_entry "\$BOOTSTRAP_BAT_TMP_PATH" >> "\$checksum_tmp"/,
    'the batch sidecar should be listed in SHA256SUMS',
  )
  assert.match(
    buildScript,
    /"windowsFirstHopBootstrap": "\$\(basename "\$BOOTSTRAP_PS1_PATH"\)"/,
    'external metadata should name the first-hop bootstrap sidecar',
  )
  assert.match(
    verifyScript,
    /first-hop bootstrap release sidecar/,
    'package verifier should require the package metadata to describe the bootstrap sidecar',
  )
})

test('on-prem release and workflow artifacts publish both first-hop bootstrap sidecars', () => {
  assert.match(
    packageWorkflow,
    /pkg_bootstrap_ps1="\$\{pkg_tgz%\.tgz\}-deploy-bootstrap\.ps1"/,
    'the workflow should derive the PowerShell sidecar from the selected package name',
  )
  assert.match(
    packageWorkflow,
    /pkg_bootstrap_bat="\$\{pkg_tgz%\.tgz\}-deploy-bootstrap\.bat"/,
    'the workflow should derive the batch sidecar from the selected package name',
  )
  const releaseAssetsMatch = packageWorkflow.match(/assets=\(\n([\s\S]*?)\n\s+\)/)
  assert.ok(releaseAssetsMatch, 'the workflow should declare a GitHub Release asset list')
  const releaseAssets = releaseAssetsMatch[1]
  for (const asset of [
    '"$PACKAGE_BOOTSTRAP_PS1"',
    '"$PACKAGE_BOOTSTRAP_BAT"',
    '"${PACKAGE_BOOTSTRAP_PS1}.sha256"',
    '"${PACKAGE_BOOTSTRAP_BAT}.sha256"',
  ]) {
    assert.ok(
      releaseAssets.includes(asset),
      `the GitHub Release asset list should include ${asset}`,
    )
  }
  assert.match(
    packageWorkflow,
    /output\/releases\/multitable-onprem\/\*-deploy-bootstrap\.ps1/,
    'the workflow artifact should retain the PowerShell bootstrap sidecar',
  )
  assert.match(
    packageWorkflow,
    /output\/releases\/multitable-onprem\/\*-deploy-bootstrap\.bat/,
    'the workflow artifact should retain the batch bootstrap sidecar',
  )
})

test('on-prem verifier rejects packages missing the stock-preparation acceptance runtime contract', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms2-stock-prep-package-'))
  const migrationPath = path.join(root, 'packages/core-backend/migrations/066_create_integration_stock_prep_audit.sql')
  const sealedMigrationPath = path.join(root, 'packages/core-backend/migrations/073_create_sealed_export_stock_prep_runtime_authority.sql')
  const smokePath = path.join(root, 'scripts/ops/stock-preparation-mvp-postdeploy-smoke.mjs')
  const acceptancePath = path.join(root, 'scripts/ops/stock-preparation-onprem-acceptance.ps1')
  const sealedAcceptancePath = path.join(root, 'scripts/ops/stock-preparation-s6a-onprem-acceptance.ps1')
  const sealedRunbookPath = path.join(root, 'docs/operations/stock-preparation-s6a-sqlserver-onprem-runbook-20260731.md')
  const pm2SamplePath = path.join(root, 'scripts/ops/stock-preparation-pm2-sample.mjs')
  fs.mkdirSync(path.dirname(migrationPath), { recursive: true })
  fs.mkdirSync(path.dirname(smokePath), { recursive: true })
  fs.mkdirSync(path.dirname(sealedRunbookPath), { recursive: true })
  fs.writeFileSync(migrationPath, 'CREATE TABLE integration_stock_prep_audit ();\n')
  fs.writeFileSync(
    sealedMigrationPath,
    [
      'CREATE TABLE integration_sealed_export_stock_prep_bindings ();',
      'CREATE TABLE integration_sealed_export_stock_prep_runs ();',
    ].join('\n'),
  )
  fs.writeFileSync(smokePath, 'S.auditActionsCovered = "8/8"\nS.selfScanClean = true\nS.pass = true\n')
  fs.writeFileSync(
    acceptancePath,
    [
      'function Get-ArchiveProvenanceGitCommit {}',
      '$Summary.pm2StableOnline = "PASS"',
      '$Summary.auditActionsCovered = "8/8"',
      '$Summary.selfScanClean = "true"',
      '$Summary.externalPlmK3ErpWrite = "false"',
      'stock-preparation-pm2-sample.mjs',
      ].join('\n'),
  )
  fs.writeFileSync(
    sealedAcceptancePath,
    [
      'stock-preparation/sqlserver-sealed-snapshot/acceptance/v2',
      'internal/stock-preparation/sqlserver-sealed-snapshot/run',
      'internal_noop',
      '24999',
      'machineBindingDigest',
      'operationBindingDigest',
      'ExpectedServiceRuntimeSha',
      'ExpectedPackageSha256',
      'BUILD_PROVENANCE.json',
      'Get-S6FileSha256',
    ].join('\n'),
  )
  fs.writeFileSync(
    sealedRunbookPath,
    [
      'Create PostgreSQL Roles Before Migration 073',
      'Unconditional Flag-Off Restoration',
      'nextTestMachineAction=STOP_AND_WAIT',
    ].join('\n'),
  )
  fs.writeFileSync(pm2SamplePath, "const APP_NAME = 'metasheet-backend'\n")

  try {
    const clean = runStockPreparationVerifier(root)
    assert.equal(clean.status, 0, clean.stderr)

    fs.rmSync(pm2SamplePath)
    const missingPm2Sample = runStockPreparationVerifier(root)
    assert.notEqual(missingPm2Sample.status, 0)
    assert.match(missingPm2Sample.stderr, /PM2 safe projection helper/)
    fs.writeFileSync(pm2SamplePath, "const APP_NAME = 'metasheet-backend'\n")

    fs.rmSync(sealedAcceptancePath)
    const missingSealedAcceptance = runStockPreparationVerifier(root)
    assert.notEqual(missingSealedAcceptance.status, 0)
    assert.match(missingSealedAcceptance.stderr, /S6-A acceptance/)
    fs.writeFileSync(
      sealedAcceptancePath,
      [
        'stock-preparation/sqlserver-sealed-snapshot/acceptance/v2',
        'internal/stock-preparation/sqlserver-sealed-snapshot/run',
        'internal_noop',
        '24999',
        'machineBindingDigest',
        'operationBindingDigest',
        'ExpectedServiceRuntimeSha',
        'ExpectedPackageSha256',
        'BUILD_PROVENANCE.json',
        'Get-S6FileSha256',
      ].join('\n'),
    )

    fs.rmSync(sealedRunbookPath)
    const missingSealedRunbook = runStockPreparationVerifier(root)
    assert.notEqual(missingSealedRunbook.status, 0)
    assert.match(missingSealedRunbook.stderr, /S6-A runbook/)
    fs.writeFileSync(
      sealedRunbookPath,
      [
        'Create PostgreSQL Roles Before Migration 073',
        'Unconditional Flag-Off Restoration',
        'nextTestMachineAction=STOP_AND_WAIT',
      ].join('\n'),
    )

    fs.rmSync(acceptancePath)
    const missingAcceptance = runStockPreparationVerifier(root)
    assert.notEqual(missingAcceptance.status, 0)
    assert.match(missingAcceptance.stderr, /stock-preparation one-click acceptance/)

    fs.writeFileSync(acceptancePath, '$Summary.pm2StableOnline = "PASS"\n')
    const incompleteAcceptance = runStockPreparationVerifier(root)
    assert.notEqual(incompleteAcceptance.status, 0)
    assert.match(incompleteAcceptance.stderr, /in-archive provenance/)

    fs.writeFileSync(
      acceptancePath,
      [
        'function Get-ArchiveProvenanceGitCommit {}',
        '$Summary.pm2StableOnline = "PASS"',
        '$Summary.auditActionsCovered = "8/8"',
        '$Summary.selfScanClean = "true"',
        '$Summary.externalPlmK3ErpWrite = "false"',
        'stock-preparation-pm2-sample.mjs',
      ].join('\n'),
    )
    fs.rmSync(smokePath)
    const missing = runStockPreparationVerifier(root)
    assert.notEqual(missing.status, 0)
    assert.match(missing.stderr, /stock-preparation MVP postdeploy smoke/)

    fs.writeFileSync(smokePath, 'S.auditActionsCovered = "8/8"\nS.pass = true\n')
    const incomplete = runStockPreparationVerifier(root)
    assert.notEqual(incomplete.status, 0)
    assert.match(incomplete.stderr, /values-free self scan/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('package build workflow runs this contract test and emits the paste-ready freeze block', () => {
  // Normalised locally: a core.autocrlf=true checkout hands this file CRLF, and
  // the ordering/roster assertions below are newline-anchored.
  const workflow = packageWorkflow.replace(/\r\n/g, '\n')

  const contractTestStep = workflow.indexOf(
    'node --test scripts/ops/multitable-onprem-package-no-node-modules.test.mjs',
  )
  assert.ok(
    contractTestStep > -1,
    'the build lane must run this archive contract test, not leave it to plugin-tests.yml alone',
  )

  const freezeStep = workflow.indexOf('- name: Emit paste-ready freeze block')
  const releaseStep = workflow.indexOf('- name: Publish GitHub Release')
  assert.ok(freezeStep > -1, 'the build lane must emit the freeze block')
  assert.ok(releaseStep > -1, 'the release step should still exist')
  assert.ok(
    contractTestStep < releaseStep && freezeStep < releaseStep,
    'a regressed archive contract or an unbuildable freeze block must be caught BEFORE the release publishes',
  )

  // The digest is read out of the built package by the product's own verifier.
  // A re-implementation here (or a bare sha256sum of the pins vector) would
  // silently drift from sealed-export-package-provenance.cjs.
  assert.match(
    workflow,
    /verifier\.verifySealedExportRuntimePackageProvenance\(\{\n\s*repoRoot: root,\n\s*\}\)/,
    'packageProvenanceManifestDigest must come from the packaged provenance module',
  )
  assert.match(
    workflow,
    /console\.log\(result\.frozenManifestDigest\)/,
    'the emitted digest must be the module\'s frozenManifestDigest',
  )

  // Exactly the eight fields #4708 / #4693 consume, in order, values-free.
  const freezeBlockFields = workflow.match(/echo "serviceRuntimeSha=[\s\S]*?echo "externalWrite=false"/)
  assert.ok(freezeBlockFields, 'the freeze block must be written as one contiguous emission')
  const emitted = freezeBlockFields[0]
    .split('\n')
    .map((line) => line.trim().match(/^echo "([A-Za-z][A-Za-z0-9]*)=/))
    .filter(Boolean)
    .map((match) => match[1])
  assert.deepEqual(emitted, [
    'serviceRuntimeSha',
    'releaseTag',
    'packageFile',
    'packageSha256',
    'packageProvenanceManifestDigest',
    'customerScope',
    'sourceMode',
    'externalWrite',
  ])

  assert.match(
    workflow,
    /resolved_release_tag="NOT_PUBLISHED"/,
    'an unpublished build must emit the closed token, never an invented release tag',
  )
  assert.match(
    workflow,
    /echo "packageTgzSha256=\$\{tgz_sha256\}"/,
    'the .tgz digest must also be emitted alongside the block',
  )
  assert.match(
    workflow,
    /output\/releases\/multitable-onprem\/freeze-block\.txt/,
    'the freeze block must ship inside the uploaded artifact',
  )
})

// --- shared scaffolding for the front-end base-path guard tests below ------
// A guard step's "body" is its text up to the next `- name:` at step
// indentation, so a keyword that happens to appear elsewhere in the file
// cannot launder a deleted or gutted guard step.
const nextStepBoundaryIn = (workflow, fromIdx) => {
  const next = workflow.indexOf('\n      - name:', fromIdx + 1)
  return next === -1 ? workflow.length : next
}
// The literal shell script a step runs, with the `run: |` header and any
// trailing whitespace stripped -- the unit two lanes must agree on byte for
// byte. Comparing whole step bodies instead would let YAML comments (which
// are lane-specific prose) create false drift.
const stepRunBody = (stepBody, label) => {
  const marker = '\n        run: |\n'
  const at = stepBody.indexOf(marker)
  assert.ok(at > -1, `${label} must run an inline \`run: |\` script`)
  return stepBody.slice(at + marker.length).replace(/\s+$/, '')
}

test('package build workflow validates and asserts the front-end base path before build, package, and release (r12-r16 white-screen guard)', () => {
  // 2026-09-07 incident: dispatching this workflow from Git Bash with
  // `-f base_path=/` let MSYS path conversion silently rewrite the bare '/'
  // into a Windows path ('C:/Program Files/Git/'), which flowed unchecked
  // into VITE_BASE_PATH. Five packages (r12-r16) shipped with every asset
  // URL prefixed 'C:/Program Files/Git/assets/...' and sat broken a full day
  // because nothing in this workflow ever looked at what it received. This
  // test pins the three-guard fix: reject the input, then prove twice (once
  // on the loose dist tree, once on the bytes actually inside the archive)
  // that what was built matches what was validated -- all three BEFORE the
  // package can reach a GitHub Release or the uploaded artifact.
  const workflow = packageWorkflow.replace(/\r\n/g, '\n')

  const checkoutStep = workflow.indexOf('- name: Checkout')
  const validateStep = workflow.indexOf('- name: Validate base_path input')
  const buildWebStep = workflow.indexOf('- name: Build web/backend dist')
  const postBuildAssertStep = workflow.indexOf(
    '- name: Assert built web dist references use the validated base path',
  )
  const buildPackageStep = workflow.indexOf('- name: Build on-prem package')
  const postPackageAssertStep = workflow.indexOf(
    '- name: Assert packaged web dist references use the validated base path',
  )
  const uploadStep = workflow.indexOf('- name: Upload package artifacts')
  const releaseStep = workflow.indexOf('- name: Publish GitHub Release')

  assert.ok(checkoutStep > -1, 'sanity: Checkout step should exist')
  assert.ok(
    validateStep > -1,
    'GUARD 1 missing: the workflow must validate inputs.base_path (a new "Validate base_path input" step) before it can reach Vite',
  )
  assert.ok(
    postBuildAssertStep > -1,
    'GUARD 2 missing: the workflow must assert apps/web/dist/index.html asset references immediately after the web build',
  )
  assert.ok(
    postPackageAssertStep > -1,
    'GUARD 3 missing: the workflow must assert the packaged archive\'s index.html asset references after "Build on-prem package"',
  )

  // Keyword contracts, scoped to each guard step's own body (up to the next
  // "- name:" step) so a keyword appearing elsewhere in the file cannot
  // launder a deleted or gutted guard step.
  const nextStepBoundary = (fromIdx) => nextStepBoundaryIn(workflow, fromIdx)
  const validateBody = workflow.slice(validateStep, nextStepBoundary(validateStep))
  const postBuildBody = workflow.slice(postBuildAssertStep, nextStepBoundary(postBuildAssertStep))
  const postPackageBody = workflow.slice(postPackageAssertStep, nextStepBoundary(postPackageAssertStep))

  assert.ok(
    validateBody.includes('WEB_BASE_PATH'),
    'GUARD 1 must normalize the validated value into WEB_BASE_PATH via GITHUB_ENV',
  )
  assert.ok(
    validateBody.includes('^/([A-Za-z0-9._-]+/)*$'),
    'GUARD 1 must pin the canonical base-path shape ^/([A-Za-z0-9._-]+/)*$',
  )
  assert.ok(
    validateBody.includes('/../') && validateBody.includes('/./'),
    "GUARD 1 must additionally reject '.' and '..' segments -- both are members of the [A-Za-z0-9._-] class, so the regex alone would let '/../' through",
  )
  assert.match(
    workflow,
    /VITE_BASE_PATH:\s*\$\{\{\s*env\.WEB_BASE_PATH\s*\}\}/,
    'the web build step must consume the GUARD-1-validated WEB_BASE_PATH, never the raw inputs.base_path',
  )
  assert.ok(
    !/VITE_BASE_PATH:\s*\$\{\{\s*inputs\.base_path\s*\}\}/.test(workflow),
    'no step may feed Vite the raw inputs.base_path -- that is the exact line the r12-r16 incident came through',
  )

  // The guards' teeth, not just their names. A step that still says
  // "assets/" but no longer exits non-zero is worse than no step at all, so
  // pin the whole failing contract: the validated prefix, the empty-list
  // rejection, and a real non-zero exit.
  for (const [label, body] of [['GUARD 2', postBuildBody], ['GUARD 3', postPackageBody]]) {
    assert.ok(
      body.includes('${base}assets/'),
      `${label} must build its expected prefix from the validated base, i.e. \`\${base}assets/\``,
    )
    assert.ok(
      body.includes('jsRefs.length < 1'),
      `${label} must treat an empty .js reference list as a failure, not a pass`,
    )
    assert.ok(
      body.includes('process.exit(1)'),
      `${label} must actually exit non-zero when the assertion fails`,
    )
    assert.ok(
      body.includes('WEB_BASE_PATH:?'),
      `${label} must fail closed with a named cause when GUARD 1 never ran and WEB_BASE_PATH is unset`,
    )
  }
  assert.ok(
    postPackageBody.includes('unzip -p'),
    'GUARD 3 must read the packaged index.html out of the built zip with `unzip -p`, proving the bytes that would ship are the bytes that were asserted',
  )

  // GUARD 3's entire value rests on running GUARD 2's *same* assertion over
  // the packaged bytes. The two node bodies are duplicated inline (a workflow
  // step cannot import), so pin them byte-identical: whoever edits one is
  // forced to edit the other.
  const nodeBody = (body, label) => {
    const m = body.match(/<<'NODE'\n([\s\S]*?)\n {10}NODE\n/)
    assert.ok(m, `${label} must run its assertion as an inline node heredoc`)
    return m[1]
  }
  assert.equal(
    nodeBody(postBuildBody, 'GUARD 2'),
    nodeBody(postPackageBody, 'GUARD 3'),
    "GUARD 2 and GUARD 3 must run byte-identical assertion scripts (only the argv label differs) -- GUARD 3's whole point is that the packaged bytes clear the same bar as the built ones, and two hand-maintained copies drift",
  )

  // Neutered-but-present guards: `continue-on-error: true` or `if: false` on
  // any of the three leaves every step name and keyword in place while the
  // job stays green. Step-level keys sit at 8-space indentation; the shell
  // and JS `if (` / `if [[` inside a run block are indented deeper, so this
  // cannot false-positive on the guard logic itself.
  for (const [label, body] of [
    ['GUARD 1', validateBody],
    ['GUARD 2', postBuildBody],
    ['GUARD 3', postPackageBody],
  ]) {
    assert.ok(
      !/\n {8}continue-on-error:/.test(body),
      `${label} must not carry continue-on-error -- a guard that cannot fail the job is not a guard`,
    )
    assert.ok(
      !/\n {8}if:/.test(body),
      `${label} must not be conditional -- it has to run on every dispatch, from every shell, by every human`,
    )
  }

  // Ordering: validate before the value can reach Vite; each build-then-
  // assert pair stays adjacent; and every guard sits before both places a
  // package can leave this job (upload artifact, GitHub Release).
  assert.ok(
    checkoutStep < validateStep,
    'GUARD 1 must run after Checkout (it needs the repository) and therefore cannot be hoisted above it',
  )
  assert.ok(validateStep < buildWebStep, 'GUARD 1 must run before the web build consumes base_path')
  assert.ok(
    buildWebStep < postBuildAssertStep && postBuildAssertStep < buildPackageStep,
    'GUARD 2 must run directly between the web build and the on-prem package build',
  )
  assert.ok(
    buildPackageStep < postPackageAssertStep,
    'GUARD 3 must run after "Build on-prem package" produced the archive',
  )
  assert.ok(uploadStep > -1 && releaseStep > -1, 'sanity: upload and release steps should still exist')
  assert.ok(
    postPackageAssertStep < uploadStep && postPackageAssertStep < releaseStep,
    'GUARD 3 must run before the package can be uploaded as an artifact or published to a GitHub Release',
  )
})

test('both packaging lanes carry the same front-end base-path guards, byte for byte (r12-r16 white-screen guard)', () => {
  // A guard is only worth what the WEAKEST lane enforces. Two workflows build
  // an on-prem package from a dispatched base_path and hand the result to a
  // human: multitable-onprem-package-build.yml (the lane r12-r16 shipped out
  // of) and stock-prep-main-package-verify.yml, which inlines its build steps,
  // takes the same input, calls the same
  // scripts/ops/multitable-onprem-package-build.sh, and uploads the resulting
  // zip as a downloadable artifact. Guarding one and not the other would only
  // move the incident one dispatch to the left -- "whoever dispatches it, from
  // whatever shell, a white-screen package reds the run" has to be true on
  // both. So this test holds each lane to the same bar and then pins their
  // guard scripts byte-identical: whoever edits one is forced to edit the
  // other, because two hand-maintained copies drift and the drifted one ships.
  const lanes = [
    ['multitable-onprem-package-build.yml', packageWorkflow],
    ['stock-prep-main-package-verify.yml', mainVerifyWorkflow],
  ]
  const guardScripts = new Map()

  for (const [lane, rawWorkflow] of lanes) {
    const workflow = rawWorkflow.replace(/\r\n/g, '\n')
    const checkoutStep = workflow.indexOf('- name: Checkout')
    const validateStep = workflow.indexOf('- name: Validate base_path input')
    const buildWebStep = workflow.indexOf('- name: Build web/backend dist')
    const postBuildAssertStep = workflow.indexOf(
      '- name: Assert built web dist references use the validated base path',
    )
    const buildPackageStep = workflow.indexOf('- name: Build on-prem package')
    const postPackageAssertStep = workflow.indexOf(
      '- name: Assert packaged web dist references use the validated base path',
    )

    assert.ok(checkoutStep > -1, `${lane}: sanity -- a Checkout step should exist`)
    assert.ok(buildWebStep > -1, `${lane}: sanity -- a "Build web/backend dist" step should exist`)
    assert.ok(
      buildPackageStep > -1,
      `${lane}: sanity -- a "Build on-prem package" step should exist`,
    )
    assert.ok(
      validateStep > -1,
      `${lane}: GUARD 1 missing -- this lane builds a package from inputs.base_path, so it must validate that input ("Validate base_path input") before the value can reach Vite`,
    )
    assert.ok(
      postBuildAssertStep > -1,
      `${lane}: GUARD 2 missing -- this lane must assert apps/web/dist/index.html's asset references right after the web build`,
    )
    assert.ok(
      postPackageAssertStep > -1,
      `${lane}: GUARD 3 missing -- this lane hands a human an archive, so it must re-assert the index.html that is actually INSIDE that archive`,
    )

    const validateBody = workflow.slice(validateStep, nextStepBoundaryIn(workflow, validateStep))
    const postBuildBody = workflow.slice(
      postBuildAssertStep,
      nextStepBoundaryIn(workflow, postBuildAssertStep),
    )
    const postPackageBody = workflow.slice(
      postPackageAssertStep,
      nextStepBoundaryIn(workflow, postPackageAssertStep),
    )

    // The guards' teeth, not just their names -- on BOTH lanes.
    assert.ok(
      validateBody.includes('^/([A-Za-z0-9._-]+/)*$'),
      `${lane}: GUARD 1 must pin the canonical base-path shape ^/([A-Za-z0-9._-]+/)*$`,
    )
    assert.ok(
      validateBody.includes('/../') && validateBody.includes('/./'),
      `${lane}: GUARD 1 must additionally reject '.' and '..' segments -- both are members of the [A-Za-z0-9._-] class, so the regex alone would let '/../' through`,
    )
    assert.ok(
      validateBody.includes('WEB_BASE_PATH'),
      `${lane}: GUARD 1 must normalize the validated value into WEB_BASE_PATH via GITHUB_ENV`,
    )
    for (const [label, body] of [['GUARD 2', postBuildBody], ['GUARD 3', postPackageBody]]) {
      for (const keyword of ['${base}assets/', 'jsRefs.length < 1', 'process.exit(1)', 'WEB_BASE_PATH:?']) {
        assert.ok(
          body.includes(keyword),
          `${lane}: ${label} must keep its teeth -- missing \`${keyword}\`. A step that still says "assets/" but no longer exits non-zero is worse than no step at all`,
        )
      }
    }
    assert.ok(
      postPackageBody.includes('unzip -p'),
      `${lane}: GUARD 3 must read the packaged index.html back out of the built zip with \`unzip -p\`, proving the bytes that would ship are the bytes that were asserted`,
    )

    // Neutered-but-present guards: `continue-on-error: true` or `if: false`
    // leaves every step name and keyword in place while the job stays green.
    // Step-level keys sit at 8-space indentation; the shell and JS `if (` /
    // `if [[` inside a run block are indented deeper, so this cannot
    // false-positive on the guard logic itself.
    for (const [label, body] of [
      ['GUARD 1', validateBody],
      ['GUARD 2', postBuildBody],
      ['GUARD 3', postPackageBody],
    ]) {
      assert.ok(
        !/\n {8}continue-on-error:/.test(body),
        `${lane}: ${label} must not carry continue-on-error -- a guard that cannot fail the job is not a guard`,
      )
      assert.ok(
        !/\n {8}if:/.test(body),
        `${lane}: ${label} must not be conditional -- it has to run on every dispatch, from every shell, by every human`,
      )
    }

    assert.match(
      workflow,
      /VITE_BASE_PATH:\s*\$\{\{\s*env\.WEB_BASE_PATH\s*\}\}/,
      `${lane}: the web build step must consume the GUARD-1-validated WEB_BASE_PATH, never the raw dispatch input`,
    )

    // Ordering: validate after Checkout and before the build consumes the
    // value; assert after the build, and before anything in this job can hand
    // the package to a human.
    assert.ok(
      checkoutStep < validateStep,
      `${lane}: GUARD 1 must run after Checkout (it needs the repository) and therefore cannot be hoisted above it`,
    )
    assert.ok(
      validateStep < buildWebStep,
      `${lane}: GUARD 1 must run before the web build consumes base_path`,
    )
    assert.ok(
      buildWebStep < postBuildAssertStep && postBuildAssertStep < buildPackageStep,
      `${lane}: GUARD 2 must run between the web build and the on-prem package build`,
    )
    assert.ok(
      buildPackageStep < postPackageAssertStep,
      `${lane}: GUARD 3 must run after "Build on-prem package" produced the archive`,
    )

    // Scope the "before any exit" check to GUARD 3's OWN job: these files
    // carry several jobs, and an upload in a later job is not this job's exit.
    // Job keys are the only 2-space-indented keys with no inline value.
    let jobStart = 0
    let jobEnd = workflow.length
    for (const jobKey of workflow.matchAll(/\n {2}[A-Za-z0-9_-]+:\n/g)) {
      if (jobKey.index < postPackageAssertStep) jobStart = jobKey.index
      else {
        jobEnd = jobKey.index
        break
      }
    }
    const jobText = workflow.slice(jobStart, jobEnd)
    const guard3InJob = postPackageAssertStep - jobStart
    const exitSteps = [...jobText.matchAll(/\n {6}- name: (.+)/g)].filter(([, name]) =>
      /^Upload |^Publish GitHub Release/.test(name),
    )
    assert.ok(
      exitSteps.length > 0,
      `${lane}: sanity -- the job that builds the package must have at least one step that uploads or publishes it`,
    )
    for (const exitStep of exitSteps) {
      assert.ok(
        guard3InJob < exitStep.index,
        `${lane}: GUARD 3 must run before "${exitStep[1]}" -- once the package leaves this job, a white-screen build is downloadable`,
      )
    }

    guardScripts.set(lane, {
      'GUARD 1': stepRunBody(validateBody, `${lane}: GUARD 1`),
      'GUARD 2': stepRunBody(postBuildBody, `${lane}: GUARD 2`),
      'GUARD 3': stepRunBody(postPackageBody, `${lane}: GUARD 3`),
    })
  }

  const [laneA, laneB] = lanes.map(([name]) => name)
  for (const guard of ['GUARD 1', 'GUARD 2', 'GUARD 3']) {
    assert.equal(
      guardScripts.get(laneA)[guard],
      guardScripts.get(laneB)[guard],
      `${guard} must be byte-identical in ${laneA} and ${laneB}. A workflow step cannot import, so the script is duplicated inline; pinning the copies equal is the only thing that stops the two lanes drifting into "one of them still catches it". Copy the run body verbatim and keep only the YAML comments lane-specific`,
    )
  }

  // Repo-wide, nobody may feed Vite the raw dispatch input again.
  const workflowsDir = path.join(repoRoot, '.github/workflows')
  const workflowFiles = fs
    .readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
  const readWorkflow = (name) => fs.readFileSync(path.join(workflowsDir, name), 'utf8')
  const rawInputConsumers = workflowFiles.filter((name) =>
    /VITE_BASE_PATH:\s*\$\{\{\s*inputs\.base_path\s*\}\}/.test(readWorkflow(name)),
  )
  assert.deepEqual(
    rawInputConsumers,
    [],
    "no workflow may feed Vite the raw inputs.base_path -- that is the exact line the r12-r16 white screen came through. Validate the input into WEB_BASE_PATH first (GUARD 1), then use ${{ env.WEB_BASE_PATH }}",
  )

  // ...and a THIRD lane cannot appear unguarded and unnoticed.
  const viteBaseConsumers = workflowFiles.filter((name) => readWorkflow(name).includes('VITE_BASE_PATH'))
  assert.deepEqual(
    viteBaseConsumers,
    lanes.map(([name]) => name).sort(),
    'a workflow that feeds Vite a base path can ship a white-screen package. Exactly two exist and this test holds both to the same guards. If this list changed, guard the new lane the same way (GUARD 1 + GUARD 2 + GUARD 3, run bodies copied verbatim) and add it to the lanes list above -- deliberately, not by editing this inventory until the red goes away',
  )
})

// Batch identifier (R-65): the two stock-preparation HTTP clients an operator runs from the deploy
// root. Until this pair was listed, the package carried neither (onprem-r83 included), so on site the
// install-window runbook's script path did not exist and the direct POST was the only way in.
const PULL_BATCH_OPS_SCRIPTS = Object.freeze([
  'scripts/ops/stock-preparation-pull-batch-install.mjs',
  'scripts/ops/stock-preparation-scheduled-pull.mjs',
])

// The quoted entries of a top-level bash array (`NAME=(` ... `)`), comment lines skipped. Scoped to
// the array on purpose: a path that only appears in a comment or in INSTALL.txt is not packaged.
function shellArrayEntries(script, name) {
  const text = script.replace(/\r\n/g, '\n')
  const start = text.indexOf(`\n${name}=(\n`)
  assert.ok(start > -1, `${name}=( must open a top-level array`)
  const end = text.indexOf('\n)\n', start)
  assert.ok(end > start, `${name}=( must be closed`)
  return text
    .slice(start, end)
    .split('\n')
    .map((line) => line.trim().match(/^"([^"]+)"$/))
    .filter(Boolean)
    .map((match) => match[1])
}

// Every module specifier a file names: static import/export-from, side-effect import, dynamic
// import() and require(). A script that loads code any other way is not covered by this scan.
function moduleSpecifiers(source) {
  const specifiers = []
  const patterns = [
    /^\s*(?:import|export)\s[^'"]*?\sfrom\s*['"]([^'"]+)['"]/gm,
    /^\s*import\s*['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1])
  }
  return specifiers
}

test('on-prem package lists the pull-batch install and scheduled-pull clients in build and verify (R-65)', () => {
  const built = shellArrayEntries(buildScript, 'REQUIRED_PATHS')
  const required = shellArrayEntries(verifyScript, 'required')
  for (const relativePath of PULL_BATCH_OPS_SCRIPTS) {
    assert.ok(built.includes(relativePath), `the build list must package ${relativePath}`)
    assert.ok(required.includes(relativePath), `the verifier must require ${relativePath}`)
  }
})

test('pull-batch install and scheduled-pull clients run from an extracted package with no node_modules (R-65)', () => {
  const built = shellArrayEntries(buildScript, 'REQUIRED_PATHS')
  // realpath: a symlinked temp dir (macOS /var) would make argv[1] differ from import.meta.url and
  // the scripts' entry-point check would skip main() — a silent exit 0, which the stdout checks below
  // would then catch as a failure rather than pass.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ms2-pkg-pull-batch-'))
  try {
    // Copy only what the build list packages, exactly as copy_path does (no package.json, no
    // node_modules, nothing else from the repository).
    for (const relativePath of PULL_BATCH_OPS_SCRIPTS) {
      if (!built.includes(relativePath)) continue
      const target = path.join(root, relativePath)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(repoRoot, relativePath), target)
    }
    for (let dir = root; ; dir = path.dirname(dir)) {
      assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false, 'the extracted package and its parents must have no node_modules')
      if (path.dirname(dir) === dir) break
    }

    // Static scan: node built-ins and files inside the extracted package only.
    for (const relativePath of PULL_BATCH_OPS_SCRIPTS) {
      const file = path.join(root, relativePath)
      assert.ok(fs.existsSync(file), `${relativePath} must be in the extracted package`)
      const specifiers = moduleSpecifiers(fs.readFileSync(file, 'utf8'))
      assert.ok(specifiers.length > 0, `${relativePath}: the import scan found nothing, so it is not reading this file`)
      for (const specifier of specifiers) {
        if (specifier.startsWith('node:')) continue
        assert.ok(
          specifier.startsWith('./') || specifier.startsWith('../'),
          `${relativePath} imports ${specifier}, which is neither a node: built-in nor a packaged file`,
        )
        const resolved = path.resolve(path.dirname(file), specifier)
        assert.ok(resolved.startsWith(root + path.sep), `${relativePath} imports ${specifier} from outside the package`)
        assert.ok(fs.existsSync(resolved), `${relativePath} imports ${specifier}, which the package does not carry`)
      }
    }

    // Run each one's help and usage-error paths from the package root, with no API settings in the
    // environment, so nothing can reach a network.
    const env = { ...process.env }
    for (const name of Object.keys(env)) if (name.startsWith('MS_')) delete env[name]
    const run = (relativePath, args) => spawnSync(process.execPath, [path.join(root, relativePath), ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 30000,
    })
    const [installScript, scheduledScript] = PULL_BATCH_OPS_SCRIPTS
    const bogus = '--not-a-flag-sentinel-6x9'

    const installHelp = run(installScript, ['--help'])
    assert.equal(installHelp.status, 0, installHelp.stderr)
    assert.match(installHelp.stdout, /^Usage: node scripts\/ops\/stock-preparation-pull-batch-install\.mjs --projects-file/)
    const installBare = run(installScript, [])
    assert.equal(installBare.status, 2, installBare.stderr)
    assert.match(installBare.stderr, /--projects-file is required/)
    const installBogus = run(installScript, [bogus])
    assert.equal(installBogus.status, 2, installBogus.stderr)
    assert.match(installBogus.stderr, /unrecognized argument at position 0/)
    assert.ok(!`${installBogus.stdout}${installBogus.stderr}`.includes(bogus), 'argv values are never echoed')

    const scheduledHelp = run(scheduledScript, ['--help'])
    assert.equal(scheduledHelp.status, 0, scheduledHelp.stderr)
    assert.match(scheduledHelp.stdout, /^stock-preparation-scheduled-pull\.mjs — ops-side scheduled PLM pull/)
    const scheduledBare = run(scheduledScript, [])
    assert.equal(scheduledBare.status, 1, scheduledBare.stderr)
    assert.match(scheduledBare.stderr, /missing required environment variable\(s\): MS_API/)
    const scheduledBogus = run(scheduledScript, [bogus])
    assert.equal(scheduledBogus.status, 1, scheduledBogus.stderr)
    assert.match(scheduledBogus.stderr, /unrecognized argument at position 0/)
    assert.ok(!`${scheduledBogus.stdout}${scheduledBogus.stderr}`.includes(bogus), 'argv values are never echoed')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

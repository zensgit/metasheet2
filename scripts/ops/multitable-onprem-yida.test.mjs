import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { YIDA_PUSH_FLAGS, parseEnvText } from './metasheet-r88-test-package.mjs'

const ops = path.dirname(fileURLToPath(import.meta.url))
const start = 'attendance-onprem-start-pm2.ps1'
const launcher = path.join(ops, 'multitable-onprem-deploy-launcher.ps1')
const execute = promisify(execFile)

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

// The simulated daemon merges --update-env, including any previously set flags.
// It only records the synthetic fixture keys. No real PM2 daemon is contacted.
const pm2 = `
const fs = require('node:fs')
const path = require('node:path')
const state = path.join(process.env.PM2_HOME, 'state.json')
const apps = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state)) : []
const cmd = process.argv[2]
if (cmd === 'jlist') {
  if (!fs.existsSync(state) && !process.argv.includes('--silent')) console.log('[PM2] PM2 Successfully daemonized')
  if (fs.existsSync(state + '.conflict')) apps[0].pm2_env.KEEP = 'inconsistent'
  console.log(JSON.stringify(apps))
}
else if (cmd === 'describe') process.exit(apps.length ? 0 : 1)
else if (cmd === 'delete') fs.writeFileSync(state, '[]')
else if (cmd === 'start' || cmd === 'restart') {
  const root = process.cwd()
  if (!process.argv.includes('--update-env')) process.exit(2)
  const env = { ...apps[0]?.pm2_env.env }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(INTEGRATION_YIDA_|DATABASE_URL$|METASHEET_ONPREM_ENV_FILE$|AUTH_TRUSTED_PROXY_COUNT$|KEEP$|EXTRA$|PM2_HOME$|PATH$|SYSTEMROOT$|COMSPEC$)/i.test(key)) env[key] = value
  }
  env.PM2_USAGE = 'CLI' // the real command sets it for itself, and it is merged with the rest
  if (cmd === 'start') env.unique_id = require('node:crypto').randomUUID()
  if (fs.existsSync(state + '.mutate')) env[fs.readFileSync(state + '.mutate', 'utf8')] = 'drift'
  const pid = (apps[0]?.pid ?? 100) + 1
  fs.writeFileSync(state, JSON.stringify([{ name: 'metasheet-backend', pid, pm_id: 0,
    pm2_env: { status: 'online', pm_cwd: root, pm_exec_path: path.join(root, 'packages/core-backend/dist/src/index.js'),
      restart_time: pid - 101, ...env, env } }]))
} else if (cmd !== 'save') process.exit(3)
`

test('Windows bootstrap: fresh, rollback, re-plan, upgrade and explicit off use the selected file', {
  skip: process.platform !== 'win32',
}, async t => {
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ms89-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = path.join(base, 'site')
  const file = path.join(base, 'selected file.env')
  const backup = path.join(root, 'output/yida-backup')
  const state = path.join(base, 'pm2', 'state.json')
  const ledger = path.join(base, 'pm2', 'ledger')
  const runtime = () => JSON.parse(fs.readFileSync(state))[0].pm2_env.env
  const other = path.join(root, 'docker/app.env')
  const unselected = 'DATABASE_URL=other\n'
  const original = '\uFEFFDATABASE_URL=fixture\r\n# preserved\nKEEP=yes\r\n'
  write(other, unselected)
  write(file, original)
  const zip = path.join(base, 'test.zip')
  const pkg = path.join(base, 'pkg')
  write(path.join(pkg, 'pnpm-lock.yaml'), '')
  write(path.join(pkg, 'package.json'), '{}')
  write(path.join(pkg, 'PACKAGE-METADATA.json'), '{"pnpmVersion":"9.15.9","windowsYidaPush":true}')
  write(path.join(pkg, 'ecosystem.config.cjs'), '')
  write(path.join(pkg, 'packages/core-backend/dist/src/index.js'), '')
  write(path.join(pkg, 'packages/core-backend/dist/src/db/migrate.js'), `
if (process.env.DATABASE_URL !== 'fixture') process.exit(5)
if (process.argv[2] === '--plan-upgrade') console.log('PACKAGE_MIGRATION_PLAN={"migrations":[]}')
else {
  const fs = require('node:fs')
  const ledger = require('node:path').join(process.env.PM2_HOME, 'ledger')
  if (process.argv[2] === '--ledger') {
    if (process.env.CONFLICT_AFTER_LEDGER) fs.writeFileSync(require('node:path').join(process.env.PM2_HOME, 'state.json.conflict'), '')
    const entries = fs.existsSync(ledger) ? fs.readFileSync(ledger) : ''
    console.log('MIGRATION_LEDGER_SHA256=' + require('node:crypto').createHash('sha256').update(entries).digest('hex'))
  } else if (process.argv[2] === '--apply-package-plan') fs.appendFileSync(ledger, 'committed;')
  else process.exit(6)
}
`)
  fs.mkdirSync(path.join(pkg, 'scripts/ops'), { recursive: true })
  for (const name of [start, 'multitable-onprem-apply-package.ps1', 'multitable-onprem-yida.mjs',
    'metasheet-r88-test-package.mjs', 'web-dist-retain-assets.mjs']) {
    fs.copyFileSync(path.join(ops, name), path.join(pkg, 'scripts/ops', name))
  }
  const bin = path.join(base, 'nodejs')
  write(path.join(bin, 'pm2.cjs'), pm2)
  write(path.join(bin, 'pm2.cmd'), '@"' + process.execPath + '" "%~dp0pm2.cjs" %*\r\n')
  write(path.join(bin, 'corepack.cmd'), [
    '@echo off',
    'if "%~1"=="prepare" exit /b 0',
    'if "%~2"=="--version" echo 9.15.9',
    'if "%~2"=="install" mkdir node_modules\\.bin',
    'if "%~2"=="install" copy "%~dp0pm2.*" node_modules\\.bin >nul',
    'exit /b 0',
  ].join('\r\n'))
  const requests = []
  const server = createServer((request, response) => {
    requests.push([request.method, request.url])
    response.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const env = { ProgramFiles: base, APPDATA: base, USERPROFILE: base, PM2_HOME: path.join(base, 'pm2'),
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
    TEMP: base, TMP: base, PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(';'),
    FIXTURE_PKG: pkg, FIXTURE_ZIP: zip }
  const powershell = process.env.ONPREM_PM2_TEST_SHELL || path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const shell = (...args) => execute(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args],
    { cwd: base, windowsHide: true, timeout: 180000, env })
  await shell('-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem\n[IO.Compression.ZipFile]::CreateFromDirectory($env:FIXTURE_PKG,$env:FIXTURE_ZIP)')
  const site = ['-RootDir', root, '-EnvFile', file]
  const deploy = (plan, ...extra) => shell('-File', launcher, ...site, '-PackageArchive', zip, '-BackendPort',
    String(server.address().port), '-StagingRoot', path.join(base, 'stage'), '-MigrationPlan', path.join(base, plan), ...extra)
  const writeback = 'INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED'
  const reconcile = 'INTEGRATION_YIDA_RECONCILE_READ_ENABLED'
  const rotation = 'INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED'
  assert.ok(!YIDA_PUSH_FLAGS.includes(rotation))
  const otherSettings = () => Object.fromEntries(Object.entries(runtime()).filter(([key]) =>
    key !== 'unique_id' && key !== 'PM2_USAGE' && !YIDA_PUSH_FLAGS.includes(key)))
  const verify = value => {
    const config = parseEnvText(fs.readFileSync(file, 'utf8'))
    const running = runtime()
    for (const key of YIDA_PUSH_FLAGS) {
      assert.equal(config[key], value)
      assert.equal(running[key], value)
    }
    assert.equal(running.EXTRA, undefined)
    assert.equal(running.METASHEET_ONPREM_ENV_FILE, file)
    assert.equal(fs.readFileSync(other, 'utf8'), unselected)
    assert.deepEqual(requests.splice(0), [['GET', '/health'], ['GET', '/api/plugins']])
  }
  await deploy('first', '-PlanMigrations')
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.equal(fs.existsSync(backup), false)
  await deploy('first')
  verify('true')
  assert.equal(runtime().KEEP, 'yes')
  // The running backend can have values different from the selected file.
  // Neither the file nor the operator's terminal may replace them.
  const originalApp = JSON.parse(fs.readFileSync(state))
  for (const view of [originalApp[0].pm2_env, originalApp[0].pm2_env.env]) {
    view.KEEP = 'running'
    view[writeback] = 'false'
  }
  fs.writeFileSync(state, JSON.stringify(originalApp))
  const baseline = otherSettings()
  Object.assign(env, { [writeback]: 'true', [reconcile]: 'true', [rotation]: 'true', EXTRA: 'terminal-only' })
  const [id] = fs.readdirSync(backup)
  assert.equal(fs.readFileSync(path.join(backup, id, 'app.env'), 'utf8'), original)
  const undo = (...args) => shell('-File', path.join(root, 'scripts/ops', start), ...site, '-RollbackYidaPush', id, ...args)
  const enabled = fs.readFileSync(file, 'utf8')
  assert.ok(enabled.startsWith(original))
  const bound = fs.readFileSync(state, 'utf8')
  const conflict = JSON.parse(bound)
  conflict[0].pm2_env.KEEP = 'inconsistent'
  const conflictingState = JSON.stringify(conflict)
  fs.writeFileSync(state, conflictingState)
  for (const args of [['-DryRun'], []]) {
    await assert.rejects(undo(...args), /PACKAGE_PM2_CONFIG_MISMATCH/)
    assert.equal(fs.readFileSync(file, 'utf8'), enabled)
    assert.equal(fs.readFileSync(state, 'utf8'), conflictingState)
  }
  const drift = JSON.parse(bound)
  drift[0].pm2_env.env.METASHEET_ONPREM_ENV_FILE = other
  drift[0].pm2_env.METASHEET_ONPREM_ENV_FILE = other
  const changed = JSON.stringify(drift)
  fs.writeFileSync(state, changed)
  await assert.rejects(undo(), /PACKAGE_PM2_CONFIG_MISMATCH/)
  assert.equal(fs.readFileSync(state, 'utf8'), changed)
  assert.equal(fs.readFileSync(file, 'utf8'), enabled)
  fs.writeFileSync(state, bound)
  await undo('-DryRun')
  assert.equal(fs.readFileSync(file, 'utf8'), enabled)
  const initialId = runtime().unique_id
  await undo()
  assert.equal(runtime().unique_id, initialId)
  assert.deepEqual(otherSettings(), baseline)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  for (const key of YIDA_PUSH_FLAGS) assert.equal(runtime()[key], 'false')
  // PM2 generates a fresh unique_id only when the old definition is retired.
  const legacy = JSON.parse(fs.readFileSync(state))
  for (const view of [legacy[0].pm2_env, legacy[0].pm2_env.env]) {
    view.METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED = 'false'
  }
  fs.writeFileSync(state, JSON.stringify(legacy))
  const beforeUpgrade = fs.readFileSync(state, 'utf8')
  const conflictMarker = state + '.conflict'
  const beforeLedger = fs.readFileSync(ledger, 'utf8')
  const beforeBackups = fs.readdirSync(backup)
  // Also try a valid plan prepared before the PM2 views started disagreeing.
  await deploy('second', '-PlanMigrations')
  const checkBlocked = async (...args) => {
    await assert.rejects(deploy(...args), error => {
      assert.match(error.stdout, /PACKAGE_PM2_CONFIG_MISMATCH: PM2 views disagree on KEEP/)
      assert.doesNotMatch(error.stdout, /PACKAGE_MIGRATION_RECOVERY_REQUIRED/)
      return true
    })
    assert.equal(fs.existsSync(path.join(base, 'blocked')), false)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    assert.equal(fs.readFileSync(state, 'utf8'), beforeUpgrade)
    assert.equal(fs.readFileSync(ledger, 'utf8'), beforeLedger)
    assert.deepEqual(fs.readdirSync(backup), beforeBackups)
  }
  fs.writeFileSync(conflictMarker, '')
  await checkBlocked('blocked', '-PlanMigrations')
  await checkBlocked('second')
  fs.unlinkSync(conflictMarker)
  // A conflict appearing during ledger inspection must stop the commit too.
  env.CONFLICT_AFTER_LEDGER = '1'
  await checkBlocked('second')
  delete env.CONFLICT_AFTER_LEDGER
  fs.unlinkSync(conflictMarker)
  await deploy('second')
  assert.equal(fs.readFileSync(ledger, 'utf8'), beforeLedger + 'committed;')
  assert.notEqual(runtime().unique_id, initialId)
  assert.equal(runtime().METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED, undefined)
  assert.deepEqual(otherSettings(), baseline)
  verify('true')
  // A previously enabled independent switch must also survive an explicit off.
  // This time the backend was started by a scheduled task: pm2-runtime does not set the mark of the pm2 command.
  const active = JSON.parse(fs.readFileSync(state))
  for (const view of [active[0].pm2_env, active[0].pm2_env.env]) {
    view[reconcile] = 'true'
    delete view.PM2_USAGE
  }
  fs.writeFileSync(state, JSON.stringify(active))
  env[reconcile] = 'false'
  const beforeOff = otherSettings()
  await deploy('third', '-PlanMigrations', '-NoYidaPush')
  await deploy('third', '-NoYidaPush')
  assert.equal(runtime().PM2_USAGE, 'CLI')
  assert.deepEqual(otherSettings(), beforeOff)
  verify('false')
  // PM2 ignoring or altering a non-switch setting must not be saved as a success.
  const beforeDrift = fs.readFileSync(state)
  const startup = path.join(root, 'scripts/ops', start)
  const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  for (const [activation, name] of [['upgrade', 'KEEP'], ['rollback', 'KEEP'], ['upgrade', 'KEYS']]) {
    fs.writeFileSync(state + '.mutate', name)
    await assert.rejects(shell('-File', startup, ...site, '-VerifyStartedConfig', '-YidaActivation', activation,
      '-ExpectedEnvHash', hash), error => {
      // The console wraps long lines. The message names the setting and keeps its value to itself.
      const said = error.stderr.replace(/\s/g, '')
      assert.match(said, new RegExp(`PACKAGE_PM2_CONFIG_MISMATCH:\\w+:${name}`))
      assert.doesNotMatch(said, /drift/)
      assert.doesNotMatch(error.stdout, /pm2 service is ready/)
      return true
    })
    fs.writeFileSync(state, beforeDrift)
  }
  fs.unlinkSync(state + '.mutate')
  delete env[writeback]
  delete env[reconcile]
  delete env.EXTRA
  const disabled = fs.readFileSync(file, 'utf8')
  await shell('-File', path.join(root, 'scripts/ops', start), ...site)
  assert.equal(fs.readFileSync(file, 'utf8'), disabled)
  for (const key of YIDA_PUSH_FLAGS) assert.equal(runtime()[key], 'false')
  // A sign-in setting edited in the file stops the upgrade until the backend has taken it.
  const edited = disabled + 'AUTH_TRUSTED_PROXY_COUNT=2\r\n'
  fs.writeFileSync(file, edited)
  const beforeEdit = fs.readFileSync(state, 'utf8')
  await assert.rejects(deploy('fourth', '-PlanMigrations', '-NoYidaPush'), error => {
    assert.match((error.stdout + error.stderr).replace(/\s+/g, ''), /PACKAGE_PM2_CONFIG_MISMATCH:AUTH_TRUSTED_PROXY_COUNT/)
    return true
  })
  assert.equal(fs.existsSync(path.join(base, 'fourth')), false)
  assert.equal(fs.readFileSync(file, 'utf8'), edited)
  assert.equal(fs.readFileSync(state, 'utf8'), beforeEdit)
  await shell('-File', path.join(root, 'scripts/ops', start), ...site)
  assert.equal(runtime().AUTH_TRUSTED_PROXY_COUNT, '2')
  await deploy('fourth', '-PlanMigrations', '-NoYidaPush')
})

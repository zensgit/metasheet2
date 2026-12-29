import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
const startScriptPath = path.join(repoRoot, 'scripts/ops/attendance-onprem-start-pm2.ps1')
const requestedShell = process.env.ONPREM_PM2_TEST_SHELL || 'powershell.exe'
const readyPattern = /\[attendance-onprem-start-pm2\] pm2 service is ready: metasheet-backend/
const retiredSensitiveKeys = [
  'METASHEET_C6_TEST_FAILURE_INJECTION_ENABLED',
  'INTEGRATION_CORE_C6_TEST_FAILURE_INJECTION_JSON',
]
const TEST_TIMEOUT_MS = 60_000

function isWindowsPowershell(shellPath) {
  return /(^|[\\/])powershell(\.exe)?$/i.test(shellPath)
}

function locateWhereExe() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  return path.join(systemRoot, 'System32', 'where.exe')
}

function shellProbe(command) {
  const probe = spawnSync(command, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  })
  return !probe.error && probe.status === 0
}

function resolveSelectedShell(name) {
  if (process.platform !== 'win32') {
    return { requested: name, resolved: null, error: 'native-process PM2 startup tests require Windows' }
  }
  if (path.isAbsolute(name)) {
    if (fs.existsSync(name) || shellProbe(name)) {
      return { requested: name, resolved: name, error: null }
    }
    return { requested: name, resolved: null, error: `selected shell is missing: ${name}` }
  }
  const whereExe = locateWhereExe()
  if (fs.existsSync(whereExe)) {
    const located = spawnSync(whereExe, [name], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
    if (located.status === 0) {
      const first = String(located.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean)
      // WindowsApps execution aliases can fail fs.existsSync while still being spawnable.
      if (first && (fs.existsSync(first) || shellProbe(first) || shellProbe(name))) {
        return { requested: name, resolved: fs.existsSync(first) ? first : name, error: null }
      }
    }
  }
  if (shellProbe(name)) {
    return { requested: name, resolved: name, error: null }
  }
  if (/^(powershell)(\.exe)?$/i.test(name)) {
    const wellKnown = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    )
    if (fs.existsSync(wellKnown)) {
      return { requested: name, resolved: wellKnown, error: null }
    }
  }
  return { requested: name, resolved: null, error: `selected shell is missing: ${name}` }
}

const selectedShell = resolveSelectedShell(requestedShell)
const shellLabel = path.basename(selectedShell.resolved || requestedShell)

function requireSelectedShell() {
  assert.equal(process.platform, 'win32', 'native-process PM2 startup tests require Windows')
  assert.ok(
    selectedShell.resolved,
    selectedShell.error || `selected shell is missing: ${requestedShell}`,
  )
  return selectedShell.resolved
}

function writeUtf8(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, contents)
}

function nativeFailure(message) {
  return { stdout: '', stderr: `${message}\n`, exitCode: 1 }
}

function nativeOk(stdout = '') {
  return { stdout, stderr: '', exitCode: 0 }
}

function matchingApp(root, extraPm2Env = {}) {
  return [
    {
      name: 'metasheet-backend',
      pm2_env: {
        pm_exec_path: path.join(root, 'packages', 'core-backend', 'dist', 'src', 'index.js'),
        pm_cwd: root,
        ...extraPm2Env,
      },
    },
  ]
}

function defaultCommands() {
  return {
    jlist: nativeOk('[]\n'),
    describe: nativeOk(''),
    start: nativeOk(''),
    restart: nativeOk(''),
    delete: nativeOk(''),
    save: nativeOk(''),
  }
}

function writeFakeConfig(fixture, commandOverrides = {}) {
  const commands = { ...defaultCommands(), ...commandOverrides }
  writeUtf8(
    path.join(fixture.root, 'node_modules', '.bin', 'pm2-fake.config.json'),
    `${JSON.stringify({ logPath: fixture.logPath, commands }, null, 2)}\n`,
  )
}

function createFixture(t, commandOverrides = {}) {
  const tempRoot = fs.realpathSync.native(os.tmpdir())
  const root = fs.mkdtempSync(path.join(tempRoot, 'onprem-pm2-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
  })

  const binDir = path.join(root, 'node_modules', '.bin')
  const logPath = path.join(root, 'pm2-invocations.jsonl')
  const fakeModulePath = path.join(binDir, 'pm2-fake.mjs')
  const cmdPath = path.join(binDir, 'pm2.cmd')

  writeUtf8(
    path.join(root, 'app.env'),
    [
      '# synthetic fixture; retired sensitive keys are intentionally absent',
      'NODE_ENV=production',
      'ATTENDANCE_ONPREM_PM2_FIXTURE=1',
      '',
    ].join('\n'),
  )
  writeUtf8(path.join(root, 'ecosystem.config.cjs'), 'module.exports = { apps: [] }\n')
  writeUtf8(path.join(root, 'packages/core-backend/dist/src/index.js'), 'export {}\n')

  const fixture = {
    root,
    logPath,
    userProfile: path.join(root, 'user-profile'),
    pm2Home: path.join(root, 'pm2-home'),
    tempDir: path.join(root, 'tmp'),
  }
  writeFakeConfig(fixture, commandOverrides)

  writeUtf8(
    fakeModulePath,
    `${[
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "import { fileURLToPath } from 'node:url'",
      'const config = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), \'pm2-fake.config.json\'), \'utf8\'))',
      'const args = process.argv.slice(2)',
      "const verb = String(args[0] || '').toLowerCase()",
      'fs.appendFileSync(config.logPath, `${JSON.stringify({ verb, args })}\\n`)',
      "const spec = config.commands[verb] || { stdout: '', stderr: `unknown pm2 verb ${verb}\\n`, exitCode: 2 }",
      'if (spec.stdout) process.stdout.write(spec.stdout)',
      'if (spec.stderr) process.stderr.write(spec.stderr)',
      "if (spec.removeCommand) fs.unlinkSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'pm2.cmd'))",
      'process.exit(spec.exitCode ?? 0)',
      '',
    ].join('\n')}`,
  )

  writeUtf8(
    cmdPath,
    `@echo off\r\n"${process.execPath}" "%~dp0pm2-fake.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n`,
  )

  return fixture
}

function readInvocations(logPath) {
  if (!fs.existsSync(logPath)) return []
  return fs.readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function verbsOf(invocations) {
  return invocations.map((entry) => entry.verb)
}

function combinedOutput(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`
}

function runStartPm2(fixture, args = [], scriptPath = startScriptPath) {
  const shell = requireSelectedShell()
  const env = { ...process.env }
  if (isWindowsPowershell(shell)) {
    delete env.PSModulePath
  }
  env.PM2_HOME = fixture.pm2Home
  env.USERPROFILE = fixture.userProfile
  env.HOME = fixture.userProfile
  env.TEMP = fixture.tempDir
  env.TMP = fixture.tempDir
  fs.mkdirSync(fixture.userProfile, { recursive: true })
  fs.mkdirSync(fixture.pm2Home, { recursive: true })
  fs.mkdirSync(fixture.tempDir, { recursive: true })

  const result = spawnSync(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-RootDir',
      fixture.root,
      ...args,
    ],
    {
      cwd: fixture.root,
      env,
      encoding: 'utf8',
      timeout: TEST_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    },
  )

  if (result.error && result.error.code === 'ENOENT') {
    assert.fail(`selected shell is missing: ${shell}`)
  }
  assert.ifError(result.error)

  const invocations = readInvocations(fixture.logPath)
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    output: combinedOutput(result),
    invocations,
    verbs: verbsOf(invocations),
  }
}

test(`${shellLabel}: upgrade and restart agree on the chosen app.env and all seven YiDa settings`, (t) => {
  const fixture = createFixture(t)
  const selected = path.join(fixture.root, 'approved.env')
  const flags = [
    'OWNER_SEND', 'MULTI_TARGET', 'SHEET_SOURCE', 'CONNECTION_TEST',
    'FORM_FIELDS_READ', 'SAVED_CONNECTIONS', 'SETUP_DRAFTS',
  ].map((name) => `INTEGRATION_YIDA_${name}_ENABLED`)
  const settings = Object.fromEntries(flags.map((key, index) => [key, index % 2 ? 'TRUE' : 'true']))
  settings.DATABASE_URL = 'postgresql://dummy@127.0.0.1/approved'
  const toEnv = (values) => Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n')
  writeUtf8(selected, toEnv(settings))
  writeUtf8(path.join(fixture.root, 'app.env'), toEnv({ ...settings, DATABASE_URL: 'postgresql://dummy@127.0.0.1/root-other' }))
  writeUtf8(path.join(fixture.root, 'docker', 'app.env'), toEnv({ ...settings, DATABASE_URL: 'postgresql://dummy@127.0.0.1/docker-other' }))
  const pm2Env = { ...settings, username: 'pm2-user', USERNAME: 'windows-user',
    env: { ...settings, METASHEET_ONPREM_ENV_FILE: selected }, status: 'online' }
  const running = matchingApp(fixture.root, pm2Env).map((app) => ({ ...app, pid: 1234 }))
  writeFakeConfig(fixture, { jlist: nativeOk(JSON.stringify(running)) })

  let result = runStartPm2(fixture, ['-VerifyUpgradeConfig'])
  assert.notEqual(result.status, 0)
  assert.match(combinedOutput(result), /PACKAGE_PM2_CONFIG_MISMATCH: DATABASE_URL/)
  assert.doesNotMatch(combinedOutput(result), /postgresql:\/\//)
  assert.deepEqual(verbsOf(readInvocations(fixture.logPath)), ['jlist'])

  result = runStartPm2(fixture, ['-EnvFile', selected, '-VerifyUpgradeConfig', '-ReadUpgradeBackendPid'])
  assert.equal(result.status, 0, combinedOutput(result))
  assert.match(combinedOutput(result), /^1234\r?$/m)
  result = runStartPm2(fixture, ['-EnvFile', selected, '-VerifyStartedConfig'])
  assert.equal(result.status, 0, combinedOutput(result))
  assert.deepEqual(verbsOf(readInvocations(fixture.logPath)), ['jlist', 'jlist', 'jlist', 'restart', 'jlist', 'save'])

  writeFakeConfig(fixture, { jlist: nativeOk(JSON.stringify(matchingApp(fixture.root, {
    ...pm2Env, env: { ...settings, [flags.at(-1)]: 'false' },
  }))) })
  result = runStartPm2(fixture, ['-EnvFile', selected, '-VerifyUpgradeConfig'])
  assert.notEqual(result.status, 0)
  assert.match(combinedOutput(result), /PACKAGE_PM2_CONFIG_MISMATCH: INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED/)
})

function assertReady(run) {
  assert.equal(run.status, 0, run.output)
  assert.match(run.output, readyPattern)
}

function assertFailedWithoutReady(run) {
  assert.notEqual(run.status, 0, run.output)
  assert.notEqual(run.status, null, 'startup script timed out')
  assert.doesNotMatch(run.output, readyPattern)
}

test('Windows CI keeps both Node 20 check names and adds one PM2-only Node 24 run', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/windows-pm2-startup.yml'), 'utf8')
  const [job, ...steps] = workflow.split(/^      - name: /m)
  assert.ok(job.includes('name: PM2 startup (${{ matrix.shell }})${{ matrix.suffix }}'))
  assert.match(job, /shell: \[powershell\.exe, pwsh\.exe\]\s+node: \[20\.x\]/)
  assert.match(job, /include:\s+- shell: powershell\.exe\s+node: 24\.x\s+suffix: ' \(Node 24\)'\s+steps:\s*$/)
  assert.ok(steps.find(step => step.includes('actions/setup-node@'))?.includes('node-version: ${{ matrix.node }}'))
  const startup = steps.find(step => step.includes('attendance-onprem-start-pm2.test.mjs'))
  assert.ok(startup?.includes('ONPREM_PM2_TEST_SHELL: ${{ matrix.shell }}'))
  assert.ok(startup.includes('scripts/ops/ecosystem-env-loader.test.mjs'))
  assert.doesNotMatch(startup, /^\s*if:/m)
  for (const step of steps.filter(step => step !== startup && step.includes('scripts/ops/'))) {
    assert.match(step, /^\s*if: .*matrix\.node == '20\.x'/m)
  }
})

test(`${shellLabel}: Windows-only selected shell must exist`, () => {
  assert.equal(
    process.platform,
    'win32',
    'native-process PM2 startup tests require Windows',
  )
  assert.ok(
    selectedShell.resolved,
    selectedShell.error || `selected shell is missing: ${requestedShell}`,
  )
  assert.equal(
    fs.existsSync(selectedShell.resolved) || shellProbe(selectedShell.resolved),
    true,
    `selected shell is missing: ${requestedShell}`,
  )
})

test(`${shellLabel}: missing selected shell fails explicitly`, () => {
  assert.equal(
    process.platform,
    'win32',
    'native-process PM2 startup tests require Windows',
  )
  const missingName = 'onprem-pm2-missing-shell-grok-20261119.exe'
  const missing = resolveSelectedShell(missingName)
  assert.equal(missing.resolved, null)
  assert.equal(missing.error, `selected shell is missing: ${missingName}`)
})

test(`${shellLabel}: cold empty jlist plus native describe stderr exit 1 proceeds to start and save`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t, {
    jlist: nativeOk('[]\n'),
    describe: nativeFailure('[PM2][WARN] metasheet-backend doesn\'t exist'),
  })
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'describe', 'start', 'save'])
  const start = run.invocations.find((entry) => entry.verb === 'start')
  assert.ok(start.args.includes('--update-env'))
  assert.ok(start.args.includes('--only'))
  assert.ok(start.args.includes('metasheet-backend'))
})

test(`${shellLabel}: stderr from jlist nonzero reaches describe fallback then start and save`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t, {
    jlist: nativeFailure('[PM2][ERROR] daemon inspect failed'),
    describe: nativeFailure('[PM2][WARN] metasheet-backend doesn\'t exist'),
  })
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'describe', 'start', 'save'])
})

test(`${shellLabel}: a disappearing resolved PM2 command fails without a mutation`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t, {
    jlist: { ...nativeOk('[]\n'), removeCommand: true },
  })
  const run = runStartPm2(fixture)
  assertFailedWithoutReady(run)
  assert.deepEqual(run.verbs, ['jlist'])
  assert.equal(fs.existsSync(path.join(fixture.root, 'node_modules', '.bin', 'pm2.cmd')), false)
})

test(`${shellLabel}: start native nonzero with stderr fails and never emits ready or save`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root, { pm_cwd: path.join(fixture.root, 'stale-cwd') }))}\n`),
    start: nativeFailure('[PM2][ERROR] start failed'),
  })
  const run = runStartPm2(fixture)
  assertFailedWithoutReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'delete', 'start'])
  assert.ok(!run.verbs.includes('save'))
})

test(`${shellLabel}: restart native nonzero with stderr fails and never emits ready or save`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root))}\n`),
    restart: nativeFailure('[PM2][ERROR] restart failed'),
  })
  const run = runStartPm2(fixture)
  assertFailedWithoutReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'restart'])
  assert.ok(!run.verbs.includes('save'))
})

test(`${shellLabel}: delete native nonzero with stderr fails and never emits ready, start, or save`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root, { pm_cwd: path.join(fixture.root, 'stale-cwd') }))}\n`),
    delete: nativeFailure('[PM2][ERROR] delete failed'),
  })
  const run = runStartPm2(fixture)
  assertFailedWithoutReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'delete'])
  assert.ok(!run.verbs.includes('start'))
  assert.ok(!run.verbs.includes('save'))
})

test(`${shellLabel}: save native nonzero with stderr fails after mutation and never emits ready`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root))}\n`),
    save: nativeFailure('[PM2][ERROR] save failed'),
  })
  const run = runStartPm2(fixture)
  assertFailedWithoutReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'restart', 'save'])
})

test(`${shellLabel}: valid script and cwd restarts then saves`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root))}\n`),
  })
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'restart', 'save'])
  const restart = run.invocations.find((entry) => entry.verb === 'restart')
  assert.ok(restart.args.includes('--update-env'))
  assert.ok(!run.verbs.includes('delete'))
  assert.ok(!run.verbs.includes('start'))
})

test(`${shellLabel}: stale cwd re-creates via delete then start and save`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root, { pm_cwd: path.join(fixture.root, 'stale-cwd') }))}\n`),
  })
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'delete', 'start', 'save'])
  assert.ok(!run.verbs.includes('restart'))
})

test(`${shellLabel}: retired sensitive keys absent from synthetic app.env force delete then start`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, {
    jlist: nativeOk(`${JSON.stringify(matchingApp(fixture.root, { [retiredSensitiveKeys[0]]: '1' }))}\n`),
  })
  const envText = fs.readFileSync(path.join(fixture.root, 'app.env'), 'utf8')
  for (const key of retiredSensitiveKeys) {
    assert.equal(envText.includes(key), false, 'synthetic app.env must not contain retired keys')
  }
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'delete', 'start', 'save'])
  assert.match(run.output, /deleting pm2 app definition for metasheet-backend to retire sensitive\/test-only env keys/)
  assert.ok(!run.verbs.includes('restart'))
})

// PowerShell wraps long errors at the console width and can add colour codes.
function assertListRefused(run, reason) {
  assertFailedWithoutReady(run)
  const plain = run.output.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, '')
  assert.ok(plain.includes(`PACKAGE_PM2_CONFIG_UNVERIFIED:${reason}`), run.output)
  assert.deepEqual(run.invocations.map((entry) => entry.args), [['jlist', '--silent']])
}

test(`${shellLabel}: an unreadable jlist reports a parse failure and never replaces the app`, { timeout: TEST_TIMEOUT_MS * 5 }, (t) => {
  const fixture = createFixture(t)
  const lists = [
    // PowerShell 7 alone reads both truncated lists as complete.
    '[{"name":"metasheet-backend","pm2_env":{"DATABASE_URL":"synthetic-secret"',
    '[{"name":"another-app","pm2_env":{"DATABASE_URL":"synthetic-secret"}}',
    '[{"name":"metasheet-backend","pm2_env":{"DATABASE_URL":"synthetic-sec',
    '{"name":"synthetic-secret"}',
    '',
  ]
  for (const stdout of lists) {
    fs.rmSync(fixture.logPath, { force: true })
    writeFakeConfig(fixture, { jlist: nativeOk(stdout) })
    const run = runStartPm2(fixture)
    assertListRefused(run, 'PM2listparsefailed')
    assert.doesNotMatch(run.output, /synthetic-sec/)
  }
})

test(`${shellLabel}: a Node warning on stderr does not make a valid PM2 list unreadable`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t)
  writeFakeConfig(fixture, { jlist: nativeOk(JSON.stringify(matchingApp(fixture.root))) })
  writeUtf8(path.join(fixture.root, 'noisy.cjs'), "process.stderr.write('synthetic node warning\\n')\n")
  writeUtf8(path.join(fixture.root, 'app.env'), 'NODE_ENV=production\nNODE_OPTIONS=--require ./noisy.cjs\n')
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'restart', 'save'])
})

test(`${shellLabel}: a failed jlist with an app that describe reports still deletes it and starts it again`, { timeout: TEST_TIMEOUT_MS }, (t) => {
  const fixture = createFixture(t, {
    jlist: nativeFailure('[PM2][ERROR] daemon inspect failed'),
    describe: nativeOk(''),
  })
  const run = runStartPm2(fixture)
  assertReady(run)
  assert.deepEqual(run.verbs, ['jlist', 'describe', 'delete', 'start', 'save'])
  assert.match(run.output, /deleting existing pm2 app definition to retire sensitive\/test-only env keys/)
})

const startupModes = [[], ['-VerifyUpgradeConfig'], ['-VerifyStartedConfig']]

function caseVariantFixture(t, top, nested) {
  const fixture = createFixture(t)
  const selected = path.join(fixture.root, 'app.env')
  writeUtf8(selected, 'DATABASE_URL=synthetic\n')
  const shared = { DATABASE_URL: 'synthetic', METASHEET_ONPREM_ENV_FILE: selected }
  const apps = matchingApp(fixture.root, { ...shared, ...top, status: 'online', env: { ...shared, ...nested } })
  // Another app on the same host must not decide whether this one can start.
  apps.unshift({ name: 'unrelated', pm2_env: { SYSTEMDRIVE: 'other-1', SystemDrive: 'other-2' } })
  writeFakeConfig(fixture, { jlist: nativeOk(JSON.stringify(apps)) })
  return fixture
}

function assertRestartsInPlace(fixture, scriptPath = startScriptPath) {
  const expected = [['jlist', 'restart', 'save'], ['jlist'], ['jlist', 'restart', 'jlist', 'save']]
  for (const [index, args] of startupModes.entries()) {
    fs.rmSync(fixture.logPath, { force: true })
    const run = runStartPm2(fixture, args, scriptPath)
    assert.equal(run.status, 0, run.output)
    assert.deepEqual(run.verbs, expected[index])
  }
}

test(`${shellLabel}: SYSTEMDRIVE and SystemDrive with the same value are merged and the app restarts in place`, { timeout: TEST_TIMEOUT_MS * 3 }, (t) => {
  const same = { SYSTEMDRIVE: 'C:', SystemDrive: 'C:', username: 'pm2-user', USERNAME: 'windows-user' }
  const fixture = caseVariantFixture(t, same, { SystemDrive: 'C:', SYSTEMDRIVE: 'C:', Path: 'p', PATH: 'p' })
  assertRestartsInPlace(fixture)
})

test(`${shellLabel}: Chinese values in the PM2 list are readable on a code page 936 console`, { timeout: TEST_TIMEOUT_MS * 9 }, (t) => {
  // One and three characters break the JSON under 936; two only garble it.
  for (const NOTE of ['\u738b', '\u738b\u5c0f', '\u738b\u5c0f\u660e']) {
    const fixture = caseVariantFixture(t, { NOTE, SYSTEMDRIVE: 'C:', SystemDrive: 'C:' }, { NOTE })
    const wrapper = path.join(fixture.root, 'console-936.ps1')
    writeUtf8(wrapper, `param([string]$RootDir, [switch]$VerifyUpgradeConfig, [switch]$VerifyStartedConfig)
[Console]::OutputEncoding = [System.Text.Encoding]::GetEncoding(936)
& '${startScriptPath.replaceAll("'", "''")}' @PSBoundParameters
if ([Console]::OutputEncoding.CodePage -ne 936) { throw 'the console encoding was not restored' }
`)
    assertRestartsInPlace(fixture, wrapper)
  }
})

test(`${shellLabel}: PATH, TEMP and TMP left by Git Bash with other values do not block the app`, { timeout: TEST_TIMEOUT_MS * 3 }, (t) => {
  const mixed = { Path: 'windows', PATH: 'git-bash', Temp: 'a', TEMP: 'b', Tmp: 'a', TMP: 'b' }
  assertRestartsInPlace(caseVariantFixture(t, mixed, mixed))
})

test(`${shellLabel}: the PATH kept from case variants is the one Node passes to the app`, { timeout: TEST_TIMEOUT_MS * 2 }, (t) => {
  const fixture = createFixture(t)
  const listPath = path.join(fixture.root, 'list.json')
  const probePath = path.join(fixture.root, 'probe.ps1')
  writeUtf8(probePath, `param($Script, $List)
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Script, [ref]$null, [ref]$null)
$function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'ConvertFrom-Pm2List' }, $true)
. ([scriptblock]::Create($function.Extent.Text))
$app = ConvertFrom-Pm2List -Json ([IO.File]::ReadAllText($List)) -AppName 'metasheet-backend'
Write-Output "kept=$($app.pm2_env.PATH),$($app.pm2_env.env.PATH)"
`)
  const shell = requireSelectedShell()
  const env = { ...process.env }
  if (isWindowsPowershell(shell)) delete env.PSModulePath
  for (const variants of [{ Path: 'windows', PATH: 'git-bash' }, { PATH: 'git-bash', Path: 'windows' }]) {
    // The same rule, observed from Node itself rather than restated here.
    const child = spawnSync(process.execPath, ['-p', 'process.env.PATH'], { env: { SystemRoot: process.env.SystemRoot, ...variants }, encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    writeUtf8(listPath, JSON.stringify([{ name: 'metasheet-backend', pm2_env: { ...variants, env: variants } }]))
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', probePath, startScriptPath, listPath], { env, encoding: 'utf8', timeout: TEST_TIMEOUT_MS, windowsHide: true })
    assert.equal(result.status, 0, combinedOutput(result))
    assert.equal(result.stdout.trim(), `kept=${child.stdout.trim()},${child.stdout.trim()}`)
  }
})

test(`${shellLabel}: SYSTEMDRIVE and SystemDrive with different values stop before any PM2 change`, { timeout: TEST_TIMEOUT_MS * 6 }, (t) => {
  const different = { SYSTEMDRIVE: 'synthetic-first', SystemDrive: 'synthetic-second' }
  for (const views of [[different, {}], [{}, different]]) {
    const fixture = caseVariantFixture(t, ...views)
    for (const args of startupModes) {
      fs.rmSync(fixture.logPath, { force: true })
      const run = runStartPm2(fixture, args)
      assertListRefused(run, 'PM2settingsconflict(namesthatdifferonlyincasecannotbemerged:SYSTEMDRIVE)')
      const steps = run.output.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, '')
      for (const step of ["underthesameaccount,run'pm2deletemetasheet-backend'", 'node_modules\\.bin\\pm2.cmd', 'thesame-RootDirand-EnvFile']) {
        assert.ok(steps.includes(step), run.output)
      }
      assert.doesNotMatch(run.output, /synthetic-(first|second)/)
    }
  }
})

test('a config-only root can plan without PM2, an installed offline backend cannot', t => {
  const fixture = createFixture(t)
  const args = ['-VerifyUpgradeConfig']
  writeUtf8(path.join(fixture.root, 'app.env'), 'DATABASE_URL=synthetic\n')
  const installed = runStartPm2(fixture, args)
  assertFailedWithoutReady(installed)
  assert.match(installed.output, /PACKAGE_PM2_CONFIG_UNVERIFIED/)
  assert.deepEqual(installed.verbs, ['jlist'])

  // Do not fall through to a real global PM2 on a Windows development machine.
  const fresh = path.join(fixture.root, 'fresh')
  writeUtf8(path.join(fresh, 'docker', 'app.env'), 'DATABASE_URL=synthetic\n')
  const wrapper = path.join(fresh, 'missing-pm2.ps1')
  fs.copyFileSync(startScriptPath, path.join(fresh, 'start.ps1'))
  writeUtf8(wrapper, `param([string]$RootDir, [switch]$VerifyUpgradeConfig)
function Get-Command {
  [CmdletBinding()] param([string]$Name)
  if ($Name -ne 'pm2') { throw 'unexpected command' }
  Write-Host 'fixture PM2 absent'
  Write-Error 'pm2 not installed'
}
& (Join-Path $PSScriptRoot 'start.ps1') @PSBoundParameters
`)
  fs.rmSync(fixture.logPath)
  const result = runStartPm2({ ...fixture, root: fresh }, args, wrapper)
  assert.equal(result.status, 0, result.output)
  assert.match(result.output, /fixture PM2 absent/)
  assert.deepEqual(result.verbs, [])
})

test('fresh plans check the PM2 list and verified starts never replace a different installation', t => {
  const fixture = createFixture(t)
  const entry = path.join(fixture.root, 'packages/core-backend/dist/src/index.js')
  fs.rmSync(entry)
  writeUtf8(path.join(fixture.root, 'app.env'), 'DATABASE_URL=synthetic\n')
  const inspect = (jlist, mode = '-VerifyUpgradeConfig') => {
    fs.rmSync(fixture.logPath, { force: true })
    writeFakeConfig(fixture, { jlist })
    return runStartPm2(fixture, [mode])
  }
  for (const apps of [[], [{ name: 'unrelated' }]]) {
    const result = inspect(nativeOk(JSON.stringify(apps)))
    assert.equal(result.status, 0, result.output)
    assert.deepEqual(result.invocations.map(entry => entry.args), [['jlist', '--silent']])
  }
  const other = matchingApp(path.join(fixture.root, 'other'), {
    status: 'online', DATABASE_URL: 'synthetic', [retiredSensitiveKeys[0]]: '1',
  })
  for (const mode of ['-VerifyUpgradeConfig', '-VerifyStartedConfig']) {
    if (mode === '-VerifyStartedConfig') writeUtf8(entry, 'export {}\n')
    for (const jlist of [
      nativeOk(JSON.stringify(other)), nativeOk(JSON.stringify([...matchingApp(fixture.root), ...other])),
      nativeOk('[broken'), nativeFailure('inspection failed'),
    ]) {
      const result = inspect(jlist, mode)
      assertFailedWithoutReady(result)
      assert.match(result.output, /PACKAGE_PM2_CONFIG_UNVERIFIED/)
      assert.deepEqual(result.verbs, ['jlist'])
    }
  }
  const disagreement = inspect(nativeOk('[]'), '-VerifyStartedConfig')
  assertFailedWithoutReady(disagreement)
  assert.match(disagreement.output, /PACKAGE_PM2_CONFIG_UNVERIFIED/)
  assert.deepEqual(disagreement.verbs, ['jlist', 'describe'])
})

test('an upgrade is refused, with the next step, while a sign-in setting differs between the file and the backend', { timeout: 180000 }, t => {
  const fixture = createFixture(t)
  const selected = path.join(fixture.root, 'docker/app.env')
  const verify = (file, top, nested = top, mode = [], bound = selected) => {
    fs.rmSync(fixture.logPath, { force: true })
    writeUtf8(selected, Object.entries(file).map(([k, v]) => k + '=' + v).join('\n'))
    const app = matchingApp(fixture.root, { ...top, status: 'online', env: { ...nested, METASHEET_ONPREM_ENV_FILE: bound } })
    writeFakeConfig(fixture, { jlist: nativeOk(JSON.stringify(app)) })
    return runStartPm2(fixture, ['-EnvFile', selected, '-VerifyUpgradeConfig', ...mode])
  }
  const db = { DATABASE_URL: 'synthetic' }
  const same = verify(db, db)
  assert.equal(same.status, 0, same.output)
  for (const [key, value, other] of [['AUTH_SELF_REGISTRATION_ENABLED', 'true', 'false'], ['AUTH_TRUSTED_PROXY_COUNT', '2', '1']]) {
    const wanted = { ...db, [key]: value }
    const agreed = verify(wanted, wanted)
    assert.equal(agreed.status, 0, agreed.output)
    // Before activation, and after it (-VerifyStartedConfig). A value that only one PM2 view has counts as missing.
    for (const [file, top, nested, mode] of [
      [wanted, db, db], [wanted, { ...db, [key]: other }, { ...db, [key]: other }, ['-VerifyStartedConfig']],
      [wanted, wanted, { ...db, [key]: other }], [db, wanted, db], [db, db, wanted],
      [wanted, wanted, db], [wanted, db, wanted],
    ]) {
      const result = verify(file, top, nested, mode)
      assertFailedWithoutReady(result)
      assert.deepEqual(result.verbs, ['jlist'])
      const text = result.output.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, '')
      assert.ok(text.includes('PACKAGE_PM2_CONFIG_MISMATCH:' + key), result.output)
      assert.ok(text.includes('restartthebackendwithattendance-onprem-start-pm2.ps1'), result.output)
    }
    // The backend runs with another file: never advise a restart that would take the selected one.
    const wrongFile = verify(wanted, db, db, [], path.join(fixture.root, 'other.env'))
    assertFailedWithoutReady(wrongFile)
    const text = wrongFile.output.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\s|]+/g, '')
    assert.ok(text.includes('backendusesadifferentconfigurationfile'), wrongFile.output)
    assert.ok(!text.includes('restartthebackend'), wrongFile.output)
  }
})

test('PM2 rollback accepts only missing YiDa keys reset to literal false, never other drift', { timeout: 120000 }, t => {
  const fixture = createFixture(t)
  const selected = path.join(fixture.root, 'docker/app.env')
  const flags = ['OWNER_SEND', 'MULTI_TARGET', 'SHEET_SOURCE', 'CONNECTION_TEST',
    'FORM_FIELDS_READ', 'SAVED_CONNECTIONS', 'SETUP_DRAFTS'].map(name => 'INTEGRATION_YIDA_' + name + '_ENABLED')
  const verify = (file, top, nested = top) => {
    writeUtf8(selected, Object.entries(file).map(([k, v]) => k + '=' + v).join('\n'))
    const app = matchingApp(fixture.root, { ...top, status: 'online', env: { ...nested, METASHEET_ONPREM_ENV_FILE: selected } })
    writeFakeConfig(fixture, { jlist: nativeOk(JSON.stringify(app)) })
    return runStartPm2(fixture, ['-EnvFile', selected, '-VerifyUpgradeConfig'])
  }
  const db = { DATABASE_URL: 'synthetic' }
  const off = Object.fromEntries(flags.map(key => [key, 'false']))
  const on = Object.fromEntries(flags.map(key => [key, 'true']))
  const aliases = Object.fromEntries(flags.map(key => [key.toLowerCase(), 'false']))
  const duplicate = { ...db, ...off, ...aliases }
  for (const file of [db, { ...db, ...off }]) {
    const result = verify(file, duplicate, { ...db, ...aliases, ...off })
    assert.equal(result.status, 0, result.output)
  }
  const key = flags[0]
  const alias = key.toLowerCase()
  for (const [top, nested] of [
    [{ ...duplicate, [alias]: 'true' }, db],
    [db, { ...duplicate, [key]: 'FALSE' }],
    [{ ...db, [key]: false, [alias]: false }, db],
    [db, { ...db, [key]: 'false', [alias]: false }],
    [{ ...db, [key]: 'false' }, { ...db, [alias]: true }],
    [{ ...db, [key]: 'false', database_url: 'other' }, db],
  ]) {
    const result = verify({ ...db, [key]: 'false' }, top, nested)
    assertFailedWithoutReady(result)
    assert.match(result.output, /PACKAGE_PM2_CONFIG_(UNVERIFIED|MISMATCH)/)
  }
  for (const initial of [{}, off, { [flags[1]]: 'false', [flags[2]]: 'true' }]) {
    for (const [file, live] of [[initial, initial], [on, on], [initial, { ...off, ...initial }]]) {
      const result = verify({ ...db, ...file }, { ...db, ...live })
      assert.equal(result.status, 0, result.output)
    }
  }
  for (const drift of [{ [flags[0]]: 'true' }, { [flags[1]]: 'FALSE' }, { [flags[3]]: false },
    { DATABASE_URL: 'other' }, { PGOPTIONS: 'false' }, { SECRET_PROVIDER: 'false' }]) {
    const result = verify(db, db, { ...db, ...drift })
    assert.notEqual(result.status, 0)
    assert.match(result.output, /PACKAGE_PM2_CONFIG_MISMATCH/)
  }
})

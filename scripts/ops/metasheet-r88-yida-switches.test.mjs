import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { KEYS, run } = require('../../docs/operations/r88-yida-switches.cjs')
const entry = path.join('packages', 'core-backend', 'dist', 'src', 'index.js')

// Two installations A and B and a fake PM2 that merges --update-env like the real one.
function fixture(t, { appRoot = 'A', status = 'online', env = {}, file = 'docker' } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'r88-switches-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const roots = {}
  for (const name of ['A', 'B']) {
    roots[name] = path.join(temp, name)
    fs.mkdirSync(path.dirname(path.join(roots[name], entry)), { recursive: true })
    fs.writeFileSync(path.join(roots[name], entry), '')
  }
  const configFile = file === 'root' ? path.join(roots.A, 'app.env') : path.join(roots.A, 'docker', 'app.env')
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  const writeConfig = value => fs.writeFileSync(configFile, 'DATABASE_URL=postgres://file@db.invalid/x\r\n' + KEYS.map(key => key + '=' + value).join('\r\n') + '\r\n')
  const state = {
    pid: status === 'online' ? 100 : 0,
    restarts: 3,
    status,
    env: { DATABASE_URL: 'postgres://running@db.invalid/real', PATH: 'C:\\bin', OTHER: 'keep', ...env },
    restartCalls: [],
    nextStatus: 'online',
  }
  const pm2 = (args, cliEnv) => {
    if (args[0] === 'jlist') {
      return 'noise\n' + JSON.stringify([{ name: 'metasheet-backend', pm_id: 0, pid: state.pid, pm2_env: {
        status: state.status, restart_time: state.restarts, pm_cwd: roots[appRoot], pm_exec_path: path.join(roots[appRoot], entry), env: { ...state.env } } }])
    }
    if (args[0] === 'restart') {
      state.restartCalls.push({ args, cliEnv })
      // A Windows process environment holds one spelling per name: of two casings in the object the
      // PM2 CLI receives only one (the later one here, as observed with a real Windows PM2).
      const delivered = {}
      for (const [key, value] of Object.entries(cliEnv)) {
        for (const known of Object.keys(delivered)) if (known.toUpperCase() === key.toUpperCase()) delete delivered[known]
        delivered[key] = value
      }
      state.env = { ...state.env, ...delivered } // PM2 merges the CLI environment
      state.restarts += 1
      state.status = state.nextStatus
      state.pid = state.status === 'online' ? state.pid + 1000 : 0
      return ''
    }
    throw new Error('unexpected pm2 ' + args[0])
  }
  const logs = []
  // /health as seen through the PID-bound check: 200 only when the given PID is the one PM2 runs.
  const health = async (_port, pid) => (state.status === 'online' && pid === state.pid ? 200 : null)
  const go = (options = {}) => run({ root: roots.A, pm2, health, caseInsensitive: true, sleep: async () => {}, attempts: 3, log: line => logs.push(line), ...options })
  return { roots, state, pm2, go, writeConfig, configFile, logs }
}

test('apply on changes only the seven keys of the installation backend and checks /health', async t => {
  const ctx = fixture(t)
  ctx.writeConfig('true')
  await ctx.go({ mode: 'apply', value: 'on' })
  assert.equal(ctx.state.restartCalls.length, 1)
  assert.deepEqual(ctx.state.restartCalls[0].args, ['restart', '0', '--update-env'])
  for (const key of KEYS) assert.equal(ctx.state.env[key], 'true')
  assert.equal(ctx.state.env.DATABASE_URL, 'postgres://running@db.invalid/real')
  assert.equal(ctx.state.env.OTHER, 'keep')
  assert.equal(ctx.state.restartCalls[0].cliEnv.R88_SHELL_ONLY, undefined)
  assert.match(ctx.logs.at(-1), /^OK: only the seven YiDa switches changed \(true\)/)
})

test('a same-named backend of another installation is never restarted', async t => {
  const ctx = fixture(t, { appRoot: 'B' })
  ctx.writeConfig('true')
  for (const options of [{ mode: 'apply', value: 'on' }, { mode: 'apply', value: 'off' }, { mode: 'show' }]) {
    await assert.rejects(ctx.go(options), /does not run from this installation .*nothing changed/)
  }
  assert.equal(ctx.state.restartCalls.length, 0)
})

test('the effective config file must already hold the wanted value; the root app.env wins over docker\\app.env', async t => {
  const ctx = fixture(t)
  ctx.writeConfig('false')
  await assert.rejects(ctx.go({ mode: 'apply', value: 'on' }), /must hold each of the seven keys as true first.*nothing changed/)
  assert.equal(ctx.state.restartCalls.length, 0)

  const both = fixture(t, { file: 'root' })
  both.writeConfig('true')
  // docker\app.env says false, but the start script reads the root app.env: that one counts.
  fs.mkdirSync(path.join(both.roots.A, 'docker'), { recursive: true })
  fs.writeFileSync(path.join(both.roots.A, 'docker', 'app.env'), KEYS.map(key => key + '=false').join('\n'))
  await both.go({ mode: 'show' })
  assert.equal(JSON.parse(both.logs[0]).effectiveFile, both.configFile)
  await both.go({ mode: 'apply', value: 'on' })
  for (const key of KEYS) assert.equal(both.state.env[key], 'true')
})

test('apply on refuses a backend that is not online', async t => {
  const ctx = fixture(t, { status: 'stopped' })
  ctx.writeConfig('true')
  await assert.rejects(ctx.go({ mode: 'apply', value: 'on' }), /not online; nothing changed/)
  assert.equal(ctx.state.restartCalls.length, 0)
})

test('apply off works while the backend is down after enabling: file first, then the same instance comes back with the seven off', async t => {
  const on = Object.fromEntries(KEYS.map(key => [key, 'true']))
  for (const status of ['stopped', 'errored']) {
    const ctx = fixture(t, { status, env: on })
    // Step 1 of the rollback: the file must say false before the tool touches PM2.
    ctx.writeConfig('true')
    await assert.rejects(ctx.go({ mode: 'apply', value: 'off' }), /must hold each of the seven keys as false first/)
    assert.equal(ctx.state.restartCalls.length, 0)
    ctx.writeConfig('false')
    await ctx.go({ mode: 'apply', value: 'off' })
    assert.equal(ctx.state.restartCalls.length, 1)
    for (const key of KEYS) assert.equal(ctx.state.env[key], 'false', status + ' ' + key)
    assert.equal(ctx.state.env.DATABASE_URL, 'postgres://running@db.invalid/real')
    assert.equal(ctx.state.status, 'online')
    assert.match(ctx.logs.at(-1), /^OK: only the seven YiDa switches changed \(false\).*\/health 200/)
  }
})

test('a backend that still does not come up after apply off is reported, with the switches recorded off', async t => {
  const on = Object.fromEntries(KEYS.map(key => [key, 'true']))
  const ctx = fixture(t, { status: 'errored', env: on })
  ctx.writeConfig('false')
  ctx.state.nextStatus = 'errored'
  await assert.rejects(ctx.go({ mode: 'apply', value: 'off' }), /recorded as false in PM2, but metasheet-backend did not come back online .*check pm2 logs/)
  for (const key of KEYS) assert.equal(ctx.state.env[key], 'false')
})

test('a restart that changes any other key, or a failing /health, is not OK', async t => {
  const ctx = fixture(t)
  ctx.writeConfig('true')
  const drifting = (args, cliEnv) => {
    const out = ctx.pm2(args, cliEnv)
    if (args[0] === 'restart') ctx.state.env.DATABASE_URL = 'postgres://elsewhere@db.invalid/x'
    return out
  }
  await assert.rejects(ctx.go({ mode: 'apply', value: 'on', pm2: drifting }), /other settings of the running backend changed/)

  const sick = fixture(t)
  sick.writeConfig('true')
  await assert.rejects(sick.go({ mode: 'apply', value: 'on', health: async () => 503 }), /did not come back online with a new process answering \/health 200 itself/)
})

test('/health must be answered by the restarted process itself, and PM2 must still run it afterwards', async t => {
  // Another local process answers 200 on the port: the PID-bound check sees a different PID.
  const decoy = fixture(t)
  decoy.writeConfig('true')
  await assert.rejects(decoy.go({ mode: 'apply', value: 'on', health: async (_port, pid) => (pid === 424242 ? 200 : null) }),
    /did not come back online with a new process answering \/health 200 itself/)
  await assert.rejects(decoy.go({ mode: 'apply', value: 'on', health: async () => null }), /answering \/health 200 itself/)

  // The right process answers, but PM2 restarts it right after: not confirmed.
  const flapping = fixture(t)
  flapping.writeConfig('true')
  const health = async (_port, pid) => {
    const ok = pid === flapping.state.pid ? 200 : null
    flapping.state.pid += 1
    flapping.state.restarts += 1
    return ok
  }
  await assert.rejects(flapping.go({ mode: 'apply', value: 'on', health }), /answering \/health 200 itself/)
})

test('a line of a switch in another letter case is refused, also when it would turn the switch back on', async t => {
  const ctx = fixture(t)
  ctx.writeConfig('false')
  fs.appendFileSync(ctx.configFile, 'integration_yida_owner_send_enabled=true\r\n')
  await assert.rejects(ctx.go({ mode: 'apply', value: 'off' }), /lines of the seven keys in another letter case .*integration_yida_owner_send_enabled.*nothing changed/)
  await ctx.go({ mode: 'show' })
  assert.deepEqual(JSON.parse(ctx.logs.at(-1)).fileCaseConflicts, ['integration_yida_owner_send_enabled'])
  assert.equal(ctx.state.restartCalls.length, 0)
})

test('on Windows an old other casing in the PM2 record is set to the wanted value too, so apply off ends with 0', async t => {
  // The review's case: the instance holds only a lower-case switch true; the file has the seven upper-case false.
  const ctx = fixture(t, { env: { integration_yida_owner_send_enabled: 'true' } })
  ctx.writeConfig('false')
  await ctx.go({ mode: 'apply', value: 'off' })
  assert.equal(ctx.state.restartCalls.length, 2)
  // First restart: the seven exact names, no other casing in the CLI environment.
  const first = ctx.state.restartCalls[0].cliEnv
  assert.equal(first.integration_yida_owner_send_enabled, undefined)
  for (const key of KEYS) assert.equal(first[key], 'false')
  // Second restart: the old casing alone, so this spelling is the one that arrives.
  const second = ctx.state.restartCalls[1].cliEnv
  assert.equal(second.integration_yida_owner_send_enabled, 'false')
  for (const key of KEYS) assert.equal(second[key], undefined)
  // The record: every spelling off, every other key as it was.
  assert.equal(ctx.state.env.integration_yida_owner_send_enabled, 'false')
  for (const key of KEYS) assert.equal(ctx.state.env[key], 'false')
  assert.equal(ctx.state.env.DATABASE_URL, 'postgres://running@db.invalid/real')
  assert.equal(ctx.state.env.OTHER, 'keep')
  assert.match(ctx.logs.at(-1), /^OK: only the seven YiDa switches changed \(false\)/)
})

test('without other casings in the PM2 record there is one restart only', async t => {
  const ctx = fixture(t, { env: Object.fromEntries(KEYS.map(key => [key, 'true'])) })
  ctx.writeConfig('false')
  await ctx.go({ mode: 'apply', value: 'off' })
  assert.equal(ctx.state.restartCalls.length, 1)
})

// The site start script's own Import-AppEnvFile, run on the file the tool accepted.
test('after apply off, the start script still reads all seven as false (Windows, its own Import-AppEnvFile)', { skip: process.platform !== 'win32' }, async t => {
  const { spawnSync } = await import('node:child_process')
  const script = fs.readFileSync(new URL('./attendance-onprem-start-pm2.ps1', import.meta.url), 'utf8')
  const fn = /function Import-AppEnvFile \{[\s\S]*?\n\}\r?\n/.exec(script)?.[0]
  assert.ok(fn, 'Import-AppEnvFile not found in the start script')
  const readWithScript = file => {
    const command = fn + '\nImport-AppEnvFile -EnvFile ' + JSON.stringify(file).replace(/"/g, "'") + '\n' +
      KEYS.map(key => "'" + key + "=' + [Environment]::GetEnvironmentVariable('" + key + "')").join('\n')
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return Object.fromEntries(result.stdout.trim().split(/\r?\n/).map(line => line.split('=')))
  }
  const ctx = fixture(t, { env: Object.fromEntries(KEYS.map(key => [key, 'true'])) })
  // The review's case: seven upper-case false lines and a lower-case true line at the end.
  ctx.writeConfig('false')
  fs.appendFileSync(ctx.configFile, 'integration_yida_owner_send_enabled=true\r\n')
  assert.equal(readWithScript(ctx.configFile).INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'true') // the trap is real
  await assert.rejects(ctx.go({ mode: 'apply', value: 'off' }), /another letter case/)
  // With the conflicting line removed the tool goes ahead, and the start script reads all seven off.
  ctx.writeConfig('false')
  await ctx.go({ mode: 'apply', value: 'off' })
  const read = readWithScript(ctx.configFile)
  for (const key of KEYS) assert.equal(read[key], 'false', key)
})

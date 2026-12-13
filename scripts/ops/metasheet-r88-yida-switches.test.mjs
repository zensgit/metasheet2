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
      state.env = { ...state.env, ...cliEnv } // PM2 merges the CLI environment
      state.restarts += 1
      state.status = state.nextStatus
      state.pid = state.status === 'online' ? state.pid + 1000 : 0
      return ''
    }
    throw new Error('unexpected pm2 ' + args[0])
  }
  const logs = []
  const go = (options = {}) => run({ root: roots.A, pm2, health: async () => (state.status === 'online' ? 200 : null), sleep: async () => {}, attempts: 3, log: line => logs.push(line), ...options })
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
  await assert.rejects(sick.go({ mode: 'apply', value: 'on', health: async () => 503 }), /did not come back online with a new process and a 200 from \/health/)
})

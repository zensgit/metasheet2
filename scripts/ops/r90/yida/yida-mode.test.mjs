import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as ops from '../../metasheet-r88-test-package.mjs'
import { childCommand, releaseFiles, releaseIdentity, replaceConfig, supportedNode } from './yida-mode.mjs'
import { backend, configuration, hash, transition } from './yida-profile.mjs'

const owner = 'INTEGRATION_YIDA_OWNER_SEND_ENABLED'
const source = 'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED'
const setupKeys = ['MULTI_TARGET', 'CONNECTION_TEST', 'FORM_FIELDS_READ', 'SAVED_CONNECTIONS', 'SETUP_DRAFTS']
  .map(name => 'INTEGRATION_YIDA_' + name + '_ENABLED')
const keys = [owner, source, ...setupKeys]
const expected = mode => Object.fromEntries(keys.map(k => [
  k, (mode === 'manual-send' && k === owner) || (mode !== 'off' && setupKeys.includes(k)) ? 'true' : 'false',
]))
const approvals = {
  setup: 'APPROVE-R90-SETUP-NO-SEND',
  'manual-send': 'APPROVE-R90-MANUAL-SEND',
  off: 'APPROVE-R90-ALL-OFF',
}
const seed = mode => '\uFEFF# ' + owner + '=false\r\nDATABASE_URL=synthetic\nKEEP=中文\r\n' +
  Object.entries(expected(mode)).map(([key, value]) => key + '=' + value).join('\r\n') + '\n# end'
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, data)
}

function temporary(t) {
  const base = fs.realpathSync.native(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(base, 'r90-yida-test-'))
  t.after(() => {
    assert.equal(fs.realpathSync.native(dir), dir)
    assert.equal(path.dirname(dir), base)
    assert.match(path.basename(dir), /^r90-yida-test-[a-zA-Z0-9]{6}$/)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

// The R90 helper is used for parsing, process matching and restart sequencing.
// No daemon, service, credentials or network are needed, including on Windows.
function fixture(t, initial = 'off') {
  const base = temporary(t)
  const root = path.join(base, 'app')
  const home = path.join(base, 'daemon')
  const file = path.join(root, '测试配置.env')
  const ctx = { root, home, file, port: 43210, identity: randomUUID() }
  const dump = path.join(home, 'dump.pm2')
  const fallback = dump + '.bak'
  const app = 'metasheet-backend'
  const env = {
    ...expected(initial), DATABASE_URL: 'synthetic', KEEP: '中文', PORT: String(ctx.port),
    PM2_HOME: home, METASHEET_ONPREM_ENV_FILE: file, USERNAME: 'synthetic', unique_id: randomUUID(),
  }
  const live = { name: app, pm_id: 0, pid: 11, pm2_env: {
    name: app, pm_cwd: root, pm_exec_path: path.join(root, backend), username: 'pm2-metadata',
    status: 'online', restart_time: 1, ...env, env,
  } }
  write(file, seed(initial))
  write(live.pm2_env.pm_exec_path, '// synthetic')
  write(dump, JSON.stringify([live.pm2_env]))
  const saved = () => JSON.parse(fs.readFileSync(dump, 'utf8'))[0]
  const current = () => fs.readFileSync(file, 'utf8')
  const calls = []
  const fault = {}
  const read = f => fs.readFileSync(f)
  const io = {
    read,
    backup: () => fs.existsSync(fallback) ? read(fallback) : null,
    daemon: () => 31,
    cliHash: () => 'synthetic',
    verifyPort: (port, pid) => {
      assert.equal(port, ctx.port)
      assert.equal(pid, live.pid)
    },
    verifyRelease: () => {},
    wait: async () => {},
    health: async (port, pid) => port === ctx.port && pid === live.pid && !fault.health,
    replace(original, next) {
      assert.deepEqual(original, read(file))
      if (process.platform === 'win32' && fault.realWorker) replaceConfig(file, original, next)
      else write(file, next)
      if (fault.race) live.pid++
    },
    pm2(command, ...args) {
      if (command === 'jlist') return JSON.stringify(fault.shared ? [live, live] : [live])
      calls.push(command)
      if (command === 'save') {
        if (fault.save) {
          fault.save = false
          throw Error('synthetic save failure')
        }
        fs.copyFileSync(dump, fallback)
        write(dump, JSON.stringify([live.pm2_env]))
        return ''
      }
      assert.equal(command, 'restart')
      assert.deepEqual(args.slice(0, 2), [String(live.pm_id), '--update-env'])
      const next = args[2].env
      assert.equal(next[source], 'false')
      assert.deepEqual(Object.keys(next).sort(), Object.keys(env).sort())
      for (const key of Object.keys(env)) if (!keys.includes(key)) assert.equal(next[key], env[key])
      if (fault.restart) {
        fault.restart = false
        throw Error('synthetic restart failure')
      }
      live.pid++
      live.pm2_env.restart_time++
      live.pm2_env = { ...live.pm2_env, ...next, env: next }
      if (fault.drift) live.pm2_env.KEEP = live.pm2_env.env.KEEP = 'drift'
      if (fault.health && calls.length > 1) fault.health = false
      return ''
    },
  }
  const run = (action, ticket, phrase) => transition({ action, ticket, phrase }, ctx, ops, io)
  const apply = async (mode, plan) => run(mode, (plan ?? await run(mode)).ticket, approvals[mode])
  function verify(mode) {
    assert.equal(current(), seed(mode))
    const main = saved()
    for (const view of [live.pm2_env, live.pm2_env.env, main, main.env]) {
      for (const [k, value] of Object.entries(expected(mode))) assert.equal(view[k], value)
      assert.equal(view.KEEP, '中文')
      assert.equal(view.unique_id, env.unique_id)
    }
    if (fs.existsSync(fallback)) {
      const secondary = JSON.parse(fs.readFileSync(fallback, 'utf8'))[0]
      for (const view of [secondary, secondary.env]) {
        assert.equal(view[owner], 'false')
        if (mode === 'off') for (const k of keys) assert.equal(view[k], 'false')
      }
    }
  }
  return { ctx, live, saved, dump, fallback, calls, run, apply, verify, fault, io }
}

test('all off → setup → manual → setup → manual → all off, without extra keys or requests', async t => {
  const f = fixture(t)
  f.fault.realWorker = true
  assert.equal((await f.run('status')).profile, 'off')
  await assert.rejects(f.run('manual-send'), /START_SETUP_REQUIRED/)
  assert.deepEqual(f.calls, [])
  for (const mode of ['setup', 'manual-send', 'setup', 'manual-send', 'off']) {
    const plan = await f.run(mode)
    assert.equal(plan.result, 'PLAN_ONLY')
    const result = await f.apply(mode, plan)
    assert.equal(result.result, 'VERIFIED')
    assert.equal(result.send, mode === 'manual-send')
    f.verify(mode)
    const status = await f.run('status')
    assert.equal(status.profile, mode)
    assert.equal(status.fallbackSafe, true)
    assert.equal(status.send, result.send)
    assert.equal(Object.hasOwn(status, 'ticket'), false)
  }
  assert.equal((await f.run('off')).result, 'UNCHANGED')
  assert.equal(f.calls.filter(k => k === 'restart').length, 5)
})

test('activation requires the correct explicit phrase, mode, current ticket and snapshot', async t => {
  const f = fixture(t, 'setup')
  const plan = await f.run('manual-send')
  assert.equal((await f.run('setup')).result, 'UNCHANGED')
  for (const phrase of ['yes', approvals.setup, approvals.off, undefined]) {
    await assert.rejects(f.run('manual-send', plan.ticket, phrase), /EXPLICIT_APPROVAL/)
  }
  await assert.rejects(f.run('manual-send', undefined, approvals['manual-send']), /INVALID_TICKET/)
  await assert.rejects(f.run('manual-send', '0'.repeat(13) + plan.ticket.slice(13), approvals['manual-send']), /STALE_PLAN/)
  await assert.rejects(f.apply('off', plan), /STALE_PLAN/)
  await assert.rejects(f.run('enable'), /UNKNOWN_MODE/)
  assert.deepEqual(f.calls, [])
  f.verify('setup')
  await f.apply('manual-send', plan)
  await f.apply('setup')
  await assert.rejects(f.apply('manual-send', plan), /STALE_PLAN/)
})

for (const [label, edit] of [
  ['backend PID', f => f.live.pid++],
  ['restart count', f => f.live.pm2_env.restart_time++],
  ['process ID', f => f.live.pm_id++],
  ['database mismatch', f => { f.live.pm2_env.env.DATABASE_URL = 'other' }],
  ['unexpected env value type', f => { f.live.pm2_env.env.KEEP = 1 }],
  ['alternate key spelling', f => { f.live.pm2_env.env[owner.toLowerCase()] = 'true' }],
  ['ambiguous Windows name', f => { f.live.pm2_env.env.keep = 'other' }],
  ['application root', f => { f.live.pm2_env.pm_cwd = f.ctx.home }],
  ['config binding', f => { f.live.pm2_env.env.METASHEET_ONPREM_ENV_FILE = f.dump }],
  ['manager binding', f => { f.live.pm2_env.env.PM2_HOME = f.ctx.root }],
  ['unexpected daemon', f => { f.io.daemon = () => 32 }],
  ['unrelated PM2 app', f => { f.fault.shared = true }],
  ['stopped process', f => { f.live.pm2_env.status = 'stopped' }],
  ['CLI changed', f => { f.io.cliHash = () => 'changed' }],
  ['release changed', f => { f.ctx.identity = randomUUID() }],
  ['config drift', f => fs.appendFileSync(f.ctx.file, '\n# changed')],
  ['tampered dump', f => write(f.dump, '[]')],
  ['unexpected saved setting', f => write(f.dump, JSON.stringify([{ ...f.saved(), KEEP: 'changed' }]))],
  ['invalid backup', f => write(f.fallback, '{}')],
  ['active fallback', f => {
    const old = f.saved()
    old.env[owner] = old[owner] = 'true'
    write(f.fallback, JSON.stringify([old]))
  }],
]) {
  test('refuses unsafe state before mutation / ' + label + ' before writing', async t => {
    const f = fixture(t, 'setup')
    const plan = await f.run('manual-send')
    edit(f)
    const original = fs.readFileSync(f.ctx.file)
    await assert.rejects(f.apply('manual-send', plan))
    assert.deepEqual(fs.readFileSync(f.ctx.file), original)
    assert.deepEqual(f.calls, [])
  })
}

for (const [from, to, safe] of [
  ['off', 'setup', 'off'],
  ['setup', 'manual-send', 'setup'],
  ['manual-send', 'setup', 'setup'],
  ['manual-send', 'off', 'off'],
]) {
  for (const failure of ['restart', 'save', 'health']) {
    test(from + ' → ' + to + ' recovers after ' + failure + ' failure', async t => {
      const f = fixture(t, from)
      f.fault[failure] = true
      await assert.rejects(f.apply(to), new RegExp(safe.toUpperCase() + '_CONFIRMED'))
      f.verify(safe)
    })
  }
}

test('does not restart a replacement PID or overwrite drift outside the approved flags', async t => {
  const f = fixture(t, 'setup')
  f.fault.race = true
  await assert.rejects(f.apply('manual-send'), /MANUAL_RECOVERY_REQUIRED/)
  assert.deepEqual(f.calls, [])
  const g = fixture(t, 'setup')
  g.fault.drift = true
  await assert.rejects(g.apply('manual-send'), /MANUAL_RECOVERY_REQUIRED/)
  assert.deepEqual(g.calls, ['restart'])
})

for (const mode of ['setup', 'off']) {
  test('a sending fallback cannot pass a ' + mode + ' check and is removed on recovery', async t => {
    const f = fixture(t, mode)
    const invalid = f.saved()
    for (const view of [invalid, invalid.env]) Object.assign(view, expected('manual-send'))
    write(f.fallback, JSON.stringify([invalid]))
    await assert.rejects(f.run('status'), /UNSAFE_FALLBACK/)
    await assert.rejects(f.run('manual-send'), /START_SETUP_REQUIRED/)
    await f.apply(mode)
    f.verify(mode)
    assert.equal((await f.run('status')).fallbackSafe, true)
  })
}

test('mixed profiles require deactivation before any new capability', async t => {
  const f = fixture(t)
  write(f.ctx.file, seed('setup'))
  await assert.rejects(f.run('status'), /MIXED_PROFILE/)
  await assert.rejects(f.run('manual-send'), /START_SETUP_REQUIRED/)
  await assert.rejects(f.run('setup'), /RECOVER_OFF_FIRST/)
  await f.apply('off')
  f.verify('off')
})

test('missing, ambiguous and extra active switches fail closed', () => {
  const input = seed('setup')
  for (const text of [
    input.replace(owner + '=false\r\n' + source, source),
    input + '\n' + owner + '=true',
    input + '\n' + owner.toLowerCase() + '=false',
    input + '\nexport ' + source + '=true',
    input + '\nINTEGRATION_YIDA_RECONCILE_READ_ENABLED=true',
    input + '\nINTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED=true',
    input + '\nINTEGRATION_YIDA_OWNER_ROLE_ENABLED=true',
    input + '\nINTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED=true',
    input + '\n\0',
    input + '\rbroken',
    Buffer.from([0xff]),
  ]) assert.throws(() => configuration(Buffer.from(text), ops.parseEnvText))
})

test('binds an independently supplied R90 package and the entire expected revision', t => {
  const base = temporary(t)
  const release = path.join(base, 'reference')
  const live = path.join(base, 'app')
  const commit = randomBytes(20).toString('hex')
  for (const dir of [release, live]) {
    for (const name of releaseFiles) write(path.join(dir, name), 'synthetic')
    write(path.join(dir, 'PACKAGE-METADATA.json'), JSON.stringify({
      tag: 'r90-synthetic', windowsYidaPolicy: 'force-off', windowsYidaPush: false,
    }))
    write(path.join(dir, 'BUILD_PROVENANCE.json'), JSON.stringify({ gitCommit: commit }))
  }
  assert.match(releaseIdentity(release, live, commit), /^[0-9a-f]{64}$/)
  for (const tag of ['r90preview', 'r91', 'R90']) {
    for (const dir of [release, live]) {
      write(path.join(dir, 'PACKAGE-METADATA.json'), JSON.stringify({
        tag, windowsYidaPolicy: 'force-off', windowsYidaPush: false,
      }))
    }
    if (tag === 'R90') assert.match(releaseIdentity(release, live, commit), /^[0-9a-f]{64}$/)
    else assert.throws(() => releaseIdentity(release, live, commit), /R90_POLICY/)
  }
  assert.throws(() => releaseIdentity(live, live, commit), /SEPARATE_REFERENCE/)
  assert.throws(() => releaseIdentity(release, live, commit.slice(0, 12)), /FULL_COMMIT/)
  assert.throws(() => releaseIdentity(release, live, randomBytes(20).toString('hex')), /R90_POLICY/)
  write(path.join(live, backend), 'changed')
  assert.throws(() => releaseIdentity(release, live, commit), /R90_FILE_CHANGED/)
})

test('child CLI keeps baseline names and values and drops injected shell values', t => {
  const file = path.join(temporary(t), 'child.cjs')
  write(file, "console.log(JSON.stringify([process.env.LOGONSERVER, process.env.KEEP, process.env.EXTRA, process.argv.slice(2)]))")
  for (const existing of [false, true]) {
    const env = { KEEP: '中文', ...(existing ? { LOGONSERVER: 'original' } : {}) }
    const args = ['restart', '0', '--update-env']
    const cmd = childCommand(file, args, env)
    const result = spawnSync(process.execPath, cmd.argv, {
      input: cmd.input, encoding: 'utf8', windowsHide: true,
      env: { LOGONSERVER: 'added', EXTRA: 'unexpected', ...env },
    })
    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout), [existing ? 'original' : null, env.KEEP, null, args])
  }
})

test('Windows replacement worker refuses late file changes', { skip: process.platform !== 'win32' }, t => {
  const file = path.join(temporary(t), '测试.env')
  const original = Buffer.from(seed('off'))
  const candidate = Buffer.from(seed('setup'))
  write(file, original)
  fs.appendFileSync(file, '\n# other change')
  const before = hash(fs.readFileSync(file))
  assert.throws(() => replaceConfig(file, original, candidate), /ATOMIC_REPLACE_FAILED/)
  assert.equal(hash(fs.readFileSync(file)), before)
})

test('supported Node versions and values-free CLI rejection', () => {
  for (const version of ['20.0.0', '20.20.2', '24.14.0']) assert.equal(supportedNode(version), true)
  for (const version of ['22.0.0', '24.14.1', '24.14.0-rc.1', '25.0.0']) assert.equal(supportedNode(version), false)
  const cli = fileURLToPath(new URL('./yida-mode.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [cli, 'unknown', randomUUID()], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /^R90 STOP \| USAGE_[A-Z_]+\s*$/)
})

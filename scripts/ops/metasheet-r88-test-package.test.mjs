import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FROZEN_COMMIT, MIGRATIONS_NOT_RUN, MigrationsCommittedError, MigrationsUnknownError, YIDA_PUSH_FLAGS, applyPackage, migrations, parseEnvText, parseRunnerReceipt, runMigrationRunner, setEnvFlags, preparePm2Restart, verifyPackage, windowsHealthPeerPid } from './metasheet-r88-test-package.mjs'
import { buildBundle } from './metasheet-r88-test-build.mjs'
import { buildWindowsCompanion } from './r89-windows-yida-build.mjs'

const index = 'apps/web/dist/index.html'
const assets = 'apps/web/dist/assets/'
const backendEntry = 'packages/core-backend/dist/src/index.js'
const ownerRoute = 'packages/core-backend/dist/src/routes/integration-yida-owner.js'
const html = asset => '<script type="module" src="/assets/' + asset + '"></script>'
const runnerDependencies = ['db/db.js', 'db/migrate.js', 'db/migration-provider.js', 'integration/db/connection-pool.js',
  'integration/db/connection-config.js', 'security/SecretManager.js'].map(rel => 'packages/core-backend/dist/src/' + rel)
const serverFiles = [backendEntry, ownerRoute, ...runnerDependencies, 'plugins/plugin-integration-core/lib/yida-connection-probe.cjs',
  'scripts/ops/multitable-onprem-network-selfcheck.ps1']
const dbUrl = 'postgres://fixture-user@db.invalid:5432/metasheet'

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'metasheet-r88-test-'))
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(temp)), fs.realpathSync.native(os.tmpdir()))
    fs.rmSync(temp, { recursive: true, force: true })
  })
  const root = path.join(temp, 'install'), staging = path.join(temp, 'staging'), bundle = path.join(temp, 'bundle')
  function write(dir, rel, value) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, value)
  }
  write(root, index, html('old-11111111.js'))
  write(root, assets + 'old-11111111.js', 'old asset')
  for (const rel of serverFiles) write(root, rel, 'old-' + rel)
  write(staging, index, html('new-22222222.js'))
  write(staging, assets + 'new-22222222.js', 'new asset')
  for (const rel of serverFiles) write(staging, rel, 'new-' + rel)
  buildBundle(staging, bundle)
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
  // Shaped like real `pm2 jlist` output: the state lives in pm2_env.status, with no top-level status.
  const instance = ({ pid = 4242, restarts = 1, top, database = dbUrl, topEnv = {}, appEnv, ...rest } = {}) => {
    const status = 'status' in rest ? rest.status : 'online'
    return {
      name: 'metasheet-backend',
      pm_id: 0,
      pid,
      ...(top === undefined ? {} : { status: top }),
      pm2_env: {
        pm_cwd: root,
        pm_exec_path: path.join(root, backendEntry),
        restart_time: restarts,
        ...(status === undefined ? {} : { status }),
        env: appEnv ?? (database === null ? {} : { DATABASE_URL: database, NODE_ENV: 'production', APP_NAME: 'metasheet-backend' }),
        ...topEnv,
      },
    }
  }
  const pm2 = () => JSON.stringify([instance()])
  const run = (mode, { restart = async () => {}, prepareRestart = () => restart, ...options } = {}) =>
    applyPackage({ root, bundle, mode, pm2, prepareRestart, ...options })
  return { root, bundle, run, read, write, instance }
}

test('check reports the install without writing, and install moves the web entry only after a healthy restart', async t => {
  const { root, read, run } = fixture(t)
  const checked = await run('check')
  assert.equal(checked.checked, true)
  assert.equal(checked.pm2.id, 0)
  assert.equal(checked.pm2.online, true)
  assert.equal(checked.currentIndex, createHash('sha256').update(html('old-11111111.js')).digest('hex'))
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
  assert.deepEqual(checked.migrationsNotRunByInstaller, MIGRATIONS_NOT_RUN)
  const restart = async () => {
    assert.equal(read(index), html('old-11111111.js'))
    for (const rel of serverFiles) assert.match(read(rel), /^new-/)
    assert.equal(read(assets + 'new-22222222.js'), 'new asset')
  }
  const installed = await run('install', { restart })
  assert.deepEqual(installed.migrationsNotRunByInstaller, MIGRATIONS_NOT_RUN)
  assert.equal(read(index), html('new-22222222.js'))
  assert.equal(read(assets + 'old-11111111.js'), 'old asset')
  assert.equal(fs.readFileSync(path.join(installed.backup, index), 'utf8'), html('old-11111111.js'))
  assert.equal(fs.readFileSync(path.join(installed.backup, ownerRoute), 'utf8'), 'old-' + ownerRoute)
  await run('rollback', { dryRun: true })
  assert.equal(read(index), html('new-22222222.js'))
  await run('rollback')
  assert.equal(read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.match(read(rel), /^old-/)
  assert.equal(read(assets + 'new-22222222.js'), 'new asset')
  await run('install', { restart })
  assert.equal(read(index), html('new-22222222.js'))
})

test('a failed health check restores every server file and never publishes the new entry', async t => {
  const { read, run } = fixture(t)
  let restarts = 0
  await assert.rejects(run('install', { restart: async () => {
    if (++restarts === 1) throw new Error('synthetic failed health check')
  } }), /restored the previous release/)
  assert.equal(restarts, 2)
  assert.equal(read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.match(read(rel), /^old-/)
})

test('refuses a colliding asset and a tampered payload before any live write', async t => {
  const { root, bundle, read, run, write } = fixture(t)
  write(root, assets + 'new-22222222.js', 'local content')
  await assert.rejects(run('install'), /collision/)
  assert.equal(read(assets + 'new-22222222.js'), 'local content')
  assert.equal(fs.existsSync(path.join(root, 'output')), false)

  fs.unlinkSync(path.join(root, assets + 'new-22222222.js'))
  fs.writeFileSync(path.join(bundle, 'payload', ownerRoute), 'tampered')
  await assert.rejects(run('install'), /File hash mismatch/)
  assert.equal(read(ownerRoute), 'old-' + ownerRoute)
  assert.equal(read(index), html('old-11111111.js'))
})

test('refuses a PM2 backend started from another directory or entry script', async t => {
  const { root, bundle } = fixture(t)
  const other = () => JSON.stringify([{
    name: 'metasheet-backend',
    pm_id: 0,
    pid: 4242,
    pm2_env: {
      pm_cwd: path.dirname(root),
      pm_exec_path: path.join(path.dirname(root), backendEntry),
      restart_time: 1,
      status: 'online',
    },
  }])
  await assert.rejects(applyPackage({ root, bundle, mode: 'check', pm2: other }),
    /PM2 backend does not match the installation directory and entry script/)
})

test('rollback without a backup is refused', async t => {
  const { run } = fixture(t)
  await assert.rejects(run('rollback'), /Missing backup for rollback/)
})

test('the R89 companion has one installer and excludes the legacy R88 switch tool', t => {
  const { root, bundle } = fixture(t)
  const out = path.join(path.dirname(root), 'R89-YiDa')
  const frozen = 'a'.repeat(40)
  buildWindowsCompanion(path.join(bundle, 'payload'), out, frozen, ['fixture_migration'])
  assert.equal(fs.existsSync(path.join(out, 'r88-yida-switches.cjs')), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'))).frozenCommit, frozen)
  assert.throws(() => buildWindowsCompanion(root, out, frozen, []), /EEXIST/)
})

test('verify checks the package offline, before an installation is named', async t => {
  const { bundle } = fixture(t)
  const result = verifyPackage(bundle)
  assert.equal(result.verified, true)
  assert.equal(result.frozenCommit, FROZEN_COMMIT)
  assert.equal(result.files, serverFiles.length + 2)
})

test('a bundle built for another frozen commit is refused', async t => {
  const { root, bundle } = fixture(t)
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'))
  fs.writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({ ...manifest, frozenCommit: 'deadbeef' }))
  await assert.rejects(applyPackage({ root, bundle, mode: 'check', pm2: () => '[]' }), /Invalid package manifest/)
})

test('online is read from pm2_env.status, the field pm2 jlist and pm2 describe report', async t => {
  const { run, instance } = fixture(t)
  const online = async jlist => {
    const pm2 = () => JSON.stringify([jlist])
    const checked = await run('check', { pm2 })
    if (checked.pm2.online) {
      assert.equal((await run('install', { pm2, dryRun: true })).pm2.online, true)
    } else {
      await assert.rejects(run('install', { pm2, dryRun: true }), /not online; install refused/)
    }
    return checked.pm2.online
  }
  assert.equal(await online(instance()), true)
  assert.equal(await online(instance({ status: 'stopped' })), false)
  assert.equal(await online(instance({ status: 'errored' })), false)
  assert.equal(await online(instance({ status: 'stopped', top: 'online' })), false)
  assert.equal(await online(instance({ status: undefined, top: 'online' })), true)
  assert.equal(await online(instance({ status: undefined })), false)
  // A present but malformed pm2_env.status never falls back to the top-level value.
  for (const status of [null, 0, false, '', 'ONLINE', {}, ['online']]) {
    assert.equal(await online(instance({ status, top: 'online' })), false, JSON.stringify(status))
  }
})

test('a restart is confirmed from pm2_env.status with a new PID and a healthy /health', async t => {
  const { root, instance } = fixture(t)
  const restart = async ({ after, health = async () => true }) => {
    const calls = [], checked = []
    let restarted = false
    const pm2 = (...args) => {
      calls.push(args[0])
      if (args[0] === 'restart') restarted = true
      return JSON.stringify([restarted ? after : instance({ pid: 4242, restarts: 1 })])
    }
    const confirm = preparePm2Restart(root, 8900, {
      pm2,
      health: async (port, pid) => { checked.push(pid); return health(port, pid) },
      wait: async () => {},
    })
    await confirm()
    return { calls, checked }
  }

  const ok = await restart({ after: instance({ pid: 5151, restarts: 2 }) })
  assert.deepEqual(ok.checked, [5151])
  assert.equal(ok.calls.filter(call => call === 'restart').length, 1)

  await assert.rejects(restart({ after: instance({ pid: 5151, restarts: 2, status: 'stopped' }) }),
    /Could not confirm \/health/)
  await assert.rejects(restart({ after: instance({ pid: 0, restarts: 2, status: 'errored' }) }),
    /Could not confirm \/health/)
  await assert.rejects(restart({ after: instance({ pid: 5151, restarts: 2 }), health: async () => false }),
    /Could not confirm \/health/)
  await assert.rejects(restart({ after: instance({ pid: 5151, restarts: 2, status: null, top: 'online' }) }),
    /Could not confirm \/health/)
})

test('the migration reminder names every migration the frozen backend adds over the 222 baseline', () => {
  assert.equal(FROZEN_COMMIT, 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92')
  assert.equal(new Set(MIGRATIONS_NOT_RUN).size, 7)
  for (const name of MIGRATIONS_NOT_RUN) assert.match(name, /^zzzz\d{14}_[a-z0-9_]+$/)
})

test('install refuses an offline backend before any write, also when it stops after the pre-check', async t => {
  const { root, read, run, instance } = fixture(t)
  const stopped = () => JSON.stringify([instance({ status: 'stopped' })])
  let restarted = false
  await assert.rejects(run('install', { pm2: stopped, restart: async () => { restarted = true } }), /not online; install refused before any write/)
  let calls = 0
  const goesDown = () => JSON.stringify([instance(++calls === 1 ? {} : { status: 'stopped' })])
  await assert.rejects(run('install', { pm2: goesDown, restart: async () => { restarted = true } }), /not online; install refused before any write/)
  assert.equal(restarted, false)
  assert.equal(fs.existsSync(path.join(root, 'output')), false)
  assert.equal(read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.match(read(rel), /^old-/)
})

test('rollback refuses an installed file changed after the install, before any write', async t => {
  const { read, write, root, run } = fixture(t)
  await run('install')
  write(root, index, html('hand-edited.js'))
  let restarted = false
  await assert.rejects(run('rollback', { dryRun: true }), /changed after this package was installed; rollback refused/)
  await assert.rejects(run('rollback', { restart: async () => { restarted = true } }), /rollback refused before any write: apps\/web\/dist\/index.html/)
  assert.equal(restarted, false)
  assert.equal(read(index), html('hand-edited.js'))
  for (const rel of serverFiles) assert.match(read(rel), /^new-/)

  // A removed file is a change too; restoring the package file makes rollback possible again.
  write(root, index, html('new-22222222.js'))
  fs.unlinkSync(path.join(root, ownerRoute))
  await assert.rejects(run('rollback'), /rollback refused before any write: .*integration-yida-owner\.js/)
  write(root, ownerRoute, 'new-' + ownerRoute)
  await run('rollback')
  for (const rel of serverFiles) assert.match(read(rel), /^old-/)
  // Files already back at their pre-install content are not a later change.
  await run('rollback')
  assert.equal(read(index), html('old-11111111.js'))
})

const target = 'a1b2c3d4e5f60718'
const t5 = MIGRATIONS_NOT_RUN.slice(2)

const since = '2026-12-11T00:00:00.000000Z'
function migrationFixture(t, { listed = { ok: true, target, pending: [...t5], serverNow: since }, applied, afterApply, restartFails = false, onRestart = () => {}, lists, confirms, onRun = () => {} } = {}) {
  const base = fixture(t)
  const calls = []
  let applies = 0
  const runner = (_bundle, root, args, env, extra = {}) => {
    calls.push({ args, env, root, gated: typeof extra.gate === 'function' })
    onRun(args, calls.length)
    if (args[0] === 'list') return applies && afterApply ? afterApply : lists ? lists.shift() ?? listed : listed
    if (args[0] === 'confirm') return (confirms && confirms.shift()) ?? { ok: true, phase: 'confirm', target, sessions: 2 }
    applies++
    // Like the real runner: the gate is asked right before COMMIT, and anything but true rolls back.
    if (args[0] === 'apply' && !applied && (typeof extra.gate !== 'function' || extra.gate() !== true)) {
      return { ok: false, phase: 'migrate', committed: false, reason: 'PM2 no longer runs the confirmed backend instance (or the installer did not confirm it) right before COMMIT; the run was rolled back', failed: [] }
    }
    return applied ?? { ok: true, phase: 'committed', committed: true, target, migrated: [...t5], pendingAfter: [], committedAt: since }
  }
  const restarts = { count: 0 }
  const go = (options = {}) => migrations({ root: base.root, bundle: base.bundle, pm2: () => JSON.stringify([base.instance()]), runner,
    prepareRestart: () => async () => { restarts.count++; onRestart(restarts.count); if (restartFails === true || restartFails === restarts.count) throw new Error('synthetic restart failure') }, ...options })
  return { ...base, calls, go, restarts }
}

test('migrations refuses before the package is installed and when PM2 env values conflict', async t => {
  const { run, instance, calls, go } = migrationFixture(t)
  await assert.rejects(go(), /install the package first/)
  await run('install')
  await assert.rejects(go({ pm2: () => JSON.stringify([instance({ topEnv: { DATABASE_URL: 'postgres://other@db.invalid/x' } })]) }),
    /conflicting environment values for the backend; the target database cannot be confirmed/)
  assert.equal(calls.length, 0)
})

test('migrations lists read-only with the running backend environment only, and stops outside the package scope', async t => {
  process.env.R88_INSTALLER_ONLY_MARKER = 'not-for-the-backend'
  t.after(() => { delete process.env.R88_INSTALLER_ONLY_MARKER })
  const ctx = migrationFixture(t)
  await ctx.run('install')
  const listed = await ctx.go()
  assert.deepEqual(listed.pending, t5)
  assert.equal(listed.target, target)
  assert.equal(listed.listed, true)
  assert.equal(JSON.stringify(listed).includes('db.invalid'), false)
  assert.deepEqual(ctx.calls.map(call => call.args), [['list']])
  const env = ctx.calls[0].env
  assert.equal(env.DATABASE_URL, dbUrl)
  assert.equal(env.APP_NAME, 'metasheet-backend')
  assert.equal(env.R88_INSTALLER_ONLY_MARKER, undefined)
  assert.equal(ctx.calls[0].root, fs.realpathSync.native(ctx.root))

  const outside = migrationFixture(t, { listed: { ok: true, target, pending: ['zzzz20990101000000_not_in_scope'] } })
  await outside.run('install')
  await assert.rejects(outside.go(), /outside this package scope; stopped: zzzz20990101000000_not_in_scope/)
  const unresolved = migrationFixture(t, { listed: { ok: false, phase: 'target', reason: 'The backend resolves no DATABASE_URL; the target database cannot be confirmed' } })
  await unresolved.run('install')
  await assert.rejects(unresolved.go(), /resolves no DATABASE_URL/)
})

test('migrations --apply is bound to the listed target and the exact approved list before the runner applies', async t => {
  const ctx = migrationFixture(t)
  await ctx.run('install')
  await assert.rejects(ctx.go({ approved: t5 }), /needs --target/)
  await assert.rejects(ctx.go({ approved: t5, target: 'ffffffffffffffff' }), /different database than the approved listing; stopped/)
  await assert.rejects(ctx.go({ approved: t5.slice(1), target }), /do not match the approved list; stopped/)
  await assert.rejects(ctx.go({ approved: [], target }), /do not match the approved list/)
  assert.equal(ctx.calls.filter(call => call.args[0] === 'apply').length, 0)

  const applied = await ctx.go({ approved: [...t5].reverse(), target })
  assert.deepEqual(ctx.calls.map(call => call.args[0]).slice(-4), ['list', 'confirm', 'apply', 'confirm'])
  assert.deepEqual(ctx.calls.at(-3).args, ['confirm', target, '4242'])
  assert.deepEqual(ctx.calls.at(-2).args, ['apply', target, [...t5].sort().join(','), '4242'])
  assert.deepEqual(ctx.calls.at(-1).args, ['confirm', target, '4242'])
  assert.equal(ctx.calls.at(-1).env.METASHEET_R88_DIST_ROOT, path.join(ctx.bundle, 'payload'))
  assert.deepEqual(applied.migrated, t5)
  assert.equal(applied.committed, true)
  assert.equal(applied.restarted, true)
  assert.equal(ctx.restarts.count, 1)
})

test('a run that did not commit says the database is unchanged and does not restart', async t => {
  const ctx = migrationFixture(t, { applied: { ok: false, phase: 'migrate', committed: false,
    reason: 'Pending migrations inside the migration lock differ from the approved list; stopped. Pending: x', failed: [] } })
  await ctx.run('install')
  await assert.rejects(ctx.go({ approved: t5, target }), error =>
    !(error instanceof MigrationsCommittedError) && /not committed; the database is unchanged by this run: Pending migrations inside the migration lock differ/.test(error.message))
  assert.equal(ctx.restarts.count, 0)
})

test('committed migrations are reported, not called rolled back, when the restart fails afterwards', async t => {
  const ctx = migrationFixture(t, { restartFails: true })
  await ctx.run('install')
  await assert.rejects(ctx.go({ approved: t5, target }), error => {
    assert.ok(error instanceof MigrationsCommittedError)
    assert.match(error.message, /Migrations committed; the database is NOT rolled back\. Committed: .*multitable_base_creator.*Backend restart failed: synthetic restart failure/)
    assert.deepEqual(error.result.migrated, t5)
    assert.equal(error.result.committed, true)
    assert.equal(error.result.restarted, false)
    return true
  })
  assert.equal(ctx.restarts.count, 1)

  const partial = migrationFixture(t, { applied: { ok: false, phase: 'committed', committed: true, target, migrated: t5.slice(0, 2), pendingAfter: t5.slice(2) } })
  await partial.run('install')
  await assert.rejects(partial.go({ approved: t5, target }), error =>
    error instanceof MigrationsCommittedError && /did not match the approved list exactly; the database is NOT rolled back/.test(error.message))
  assert.equal(partial.restarts.count, 0)
})

test('migrations needs the backend online and reports where its DATABASE_URL comes from', async t => {
  const ctx = migrationFixture(t)
  await ctx.run('install')
  await assert.rejects(ctx.go({ pm2: () => JSON.stringify([ctx.instance({ status: 'stopped' })]) }), /must be online so the database it uses can be confirmed/)
  assert.equal(ctx.calls.length, 0)
  assert.equal((await ctx.go()).secretSource, 'env')
})

test('a missing receipt reports the commit state as unknown with a read-only ledger check, and never restarts', async t => {
  for (const [applied, label] of [[{ ok: false, phase: 'receipt', committed: 'unknown', reason: 'The migration runner returned no result (exit null)' }, 'no receipt'],
    [{ ok: false, phase: 'commit', committed: 'unknown', migrated: t5, reason: 'The COMMIT did not confirm; the commit state is unknown' }, 'commit unconfirmed']]) {
    const ctx = migrationFixture(t, { applied, afterApply: { ok: true, target, pending: [] } })
    await ctx.run('install')
    await assert.rejects(ctx.go({ approved: t5, target }), error => {
      assert.ok(error instanceof MigrationsUnknownError, label)
      assert.match(error.message, /^Commit state unknown: .*Read-only ledger check: executed .*multitable_base_creator.*; not executed \(none\)\. Do not restart or re-run/)
      assert.equal(error.result.committed, 'unknown')
      assert.deepEqual(error.result.ledger.executed, t5)
      assert.equal(error.result.restarted, false)
      return true
    })
    assert.equal(ctx.restarts.count, 0)
    assert.deepEqual(ctx.calls.map(call => call.args[0]), ['list', 'confirm', 'apply', 'list'])
  }
  const blind = migrationFixture(t, { applied: { ok: false, phase: 'receipt', committed: 'unknown', reason: 'no result' },
    afterApply: { ok: false, phase: 'runner', committed: false, reason: 'ledger unreachable' } })
  await blind.run('install')
  await assert.rejects(blind.go({ approved: t5, target }), error =>
    error instanceof MigrationsUnknownError && /Read-only ledger check: failed \(ledger unreachable\)/.test(error.message))
  assert.equal(blind.restarts.count, 0)
})

test('the ledger check after a lost receipt reads only the approved target, else the outcome stays unknown', async t => {
  const moved = migrationFixture(t, { applied: { ok: false, phase: 'receipt', committed: 'unknown', reason: 'no result' },
    afterApply: { ok: true, target: 'ffffffffffffffff', pending: [] } })
  await moved.run('install')
  await assert.rejects(moved.go({ approved: t5, target }), error => {
    assert.ok(error instanceof MigrationsUnknownError)
    assert.match(error.message, /Read-only ledger check: failed \(the backend now resolves another database than the approved target\)/)
    assert.equal(error.result.ledger.executed, undefined)
    return true
  })
  assert.equal(moved.restarts.count, 0)

  const foreign = migrationFixture(t, { applied: { ok: true, phase: 'committed', committed: true, target: 'ffffffffffffffff', migrated: t5, pendingAfter: [] },
    afterApply: { ok: true, target, pending: t5 } })
  await foreign.run('install')
  await assert.rejects(foreign.go({ approved: t5, target }), error =>
    error instanceof MigrationsUnknownError && /receipt names another database than the approved target/.test(error.message) &&
    /not executed .*multitable_base_creator/.test(error.message))
  assert.equal(foreign.restarts.count, 0)
})

test('only a complete, well-formed receipt is trusted; truncated or malformed ones read as unknown', () => {
  const prefix = '@@metasheet-r88-migrations@@'
  const good = { ok: true, phase: 'committed', committed: true, target, migrated: t5, pendingAfter: [] }
  assert.deepEqual(parseRunnerReceipt('noise\n' + prefix + JSON.stringify(good) + '\n', 0), good)
  const full = prefix + JSON.stringify(good)
  for (const [stdout, why] of [['', /no result/], ['log line only\n', /no result/], [full.slice(0, full.length - 7), /unreadable or truncated/],
    [prefix + JSON.stringify({ ...good, migrated: 'x' }), /malformed/], [prefix + JSON.stringify({ ...good, target: undefined }), /malformed/],
    [prefix + JSON.stringify({ ...good, committed: 'yes' }), /malformed/], [prefix + 'null', /malformed/]]) {
    const parsed = parseRunnerReceipt(stdout, 0)
    assert.equal(parsed.committed, 'unknown', stdout.slice(0, 40))
    assert.match(parsed.reason, why)
  }
  const list = { ok: true, target, pending: t5 }
  assert.deepEqual(parseRunnerReceipt(prefix + JSON.stringify(list), 0), list)
})

function fileSecretFixture(t, options = {}) {
  const ctx = migrationFixture(t, options)
  ctx.write(ctx.root, 'secrets.json', JSON.stringify({ DATABASE_URL: dbUrl }))
  const pm2 = () => JSON.stringify([ctx.instance({ database: null, topEnv: { SECRET_PROVIDER: 'file', SECRET_FILE_PATH: 'secrets.json', NODE_ENV: 'production' } })])
  const go = (more = {}) => ctx.go({ pm2, ...more })
  const sha = () => createHash('sha256').update(fs.readFileSync(path.join(ctx.root, 'secrets.json'))).digest('hex')
  return { ...ctx, go, sha }
}

test('a file secret is supported: apply restarts the backend on the current file, then binds the run to those exact bytes', async t => {
  const ctx = fileSecretFixture(t)
  await ctx.run('install')
  const listed = await ctx.go()
  assert.equal(listed.secretSource, 'file')
  assert.equal(listed.applyRestartsBackendFirst, true)
  const applied = await ctx.go({ approved: t5, target })
  assert.equal(applied.restarted, true)
  assert.equal(ctx.restarts.count, 2) // once on the current file before migrating, once after committing
  assert.deepEqual(ctx.calls.map(call => call.args[0]), ['list', 'list', 'list', 'confirm', 'apply', 'confirm'])
  assert.deepEqual(ctx.calls.at(-3).args, ['confirm', target, '4242', ctx.sha()])
  assert.deepEqual(ctx.calls.at(-2).args, ['apply', target, [...t5].sort().join(','), '4242', ctx.sha()])
  assert.deepEqual(ctx.calls.at(-1).args, ['confirm', target, '4242', ctx.sha()])
  assert.equal(applied.backendConfirmed, true)
  assert.equal(ctx.calls.at(-1).env.SECRET_FILE_PATH, 'secrets.json')
})

test('with a file secret nothing is migrated when the file moves away, changes across the restart, or the restart fails', async t => {
  const moved = fileSecretFixture(t, { lists: [{ ok: true, target, pending: [...t5] }, { ok: true, target: 'ffffffffffffffff', pending: [...t5] }] })
  await moved.run('install')
  await assert.rejects(moved.go({ approved: t5, target }), /no longer resolves the approved target and list; nothing was migrated/)
  assert.equal(moved.restarts.count, 0)

  const changed = fileSecretFixture(t, { onRestart: count => { if (count === 1) changed.write(changed.root, 'secrets.json', JSON.stringify({ DATABASE_URL: 'postgres://other@db.invalid/x' })) } })
  await changed.run('install')
  await assert.rejects(changed.go({ approved: t5, target }), /changed while the backend restarted; nothing was migrated/)

  const down = fileSecretFixture(t, { restartFails: 1 })
  await down.run('install')
  await assert.rejects(down.go({ approved: t5, target }), /restart before migrating failed; nothing was migrated: synthetic restart failure/)
  for (const ctx of [moved, changed, down]) assert.equal(ctx.calls.filter(call => call.args[0] === 'apply').length, 0)
})

test('the backend process must be confirmed on the approved database before migrating and after committing', async t => {
  const notThere = { ok: false, phase: 'confirm', target, reason: 'No connection of backend process 4242 matches a session of this role on the approved database (a port forward or proxy in between also prevents the match); not confirmed' }
  // Before migrating, for both secret sources: nothing is migrated.
  for (const ctx of [migrationFixture(t, { confirms: [notThere] }), fileSecretFixture(t, { confirms: [notThere] })]) {
    await ctx.run('install')
    await assert.rejects(ctx.go({ approved: t5, target }), /running backend is not confirmed on the approved database; nothing was migrated: No connection of backend process 4242/)
    assert.equal(ctx.calls.filter(call => call.args[0] === 'apply').length, 0)
  }
  // After committing: the committed list is kept and reported (exit 3 path).
  for (const ctx of [migrationFixture(t, { confirms: [{ ok: true, phase: 'confirm', target, sessions: 1 }, notThere] }),
    fileSecretFixture(t, { confirms: [{ ok: true, phase: 'confirm', target, sessions: 1 }, notThere] })]) {
    await ctx.run('install')
    await assert.rejects(ctx.go({ approved: t5, target }), error => {
      assert.ok(error instanceof MigrationsCommittedError)
      assert.match(error.message, /Migrations committed; the database is NOT rolled back\..*restarted backend is not confirmed on the approved database/)
      assert.equal(error.result.backendConfirmed, false)
      assert.equal(error.result.restarted, true)
      assert.deepEqual(error.result.migrated, t5)
      return true
    })
  }
  // A confirmation naming another target does not count.
  const elsewhere = migrationFixture(t, { confirms: [{ ok: true, phase: 'confirm', target, sessions: 1 }, { ok: true, phase: 'confirm', target: 'ffffffffffffffff', sessions: 3 }] })
  await elsewhere.run('install')
  await assert.rejects(elsewhere.go({ approved: t5, target }), error => error instanceof MigrationsCommittedError && error.result.backendConfirmed === false)
  // The secret file changing after the run means the post-commit confirmation cannot be bound.
  const drift = fileSecretFixture(t, { onRestart: count => { if (count === 2) drift.write(drift.root, 'secrets.json', '{"DATABASE_URL":"postgres://other@db.invalid/x"}') } })
  await drift.run('install')
  await assert.rejects(drift.go({ approved: t5, target }), error =>
    error instanceof MigrationsCommittedError && /not confirmed on the approved database: the secret file changed after the migration started/.test(error.message))
  assert.equal(drift.calls.at(-1).args[0], 'apply')
})

test('any failure after the commit keeps the committed list, also when PM2 goes offline before the check', async t => {
  let offline = false
  const ctx = migrationFixture(t, { onRestart: () => { offline = true } })
  await ctx.run('install')
  const pm2 = () => JSON.stringify([ctx.instance(offline ? { status: 'stopped' } : {})])
  await assert.rejects(ctx.go({ approved: t5, target, pm2 }), error => {
    assert.ok(error instanceof MigrationsCommittedError)
    assert.match(error.message, /Migrations committed; the database is NOT rolled back\. Committed: .*must be online/)
    assert.deepEqual(error.result.migrated, t5)
    assert.equal(error.result.committed, true)
    return true
  })
})

test('preflight lists read-only before installing, from the package backend and the installation dependencies', async t => {
  const ctx = migrationFixture(t)
  const result = await ctx.go({ preflight: true })
  assert.equal(result.preflight, true)
  assert.equal(result.target, target)
  assert.equal(result.secretSource, 'env')
  assert.deepEqual(result.pending, t5)
  assert.equal(result.backendConnectionConfirmed, true)
  const [call, probe] = ctx.calls
  assert.deepEqual(call.args, ['list'])
  assert.deepEqual(probe.args, ['confirm', target, '4242'])
  assert.equal(call.env.METASHEET_R88_DIST_ROOT, path.join(ctx.bundle, 'payload'))
  assert.equal(call.env.NODE_PATH.split(path.delimiter)[0], path.join(fs.realpathSync.native(ctx.root), 'packages', 'core-backend', 'node_modules'))
  assert.equal(call.env.DATABASE_URL, dbUrl)
  assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
  await assert.rejects(ctx.go({ preflight: true, approved: t5, target }), /--preflight only lists/)
  const forwarded = migrationFixture(t, { confirms: [{ ok: false, phase: 'confirm', target, reason: 'No connection of backend process 4242 matches a session' }] })
  const seen = await forwarded.go({ preflight: true })
  assert.equal(seen.backendConnectionConfirmed, false)
  assert.match(seen.backendConnectionReason, /No connection of backend process 4242/)
  await assert.rejects(ctx.go({ preflight: true, pm2: () => JSON.stringify([ctx.instance({ status: 'stopped' })]) }), /must be online/)
})

test('the confirmed backend is bound to its PID and PM2 restart count before writing and after committing', async t => {
  // PM2 state the fake reports: { pid, restarts }.
  const state = { pid: 4242, restarts: 1 }
  const bump = () => { state.pid += 1; state.restarts += 1 }
  const make = (options = {}) => {
    const ctx = migrationFixture(t, options)
    ctx.pm2 = () => JSON.stringify([ctx.instance({ pid: state.pid, restarts: state.restarts })])
    return ctx
  }

  // Replaced during the pre-migration confirmation: not confirmed, nothing migrated.
  state.pid = 4242; state.restarts = 1
  let ctx = make({ onRun: args => { if (args[0] === 'confirm') bump() } })
  await ctx.run('install')
  await assert.rejects(ctx.go({ approved: t5, target, pm2: ctx.pm2 }), /not confirmed on the approved database; nothing was migrated: PM2 replaced or restarted the backend during the confirmation/)
  assert.equal(ctx.calls.filter(call => call.args[0] === 'apply').length, 0)

  // Replaced after the confirmation, before writing: the new process is confirmed again and bound.
  state.pid = 4242; state.restarts = 1
  let armed = null
  ctx = make({ onRun: args => { if (args[0] === 'confirm' && armed === null) armed = 0 } })
  await ctx.run('install')
  // After the first confirmation: read 1 is its own re-read (unchanged), read 2 is the check before writing.
  const pm2Late = () => { if (armed !== null && ++armed === 2) bump(); return ctx.pm2() }
  const applied = await ctx.go({ approved: t5, target, pm2: pm2Late })
  assert.deepEqual(ctx.calls.map(call => call.args[0]), ['list', 'confirm', 'confirm', 'apply', 'confirm'])
  assert.equal(ctx.calls[1].args[2], '4242')
  assert.equal(ctx.calls[2].args[2], '4243')
  assert.equal(ctx.calls[3].args[3], '4243') // apply carries the re-confirmed PID
  assert.equal(applied.backendConfirmed, true)

  // Replaced during the post-commit confirmation: committed list kept, exit-3 path, never confirmed.
  state.pid = 4242; state.restarts = 1
  let confirms = 0
  ctx = make({ onRun: args => { if (args[0] === 'confirm' && ++confirms === 2) bump() } })
  await ctx.run('install')
  await assert.rejects(ctx.go({ approved: t5, target, pm2: ctx.pm2 }), error => {
    assert.ok(error instanceof MigrationsCommittedError)
    assert.match(error.message, /restarted backend is not confirmed on the approved database: PM2 replaced or restarted the backend during the confirmation/)
    assert.equal(error.result.backendConfirmed, false)
    assert.deepEqual(error.result.migrated, t5)
    return true
  })

  // A runner that found the confirmed process gone before COMMIT rolled back: not committed.
  state.pid = 4242; state.restarts = 1
  ctx = make({ applied: { ok: false, phase: 'migrate', committed: false, reason: 'The confirmed backend process 4242 is gone (PM2 replaced or restarted it); the run was rolled back', failed: [] } })
  await ctx.run('install')
  await assert.rejects(ctx.go({ approved: t5, target, pm2: ctx.pm2 }), error =>
    !(error instanceof MigrationsCommittedError) && /not committed; the database is unchanged by this run: The confirmed backend process 4242 is gone/.test(error.message))
})

test('right before COMMIT PM2 must still run the confirmed instance, even while the old process is alive', async t => {
  const state = { pid: 4242, restarts: 1 }
  const ctx = migrationFixture(t, { onRun: args => { if (args[0] === 'apply') { state.pid = 5151; state.restarts = 2 } } })
  await ctx.run('install')
  const pm2 = () => JSON.stringify([ctx.instance({ pid: state.pid, restarts: state.restarts })])
  await assert.rejects(ctx.go({ approved: t5, target, pm2 }), error =>
    !(error instanceof MigrationsCommittedError) && /not committed; the database is unchanged by this run: PM2 no longer runs the confirmed backend instance/.test(error.message))
  const apply = ctx.calls.find(call => call.args[0] === 'apply')
  assert.equal(apply.gated, true)
  assert.equal(apply.args[3], '4242')
  assert.equal(ctx.restarts.count, 0)
  // Same instance throughout: the gate answers COMMIT.
  const ok = migrationFixture(t)
  await ok.run('install')
  assert.equal((await ok.go({ approved: t5, target })).committed, true)
})

test('the runner gate protocol: COMMIT only on a true answer; false, a throw or no gate never commits', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metasheet-r88-gate-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  // A stand-in runner speaking the same protocol: GATE line, one answer line, then the receipt.
  fs.writeFileSync(path.join(dir, 'metasheet-r88-migration-runner.cjs'), `
    const out = r => process.stdout.write('\\n@@metasheet-r88-migrations@@' + JSON.stringify(r) + '\\n')
    if (process.argv[2] !== 'apply') { out({ ok: true, target: '${target}', pending: [] }); process.exit(0) }
    let buffer = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', c => { buffer += c })
    process.stdin.on('end', () => {
      const commit = buffer.split('\\n')[0].trim() === 'COMMIT'
      out(commit ? { ok: true, phase: 'committed', committed: true, target: '${target}', migrated: ['m1'], pendingAfter: [] }
        : { ok: false, phase: 'migrate', committed: false, reason: 'rolled back' })
    })
    process.stdout.write('noise\\n@@metasheet-r88-gate@@4242\\n')
  `)
  const apply = gate => runMigrationRunner(dir, dir, ['apply', target, 'm1', '4242'], process.env, { gate })
  assert.equal((await apply(() => true)).committed, true)
  assert.equal((await apply(() => false)).committed, false)
  assert.equal((await apply(() => { throw new Error('pm2 down') })).committed, false)
  assert.equal((await apply(() => 'yes')).committed, false)
  assert.equal(runMigrationRunner(dir, dir, ['list'], process.env).ok, true)
})

test('setEnvFlags sets exactly the push keys to the literal true and keeps every other byte; again it changes nothing', () => {
  const original = '# site settings\r\nDATABASE_URL="postgres://x@db.invalid/m"\r\nINTEGRATION_YIDA_OWNER_SEND_ENABLED=false\r\n# INTEGRATION_YIDA_MULTI_TARGET_ENABLED=true\r\n  INTEGRATION_YIDA_CONNECTION_TEST_ENABLED = "true"\r\nINTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED=true\r\nINTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED=false\r\nOTHER=1'
  const { text, changed } = setEnvFlags(original, YIDA_PUSH_FLAGS)
  const lines = text.split('\r\n')
  assert.equal(text.includes('\n') && !text.replace(/\r\n/g, '').includes('\n'), true) // CRLF kept, no bare LF
  assert.equal(lines[0], '# site settings')
  assert.equal(lines[1], 'DATABASE_URL="postgres://x@db.invalid/m"')
  assert.equal(lines[2], 'INTEGRATION_YIDA_OWNER_SEND_ENABLED=true')
  assert.equal(lines[3], '# INTEGRATION_YIDA_MULTI_TARGET_ENABLED=true') // a comment stays a comment
  assert.equal(lines[4], 'INTEGRATION_YIDA_CONNECTION_TEST_ENABLED=true')
  assert.equal(lines[5], 'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED=true')
  assert.equal(lines[6], 'INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED=false') // not a push key: untouched
  assert.equal(lines[7], 'OTHER=1')
  assert.match(lines[8], /^# metasheet installer: YiDa formal-form push switches/)
  assert.deepEqual(lines.slice(9, -1).sort(), ['INTEGRATION_YIDA_MULTI_TARGET_ENABLED=true', 'INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED=true',
    'INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED=true', 'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED=true'])
  assert.deepEqual([...changed].sort(), YIDA_PUSH_FLAGS.filter(key => key !== 'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED').sort())
  const env = parseEnvText(text)
  for (const key of YIDA_PUSH_FLAGS) assert.equal(env[key], 'true', key)
  assert.equal(env.INTEGRATION_YIDA_ISSUE_CONFIRM_WRITEBACK_ENABLED, 'false')
  assert.equal(env.DATABASE_URL, 'postgres://x@db.invalid/m')
  const again = setEnvFlags(text, YIDA_PUSH_FLAGS)
  assert.equal(again.text, text)
  assert.deepEqual(again.changed, [])
})

const allTrue = Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, 'true']))

function yidaFixture(t, appEnvText = 'DATABASE_URL=postgres://file-says@db.invalid/other\nINTEGRATION_YIDA_OWNER_SEND_ENABLED=false\nUNAPPROVED_SWITCH=true\n') {
  const ctx = fixture(t)
  ctx.write(ctx.root, 'docker/app.env', appEnvText)
  // The instance's application environment as PM2 keeps it (pm2_env.env). It differs from app.env on
  // purpose: only the seven keys may ever change, never the running database or other settings.
  let running = { METASHEET_ONPREM_ENV_FILE: path.join(ctx.root, 'docker/app.env'), DATABASE_URL: 'postgres://running@db.invalid/real', PATH: 'C:\\bin', PM2_HOME: 'C:\\pm2', INTEGRATION_YIDA_OWNER_SEND_ENABLED: 'false', OTHER_SWITCH: 'true' }
  const original = { ...running }
  const restarts = []
  const pm2 = () => JSON.stringify([ctx.instance({ appEnv: running })])
  // PM2 --update-env merges the CLI environment into the instance's; a plain restart keeps it.
  const restart = async ({ env } = {}) => { restarts.push(env ?? null); if (env) running = { ...running, ...env } }
  const go = (mode, options = {}) => ctx.run(mode, { pm2, restart, yidaPush: true,
    envFile: mode === 'rollback' || options.yidaPush !== false ? running.METASHEET_ONPREM_ENV_FILE : undefined, ...options })
  const appEnv = () => fs.readFileSync(path.join(ctx.root, 'docker/app.env'), 'utf8')
  const record = backup => JSON.parse(fs.readFileSync(path.join(backup, 'app-env', 'app-env.json'), 'utf8'))
  return { ...ctx, go, appEnv, record, restarts, original, running: () => running, setRunning: value => { running = value } }
}

test('R89 default, explicit off, explicit on and rollback share a single original backup', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  const bundle = path.join(path.dirname(ctx.root), 'R89-YiDa')
  buildWindowsCompanion(path.join(ctx.bundle, 'payload'), bundle, 'b'.repeat(40), [])
  const script = path.join(bundle, 'metasheet-r88-test-package.mjs')
  const installer = await import(pathToFileURL(script))
  assert.equal(installer.verifyPackage(bundle).verified, true)
  const envFile = ctx.original.METASHEET_ONPREM_ENV_FILE
  const run = (mode, options = {}) => installer.applyPackage({
    mode, root: ctx.root, bundle, envFile,
    pm2: () => JSON.stringify([ctx.instance({ appEnv: ctx.running() })]),
    prepareRestart: () => async ({ env } = {}) => {
      ctx.restarts.push(env)
      ctx.setRunning({ ...ctx.running(), ...env })
    },
    ...options,
  })
  await assert.rejects(run('install', { envFile: undefined }), /absolute --env-file/)
  const check = await run('check')
  assert.deepEqual(check.yidaPush, (await run('install', { dryRun: true, yidaPush: true })).yidaPush)
  assert.equal(check.yidaPush.enabled, true)
  assert.equal(ctx.appEnv(), original)
  const first = await run('install')
  assert.deepEqual(ctx.running(), { ...ctx.original, ...allTrue })
  const enabled = ctx.appEnv()
  const offPlan = await run('check', { noYidaPush: true })
  assert.equal(offPlan.yidaPush.enabled, false)
  assert.deepEqual(offPlan.yidaPush.alreadyFalse, [])
  await run('install', { noYidaPush: true })
  for (const key of YIDA_PUSH_FLAGS) {
    assert.equal(parseEnvText(ctx.appEnv())[key], 'false')
    assert.equal(ctx.running()[key], 'false')
  }
  await run('install', { yidaPush: true })
  assert.equal(ctx.appEnv(), enabled)
  assert.equal(fs.readFileSync(path.join(first.backup, 'app-env/app.env'), 'utf8'), original)
  await run('rollback', { dryRun: true })
  assert.equal(ctx.appEnv(), enabled)
  await run('rollback')
  assert.equal(ctx.appEnv(), original)
  for (const key of YIDA_PUSH_FLAGS) assert.equal(ctx.running()[key], 'false')
  for (const args of [['install', '--enable-yida-push', '--no-yida-push'], ['rollback', '--no-yida-push']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /at most one|check and install only/)
  }
})

test('install --enable-yida-push changes only the seven keys in the running backend; rollback puts them back', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  const checked = await ctx.go('check')
  assert.deepEqual([...checked.yidaPush.willSet].sort(), [...YIDA_PUSH_FLAGS].sort())
  assert.equal(checked.yidaPush.runningNow.INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'false')
  assert.equal(checked.yidaPush.runningNow.INTEGRATION_YIDA_MULTI_TARGET_ENABLED, null)
  assert.equal(ctx.appEnv(), original) // check writes nothing
  assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
  process.env.R89_OPERATOR_SHELL_ONLY = 'leak'
  t.after(() => { delete process.env.R89_OPERATOR_SHELL_ONLY })
  const installed = await ctx.go('install')
  assert.equal(installed.yidaPush.verifiedInBackendProcess, true)
  const env = parseEnvText(ctx.appEnv())
  for (const key of YIDA_PUSH_FLAGS) assert.equal(env[key], 'true')
  assert.ok(ctx.appEnv().startsWith('DATABASE_URL=postgres://file-says@db.invalid/other\nINTEGRATION_YIDA_OWNER_SEND_ENABLED=true\nUNAPPROVED_SWITCH=true\n'))
  // The restart carried the instance's own environment plus the seven keys: nothing from the shell or app.env.
  const sent = ctx.restarts[0]
  assert.deepEqual(sent, { ...ctx.original, ...allTrue })
  assert.equal(sent.R89_OPERATOR_SHELL_ONLY, undefined)
  assert.equal(sent.UNAPPROVED_SWITCH, undefined)
  assert.deepEqual(ctx.running(), { ...ctx.original, ...allTrue })
  assert.equal(ctx.read(index), html('new-22222222.js'))
  const record = ctx.record(installed.backup)
  assert.equal(record.version, 3)
  assert.equal(record.file, 'docker/app.env')
  assert.deepEqual(Object.keys(record.otherKeysBefore), Object.keys(ctx.original).filter(key => !YIDA_PUSH_FLAGS.includes(key)).sort())
  assert.doesNotMatch(JSON.stringify(record), /running@db/) // hashes only, no second copy of values
  assert.deepEqual(record.runningBefore, Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, ctx.original[key] ?? null])))
  assert.equal(fs.readFileSync(path.join(installed.backup, 'app-env', 'app.env'), 'utf8'), original)
  // Again: the file does not change; the pre-install copy and running values in the record are kept.
  const written = ctx.appEnv()
  await ctx.go('install')
  assert.equal(ctx.appEnv(), written)
  assert.deepEqual(ctx.record(installed.backup).runningBefore, record.runningBefore)
  assert.equal(fs.readFileSync(path.join(installed.backup, 'app-env', 'app.env'), 'utf8'), original)
  // Rollback: the file byte for byte; the seven keys back to the instance's values. PM2 cannot unset a
  // key, so the six the instance did not have become false; every other key is exactly as before.
  const rolled = await ctx.go('rollback', { yidaPush: false })
  assert.equal(rolled.appEnvRestored, 'docker/app.env')
  assert.equal(rolled.otherSettingsAsBeforeInstall, true)
  assert.equal(ctx.appEnv(), original)
  const off = Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, ctx.original[key] ?? 'false']))
  assert.deepEqual(ctx.restarts.at(-1), { ...ctx.original, ...allTrue, ...off })
  assert.deepEqual(ctx.running(), { ...ctx.original, ...off })
  assert.equal(ctx.read(index), html('old-11111111.js'))
  // Installing again after the rollback opens them again from the same record.
  await ctx.go('install')
  assert.deepEqual(ctx.running(), { ...ctx.original, ...allTrue })
  assert.deepEqual(ctx.record(installed.backup).runningBefore, record.runningBefore)
})

test('a running value the instance had for a key is what rollback puts back, not false', async t => {
  const ctx = yidaFixture(t)
  ctx.setRunning({ ...ctx.running(), INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED: 'true', INTEGRATION_YIDA_SHEET_SOURCE_ENABLED: '' })
  const before = ctx.running()
  await ctx.go('install')
  await ctx.go('rollback', { yidaPush: false })
  assert.deepEqual(ctx.running(), { ...before, ...Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, before[key] ?? 'false'])) })
  assert.equal(ctx.running().INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED, 'true')
  assert.equal(ctx.running().INTEGRATION_YIDA_SHEET_SOURCE_ENABLED, '')
})

test('a backend whose environment differs from the approved change after the restart restores files, app.env and the keys', async t => {
  // The first restart (the install) misbehaves; the restore's restart is a normal PM2 merge.
  for (const [label, first] of [['ignores --update-env', () => {}],
    ['dies before /health', () => { throw new Error('Could not confirm /health from the restarted PM2 backend') }]]) {
    const ctx = yidaFixture(t)
    const original = ctx.appEnv()
    let calls = 0
    const restart = async ({ env } = {}) => {
      ctx.restarts.push(env ?? null)
      if (++calls === 1) first(ctx, env)
      else if (env) ctx.setRunning({ ...ctx.running(), ...env })
    }
    await assert.rejects(ctx.go('install', { restart }), /(environment differs from the approved change: .*|\/health.*); restored the previous release/, label)
    assert.equal(ctx.appEnv(), original, label)
    assert.equal(ctx.read(index), html('old-11111111.js'), label)
    for (const rel of serverFiles) assert.match(ctx.read(rel), /^old-/)
    for (const key of YIDA_PUSH_FLAGS) assert.notEqual(ctx.running()[key], 'true', label + ' ' + key)
    // The automatic rollback puts back the environment this run found, other keys included.
    assert.deepEqual(ctx.running(), { ...ctx.original, ...Object.fromEntries(Object.keys(ctx.running()).filter(key => !(key in ctx.original)).map(key => [key, 'false'])) }, label)
    if (label === 'dies before /health') {
      // Nothing reached the running environment, so the restore restarts without --update-env.
      assert.deepEqual(ctx.restarts.at(-1), null)
      assert.deepEqual(ctx.running(), ctx.original)
    }
  }
})

test('if the app.env backup record cannot be written, nothing on site changes and nothing claims a restore', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('app-env.json')) throw Object.assign(new Error('EIO: simulated write failure'), { code: 'EIO' })
    return rename(from, to)
  })
  const failed = ctx.go('install')
  await assert.rejects(failed, /Could not record the docker\/app.env backup; nothing on site was changed: EIO/)
  await failed.catch(error => assert.doesNotMatch(error.message, /restored/))
  assert.equal(ctx.appEnv(), original)
  assert.equal(ctx.read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.match(ctx.read(rel), /^old-/)
  assert.equal(fs.existsSync(path.join(ctx.root, assets + 'new-22222222.js')), false)
  assert.deepEqual(ctx.restarts, [])
  assert.deepEqual(ctx.running(), ctx.original)
  const leftovers = fs.readdirSync(path.join(ctx.root, 'docker')).concat(fs.readdirSync(path.join((await ctx.go('check')).backup, 'app-env')))
  assert.deepEqual(leftovers.filter(name => name.endsWith('.tmp')), [])
  // With the disk healthy again the same install goes through, and its rollback restores everything.
  fs.renameSync.mock.restore()
  const installed = await ctx.go('install')
  assert.deepEqual(ctx.running(), { ...ctx.original, ...allTrue })
  // A later record write that fails keeps the earlier record intact.
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to).endsWith('app-env.json')) throw Object.assign(new Error('EIO: simulated write failure'), { code: 'EIO' })
    return rename(from, to)
  })
  const kept = ctx.record(installed.backup)
  await assert.rejects(ctx.go('install'), /nothing on site was changed/)
  assert.deepEqual(ctx.record(installed.backup), kept)
  fs.renameSync.mock.restore()
  await ctx.go('rollback', { yidaPush: false })
  assert.equal(ctx.appEnv(), original)
  for (const key of YIDA_PUSH_FLAGS) assert.notEqual(ctx.running()[key], 'true')
})

test('if the app.env backup folder cannot be created, nothing on site changes', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  const plain = await ctx.go('install', { yidaPush: false })
  await ctx.go('rollback', { yidaPush: false, envFile: undefined })
  ctx.restarts.length = 0
  fs.writeFileSync(path.join(plain.backup, 'app-env'), 'not a directory')
  await assert.rejects(ctx.go('install'), /nothing on site was changed/)
  assert.equal(ctx.appEnv(), original)
  assert.equal(ctx.read(index), html('old-11111111.js'))
  assert.deepEqual(ctx.restarts, [])
  assert.deepEqual(ctx.running(), ctx.original)
})

test('the push switches are refused before any write without app.env, a readable PM2 environment or an unchanged backup', async t => {
  const bare = fixture(t)
  await assert.rejects(bare.run('install', { yidaPush: true }), /absolute --env-file/)
  await assert.rejects(bare.run('rollback', { yidaPush: true }), /applies to check and install only/)
  assert.equal(fs.existsSync(path.join(bare.root, 'output')), false)

  // PM2 that reports no application environment, or one without PM2_HOME.
  for (const appEnv of [undefined, { DATABASE_URL: 'postgres://running@db.invalid/real' }]) {
    const blind = yidaFixture(t)
    const pm2 = () => {
      const app = blind.instance({ appEnv: appEnv ?? {} })
      if (!appEnv) delete app.pm2_env.env
      return JSON.stringify([app])
    }
    await assert.rejects(blind.go('check', { pm2 }), /does not report the backend application environment/)
    await assert.rejects(blind.go('install', { pm2 }), /does not report the backend application environment/)
    assert.equal(fs.existsSync(path.join(blind.root, 'output')), false)
  }

  // app.env edited by hand after the installer backed it up: a re-install and a rollback both stop.
  const ctx = yidaFixture(t)
  const installed = await ctx.go('install')
  ctx.write(ctx.root, 'docker/app.env', ctx.appEnv() + 'HAND_EDIT=1\n')
  await assert.rejects(ctx.go('install'), /app.env changed after the installer backed it up/)
  await assert.rejects(ctx.go('rollback', { yidaPush: false }), /app.env changed after this package wrote it; rollback refused before any write/)
  assert.equal(ctx.read(index), html('new-22222222.js'))
  assert.match(ctx.appEnv(), /HAND_EDIT=1\n$/)
  assert.ok(fs.existsSync(path.join(installed.backup, 'app-env', 'app-env.json')))

  // Without the option nothing about app.env or the running environment changes.
  const plain = yidaFixture(t)
  const before = plain.appEnv()
  await plain.go('install', { yidaPush: false })
  assert.equal(plain.appEnv(), before)
  assert.deepEqual(plain.restarts, [null])
  assert.deepEqual(plain.running(), plain.original)
})

// Review on 2c9b0826e, finding 1: a rollback is checked against the environment from before the
// install, and anything it cannot put back is reported as incomplete, never as restored.
test('a different PM2 configuration after restart is preserved even when automatic recovery runs', async t => {
  for (const rebind of [true, false]) {
    const ctx = yidaFixture(t)
    const original = ctx.appEnv()
    const other = path.join(ctx.root, 'app.env')
    fs.writeFileSync(other, 'DATABASE_URL=other\\n')
    const replacement = { ...ctx.original, DATABASE_URL: 'new-database', ADDED_BY_RESTART: 'x' }
    if (rebind) replacement.METASHEET_ONPREM_ENV_FILE = other
    const restart = async ({ env } = {}) => {
      ctx.restarts.push(env)
      if (ctx.restarts.length === 1) ctx.setRunning({ ...replacement })
      else ctx.setRunning({ ...ctx.running(), ...env })
    }
    const failed = ctx.go('install', { restart })
    await assert.rejects(failed, error => {
      assert.match(error.message, /rollback needs attention: .*PM2/)
      assert.doesNotMatch(error.message, /restored the previous release|new-database|running@db/)
      return true
    })
    assert.equal(ctx.restarts.length, 1)
    assert.deepEqual(ctx.running(), replacement)
    assert.equal(ctx.appEnv(), original)
    assert.equal(fs.readFileSync(other, 'utf8'), 'DATABASE_URL=other\\n')
    assert.equal(ctx.read(index), html('old-11111111.js'))
  }
})

test('PM2 rebinding after the selected file was published stops before updating any process', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  const other = path.join(ctx.root, 'app.env')
  fs.writeFileSync(other, original)
  const replacement = { ...ctx.original, METASHEET_ONPREM_ENV_FILE: other, DATABASE_URL: 'replacement' }
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to)
    if (to === ctx.original.METASHEET_ONPREM_ENV_FILE) ctx.setRunning({ ...replacement })
  })
  await assert.rejects(ctx.go('install'), /Cannot confirm --env-file/)
  assert.deepEqual(ctx.restarts, [])
  assert.deepEqual(ctx.running(), replacement)
  assert.equal(ctx.appEnv(), original)
  assert.equal(fs.readFileSync(other, 'utf8'), original)
})

test('rollback checks every other key against the environment recorded before the install', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  await ctx.go('install')
  // Something after the install changed the running database connection (e.g. a restart with another environment).
  ctx.setRunning({ ...ctx.running(), DATABASE_URL: 'postgres://elsewhere@db.invalid/x' })
  const rolled = ctx.go('rollback', { yidaPush: false })
  await assert.rejects(rolled, /^Error: Rollback incomplete: program files are restored, but 1 other setting\(s\) of the running backend differ from before the install: DATABASE_URL/)
  // Files, app.env and the seven keys are back; only the report says what is not.
  assert.equal(ctx.appEnv(), original)
  assert.equal(ctx.read(index), html('old-11111111.js'))
  for (const key of YIDA_PUSH_FLAGS) assert.notEqual(ctx.running()[key], 'true')
  // Once the setting is as before, the same rollback reports success.
  ctx.setRunning({ ...ctx.running(), DATABASE_URL: ctx.original.DATABASE_URL })
  assert.equal((await ctx.go('rollback', { yidaPush: false })).otherSettingsAsBeforeInstall, true)
})

// Finding 2: the automatic rollback undoes only what this run did to the config file.
test('a hand edit of app.env found during the install is kept by the automatic rollback', async t => {
  const ctx = yidaFixture(t)
  const appEnvPath = path.join(ctx.root, 'docker/app.env')
  const rename = fs.renameSync
  let edited = false
  t.mock.method(fs, 'renameSync', (from, to) => {
    // While the server files are published, someone edits app.env by hand.
    if (!edited && String(to).includes(path.join('packages', 'core-backend'))) {
      edited = true
      fs.appendFileSync(appEnvPath, 'HAND_EDIT=1\n')
    }
    return rename(from, to)
  })
  const failed = ctx.go('install')
  await assert.rejects(failed, /docker\/app.env changed during the install; restored the previous release/)
  assert.match(ctx.appEnv(), /HAND_EDIT=1\n$/)
  assert.doesNotMatch(ctx.appEnv(), /INTEGRATION_YIDA_OWNER_SEND_ENABLED=true/)
  assert.equal(ctx.read(index), html('old-11111111.js'))
  assert.deepEqual(ctx.restarts, [null]) // the restore's plain restart; no environment was sent
  assert.deepEqual(ctx.running(), ctx.original)
})

test('an app.env edited after the installer wrote it is left alone and the rollback is reported incomplete', async t => {
  const ctx = yidaFixture(t)
  let calls = 0
  const restart = async ({ env } = {}) => {
    ctx.restarts.push(env ?? null)
    if (env) ctx.setRunning({ ...ctx.running(), ...env })
    if (++calls === 1) {
      ctx.write(ctx.root, 'docker/app.env', ctx.appEnv() + 'HAND_EDIT=1\n')
      throw new Error('Could not confirm /health from the restarted PM2 backend')
    }
  }
  await assert.rejects(ctx.go('install', { restart }), /rollback needs attention: Rollback incomplete: .*docker\/app.env changed after the installer wrote it and was left as it is/)
  assert.match(ctx.appEnv(), /INTEGRATION_YIDA_OWNER_SEND_ENABLED=true[\s\S]*HAND_EDIT=1\n$/)
  // The running switches still go back to how this run found them.
  assert.deepEqual(ctx.running(), { ...ctx.original, ...Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, ctx.original[key] ?? 'false'])) })
})

test('a failed re-install keeps the working program, config and switches together until manual rollback', async t => {
  const ctx = yidaFixture(t)
  await ctx.go('install')
  const written = ctx.appEnv()
  const opened = ctx.running()
  let calls = 0
  const restart = async ({ env } = {}) => {
    ctx.restarts.push(env ?? null)
    if (env) ctx.setRunning({ ...ctx.running(), ...env })
    if (++calls === 1) throw new Error('Could not confirm /health from the restarted PM2 backend')
  }
  await assert.rejects(ctx.go('install', { restart }), /restored the previous release/)
  assert.equal(calls, 2)
  assert.equal(ctx.read(index), html('new-22222222.js'))
  for (const rel of serverFiles) assert.equal(ctx.read(rel), 'new-' + rel)
  assert.equal(ctx.appEnv(), written)
  assert.deepEqual(ctx.running(), opened)
  // The manual rollback still goes back to before the first install.
  await ctx.go('rollback', { yidaPush: false })
  assert.equal(ctx.read(index), html('old-11111111.js'))
  for (const rel of serverFiles) assert.equal(ctx.read(rel), 'old-' + rel)
  assert.doesNotMatch(ctx.appEnv(), /INTEGRATION_YIDA_\w+=true/)
})

test('automatic rollback restores the files present at the start of a repair, including absent files', async t => {
  const { run, root, write, read } = fixture(t)
  const { backup } = await run('install')
  write(root, backendEntry, 'working local build')
  fs.unlinkSync(path.join(root, ownerRoute))
  let attempts = 0
  await assert.rejects(run('install', { restart: async () => {
    if (++attempts === 1) {
      assert.equal(read(backendEntry), 'new-' + backendEntry)
      assert.equal(read(ownerRoute), 'new-' + ownerRoute)
      throw new Error('synthetic restart failure')
    }
    assert.equal(read(backendEntry), 'working local build')
    assert.equal(fs.existsSync(path.join(root, ownerRoute)), false)
  } }), /synthetic restart failure; restored the previous release/)
  assert.equal(attempts, 2)
  assert.equal(read(index), html('new-22222222.js'))
  assert.equal(fs.readFileSync(path.join(backup, backendEntry), 'utf8'), 'old-' + backendEntry)
  assert.deepEqual(fs.readdirSync(path.dirname(backup)), [path.basename(backup)])
})

test('an intervening program edit survives automatic rollback and prevents a success claim', async t => {
  const ctx = yidaFixture(t)
  const initial = ctx.appEnv()
  let attempts = 0
  const restart = async ({ env } = {}) => {
    if (env) ctx.setRunning({ ...ctx.running(), ...env })
    if (++attempts === 1) {
      ctx.write(ctx.root, ownerRoute, 'local edit')
      throw new Error('synthetic restart failure')
    }
  }
  await assert.rejects(ctx.go('install', { restart }), error => {
    assert.match(error.message, /rollback needs attention: Rollback incomplete: .*changed during the update/)
    assert.doesNotMatch(error.message, /restored the previous release|program files are restored/)
    return true
  })
  assert.equal(ctx.read(ownerRoute), 'local edit')
  assert.equal(ctx.read(backendEntry), 'old-' + backendEntry)
  assert.equal(ctx.appEnv(), initial)
  assert.equal(ctx.running().INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'false')
})

test('a changed web entry or a program edit during recovery prevents a false restore report', async t => {
  const ctx = yidaFixture(t)
  await ctx.go('install')
  let calls = 0
  const restart = async () => {
    if (++calls === 1) {
      ctx.write(ctx.root, index, html('local-entry.js'))
      throw new Error('synthetic restart failure')
    }
    ctx.write(ctx.root, backendEntry, 'local recovery edit')
  }
  await assert.rejects(ctx.go('install', { restart }), error => {
    assert.match(error.message, /rollback needs attention: Rollback incomplete/)
    assert.ok(error.message.includes(index) && error.message.includes(backendEntry))
    assert.doesNotMatch(error.message, /restored the previous release/)
    return true
  })
  assert.equal(ctx.read(index), html('local-entry.js'))
  assert.equal(ctx.read(backendEntry), 'local recovery edit')
})

test('cleanup of a temporary repair copy cannot obscure the result of a successful recovery', async t => {
  const { run, root, write, read } = fixture(t)
  await run('install')
  write(root, backendEntry, 'local build')
  const remove = fs.rmSync
  const warning = t.mock.method(console, 'warn', () => {})
  t.mock.method(fs, 'rmSync', (dir, options) => {
    if (path.basename(dir).includes('.repair-')) throw new Error('synthetic cleanup failure')
    return remove(dir, options)
  })
  let calls = 0
  await assert.rejects(run('install', { restart: async () => {
    if (++calls === 1) throw new Error('synthetic health failure')
  } }), /synthetic health failure; restored the previous release/)
  assert.equal(read(backendEntry), 'local build')
  assert.match(warning.mock.calls[0].arguments[0], /temporary program backup/)
})

// Finding 3: the file the start script reads is the one backed up, written and restored.
test('with both app.env files present, the installer writes the root app.env the start script reads', async t => {
  const ctx = yidaFixture(t)
  const docker = ctx.appEnv()
  const rootText = '# root\r\nDATABASE_URL=postgres://root-file@db.invalid/m\r\nINTEGRATION_YIDA_OWNER_SEND_ENABLED=false\r\n'
  ctx.write(ctx.root, 'app.env', rootText)
  ctx.setRunning({ ...ctx.running(), METASHEET_ONPREM_ENV_FILE: path.join(ctx.root, 'app.env') })
  const readRoot = () => fs.readFileSync(path.join(ctx.root, 'app.env'), 'utf8')
  const checked = await ctx.go('check')
  assert.equal(checked.yidaPush.appEnvFile, 'app.env')
  const installed = await ctx.go('install')
  assert.equal(installed.yidaPush.appEnvFile, 'app.env')
  for (const key of YIDA_PUSH_FLAGS) assert.equal(parseEnvText(readRoot())[key], 'true')
  assert.equal(ctx.appEnv(), docker) // docker/app.env is not the effective file: untouched
  assert.equal(ctx.record(installed.backup).file, 'app.env')
  assert.equal(fs.readFileSync(path.join(installed.backup, 'app-env', 'app.env'), 'utf8'), rootText)
  const rolled = await ctx.go('rollback', { yidaPush: false })
  assert.equal(rolled.appEnvRestored, 'app.env')
  assert.equal(readRoot(), rootText)
  assert.equal(ctx.appEnv(), docker)
})

test('a backup of one config file is never used for another', async t => {
  const ctx = yidaFixture(t)
  await ctx.go('install')
  const written = ctx.appEnv()
  // The service has since been started against the other file.
  ctx.setRunning({ ...ctx.running(), METASHEET_ONPREM_ENV_FILE: path.join(ctx.root, 'app.env') })
  ctx.write(ctx.root, 'app.env', 'INTEGRATION_YIDA_OWNER_SEND_ENABLED=false\n')
  await assert.rejects(ctx.go('install'), /effective config file is now app.env but the installer backed up docker\/app.env/)
  await assert.rejects(ctx.go('rollback', { yidaPush: false }), /effective config file is now app.env but the installer backed up docker\/app.env/)
  assert.equal(ctx.appEnv(), written)
  assert.equal(fs.readFileSync(path.join(ctx.root, 'app.env'), 'utf8'), 'INTEGRATION_YIDA_OWNER_SEND_ENABLED=false\n')
  assert.equal(ctx.read(index), html('new-22222222.js'))
})

// Review on d7c4d2c4d: a switch line in another letter case could override the approved value.
// How attendance-onprem-start-pm2.ps1 sees the file on Windows: line by line, names case-insensitive,
// the later line wins.
const startScriptView = text => {
  const out = {}
  for (const [key, value] of Object.entries(parseEnvText(text))) out[key.toUpperCase()] = value
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const eq = line.indexOf('=')
    if (!line || line.startsWith('#') || eq <= 0) continue
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && /^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    out[line.slice(0, eq).trim().toUpperCase()] = value
  }
  return out
}

test('a config file with a switch line in another letter case is refused before any write, on every platform', async t => {
  for (const caseInsensitive of [true, false]) {
    const text = 'DATABASE_URL=postgres://file-says@db.invalid/other\r\nINTEGRATION_YIDA_OWNER_SEND_ENABLED=false\r\n# integration_yida_sheet_source_enabled=false\r\nintegration_yida_owner_send_enabled=false\r\nIntegration_Yida_Setup_Drafts_Enabled=false\r\n'
    const ctx = yidaFixture(t, text)
    for (const mode of ['check', 'install']) {
      await assert.rejects(ctx.go(mode, { caseInsensitive }),
        /docker\/app.env has lines of the seven YiDa switches in another letter case .*: integration_yida_owner_send_enabled, Integration_Yida_Setup_Drafts_Enabled; remove those lines first; nothing changed/)
    }
    assert.equal(ctx.appEnv(), text)
    assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
    assert.deepEqual(ctx.restarts, [])
    assert.deepEqual(ctx.running(), ctx.original)
    // A commented-out line is no conflict: once the active ones are gone the install goes through,
    // and the start script then reads all seven as true; after rollback it reads the original values.
    const clean = text.replace('integration_yida_owner_send_enabled=false\r\n', '').replace('Integration_Yida_Setup_Drafts_Enabled=false\r\n', '')
    ctx.write(ctx.root, 'docker/app.env', clean)
    await ctx.go('install', { caseInsensitive })
    const view = startScriptView(ctx.appEnv())
    for (const key of YIDA_PUSH_FLAGS) assert.equal(view[key], 'true', key)
    await ctx.go('rollback', { yidaPush: false, caseInsensitive })
    assert.equal(ctx.appEnv(), clean)
    assert.equal(startScriptView(ctx.appEnv()).INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'false')
  }
})

test('on Windows another letter case of a switch in the PM2 record ends with the approved value, and rollback turns it back', async t => {
  const ctx = yidaFixture(t)
  ctx.setRunning({ ...ctx.running(), integration_yida_owner_send_enabled: 'false', Integration_Yida_Setup_Drafts_Enabled: 'false' })
  const before = ctx.running()
  const variants = { integration_yida_owner_send_enabled: 'true', Integration_Yida_Setup_Drafts_Enabled: 'true' }
  const installed = await ctx.go('install', { caseInsensitive: true })
  assert.equal(installed.yidaPush.verifiedInBackendProcess, true)
  // 1st restart: the exact seven, no other casing in the CLI environment.
  assert.deepEqual(ctx.restarts[0], { ...ctx.original, ...allTrue })
  // 2nd restart: only the other casings carry a switch, so that spelling is the one that arrives.
  assert.deepEqual(ctx.restarts[1], { ...Object.fromEntries(Object.entries(ctx.original).filter(([key]) => !YIDA_PUSH_FLAGS.includes(key))), ...variants })
  assert.equal(ctx.restarts.length, 2)
  assert.deepEqual(ctx.running(), { ...before, ...allTrue, ...variants })
  // The record's baseline of other keys leaves the casings out (they are switches on Windows).
  assert.deepEqual(Object.keys(ctx.record(installed.backup).otherKeysBefore), ['DATABASE_URL', 'METASHEET_ONPREM_ENV_FILE', 'OTHER_SWITCH', 'PATH', 'PM2_HOME'])
  const rolled = await ctx.go('rollback', { yidaPush: false, caseInsensitive: true })
  assert.equal(rolled.otherSettingsAsBeforeInstall, true)
  const off = Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, ctx.original[key] ?? 'false']))
  assert.deepEqual(ctx.running(), { ...before, ...off, integration_yida_owner_send_enabled: 'false', Integration_Yida_Setup_Drafts_Enabled: 'false' })
  for (const [key, value] of Object.entries(ctx.running())) if (key.toUpperCase().startsWith('INTEGRATION_YIDA_')) assert.notEqual(value, 'true', key)
})

test('Windows rollback keeps a switch enabled under a lowercase name alone and prefers an existing exact name', async t => {
  const ctx = yidaFixture(t)
  // The owner switch also has an exact name set to false. The drafts switch has only the lowercase name.
  ctx.setRunning({ ...ctx.running(), integration_yida_owner_send_enabled: 'true', integration_yida_setup_drafts_enabled: 'true' })
  const checked = await ctx.go('check', { caseInsensitive: true })
  assert.equal(checked.yidaPush.runningNow.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED, 'true')
  assert.equal(checked.yidaPush.runningNow.INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'false')
  const installed = await ctx.go('install', { caseInsensitive: true })
  assert.deepEqual(ctx.record(installed.backup).runningBefore, checked.yidaPush.runningNow)
  const rolled = await ctx.go('rollback', { caseInsensitive: true, yidaPush: false })
  assert.equal(rolled.yidaSwitchesRestored, true)
  assert.equal(ctx.running().integration_yida_setup_drafts_enabled, 'true')
  assert.equal(ctx.running().INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED, 'true')
  assert.equal(ctx.running().integration_yida_owner_send_enabled, 'false')
  assert.equal(ctx.running().INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'false')
})

test('Windows captures a switch reported only in the PM2 process environment', async t => {
  const ctx = yidaFixture(t)
  const topEnv = { integration_yida_setup_drafts_enabled: 'true' }
  const pm2 = () => JSON.stringify([ctx.instance({ appEnv: ctx.running(), topEnv })])
  const options = { caseInsensitive: true, pm2 }
  const checked = await ctx.go('check', options)
  assert.equal(checked.yidaPush.runningNow.INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED, 'true')
  await ctx.go('install', options)
  await ctx.go('rollback', { ...options, yidaPush: false })
  assert.equal(ctx.running().INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED, 'true')
})

test('Windows rejects inconsistent PM2 process and application data before publishing', async t => {
  const ctx = yidaFixture(t)
  const topEnv = { INTEGRATION_YIDA_OWNER_SEND_ENABLED: 'true' }
  const pm2 = () => JSON.stringify([ctx.instance({ appEnv: ctx.running(), topEnv })])
  await assert.rejects(ctx.go('install', { caseInsensitive: true, pm2 }), /conflicting PM2/i)
  assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
  assert.deepEqual(ctx.restarts, [])
})

test('Windows automatic recovery preserves an enabled mixed-case-only switch after a failed restart', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  ctx.setRunning({ ...ctx.running(), Integration_Yida_Setup_Drafts_Enabled: 'true' })
  let attempts = 0
  const restart = async ({ env } = {}) => {
    if (env) ctx.setRunning({ ...ctx.running(), ...env })
    if (++attempts === 1) throw new Error('synthetic health failure')
  }
  await assert.rejects(ctx.go('install', { caseInsensitive: true, restart }), /synthetic health failure; restored the previous release/)
  assert.equal(ctx.appEnv(), original)
  assert.equal(ctx.running().Integration_Yida_Setup_Drafts_Enabled, 'true')
  assert.equal(ctx.running().INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED, 'true')
  assert.equal(ctx.running().INTEGRATION_YIDA_OWNER_SEND_ENABLED, 'false')
  assert.equal(attempts, 2)
})

test('Windows refuses conflicting PM2 spellings without an exact switch name before any write', async t => {
  const ctx = yidaFixture(t)
  const original = ctx.appEnv()
  const before = { ...ctx.running(), integration_yida_setup_drafts_enabled: 'true', Integration_Yida_Setup_Drafts_Enabled: 'false' }
  ctx.setRunning(before)
  for (const mode of ['check', 'install']) {
    await assert.rejects(ctx.go(mode, { caseInsensitive: true }), error => {
      assert.match(error.message, /conflict|ambiguous/i)
      assert.match(error.message, /INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED/)
      return true
    })
  }
  assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
  assert.equal(ctx.appEnv(), original)
  assert.deepEqual(ctx.restarts, [])
  assert.deepEqual(ctx.running(), before)
})

test('a PM2 that does not take the other-casing restart fails the install and restores', async t => {
  const ctx = yidaFixture(t)
  ctx.setRunning({ ...ctx.running(), integration_yida_owner_send_enabled: 'false' })
  // This PM2 applies a CLI environment only when it carries the exact names.
  const restart = async ({ env } = {}) => {
    ctx.restarts.push(env ?? null)
    if (env && YIDA_PUSH_FLAGS.some(key => key in env)) ctx.setRunning({ ...ctx.running(), ...env })
  }
  await assert.rejects(ctx.go('install', { restart, caseInsensitive: true }),
    /environment differs from the approved change: integration_yida_owner_send_enabled; restored the previous release/)
  assert.equal(ctx.read(index), html('old-11111111.js'))
  for (const [key, value] of Object.entries(ctx.running())) if (key.toUpperCase().startsWith('INTEGRATION_YIDA_')) assert.notEqual(value, 'true', key)
})

test('on Linux another letter case is an ordinary other setting and is left exactly as it was', async t => {
  const ctx = yidaFixture(t)
  ctx.setRunning({ ...ctx.running(), integration_yida_owner_send_enabled: 'false' })
  const before = ctx.running()
  await ctx.go('install', { caseInsensitive: false })
  assert.equal(ctx.restarts.length, 1)
  assert.equal(ctx.restarts[0].integration_yida_owner_send_enabled, 'false')
  assert.deepEqual(ctx.running(), { ...before, ...allTrue })
  await ctx.go('rollback', { yidaPush: false, caseInsensitive: false })
  assert.equal(ctx.running().integration_yida_owner_send_enabled, 'false')
})

for (const external of [false, true]) {
  test('selected ' + (external ? 'external' : 'docker') + ' config survives check, install and rollback with two local files', async t => {
    const ctx = yidaFixture(t)
    const original = ctx.appEnv()
    const other = path.join(ctx.root, 'app.env')
    const selected = external ? path.join(path.dirname(ctx.root), 'custom file.env') : path.join(ctx.root, 'docker/app.env')
    fs.writeFileSync(other, original)
    fs.writeFileSync(selected, original)
    ctx.setRunning({ ...ctx.running(), METASHEET_ONPREM_ENV_FILE: selected })
    for (const mode of ['check', 'install']) {
      for (const envFile of [undefined, other, 'app.env']) await assert.rejects(ctx.go(mode, { envFile }), /--env-file/)
      const plan = await ctx.go(mode, { dryRun: true })
      assert.equal(plan.yidaPush.appEnv, selected)
    }
    assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
    assert.deepEqual(ctx.restarts, [])
    const result = await ctx.go('install')
    assert.equal(result.yidaPush.appEnv, selected)
    const written = fs.readFileSync(selected, 'utf8')
    for (const key of YIDA_PUSH_FLAGS) assert.equal(parseEnvText(written)[key], 'true')
    assert.equal(fs.readFileSync(other, 'utf8'), original)
    if (external) assert.equal(ctx.appEnv(), original)
    for (const dryRun of [true, false]) {
      await assert.rejects(ctx.go('rollback', { yidaPush: false, dryRun, envFile: other }), /--env-file/)
    }
    assert.equal(ctx.restarts.length, 1)
    assert.equal(fs.readFileSync(selected, 'utf8'), written)
    const envFile = external && process.platform === 'win32' ? selected.toUpperCase() : selected
    const preview = await ctx.go('rollback', { yidaPush: false, dryRun: true, envFile })
    assert.equal(preview.appEnv, envFile)
    await ctx.go('rollback', { yidaPush: false, envFile })
    assert.equal(fs.readFileSync(selected, 'utf8'), original)
    assert.equal(fs.readFileSync(other, 'utf8'), original)
    assert.equal(ctx.appEnv(), original)
  })
}

test('refuse an unbound PM2 service or a changed binding under the lock before writing', async t => {
  const ctx = yidaFixture(t)
  const before = ctx.appEnv()
  const unbound = { ...ctx.running() }
  delete unbound.METASHEET_ONPREM_ENV_FILE
  for (const change of [false, true]) {
    let calls = 0
    const pm2 = () => JSON.stringify([ctx.instance({ appEnv: change && !calls++ ? ctx.running() : unbound })])
    await assert.rejects(ctx.go('install', { pm2 }), /Cannot confirm --env-file/)
    assert.equal(ctx.appEnv(), before)
    assert.equal(fs.existsSync(path.join(ctx.root, 'output')), false)
    assert.deepEqual(ctx.restarts, [])
  }
})

test('Windows PM2 restart does not introduce the operator LOGONSERVER into the service', {
  skip: process.platform !== 'win32',
}, async t => {
  const { root, instance } = fixture(t)
  const oldPath = process.env.PATH
  const oldServer = process.env.LOGONSERVER
  t.after(() => {
    process.env.PATH = oldPath
    if (oldServer === undefined) delete process.env.LOGONSERVER
    else process.env.LOGONSERVER = oldServer
  })
  process.env.PATH = root + ';' + oldPath
  process.env.LOGONSERVER = 'operator-only'
  fs.writeFileSync(path.join(root, 'service.json'), JSON.stringify(instance()))
  fs.writeFileSync(path.join(root, 'pm2.cmd'), '@"' + process.execPath + '" "%~dp0pm2.cjs" %*\r\n')
  fs.writeFileSync(path.join(root, 'pm2.cjs'), `
    const fs = require('node:fs')
    const file = __dirname + '/service.json'
    const app = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (process.argv[2] === 'jlist') {
      console.log(JSON.stringify([app]))
    } else if (process.argv[2] === 'restart') {
      app.pid++
      app.pm2_env.restart_time++
      fs.writeFileSync(file, JSON.stringify(app))
      fs.writeFileSync(__dirname + '/observed.txt', process.env.LOGONSERVER ?? 'absent')
    } else process.exit(1)
  `)
  const restart = preparePm2Restart(root, 8900, { health: async () => true })
  for (const value of [undefined, 'service-only']) {
    const env = { PATH: process.env.PATH }
    if (value !== undefined) env.LOGONSERVER = value
    await restart({ env })
    assert.equal(fs.readFileSync(path.join(root, 'observed.txt'), 'utf8'), value ?? 'absent')
    assert.equal(process.env.LOGONSERVER, 'operator-only')
  }
})

test('Windows health probes require one exact established server-side socket with an unambiguous PID', () => {
  const row = '  TCP    127.0.0.1:8900    127.0.0.1:54001     ESTABLISHED     4242  '
  const lookup = text => windowsHealthPeerPid(text, 8900, 54001)
  const client = 'TCP 127.0.0.1:54001 127.0.0.1:8900 ESTABLISHED 42'
  assert.equal(lookup('Active Connections\r\n' + client + '\r\n' + row + '\r\n'), 4242)
  for (const invalid of [
    client, '', row.replace('TCP', 'UDP'), row.replace('ESTABLISHED', 'LISTENING'),
    row.replace('8900', '8901'), row.replace('54001', '54002'), row.replace('127.0.0.1', '127.0.0.2'),
    row.replace('127.0.0.1:54001', '127.0.0.2:54001'), row.replace('4242', '0'),
    row.replace('4242', '4242abc'), row + ' 8', row + '\n' + row.replace('4242', '9876'),
  ]) assert.equal(lookup(invalid), null)
})

for (const phase of ['before config write', 'before switch restart']) {
  test('PM2 rebind ' + phase + ' leaves the replacement environment untouched', async t => {
    const ctx = yidaFixture(t)
    const before = ctx.appEnv()
    const other = path.join(ctx.root, 'app.env')
    ctx.write(ctx.root, 'app.env', before)
    const replacement = { ...ctx.running(), METASHEET_ONPREM_ENV_FILE: other, OTHER_SWITCH: 'changed' }
    let rebound = false
    const pm2 = () => {
      // Trigger on the live file state, independent of the number of PM2 checks.
      if (!rebound && ctx.read(backendEntry) === 'new-' + backendEntry &&
          (phase === 'before config write' || ctx.appEnv() !== before)) {
        rebound = true
        ctx.setRunning({ ...replacement })
      }
      return JSON.stringify([ctx.instance({ appEnv: ctx.running() })])
    }
    await assert.rejects(ctx.go('install', { pm2 }), /--env-file|binding|configuration changed/i)
    assert.equal(rebound, true)
    assert.ok(ctx.restarts.every(env => env === null), 'must not send --update-env to the replacement')
    assert.deepEqual(ctx.running(), replacement)
    assert.equal(ctx.appEnv(), before)
    assert.equal(fs.readFileSync(other, 'utf8'), before)
    assert.equal(ctx.read(backendEntry), 'old-' + backendEntry)
    assert.equal(ctx.read(index), html('old-11111111.js'))
  })
}

for (const change of ['config', 'process', 'environment']) {
  test('last PM2 inspection blocks a change to the ' + change + ' before restart', async t => {
    const ctx = yidaFixture(t)
    const original = ctx.appEnv()
    const other = path.join(ctx.root, 'app.env')
    ctx.write(ctx.root, 'app.env', original)
    const replacement = { ...ctx.running() }
    if (change === 'config') replacement.METASHEET_ONPREM_ENV_FILE = other
    if (change === 'environment') replacement.OTHER_SWITCH = 'changed'
    let changed = false
    const commands = []
    const pm2 = verb => {
      if (verb !== 'jlist') { commands.push(verb); throw new Error('unexpected PM2 command') }
      const identity = changed && change === 'process' ? { pid: 5151, restarts: 2 } : {}
      return JSON.stringify([ctx.instance({ appEnv: ctx.running(), ...identity })])
    }
    const prepareRestart = (root, port, options) => preparePm2Restart(root, port, {
      ...options,
      pm2(verb) {
        if (ctx.appEnv() !== original) {
          changed = true
          ctx.setRunning(replacement)
        }
        return pm2(verb)
      },
    })
    await assert.rejects(ctx.go('install', { pm2, prepareRestart }), /--env-file|binding|changed during/i)
    assert.equal(changed, true)
    assert.deepEqual(commands, [])
    assert.equal(ctx.appEnv(), original)
    assert.deepEqual(ctx.running(), replacement)
  })
}

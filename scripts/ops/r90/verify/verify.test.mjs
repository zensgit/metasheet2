import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const prior = 'a'.repeat(40)
const target = 'b'.repeat(40)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const commits = { __R90_BASELINE_COMMIT__: prior, __R90_TARGET_COMMIT__: target }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'r90-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function render(kit, name, bindings) {
  const file = `Verify-R90-${name}.mjs`
  let text = readFileSync(new URL(file, import.meta.url), 'utf8')
  for (const [token, value] of Object.entries(bindings)) {
    assert.equal(text.split(token).length, 2)
    text = text.replace(token, value)
  }
  writeFileSync(join(kit, file), text)
  return join(kit, file)
}

function run(file, args, status, env = {}) {
  const child = spawnSync(process.execPath, [file, ...args], {
    cwd: tmpdir(), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15000,
  })
  assert.ifError(child.error)
  assert.equal(child.status, status, child.stdout + child.stderr)
  if (status) {
    assert.match(child.stderr, /rejected/i)
    assert.doesNotMatch(child.stderr, /synthetic-private-value/i)
  }
}

test('kit binds manifest bytes, rejects changed or missing files and directory links', t => {
  const kit = fixture(t)
  const payload = join(kit, 'payload')
  mkdirSync(payload)
  const leaf = join(payload, 'data.txt')
  writeFileSync(leaf, 'fixture')
  const manifest = join(kit, 'R90-FILES.json')
  function bind(name) {
    const text = JSON.stringify({ [name]: sha('fixture') })
    writeFileSync(manifest, text)
    return render(kit, 'Kit', { __R90_FILES_SHA256__: sha(text) })
  }
  const file = bind('payload/data.txt')
  run(file, [], 0)
  writeFileSync(manifest, readFileSync(manifest, 'utf8') + ' ')
  run(file, [], 1)
  bind('payload/data.txt')
  writeFileSync(leaf, 'changed')
  run(file, [], 1)
  rmSync(leaf)
  run(file, [], 1)
  writeFileSync(leaf, 'fixture')
  symlinkSync(payload, join(kit, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  bind('alias/data.txt')
  run(file, [], 1)
})

test('plans enforce the ledger order, bound release and same database on recheck', t => {
  const kit = fixture(t)
  const all = Array.from({ length: 551 }, (_, i) => `migration-${i}`)
  const base = all.slice(0, 539)
  const delta = all.slice(539)
  const ledger = { baselineCommit: prior, gitCommit: target, upgradeMigrations: delta, freshMigrations: all }
  const text = JSON.stringify(ledger)
  const ledgerFile = join(kit, 'R90-migrations.json')
  writeFileSync(ledgerFile, text)
  const file = render(kit, 'Plan', { ...commits, __R90_MIGRATIONS_SHA256__: sha(text) })
  const first = join(kit, 'plan.json')
  const again = join(kit, 'again.json')
  const db = sha('synthetic-database')
  function plan(id, resolved) {
    const hashNames = names => sha(JSON.stringify([id, [...names].sort()]))
    return { version: 1, direction: 'up', target: id, before: hashNames(resolved ? all : base),
      after: hashNames(all), migrations: resolved ? [] : delta }
  }
  writeFileSync(first, '\uFEFF' + JSON.stringify(plan(db, false)))
  writeFileSync(again, JSON.stringify(plan(db, true)))
  run(file, [first, 'preflight'], 0)
  run(file, [again, 'recheck', first], 0)
  writeFileSync(again, JSON.stringify(plan(sha('second-synthetic-database'), true)))
  run(file, [again, 'recheck', first], 1)
  writeFileSync(first, JSON.stringify({ ...plan(db, false), migrations: [...delta].reverse() }))
  run(file, [first, 'preflight'], 1)
  writeFileSync(first, JSON.stringify(plan(db, false)))
  writeFileSync(ledgerFile, text + '\n')
  run(file, [first, 'preflight'], 1)
})

test('runtime requires the release, protected process and persisted off settings', t => {
  const kit = fixture(t)
  const app = join(kit, '应用')
  const manager = join(kit, 'manager')
  const config = join(app, '测试.env')
  const entry = join(app, 'packages/core-backend/dist/src/index.js')
  const bundle = join(kit, 'R90-YiDa')
  mkdirSync(dirname(entry), { recursive: true })
  mkdirSync(manager)
  mkdirSync(bundle)
  writeFileSync(entry, '')
  writeFileSync(config, '')
  const file = render(kit, 'Runtime', commits)
  const flags = ['OWNER_SEND', 'MULTI_TARGET', 'SHEET_SOURCE', 'CONNECTION_TEST', 'FORM_FIELDS_READ',
    'SAVED_CONNECTIONS', 'SETUP_DRAFTS'].map(name => `INTEGRATION_YIDA_${name}_ENABLED`)
  const settings = Object.fromEntries(flags.map(flag => [flag, 'false']))
  const values = { ...settings, PM2_HOME: manager, METASHEET_ONPREM_ENV_FILE: config }
  const saved = { ...values, name: 'metasheet-backend', pm_cwd: app, pm_exec_path: entry, env: values }
  const result = { checked: true, pm2: { online: true, pid: 123 }, frozenCommit: target,
    packagedIndex: 'expected', currentIndex: 'expected', yidaPush: { flags, runningNow: settings,
      appEnv: config, enabled: false, willSet: [] } }
  const instance = { online: true, pid: 123, appEnv: values, processEnv: values }
  const writeState = () => writeFileSync(join(bundle, 'state.json'), JSON.stringify({ result, instance }))
  writeState()
  writeFileSync(join(bundle, 'metasheet-r88-test-package.mjs'), `
    import { readFileSync } from 'node:fs'
    import assert from 'node:assert/strict'
    const state = JSON.parse(readFileSync(new URL('state.json', import.meta.url)))
    export const FROZEN_COMMIT = ${JSON.stringify(target)}
    export const YIDA_PUSH_FLAGS = ${JSON.stringify(flags)}
    export function applyPackage(options) {
      assert.equal(options.mode, 'check')
      assert.equal(options.noYidaPush, true)
      return state.result
    }
    export function readPm2Instance() { return state.instance }
  `)
  const dump = join(manager, 'dump.pm2')
  writeFileSync(dump, JSON.stringify([saved]))
  const stamp = join(app, 'BUILD_PROVENANCE.json')
  const verify = (phase, status) => run(file, [phase, app, config, '4321'], status, { PM2_HOME: manager })
  writeFileSync(stamp, JSON.stringify({ gitCommit: prior }))
  verify('before', 0)
  verify('after', 1)
  writeFileSync(stamp, JSON.stringify({ gitCommit: target }))
  verify('after', 0)
  const fallback = join(manager, 'dump.pm2.bak')
  writeFileSync(fallback, JSON.stringify([{ ...saved, env: { ...values, [flags[0]]: 'true' } }]))
  verify('after', 1)
  writeFileSync(fallback, JSON.stringify([{ ...saved, [flags[0]]: 'true' }]))
  verify('after', 1)
  writeFileSync(fallback, JSON.stringify([{ ...saved, pm_cwd: manager }]))
  verify('after', 1)
  writeFileSync(fallback, 'malformed')
  verify('after', 1)
  writeFileSync(fallback, JSON.stringify([saved]))
  verify('after', 0)
  result.currentIndex = 'different'
  writeState()
  verify('after', 1)
  result.currentIndex = result.packagedIndex
  instance.processEnv = { ...values, [flags[0]]: 'true' }
  writeState()
  verify('after', 1)
  instance.processEnv = values
  writeState()
  writeFileSync(dump, JSON.stringify([{ ...saved, env: { ...values, [flags[1]]: 'synthetic-private-value' } }]))
  verify('after', 1)
  writeFileSync(dump, JSON.stringify([saved, saved]))
  verify('after', 1)
})

// No live PM2, database, service or external destination. Run the two CLIs as shipped.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { buildYidaAcceptance } from './r88-yida-acceptance-build.mjs'
import { FROZEN_COMMIT, MIGRATIONS_NOT_RUN, V15_COMMIT } from './r88-yida-upgrade-contract.mjs'
import { keys } from './r88-v15-acceptance-switches.mjs'

const cli = 'r88-yida-acceptance-readonly.mjs'
const old = 'r88-v15-acceptance-readonly.mjs'
const hash = data => createHash('sha256').update(data).digest('hex')
const canary = 'synthetic-do-not-print'
const index = 'apps/web/dist/index.html'
const delta = MIGRATIONS_NOT_RUN

const mockRuntime = `
// Simulate a missing entry point at the final static check, after the kit and
// installed bytes have passed verification. The builder rejects incomplete kits.
const fs = require('node:fs')
const read = fs.readFileSync
fs.readFileSync = (file, encoding) => {
  const data = read(file, encoding)
  if (encoding !== 'utf8' || typeof file !== 'string' || !file.startsWith(root)) return data
  if (file.endsWith('main.js') && mode === 'no-ui') return ''
  if (file.endsWith('main.js') && mode === 'no-batch-ui') return data.replace('sp-batch-confirm', '')
  if (file.endsWith('yida-send-approval-service.js') && mode === 'no-batch-backend') return data.replace('business_key_digest', '')
  return data
}
const cp = require('node:child_process')
const spawn = cp.spawnSync
cp.spawnSync = (program, args, options) => {
  if ((program === 'pm2' && args.join(' ') === 'jlist') ||
      (program === 'cmd.exe' && args.join(' ') === '/d /c pm2 jlist')) {
    return { status: 0, stdout: JSON.stringify([{ name: 'metasheet-backend', pid: 7, pm_id: 1,
      pm2_env: { status: 'online', pm_cwd: root, pm_exec_path: root + '/packages/core-backend/dist/src/index.js',
        restart_time: 0, pm_uptime: Date.now(), env: flags } }]) }
  }
  if (program !== process.execPath || !args[0].endsWith('r88-yida-acceptance-db.cjs')) throw new Error('unexpected child')
  return spawn(program, args, options)
}
globalThis.fetch = async (url, options) => {
  const { hostname, pathname } = new URL(url)
  if (hostname !== '127.0.0.1' || !['/api/health','/health'].includes(pathname) || options.redirect !== 'error') throw new Error()
  return { status: 200, json: async () => ({ ok: true, status: 'ok', success: true, ignored: flags.TEST }) }
}
require('node:module').syncBuiltinESMExports()
`

// The driver rejects any other transaction, writer or second connection.
const driver = `
let state = 'new'
exports.db = {
  connection: () => ({ execute: async work => {
    await work('snapshot')
    if (state !== 'done') throw new Error()
  } }),
  destroy: async () => {},
}
function answer(query, values) {
  if (state === 'new' && query === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY') {
    state = 'reading'
    return []
  }
  if (state !== 'reading') throw new Error()
  if (query === 'ROLLBACK') { state = 'done'; return [] }
  if (!query.startsWith('SELECT')) throw new Error()
  if (query.includes('transaction_read_only')) return [{ ro: mode === 'writable' ? 'off' : 'on' }]
  if (query.includes('pg_trigger')) return [{ ok: mode !== 'guards' }]
  if (query.includes('pg_class')) return [{ ok: values[0] !== 'public.' + mode }]
  if (query.includes('SELECT name FROM')) return values[0].filter(name => name !== mode).map(name => ({ name }))
  if (query.includes('count(*)') && query.includes('kysely_migration')) return [{ n: mode === 'wrong-count' ? 534 : 535 }]
  if (query.includes('max(timestamp)')) return [{ t: process.env.TEST }]
  if (query.includes('information_schema')) return [{ ok: mode !== 'columns' }]
  if (query.startsWith('SELECT slot,')) return [{ slot: 1, created: process.env.TEST }, { slot: 2 }]
  if (query.startsWith('SELECT slot FROM')) return [{ slot: 2 }]
  if (query.includes('IS DISTINCT FROM')) return [{ ok: mode !== 'mismatch' }]
  if (query.includes('GROUP BY')) return []
  if (query.includes('CURRENT_TIMESTAMP')) return [{ ok: true }]
  if (query.includes('updated_at')) return [{ n: mode === 'touched' ? 1 : 0 }]
  if (query.includes('count(*)')) return [{ n: 2 }]
  throw new Error()
}
exports.sql = (parts, ...args) => ({ execute: async session => {
  if (session !== 'snapshot') throw new Error()
  return { rows: answer(parts.join('?'), args) }
} })
`

function fixture(t, mode = 'good', enabled = false) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'r88-acceptance-fixture-')))
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const root = join(base, 'installation')
  const pkg = join(base, 'kit')
  function write(relative, content) {
    const file = join(base, relative)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  const flags = { TEST: canary, ...(enabled ? { [keys[0]]: 'true', [keys[3]]: 'true', [keys[4]]: 'true' } : {}) }
  const policy = keys.map(name => name + '=' + (flags[name] ?? 'unset')).join('\n') + '\n'
  write('approved.txt', policy)
  write('changed.txt', policy.replace(keys[0] + '=true', keys[0] + '=unset').replace(keys[1] + '=unset', keys[1] + '=true'))
  write('preload.cjs', 'const { root, flags, mode } = ' + JSON.stringify({ root, flags, mode }) + '\n' + mockRuntime)
  write('installation/app.env', Object.entries(flags).map(([name, value]) => name + '=' + value).join('\n'))
  write('installation/package.json', '{"type":"commonjs"}')
  write('installation/node_modules/kysely/index.js', "module.exports = require('../../packages/core-backend/dist/src/db/db.js')")
  const files = {}
  function file(name, body) {
    files[name] = hash(body)
    write('kit/payload/' + name, body)
    write('installation/' + name, body)
  }
  file(index, 'web')
  file('apps/web/dist/assets/main.js', [
    'sp-yida-reuse-save', 'sp-target-send-approved', 'sp-batch-review', 'sp-batch-final', 'sp-batch-send-list',
    'sp-batch-confirm',
  ].join(' '))
  const backend = 'packages/core-backend/'
  file(backend + 'dist/src/index.js', '')
  file(backend + 'dist/src/routes/integration-yida-owner.js', "/connections/from-initialized Object.hasOwn(input, 'rowPayloadDigest')")
  file(backend + 'dist/src/integration/yida-target-settings.js', 'createYidaTargetSettings requireManaged')
  file(backend + 'dist/src/integration/yida-send-approval-service.js',
    'assertPreviewAvailable row_payload_digest business_key_digest')
  file(backend + 'dist/src/db/db.js', 'const mode = ' + JSON.stringify(mode) + '\n' + driver)
  for (const name of delta) {
    file(backend + (name.startsWith('109_') ? 'migrations/' + name + '.sql' : 'dist/src/db/migrations/' + name + '.js'), name)
  }
  const digest = hash(JSON.stringify(files)).slice(0, 12)
  const previous = Object.fromEntries(Object.keys(files).filter(k => !k.startsWith('apps/web/dist/assets/')).map(k => [k, null]))
  previous[index] = hash('old')
  const backup = join(root, 'output', 'r88-test-backup', digest)
  const path = 'installation/output/r88-test-backup/' + digest + '/'
  write(path + index, mode === 'bad-backup' ? 'changed' : 'old')
  write(path + 'backup.json', JSON.stringify({ version: 1, id: digest, files: previous }))
  write('kit/manifest.json', JSON.stringify({ version: 1, frozenCommit: FROZEN_COMMIT, files }))
  const verified = { frozenCommit: FROZEN_COMMIT, verified: true, files: Object.keys(files).length, digest }
  write('kit/metasheet-r88-test-package.mjs', `
    export function verifyPackage() { return ${JSON.stringify(verified)} }
    export function applyPackage({ mode }) {
      if (mode !== 'check') throw new Error()
      return { checked: true, backup: ${JSON.stringify(backup)}, currentIndex: 'same', packagedIndex: 'same' }
    }
    export function readPm2Instance() {
      return { pid: 7, id: 1, restarts: 0, online: true, processEnv: { TEST: '${canary}' } }
    }
    export function migrations(input) {
      if (input.approved || input.target || input.preflight) throw new Error()
      return { listed: true, migrations: 535, pending: ${JSON.stringify(mode === 'pending' ? [delta[0]] : [])} }
    }
  `)
  for (const name of ['r88-v15-acceptance-db.cjs', 'r88-v15-acceptance-switches.mjs', old,
    'web-dist-retain-assets.mjs', 'metasheet-r88-migration-runner.cjs', 'r88-yida-upgrade-contract.mjs']) {
    write('kit/' + name, readFileSync(new URL(name, import.meta.url)))
  }
  write('kit/r88-yida-switches.cjs', readFileSync(new URL('../../docs/operations/r88-yida-switches.cjs', import.meta.url)))

  function run(options = [], entry = cli) {
    const cwd = mkdtempSync(join(base, 'output-'))
    const { status, stderr, stdout } = spawnSync(process.execPath, ['--require', join(base, 'preload.cjs'),
      join(pkg, entry), pkg, root, ...options.map(option => option.endsWith('.txt') ? join(base, option) : option)], {
      encoding: 'utf8', cwd, timeout: 15000, env: {},
    })
    const receipts = readdirSync(cwd)
    assert.equal(receipts.length, 1)
    const raw = readFileSync(join(cwd, receipts[0]), 'utf8')
    for (const secret of [canary, 'r88-acceptance-fixture-']) assert.equal((raw + stdout + stderr).includes(secret), false)
    const { checks, verdicts } = JSON.parse(raw)
    assert.equal(verdicts.filter(v => v.id === '5a').length, 1)
    if (entry === cli) assert.equal(verdicts.find(v => v.id === 'U5')?.level, 'PENDING')
    const failures = verdicts.filter(v => v.level === 'FAIL').map(v => v.id)
    assert.equal(status, failures.length ? 1 : 0)
    return { checks, failures }
  }
  return { pkg, write, run, files }
}

test('the v15 entry still refuses the upgrade and the release entry checks all 23 additions in one read-only snapshot', t => {
  const { pkg, run } = fixture(t)
  buildYidaAcceptance(pkg)
  assert.deepEqual(run([], old).failures, ['1a', '5a'])
  const { checks, failures } = run()
  assert.deepEqual(failures, [])
  assert.deepEqual(checks.database.missing, [])
  assert.equal(checks.yidaSwitches.mode, 'all-off')
  assert.deepEqual(checks.yida.slots, [1, 2])
  assert.equal(checks.yida.deliveryRowsTouchedSinceBackup, 0)
  assert.deepEqual(checks.batchAuthorization, { batchWeb: true, batchBackend: true })
  for (const mode of ['no-batch-ui', 'no-batch-backend']) {
    const incomplete = fixture(t)
    const key = mode === 'no-batch-ui' ? 'apps/web/dist/assets/main.js'
      : 'packages/core-backend/dist/src/integration/yida-send-approval-service.js'
    incomplete.write('kit/payload/' + key, '')
    assert.throws(() => buildYidaAcceptance(incomplete.pkg), /Missing batch authorization code/)
    const missing = fixture(t, mode)
    buildYidaAcceptance(missing.pkg)
    const result = missing.run()
    assert.deepEqual(result.failures, ['4c'])
    assert.deepEqual(result.checks.batchAuthorization, {
      batchWeb: mode !== 'no-batch-ui', batchBackend: mode !== 'no-batch-backend',
    })
  }
})

test('5a compares the same installation against defaults and a separate approved baseline', t => {
  const { pkg, run } = fixture(t, 'good', true)
  buildYidaAcceptance(pkg)
  assert.deepEqual(run().failures, ['5a'])
  const ok = run(['--upgrade', 'approved.txt'])
  assert.deepEqual(ok.failures, [])
  assert.equal(ok.checks.yidaSwitches.rows.length, 7)
  assert.equal(ok.checks.yidaSwitches.mode, 'upgrade')
  assert.deepEqual(run(['--upgrade', 'changed.txt']).failures, ['5a'])
})

for (const [mode, failure] of [
  ['pending', '3a'], ['wrong-count', '3b'], ['writable', '3b'], ['columns', '3c'], ['guards', '3c'],
  ['bad-backup', '1d'], ['mismatch', '5c'], ['touched', '5d'], ['no-ui', '4b'],
  ...['target_settings', 'setting_operations', 'send_retry_events'].map(name => ['integration_yida_' + name, '3c']),
  ...delta.filter(name => /yida|^109_|grade_table_members/.test(name)).map(name => [name, '3b']),
]) {
  test('upgrade fails closed for ' + mode, t => {
    const { pkg, run } = fixture(t, mode)
    buildYidaAcceptance(pkg)
    assert.ok(run().failures.includes(failure))
  })
}

test('do not import a replaced installer, or accept a package by frozen commit alone', t => {
  const { pkg, run, write, files } = fixture(t)
  buildYidaAcceptance(pkg)
  write('kit/manifest.json', JSON.stringify({ version: 1, frozenCommit: FROZEN_COMMIT, files, extra: 1 }))
  assert.deepEqual(run().failures, ['1a', '5a'])
  write('kit/manifest.json', JSON.stringify({ version: 1, frozenCommit: FROZEN_COMMIT, files }))
  write('kit/metasheet-r88-test-package.mjs', 'console.error("' + canary + '")')
  assert.deepEqual(run().failures, ['1a', '5a'])
})

test('generation requires the exact v15 kit, correct frozen commit and the migration files', t => {
  assert.equal(FROZEN_COMMIT, '24295c9a0e2873dfe37945b833eeda8ac1c1b050')
  const { pkg, write, files } = fixture(t)
  write('kit/manifest.json', JSON.stringify({ version: 1, frozenCommit: V15_COMMIT, files }))
  assert.throws(() => buildYidaAcceptance(pkg), /Wrong YiDa release/)
  write('kit/manifest.json', JSON.stringify({ version: 1, frozenCommit: FROZEN_COMMIT, files }))
  write('kit/payload/packages/core-backend/migrations/' + delta[0] + '.sql', 'other')
  assert.throws(() => buildYidaAcceptance(pkg), /changed upgrade migration/)
  write('kit/r88-v15-acceptance-db.cjs', 'other')
  assert.throws(() => buildYidaAcceptance(pkg), /differs from #7255/)
})

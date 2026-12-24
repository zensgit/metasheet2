// Exercise the CLI and its actual database probe with synthetic v15 modules.
// Neither the installer, PM2, a network service nor a real database is used.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { keys } from './r88-v15-acceptance-switches.mjs'

const cli = fileURLToPath(new URL('./r88-v15-acceptance-readonly.mjs', import.meta.url))
const frozen = 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92'
const canary = 'synthetic-private-text'
const hash = createHash('sha256').update('test').digest('hex')

const preload = `
const cp = require('node:child_process')
const { Readable } = require('node:stream')
const { EventEmitter } = require('node:events')
const spawn = cp.spawnSync
const app = { name: 'metasheet-backend', pm_id: 1, pid: 7, pm2_env: {
  status: 'online', restart_time: 0, pm_uptime: Date.now(), env: { TEST: '${canary}', ...flags } } }
cp.spawnSync = (program, args, options) => {
  if (['pm2', 'cmd.exe'].includes(program)) return { status: 0, stdout: JSON.stringify([app]) }
  if (program === 'powershell.exe') return { status: 1 }
  if (program !== process.execPath || !args[0].endsWith('r88-v15-acceptance-db.cjs')) throw new Error()
  const result = spawn(program, args, options)
  if (mode === 'probe-failed') result.status = 1
  if (mode === 'probe-duplicate') result.stdout += result.stdout
  return result
}
require('node:http').get = ({ path }, fn) => {
  const ok = { status: 'ok', ok: true, success: true, extra: '${canary}' }
  const res = Readable.from([mode === 'non-json' ? 'html' : JSON.stringify(ok)])
  res.statusCode = path === '/api/health' && mode === 'api-down' ? 503 : 200
  fn(res)
  return new EventEmitter()
}
require('node:module').syncBuiltinESMExports()
`

const installer = `
export function verifyPackage() {
  if (mode === 'verification-error') throw new Error('${canary}')
  return { verified: true, frozenCommit: '${frozen}', files: 1, digest: '${hash}' }
}
export function applyPackage(options) {
  if (options.mode !== 'check') throw new Error()
  return { checked: true, backup: options.root, currentIndex: '${hash}', packagedIndex: '${hash}', omitted: '${canary}' }
}
export function readPm2Instance() {
  return { id: 1, pid: 7, online: true, restarts: 0, processEnv: { TEST: '${canary}' } }
}
export function migrations(options) {
  if (options.approved || options.target) throw new Error()
  return { listed: true, migrations: 8, pending: mode === 'pending' ? ['migration'] : [], secretSource: 'env', omitted: '${canary}' }
}
`

// The tagged-template stub refuses any unexpected SQL and requires the same
// read-only session, followed by ROLLBACK, before returning to the probe.
const driver = `
let state = 'initial'
exports.db = {
  connection: () => ({ execute: async fn => {
    await fn('session')
    if (state !== 'done') throw new Error()
  } }),
  destroy: async () => {},
}
function rows(sql, args) {
  if (state === 'initial' && sql.startsWith('BEGIN') && sql.includes('READ ONLY')) { state = 'open'; return [] }
  if (state !== 'open') throw new Error()
  if (sql === 'ROLLBACK') { state = 'done'; return [] }
  if (!sql.startsWith('SELECT')) throw new Error()
  if (sql.includes('transaction_read_only')) return [{ ro: mode === 'writable' ? 'off' : 'on' }]
  if (sql.includes('to_regclass')) return [{ ok: args[0] !== 'public.integration_yida_' + mode }]
  if (sql.includes('SELECT name FROM')) return args[0].slice(mode === 'missing-migration' ? 1 : 0).map(name => ({ name }))
  if (sql.includes('count(*)') && sql.includes('kysely_migration') && mode === 'wrong-count') return [{ n: 7 }]
  if (sql.includes('max(timestamp)')) return [{ t: null }]
  if (sql.includes('information_schema')) return [{ ok: mode !== 'missing-column' }]
  if (sql.startsWith('SELECT slot,')) return mode === 'empty' ? [] : [{ slot: 1 }, { slot: 2 }]
  if (sql.startsWith('SELECT slot FROM')) return ['empty', 'orphan'].includes(mode) ? [] : [{ slot: 2 }]
  if (sql.includes('IS DISTINCT FROM')) return [{ ok: mode !== 'wrong-ref' }]
  if (sql.includes('GROUP BY')) return []
  if (sql.includes('CURRENT_TIMESTAMP')) return [{ ok: mode !== 'clock-skew' }]
  if (sql.includes('updated_at')) return [{ n: mode === 'touched' ? 1 : 0 }]
  if (sql.includes('count(*)')) return [{ n: 8 }]
  throw new Error()
}
exports.sql = (parts, ...args) => ({ execute: async session => {
  if (session !== 'session') throw new Error()
  return { rows: rows(parts.join('?'), args) }
} })
`

function run(t, mode, upgrade = false) {
  const dir = mkdtempSync(join(tmpdir(), 'r88-v15-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (file, body) => {
    const path = join(dir, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body))
  }
  const flags = upgrade || mode === 'enabled' ? { [keys[0]]: 'true' } : {}
  const prefix = 'const mode = ' + JSON.stringify(mode) + ', flags = ' + JSON.stringify(flags) + '\n'
  write('preload.cjs', prefix + preload)
  write('metasheet-r88-test-package.mjs', prefix + installer)
  const show = {
    effectiveFile: join(dir, 'app.env'), switchCaseVariants: {}, fileCaseConflicts: [],
    switches: Object.fromEntries(keys.map(k => [k, flags[k] ?? null])),
    fileSwitches: Object.fromEntries(keys.map(k => [k, flags[k] ? [flags[k]] : []])),
  }
  write('r88-yida-switches.cjs', `exports.run = ({ mode, log }) => {
    if (mode !== 'show') throw new Error()
    log(JSON.stringify(${JSON.stringify(show)}))
  }`)
  write('app.env', Object.entries(flags).map(([k, v]) => k + '=' + v).join('\n'))
  write('approved.txt', keys.map(k => k + '=' + (flags[k] ?? 'unset')).join('\n'))
  write('manifest.json', { files: { 'index.html': hash } })
  write('index.html', 'test')
  write('backup.json', { version: 1, id: mode === 'wrong-backup' ? 'other' : hash, files: { 'index.html': null } })
  write('apps/web/dist/assets/test.js', '')
  write('plugins/plugin-integration-core/lib/stock-preparation-reparented-prep-fields.cjs', '')
  write('packages/core-backend/dist/src/db/db.js', prefix + driver)
  write('node_modules/kysely/index.js', "module.exports = require('../../packages/core-backend/dist/src/db/db.js')")
  const options = upgrade ? ['--upgrade', 'approved.txt'] : []
  const result = spawnSync(process.execPath, ['--require', './preload.cjs', cli, '.', '.', ...options],
    { cwd: dir, encoding: 'utf8', timeout: 15000 })
  const files = readdirSync(dir).filter(file => file.startsWith('r88-v15-acceptance-'))
  assert.equal(files.length, 1, result.stderr)
  const raw = readFileSync(join(dir, files[0]), 'utf8')
  for (const hidden of [canary, 'r88-v15-test-']) assert.ok(!(raw + result.stderr + result.stdout).includes(hidden))
  const { verdicts, checks } = JSON.parse(raw)
  assert.equal(verdicts.filter(v => v.id === '5a').length, 1)
  assert.equal(checks.yidaSwitches.mode, upgrade ? 'upgrade' : 'all-off')
  const fails = verdicts.filter(v => v.level === 'FAIL').map(v => v.id)
  assert.equal(result.status, fails.length ? 1 : 0)
  return { checks, fails, verdicts }
}

test('default and upgrade both check targets and ledger, and neither completes manual U5', t => {
  for (const upgrade of [false, true]) {
    const { checks, fails, verdicts } = run(t, 'good', upgrade)
    assert.deepEqual(fails, [])
    assert.equal(checks.database.yida.deliveryRowsTouchedSinceBackup, 0)
    assert.deepEqual(checks.database.yida.extraSlotRegistrations, [2])
    assert.equal(checks.yidaSwitches.rows.length, 7)
    assert.equal(verdicts.some(v => v.id === 'U5'), false)
  }
})

for (const [mode, fails] of Object.entries({
  empty: [], enabled: ['5a'], 'verification-error': ['1a', '5a'], 'wrong-backup': ['1d', '2b', '5d'],
  'api-down': ['2d'], 'non-json': ['2d'], pending: ['3a'],
  'wrong-count': ['3b'], 'missing-migration': ['3b'], 'missing-column': ['3c'],
  approved_target: ['5b', '5c'], target_registrations: ['5b', '5c'],
  saved_connections: ['5b'], setup_drafts: ['5b'], delivery_ledger: ['5d'],
  orphan: ['5c'], 'wrong-ref': ['5c'], touched: ['5d'], 'clock-skew': ['5d'],
  'probe-failed': ['3b', '3c', '5b', '5c', '5d'], 'probe-duplicate': ['3b', '3c', '5b', '5c', '5d'],
  writable: ['3b', '3c', '5b', '5c', '5d'],
})) {
  test('receipt and exit code for ' + mode, t => {
    const result = run(t, mode, mode === 'touched')
    assert.deepEqual(result.fails, fails)
  })
}

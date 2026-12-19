// A fresh, loopback-only cluster on a disposable Windows runner. No external database inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, createReadStream, openSync } from 'node:fs'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const backend = fileURLToPath(new URL('../../packages/core-backend/', import.meta.url))
const require = createRequire(path.join(backend, 'package.json'))
const archive = 'https://get.enterprisedb.com/postgresql/postgresql-17.12-1-windows-x64-binaries.zip'
const sha256 = 'a2cd8a774389347b70be7748ac4a37ef43cb6ee539c5fc3e85ae264b15e4a04c'
const locale = 'Chinese (Simplified)_China.936'
const owner = 'synthetic_owner'
const fence = 'permission_command_fence_test'
const compat = 'permission_command_compat_test'
const approvals = 'approval_windows_test'
const sentinel = 'sentinel: EXPECT_DB lane must have DATABASE_URL (a DB-expected run must never skip-green)'

export const cases = {
  authorization: [
    [fence, 'authorization-operation-fullschema', [
      'previews, commits and replays using the real fence and current migrated schema',
      'keeps real host HEAD, encoded receipt and ordinary-actor 403 paths read-only across the auth chain',
    ]],
    [fence, 'authorization-operation-exception', [
      'grants and revokes direct source while retaining role and legacy sources',
    ]],
    [compat, 'authorization-operation-exception-compat', [
      'rolls back template codes and receipt on a mandatory audit error',
    ]],
  ],
  approvals: [
    [approvals, 'approval-handler-node', [
      sentinel,
      'G-10: approve/reject/return/add_sign at a handler are 409; the seated actor CAN handle; approve at an approval node still 200',
      'a normal handler submits editable fields and completes into the recipient CC list',
    ]],
    [approvals, 'approval-can-decide-current-node', [
      sentinel,
      'a USER-seated approver at the current node reports true, and their approve is accepted',
      'the REQUESTER of a pending instance reports false, and their approve is refused 403',
    ]],
    [approvals, 'approval-legacy-decision-seat-and-node-attribution', [
      sentinel,
      '(2) NEGATIVE — the same seatless caller is refused the same way on legacy /reject',
      "(10) /reject ATTRIBUTION — the (4) discriminator on the OTHER endpoint: `/reject`'s own attribution site is separately load-bearing",
    ]],
  ],
}

const invoke = (executable, args, env = process.env, timeout = 180_000) => {
  const child = spawnSync(executable, args, {
    cwd: backend, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout, windowsHide: true,
  })
  if (child.error) throw child.error
  if (child.status !== 0) {
    // GitHub masks the random fixture passwords. Do not dump a full test report or server log.
    console.error((child.stderr || child.stdout || '').slice(-2400))
    throw new Error(`${path.basename(executable)} exited with ${child.status}`)
  }
  return child.stdout
}

async function localPort() {
  const socket = createServer()
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve))
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

async function connected(connectionString, work) {
  const { Client } = require('pg')
  const db = new Client({ connectionString, connectionTimeoutMillis: 5000 })
  await db.connect()
  try { await work(db) } finally { await db.end() }
}

async function verifyDatabase(db, name) {
  const { rows: [row] } = await db.query(`
    SELECT current_setting('server_version_num')::int AS version, d.datcollate, d.datctype,
      d.datlocprovider, pg_encoding_to_char(d.encoding) AS encoding, d.datname, current_user AS actor,
      r.oid=d.datdba AND r.oid=n.nspowner AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
        OR r.rolreplication OR r.rolbypassrls) AS ordinary_owner
    FROM pg_catalog.pg_database d JOIN pg_catalog.pg_namespace n ON n.nspname='public'
      JOIN pg_catalog.pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`)
  assert.deepEqual(row, { version: 170012, datcollate: locale, datctype: locale, datlocprovider: 'c',
    encoding: 'UTF8', datname: name, actor: owner, ordinary_owner: true })
  const { rows: extensions } = await db.query(`
    SELECT e.extname, e.extversion, count(*)::int AS members FROM pg_catalog.pg_extension e
    JOIN pg_catalog.pg_depend dep ON dep.refclassid='pg_extension'::regclass AND dep.refobjid=e.oid
      AND dep.classid='pg_proc'::regclass AND dep.deptype='e'
    JOIN pg_catalog.pg_proc p ON p.oid=dep.objid AND p.pronamespace=e.extnamespace
    WHERE e.extnamespace='public'::regnamespace AND e.extowner=current_user::regrole
      AND e.extname IN ('btree_gist','pgcrypto') AND p.prokind='f' AND p.proowner=10
    GROUP BY e.extname,e.extversion ORDER BY e.extname`)
  assert.deepEqual(extensions.map(e => [e.extname, e.extversion]), [['btree_gist', '1.7'], ['pgcrypto', '1.3']])
  assert.equal(extensions.reduce((sum, e) => sum + e.members, 0), 224)
  console.log(JSON.stringify({ ...row, extensions }))
}

const binary = (dir, name) => path.join(dir, 'pgsql', 'bin', name + '.exe')
const credentials = () => {
  const value = randomBytes(24).toString('hex')
  console.log('::add-mask::' + value)
  return value
}

async function download() {
  const dir = await mkdtemp(path.join(process.env.RUNNER_TEMP, 'ms-pg17-'))
  await appendFile(process.env.GITHUB_ENV, 'MS_PG17_FIXTURE=' + dir + '\n')
  const zip = path.join(dir, 'postgres.zip')
  console.log('Downloading the pinned EDB binary archive')
  invoke('curl.exe', ['--fail', '--location', '--proto', '=https', '--retry', '2',
    '--connect-timeout', '20', '--max-time', '160', '--retry-max-time', '225',
    '--silent', '--show-error', '--output', zip, archive], process.env, 250_000)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(zip)) hash.update(chunk)
  assert.equal(hash.digest('hex'), sha256, 'PostgreSQL binary archive checksum mismatch')
  console.log('Archive verified. Extracting PostgreSQL bin, lib and share')
  invoke('tar.exe', ['-xf', zip, '-C', dir, 'pgsql/bin', 'pgsql/lib', 'pgsql/share'])
  console.log(invoke(binary(dir, 'postgres'), ['--version']).trim())
}

async function startServer(dir, data, port) {
  const ctlLog = path.join(dir, 'pg-ctl.log')
  const fd = openSync(ctlLog, 'w')
  let child
  try {
    // The Windows server launcher may inherit standard handles in its child.
    // Use a regular file so a long-lived server cannot keep a Node pipe open.
    child = spawnSync(binary(dir, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'postgres.log'),
      '-w', '-t', '60', '-o', `-h 127.0.0.1 -p ${port}`, 'start'], {
      cwd: backend, stdio: ['ignore', fd, fd], timeout: 90_000, windowsHide: true,
    })
  } finally {
    closeSync(fd)
  }
  if (child.error || child.status !== 0) {
    const log = await readFile(ctlLog, 'utf8')
    console.error(log.slice(-1500))
    throw child.error ?? new Error(`pg_ctl exited with ${child.status}`)
  }
}

async function initialize(dir) {
  const port = await localPort()
  const bootstrap = credentials()
  const password = credentials()
  const pwfile = path.join(dir, 'init.pw')
  const data = path.join(dir, 'data')
  await writeFile(pwfile, bootstrap + '\n', { flag: 'wx' })
  console.log('Initializing an isolated UTF8 cluster with the Chinese Windows locale')
  try {
    invoke(binary(dir, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile=' + pwfile,
      '--locale-provider=libc', '--locale=' + locale, '--encoding=UTF8', '--lc-messages=C'])
  } finally {
    await rm(pwfile)
  }
  console.log('Starting PostgreSQL on loopback')
  await startServer(dir, data, port)
  console.log('PostgreSQL started; creating the synthetic databases')
  const admin = 'postgresql://postgres:' + bootstrap + '@127.0.0.1:' + port + '/'
  const databases = [fence, compat, approvals]
  await connected(admin + 'postgres', async db => {
    await db.query(`CREATE ROLE ${owner} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`)
    for (const name of databases) {
      await db.query(`CREATE DATABASE ${name} OWNER ${owner} TEMPLATE template0 ENCODING 'UTF8'
        LC_COLLATE '${locale}' LC_CTYPE '${locale}'`)
    }
  })
  for (const name of databases) {
    await connected(admin + name, db => db.query(`ALTER SCHEMA public OWNER TO ${owner}; REVOKE CREATE ON SCHEMA public FROM PUBLIC`))
  }
  await writeFile(path.join(dir, 'fixture.json'), JSON.stringify({ port, password }), { flag: 'wx' })
}

async function readFixture(dir) {
  const { port, password } = JSON.parse(await readFile(path.join(dir, 'fixture.json'), 'utf8'))
  assert.ok(Number.isInteger(port) && port > 1024 && port < 65536 && /^[0-9a-f]{48}$/.test(password))
  console.log('::add-mask::' + password)
  return 'postgresql://' + owner + ':' + password + '@127.0.0.1:' + port + '/'
}

async function migrateDatabases(dir) {
  const base = await readFixture(dir)
  for (const name of [fence, compat, approvals]) {
    console.log('Applying the complete migration set in ' + name)
    const env = { ...process.env, DATABASE_URL: base + name }
    const migrate = ['--import', 'tsx', 'src/db/migrate.ts']
    invoke(process.execPath, [...migrate, '--latest'], env)
    const status = invoke(process.execPath, [...migrate, '--list'], env)
    const applied = Number(status.match(/^Applied: (\d+)\r?$/m)?.[1])
    assert.ok(applied >= 537 && /^Pending: 0\r?$/m.test(status), 'Incomplete migration history')
    console.log(`${name}: ${applied} applied, 0 pending`)
    await connected(base + name, db => verifyDatabase(db, name))
  }
}

export function checkReport(report, file, titles) {
  assert.equal(report.success, true)
  assert.equal(report.testResults.length, 1)
  const suite = report.testResults[0]
  assert.ok(suite.name.replaceAll('\\', '/').endsWith('/' + file))
  assert.equal(suite.status, 'passed')
  for (const title of titles) {
    const selected = suite.assertionResults.filter(test => test.title === title)
    assert.equal(selected.length, 1, 'Missing or duplicate case: ' + title)
    assert.equal(selected[0].status, 'passed', 'Selected case did not pass: ' + title)
  }
  // Vitest 1.6 counts filtered-out tests as passes in its top-level summary.
  assert.equal(suite.assertionResults.filter(test => test.status === 'passed').length, titles.length)
}

async function runCases(dir, lane) {
  const base = await readFixture(dir)
  const config = lane === 'authorization' ? 'vitest.authorization-operation-realdb.config.ts' : 'vitest.integration.config.ts'
  for (const [database, stem, titles] of cases[lane]) {
    const env = { ...process.env, DATABASE_URL: base + database, EXPECT_DB: '1',
      RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false', DELEGATED_SCOPE_ACTIVATION_ENABLED: 'false',
      DELEGATED_SCOPE_EXACT_DEPARTMENT_ENABLED: 'false' }
    if (lane === 'authorization') {
      env.PERMISSION_COMMAND_FENCE_DATABASE_URL = base + fence
      env.PERMISSION_COMMAND_COMPAT_DATABASE_URL = base + compat
      env.PERMISSION_COMMAND_TEST_UNFENCED_FIXTURE = '0'
    }
    const file = 'tests/integration/' + stem + '.db.test.ts'
    const report = path.join(dir, stem + '.json')
    invoke(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', config, file,
      '--retry', '0', '--reporter=json', '--outputFile', report, '--testNamePattern', selectedPattern(titles)], env)
    checkReport(JSON.parse(await readFile(report, 'utf8')), file, titles)
    for (const title of titles) console.log('PASS', stem, title)
  }
}

export function selectedPattern(titles) {
  return '(?:' + titles.map(title => title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$'
}

async function main(command) {
  assert.ok(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_TEMP)
  if (command === 'cleanup' && !process.env.MS_PG17_FIXTURE) return
  if (command !== 'cleanup') {
    assert.ok(!Object.keys(process.env).some(key => /^(?:PERMISSION_COMMAND_|MIGRATION_|DATABASE_URL$)/i.test(key)),
      'No inherited test variants, migration overrides or database URLs allowed')
  }
  if (command === 'download') return download()
  const dir = process.env.MS_PG17_FIXTURE
  assert.equal(path.dirname(dir), path.resolve(process.env.RUNNER_TEMP))
  assert.match(path.basename(dir), /^ms-pg17-[a-zA-Z0-9]{6}$/)
  if (command === 'cleanup') {
    const data = path.join(dir, 'data')
    const pid = await readFile(path.join(data, 'postmaster.pid'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (pid) invoke(binary(dir, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'])
    return rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
  if (command === 'initialize') return initialize(dir)
  if (command === 'migrate') return migrateDatabases(dir)
  assert.ok(Object.hasOwn(cases, command))
  await runCases(dir, command)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2])

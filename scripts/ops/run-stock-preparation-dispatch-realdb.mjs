import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertDispatchReport } from './lib/stock-preparation-dispatch-report.mjs'

// The suite includes rollback DDL. Never hand it the shared integration DB or a caller's URL.
const root = fileURLToPath(new URL('../../', import.meta.url))
const backend = join(root, 'packages/core-backend')
const suite = 'tests/integration/stock-preparation-selected-append-realdb.test.ts'
const bin = '/usr/lib/postgresql/14/bin'
const host = '127.0.0.1'
const user = 'phase2'
const database = 'phase2_isolated'

async function freePort() {
  const listener = createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, host, resolve)
  })
  const { port } = listener.address()
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return String(port)
}

async function run() {
  const port = await freePort()
  const scratch = mkdtempSync(join(tmpdir(), 'dispatch-realdb-'))
  const data = join(scratch, 'data')
  const passwordFile = join(scratch, 'init')
  const report = join(scratch, 'vitest.json')
  const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LC_ALL: 'C',
    RUNNER_TRACKING_ID: process.env.RUNNER_TRACKING_ID }
  const pg = name => join(bin, name)
  function check(stage, command, args, childEnv = env, timeout = 60_000) {
    const result = spawnSync(command, args, { cwd: backend, env: childEnv, timeout, stdio: 'ignore' })
    // Do not echo raw connection errors, migration logs or synthetic test payloads to CI.
    if (result.error || result.status !== 0) throw new Error('DISPATCH_REALDB_' + stage)
  }
  let cancelled = false
  let stopChild
  const cancel = () => {
    cancelled = true
    stopChild?.()
  }
  async function runPnpm(stage, args, childEnv, timeout) {
    if (cancelled) throw new Error('DISPATCH_REALDB_CANCELLED')
    console.log('DISPATCH_REALDB_START_' + stage)
    // Interrupt the entire pnpm process group and wait for pnpm before stopping PostgreSQL.
    const child = spawn('pnpm', args, { cwd: backend, env: childEnv, stdio: 'ignore', detached: true })
    let terminated = false
    let force
    const signal = name => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, name) } catch (error) {
          if (error.code !== 'ESRCH') child.kill(name)
        }
      }
    }
    stopChild = () => {
      if (terminated) return
      terminated = true
      signal('SIGTERM')
      force = setTimeout(() => signal('SIGKILL'), 3000)
    }
    const timer = setTimeout(stopChild, timeout)
    try {
      const status = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', resolve)
      })
      if (cancelled) throw new Error('DISPATCH_REALDB_CANCELLED')
      if (terminated || status !== 0) throw new Error('DISPATCH_REALDB_' + stage)
    } finally {
      clearTimeout(timer)
      clearTimeout(force)
      stopChild = undefined
    }
  }
  let started = false
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const password = randomBytes(32).toString('hex')
    writeFileSync(passwordFile, password + '\n', { flag: 'wx', mode: 0o600 })
    check('INIT', pg('initdb'), ['-D', data, '-U', user, '--auth=scram-sha-256',
      '--pwfile', passwordFile, '--no-locale', '--encoding=UTF8'])
    unlinkSync(passwordFile)
    check('START', pg('pg_ctl'), ['-D', data, '-l', join(scratch, 'pg.log'), '-w', '-t', '30',
      '-o', `-h ${host} -p ${port} -c unix_socket_directories= -c timezone=UTC`, 'start'])
    started = true
    check('CREATE', pg('createdb'), ['-w', '-h', host, '-p', port, '-U', user, database],
      { ...env, PGPASSWORD: password })
    const url = `postgresql://${user}:${password}@${host}:${port}/${database}`
    const isolated = {
      ...env, CI: 'true', NODE_ENV: 'test', METASHEET_ENV_DIR: scratch,
      DATABASE_URL: url, TEST_DATABASE_URL: url, ISOLATED_PORT: port, METASHEET_REAL_DB_TEST_STEP: '1',
    }
    await runPnpm('MIGRATE', ['db:migrate'], isolated, 300_000)
    await runPnpm('VITEST', ['exec', 'vitest', 'run', '--config', 'vitest.integration.config.ts', suite,
      '--maxWorkers=1', '--minWorkers=1', '--retry=0', '--reporter=json', '--outputFile', report], isolated, 900_000)
    check('ZERO_SKIP', process.execPath, [join(root, 'scripts/ops/vitest-zero-skip.mjs'), report, '1'])
    const result = JSON.parse(readFileSync(report, 'utf8'))
    assertDispatchReport(result, join(backend, suite))
    return result.numPassedTests
  } finally {
    try {
      if (started || existsSync(join(data, 'postmaster.pid'))) {
        check('STOP', pg('pg_ctl'), ['-D', data, '-w', '-m', 'fast', 'stop'])
      }
      rmSync(scratch, { recursive: true })
    } finally {
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
    }
  }
}

run().then(passed => {
  console.log(`Dispatch PostgreSQL checks passed: ${passed}, skipped: 0, required lock cases: 5`)
}).catch(error => {
  const message = error instanceof Error ? error.message : ''
  console.error(/^(DISPATCH_REALDB_|STOCK_PREPARATION_DISPATCH_REPORT: )[A-Z_]+$/.test(message)
    ? message : 'DISPATCH_REALDB_FAILED')
  process.exitCode = 1
})

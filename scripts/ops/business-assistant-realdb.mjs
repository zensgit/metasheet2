import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const backend = join(root, 'packages/core-backend')

export function suiteFiles() {
  const files = readdirSync(join(backend, 'tests/integration'))
    .filter(name => /^business-assistant-.*\.test\.ts$/.test(name)).sort()
  if (files.length === 0) throw new Error('SUITES_MISSING')
  return files
}

/** Check file identity as well as the shared zero-skip assertion validator. */
export function verifyReport(reportPath, expectedFiles = suiteFiles()) {
  let report
  try { report = JSON.parse(readFileSync(reportPath, 'utf8')) } catch { throw new Error('REPORT_UNREADABLE') }
  const actual = report?.testResults?.map(file => {
    const name = typeof file.name === 'string' ? file.name.replaceAll('\\', '/') : ''
    const prefix = '/tests/integration/'
    return name.includes(prefix) ? name.slice(name.lastIndexOf(prefix) + prefix.length) : ''
  }).sort()
  if (!actual || JSON.stringify(actual) !== JSON.stringify([...expectedFiles].sort())) {
    throw new Error('SUITE_COVERAGE_INCOMPLETE')
  }
  const checked = spawnSync(process.execPath, [join(root, 'scripts/ops/vitest-zero-skip.mjs'), reportPath, String(expectedFiles.length)], {
    encoding: 'utf8', timeout: 30000,
  })
  if (checked.error || checked.status !== 0) throw new Error('REPORT_NOT_ZERO_SKIP')
  return checked.stdout.trim()
}

export function run() {
  if (!process.env.DATABASE_URL?.trim()) throw new Error('DATABASE_URL_REQUIRED')
  const expected = suiteFiles()
  const reportDir = join(root, 'artifacts/business-assistant-realdb')
  const reportPath = join(reportDir, 'vitest.json')
  mkdirSync(reportDir, { recursive: true })
  // A failed collection must never be checked against a previous successful report.
  rmSync(reportPath, { force: true })
  const requireBackend = createRequire(join(backend, 'package.json'))
  const child = spawnSync(process.execPath, [requireBackend.resolve('vitest/vitest.mjs'), 'run',
    '--config', 'vitest.business-assistant-realdb.config.ts', '--no-cache', '--retry=0',
    '--reporter=dot', '--reporter=json', `--outputFile=${reportPath}`], {
    cwd: backend,
    env: { ...process.env, RBAC_BYPASS: 'false', RBAC_TOKEN_TRUST: 'false', RBAC_OPTIONAL: '0' },
    stdio: 'inherit', timeout: 600000,
  })
  if (child.error || child.status !== 0) throw new Error('VITEST_FAILED')
  console.log(verifyReport(reportPath, expected))
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  try { run() } catch (error) {
    const key = /^[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'RUN_FAILED'
    console.error(`BUSINESS_ASSISTANT_REALDB: ${key}`)
    process.exitCode = 1
  }
}

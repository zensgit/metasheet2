import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const root = process.cwd()
const batch = readFileSync(join(root, '.github/h12-batch.txt'), 'utf8').trim()
const mutants = JSON.parse(readFileSync(join(root, '.github/h12-mutants.json'), 'utf8'))
const originals = new Map()

function pkgOf(lane) {
  return lane === 'web' ? 'apps/web' : 'packages/core-backend'
}

function readReport(lane) {
  const file = join(root, pkgOf(lane), 'artifacts/h12.json')
  if (!existsSync(file)) return null
  const report = JSON.parse(readFileSync(file, 'utf8'))
  // Vitest's JSON numPassedTests is numTotalTests - numFailedTests, so a name
  // filter that matches nothing still reports every skipped test as passed.
  let passed = 0
  let failedCount = 0
  const failed = []
  for (const suite of report.testResults || []) {
    for (const test of suite.assertionResults || []) {
      if (test.status === 'failed') {
        failedCount += 1
        const message = (test.failureMessages || []).join(' ').replace(/\s+/g, ' ').slice(0, 240)
        failed.push(`${test.fullName}: ${message}`)
      } else if (test.status === 'passed') {
        passed += 1
      }
    }
  }
  return {
    passed,
    failed: failedCount,
    total: passed + failedCount,
    names: failed.slice(0, 2),
  }
}

function runVitest(lane, testFile, filter) {
  const pkg = pkgOf(lane)
  const out = join(root, pkg, 'artifacts/h12.json')
  mkdirSync(dirname(out), { recursive: true })
  if (existsSync(out)) writeFileSync(out, '')
  const args = ['--filter', lane === 'web' ? '@metasheet/web' : '@metasheet/core-backend', 'exec', '--', 'vitest', 'run']
  if (lane === 'db') args.push('--config', 'vitest.integration.config.ts')
  args.push(testFile)
  if (filter) args.push(`--testNamePattern=${filter}`)
  args.push('--hookTimeout', '600000', '--testTimeout', '120000', '--reporter=json', '--outputFile.json=artifacts/h12.json')
  let code = 0
  try {
    execFileSync('pnpm', args, { cwd: root, stdio: 'inherit', env: process.env })
  } catch (error) {
    code = error.status ?? 1
  }
  const report = readReport(lane)
  if (!report || report.passed + report.failed === 0 || report.total === 0) {
    console.log(`H12 status=norun exit=${code} lane=${lane} file=${testFile} filter=${filter || ''}`)
    process.exit(2)
  }
  return report
}

function lineOf(mutant) {
  const text = originals.get(join(root, mutant.file))
  const at = text.indexOf(mutant.old)
  return text.slice(0, at).split('\n').length
}

function apply(mutant) {
  const path = join(root, mutant.file)
  if (!originals.has(path)) originals.set(path, readFileSync(path, 'utf8'))
  const text = originals.get(path)
  const count = text.split(mutant.old).length - 1
  if (count !== 1) {
    console.log(`H12 id=${mutant.id} status=norun reason=match-${count}`)
    process.exit(2)
  }
  writeFileSync(path, text.replace(mutant.old, mutant.new))
}

function restore(mutant) {
  const path = join(root, mutant.file)
  if (originals.has(path)) writeFileSync(path, originals.get(path))
}

function show(label, report) {
  const status = report.failed > 0 ? 'red' : 'green'
  console.log(`H12 ${label} status=${status} passed=${report.passed} failed=${report.failed} total=${report.total}`)
  for (const name of report.names) console.log(`H12 ${label} failure ${name}`)
  return status
}

if (batch === 'baseline') {
  const unit = runVitest('unit', 'tests/unit/audit-org-writers.guard.test.ts')
  const partition = runVitest('unit', 'tests/unit/audit-repository-partition.test.ts')
  const correlation = runVitest('unit', 'tests/unit/correlation.test.ts')
  const middleware = runVitest('unit', 'tests/unit/strict-session-org-middleware.test.ts')
  const auth = runVitest('unit', 'tests/unit/auth-login-routes.test.ts', 'names the organization of the new session in the audit record of an activate callback')
  const web = runVitest('web', 'tests/adminAuditView.spec.ts')
  const db = runVitest('db', 'tests/integration/audit-files-org.db.test.ts')
  const reports = [
    ['baseline-guard', unit],
    ['baseline-partition', partition],
    ['baseline-correlation', correlation],
    ['baseline-middleware', middleware],
    ['baseline-auth', auth],
    ['baseline-web', web],
    ['baseline-db', db],
  ]
  let bad = false
  for (const [label, report] of reports) if (show(label, report) !== 'green') bad = true
  if (bad) process.exit(1)
  console.log('H12 baseline status=green')
  process.exit(0)
}

const ids = batch.split('\n').map(line => line.trim()).filter(Boolean)
if (ids[0] !== 'ids') {
  console.log('H12 status=norun reason=batch')
  process.exit(2)
}
const selected = ids.slice(1).map(id => {
  const mutant = mutants.find(item => item.id === id)
  if (!mutant) {
    console.log(`H12 id=${id} status=norun reason=unknown`)
    process.exit(2)
  }
  return mutant
})

for (const mutant of selected) {
  const started = Date.now()
  apply(mutant)
  try {
    const report = runVitest(mutant.lane, mutant.testFile, mutant.filter)
    const status = report.failed > 0 ? 'red' : 'green'
    console.log(`H12 id=${mutant.id} line=${lineOf(mutant)} status=${status} passed=${report.passed} failed=${report.failed} total=${report.total} sec=${Math.round((Date.now() - started) / 1000)}`)
    for (const name of report.names) console.log(`H12 id=${mutant.id} failure ${name}`)
  } finally {
    restore(mutant)
  }
}
console.log(`H12 batch done count=${selected.length}`)

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// 一次跑完：先原样基线，绿了才逐个改弱。变红是发现，不让任务失败。
// 基线不绿则在改弱之前退出。被跳过的用例不算通过。对不上的改弱记 norun，不算仍绿。

const root = process.cwd()
const mutants = JSON.parse(readFileSync(join(root, '.github/h10-mutants.json'), 'utf8'))
const batch = readFileSync(join(root, '.github/h10-batch.txt'), 'utf8').trim()
const resultsPath = join(root, '.github/h10-results.jsonl')
const originals = new Map()

const BASELINE = [
  { label: 'baseline-doors', kind: 'vitest', integration: true, testFile: 'tests/integration/integration-core-org-doors.db.test.ts' },
  { label: 'baseline-yida', kind: 'vitest', integration: true, testFile: 'tests/integration/stock-preparation-yida-send-approvals-realdb.test.ts' },
  { label: 'baseline-root', kind: 'vitest', integration: true, testFile: 'tests/integration/org-root-tables.db.test.ts' },
  { label: 'baseline-people', kind: 'vitest', integration: true, testFile: 'tests/integration/org-people-candidates.db.test.ts' },
  { label: 'baseline-matrix', kind: 'vitest', integration: true, testFile: 'tests/integration/org-entry-points-matrix.db.test.ts' },
  { label: 'baseline-scanner', kind: 'vitest', integration: true, testFile: 'tests/integration/org-hard-rule-scanner.db.test.ts' },
  { label: 'baseline-manifests', kind: 'vitest', integration: true, testFile: 'tests/integration/org-reference-manifests.db.test.ts' },
  { label: 'baseline-node', kind: 'node', testFile: 'plugins/plugin-integration-core/__tests__/pipeline-organization.test.cjs' },
  { label: 'baseline-routes', kind: 'vitest', integration: false, testFile: 'tests/unit/after-sales-plugin-routes.test.ts', filter: 'strict communication refuses|strict HTTP uses the verified' },
  { label: 'baseline-workflow', kind: 'vitest', integration: false, testFile: 'tests/unit/after-sales-workflow-adapter.test.ts', filter: 'strict workflow|refused event' },
  { label: 'baseline-installer', kind: 'vitest', integration: false, testFile: 'tests/unit/after-sales-installer.test.ts', filter: 'stored fields' },
]

function record(entry) {
  appendFileSync(resultsPath, `${JSON.stringify(entry)}\n`)
}

function readOriginal(file) {
  const path = join(root, file)
  if (!originals.has(path)) originals.set(path, readFileSync(path, 'utf8'))
  return originals.get(path)
}

function lineOf(file, old) {
  const text = readOriginal(file)
  const at = text.indexOf(old)
  if (at < 0) return 0
  return text.slice(0, at).split('\n').length
}

function apply(mutant) {
  const path = join(root, mutant.file)
  let text = readOriginal(mutant.file)
  for (const edit of mutant.edits) {
    const count = text.split(edit.old).length - 1
    if (count !== 1) return count
    text = text.replace(edit.old, edit.new)
  }
  writeFileSync(path, text)
  return 1
}

function restore(mutant) {
  const path = join(root, mutant.file)
  if (originals.has(path)) writeFileSync(path, originals.get(path))
}

function readVitest(logName) {
  const file = join(root, 'packages/core-backend/artifacts', logName)
  if (!existsSync(file)) return null
  let report
  try {
    report = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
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
  return { passed, failed: failedCount, total: passed + failedCount, names: failed.slice(0, 6) }
}

function runVitest(lane, logName) {
  const out = join(root, 'packages/core-backend/artifacts', logName)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, '')
  const args = ['--filter', '@metasheet/core-backend', 'exec', '--', 'vitest', 'run']
  if (lane.integration) args.push('--config', 'vitest.integration.config.ts')
  args.push(lane.testFile)
  if (lane.filter) args.push(`--testNamePattern=${lane.filter}`)
  args.push('--hookTimeout', '600000', '--testTimeout', '180000', '--reporter=json', `--outputFile.json=artifacts/${logName}`)
  const log = join(root, 'packages/core-backend/artifacts/h10-logs', `${logName}.log`)
  mkdirSync(dirname(log), { recursive: true })
  let code = 0
  let output = ''
  try {
    output = execFileSync('pnpm', args, { cwd: root, encoding: 'utf8', env: process.env, maxBuffer: 32 * 1024 * 1024 })
  } catch (error) {
    code = error.status ?? 1
    output = `${error.stdout || ''}\n${error.stderr || ''}`
  }
  writeFileSync(log, output)
  const report = readVitest(logName)
  if (!report || report.total === 0) return { status: 'norun', passed: 0, failed: 0, total: 0, names: [`exit ${code}`], code }
  return { status: report.failed > 0 ? 'red' : 'green', ...report, code }
}

function runNode(lane) {
  const log = join(root, 'packages/core-backend/artifacts/h10-logs', 'node.log')
  mkdirSync(dirname(log), { recursive: true })
  let code = 0
  let output = ''
  try {
    output = execFileSync('node', [lane.testFile], { cwd: root, encoding: 'utf8', env: process.env, maxBuffer: 16 * 1024 * 1024 })
  } catch (error) {
    code = error.status ?? 1
    output = `${error.stdout || ''}\n${error.stderr || ''}`
  }
  writeFileSync(log, output)
  const passed = (output.match(/^  .+ OK$/gm) || []).length
  const failedNames = (output.match(/^FAIL: .+$/gm) || []).map(line => line.slice(6))
  if (passed + failedNames.length === 0 || (code !== 0 && failedNames.length === 0)) {
    return { status: 'norun', passed, failed: 0, total: passed, names: [`exit ${code}`], code }
  }
  return {
    status: failedNames.length > 0 ? 'red' : 'green',
    passed,
    failed: failedNames.length,
    total: passed + failedNames.length,
    names: failedNames.slice(0, 6),
    code,
  }
}

function runLane(lane, logName) {
  if (lane.kind === 'node') return runNode(lane)
  return runVitest(lane, logName)
}

function show(label, report) {
  console.log(`H10 ${label} status=${report.status} passed=${report.passed} failed=${report.failed} total=${report.total}`)
  for (const name of report.names || []) console.log(`H10 ${label} failure ${name}`)
  record({ label, ...report, names: report.names })
  return report.status
}

function selectedMutants() {
  if (batch === 'all' || batch.startsWith('all\n') || batch === 'baseline') return mutants
  const ids = batch.split('\n').map(line => line.trim()).filter(Boolean)
  if (ids[0] !== 'ids') {
    console.log('H10 status=norun reason=batch')
    process.exit(2)
  }
  return ids.slice(1).map(id => {
    const mutant = mutants.find(item => item.id === id)
    if (!mutant) {
      console.log(`H10 id=${id} status=norun reason=unknown`)
      process.exit(2)
    }
    return mutant
  })
}

mkdirSync(join(root, 'packages/core-backend/artifacts/h10-logs'), { recursive: true })

if (batch !== 'ids' && !batch.startsWith('ids\n') && process.env.H10_SKIP_BASELINE !== '1') {
  let bad = false
  for (const lane of BASELINE) {
    const report = runLane(lane, `${lane.label}.json`)
    if (show(lane.label, report) !== 'green') bad = true
  }
  if (bad) {
    console.log('H10 baseline status=red')
    process.exit(1)
  }
  console.log('H10 baseline status=green')
  record({ label: 'baseline', status: 'green' })
}

if (batch === 'baseline') {
  console.log('H10 batch done baseline-only')
  process.exit(0)
}

const done = new Set(
  (process.env.H10_DONE || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean),
)

for (const mutant of selectedMutants()) {
  if (done.has(mutant.id)) continue
  const started = Date.now()
  const matched = apply(mutant)
  if (matched !== 1) {
    console.log(`H10 id=${mutant.id} status=norun reason=match-${matched}`)
    record({ id: mutant.id, status: 'norun', reason: `match-${matched}` })
    restore(mutant)
    continue
  }
  let status = 'green'
  let passed = 0
  let failed = 0
  let total = 0
  const names = []
  let laneName = ''
  try {
    for (let index = 0; index < mutant.lanes.length; index += 1) {
      const lane = mutant.lanes[index]
      laneName = lane.kind === 'node' ? 'node' : lane.testFile.split('/').pop()
      const report = runLane(lane, `m-${mutant.id}-${index}.json`)
      passed = report.passed
      failed = report.failed
      total = report.total
      names.splice(0, names.length, ...(report.names || []))
      if (report.status === 'norun') {
        status = 'norun'
        break
      }
      if (report.status === 'red') {
        status = 'red'
        break
      }
    }
  } finally {
    restore(mutant)
  }
  const line = lineOf(mutant.file, mutant.edits[0].old)
  const sec = Math.round((Date.now() - started) / 1000)
  console.log(`H10 id=${mutant.id} line=${line} lane=${laneName} status=${status} passed=${passed} failed=${failed} total=${total} sec=${sec}`)
  for (const name of names) console.log(`H10 id=${mutant.id} failure ${name}`)
  record({ id: mutant.id, line, lane: laneName, status, passed, failed, total, sec, names, check: mutant.check })
}

console.log(`H10 batch done count=${selectedMutants().length}`)

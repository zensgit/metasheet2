import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// 一次跑完：先原样基线，绿了才逐个改弱。整份用例文件，不用标题过滤。
// 只有断言变红算见红。超时、启动失败、编译不过、对不上的改写记 norun，不算仍绿。

const root = process.cwd()
const mutants = JSON.parse(readFileSync(join(root, '.github/h7a-mutants.json'), 'utf8'))
const batch = readFileSync(join(root, '.github/h7a-batch.txt'), 'utf8').trim()
const resultsPath = join(root, '.github/h7a-results.jsonl')
const originals = new Map()
const LANE_MS = 25 * 60 * 1000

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

function runProcess(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const take = (chunk) => {
      output += chunk.toString()
      if (output.length > 1_500_000) output = output.slice(-1_000_000)
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: timedOut ? 124 : (code ?? 1), output, timedOut })
    })
  })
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
  let skipped = 0
  const failed = []
  for (const suite of report.testResults || []) {
    if (suite.message) failed.push(String(suite.message).replace(/\s+/g, ' ').slice(0, 400))
    for (const test of suite.assertionResults || []) {
      if (test.status === 'failed') {
        failedCount += 1
        const message = (test.failureMessages || []).join(' ').replace(/\s+/g, ' ').slice(0, 500)
        failed.push(`${test.fullName}: ${message}`)
      } else if (test.status === 'passed') {
        passed += 1
      } else {
        skipped += 1
      }
    }
  }
  return { passed, failed: failedCount, skipped, total: passed + failedCount, names: failed.slice(0, 6) }
}

function classify(report, output, timedOut) {
  if (timedOut) return { status: 'norun', passed: 0, failed: 0, total: 0, names: ['timeout'], reason: 'timeout' }
  if (!report || report.total === 0) {
    return { status: 'norun', passed: 0, failed: 0, total: 0, names: ['no tests started'], reason: 'norun' }
  }
  if (report.failed === 0 && report.passed > 0) {
    return { status: 'green', ...report, reason: '' }
  }
  const blob = `${(report.names || []).join('\n')}\n${output.slice(-4000)}`
  const assertion = /AssertionError|\bexpected\b|\bExpected\b|toEqual|toBe\(|toThrow|toMatch|toContain|toHaveLength|deeply equal|to be /i.test(blob)
  const infra = /Transform failed|Failed to load|Cannot find module|ECONNREFUSED|Connection terminated|password authentication failed|ENOENT|SyntaxError|error TS\d+|Test timed out|hook timed out|connect ECONN|database .* does not exist|Hook timed out|Cannot find package/i.test(blob)
  if (assertion) return { status: 'red', ...report, reason: 'assertion' }
  if (infra) return { status: 'norun', ...report, reason: 'infra' }
  return { status: 'norun', ...report, reason: 'unclassified' }
}

async function runLane(lane, logName) {
  const out = join(root, 'packages/core-backend/artifacts', logName)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, '')
  const args = ['--filter', '@metasheet/core-backend', 'exec', '--', 'vitest', 'run', '--no-cache']
  if (lane.integration) args.push('--config', 'vitest.integration.config.ts')
  args.push(lane.testFile, '--hookTimeout', '600000', '--testTimeout', '180000', '--reporter=json', `--outputFile.json=artifacts/${logName}`)
  const log = join(root, 'packages/core-backend/artifacts/h7a-logs', `${logName}.log`)
  mkdirSync(dirname(log), { recursive: true })
  const result = await runProcess('pnpm', args, LANE_MS)
  writeFileSync(log, result.output)
  return classify(readVitest(logName), result.output, result.timedOut)
}

function show(label, report) {
  console.log(`H7A ${label} status=${report.status} passed=${report.passed} failed=${report.failed} total=${report.total} skipped=${report.skipped || 0} reason=${report.reason || ''}`)
  for (const name of report.names || []) console.log(`H7A ${label} failure ${name}`)
  record({ label, status: report.status, passed: report.passed, failed: report.failed, skipped: report.skipped || 0, total: report.total, reason: report.reason || '', names: report.names })
  return report.status
}

function selectedMutants() {
  if (batch === 'all') return mutants
  const ids = batch.split('\n').map((line) => line.trim()).filter(Boolean)
  if (ids[0] !== 'ids') {
    console.log('H7A status=norun reason=batch')
    process.exit(2)
  }
  return ids.slice(1).map((id) => {
    const mutant = mutants.find((item) => item.id === id)
    if (!mutant) {
      console.log(`H7A id=${id} status=norun reason=unknown`)
      process.exit(2)
    }
    return mutant
  })
}

function baselineLanes() {
  const seen = new Set()
  const lanes = []
  for (const mutant of mutants) {
    for (const lane of mutant.lanes) {
      if (seen.has(lane.testFile)) continue
      seen.add(lane.testFile)
      lanes.push({ label: `baseline-${lane.testFile.split('/').pop()}`, ...lane })
    }
  }
  return lanes
}

mkdirSync(join(root, 'packages/core-backend/artifacts/h7a-logs'), { recursive: true })

const done = new Set(
  (process.env.H7A_DONE || '').split(',').map((item) => item.trim()).filter(Boolean),
)

if (process.env.H7A_SKIP_BASELINE !== '1') {
  let bad = false
  for (const lane of baselineLanes()) {
    const report = await runLane(lane, `${lane.label}.json`)
    if (show(lane.label, report) !== 'green') bad = true
  }
  if (bad) {
    console.log('H7A baseline status=red')
    record({ label: 'baseline', status: 'red' })
    process.exit(1)
  }
  console.log('H7A baseline status=green')
  record({ label: 'baseline', status: 'green' })
}

if (batch === 'baseline') {
  console.log('H7A batch done baseline-only')
  process.exit(0)
}

for (const mutant of selectedMutants()) {
  if (done.has(mutant.id)) continue
  const started = Date.now()
  const matched = apply(mutant)
  if (matched !== 1) {
    console.log(`H7A id=${mutant.id} status=norun reason=match-${matched}`)
    record({ id: mutant.id, status: 'norun', reason: `match-${matched}`, check: mutant.check })
    restore(mutant)
    continue
  }
  let status = 'green'
  let laneName = ''
  let reason = ''
  const names = []
  const laneReports = []
  try {
    for (let index = 0; index < mutant.lanes.length; index += 1) {
      const lane = mutant.lanes[index]
      laneName = lane.testFile.split('/').pop()
      const report = await runLane(lane, `m-${mutant.id}-${index}.json`)
      reason = report.reason || ''
      names.splice(0, names.length, ...(report.names || []))
      laneReports.push({
        lane: laneName,
        status: report.status,
        passed: report.passed,
        failed: report.failed,
        skipped: report.skipped || 0,
        total: report.total,
        reason,
        names: report.names || [],
      })
      if (report.status === 'red') {
        status = 'red'
        break
      }
      if (report.status === 'norun') {
        status = 'norun'
        break
      }
    }
  } finally {
    restore(mutant)
  }
  const last = laneReports[laneReports.length - 1] || { passed: 0, failed: 0, total: 0 }
  const line = lineOf(mutant.file, mutant.edits[0].old)
  const sec = Math.round((Date.now() - started) / 1000)
  console.log(`H7A id=${mutant.id} line=${line} lane=${laneName} status=${status} passed=${last.passed} failed=${last.failed} total=${last.total} sec=${sec} reason=${reason}`)
  for (const name of names) console.log(`H7A id=${mutant.id} failure ${name}`)
  record({
    id: mutant.id,
    line,
    lane: laneName,
    status,
    passed: last.passed,
    failed: last.failed,
    total: last.total,
    sec,
    reason,
    names,
    lanes: laneReports,
    check: mutant.check,
    file: mutant.file,
  })
}

console.log(`H7A batch done count=${selectedMutants().length}`)

// Probe harness for one GitHub job. Applies at most one weakening at a time, runs the
// named tests, then restores the file. A red that is a compile error, a missing suite,
// or a database connection failure is infra, not a kill.
import { spawn } from 'node:child_process'
import fs from 'node:fs'

const manifestPath = process.argv[2]
if (!manifestPath) {
  console.error('usage: node scripts/ops/mutation-probe.mjs <manifest.json>')
  process.exit(2)
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
const root = process.cwd()
const results = []

function run(cmd, args, { timeoutMs, env }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ code: 124, stdout, stderr: stderr + '\nPROBE_TIMEOUT' })
    }, timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

function classify(jsonText, stderr) {
  let raw
  try { raw = JSON.parse(jsonText) } catch { return { kind: 'infra', detail: 'no json', passed: 0, failed: 0, total: 0 } }
  const passed = raw.numPassedTests || 0
  const failed = raw.numFailedTests || 0
  const pending = raw.numPendingTests || 0
  const total = raw.numTotalTests || 0
  if (passed + failed === 0) return { kind: 'infra', detail: 'zero tests', passed, failed, pending, total }
  if (failed === 0 && passed > 0) return { kind: 'green', passed, failed, pending, total }
  const messages = []
  const failedNames = []
  for (const file of raw.testResults || []) {
    if (file.message) messages.push(file.message)
    for (const assertion of file.assertionResults || []) {
      if (assertion.status !== 'failed') continue
      const text = (assertion.failureMessages || []).join('\n')
      messages.push(text)
      const first = text.split('\n').map((line) => line.trim()).find(Boolean) || ''
      failedNames.push(`${assertion.fullName || assertion.title} :: ${first.slice(0, 220)}`)
    }
  }
  const blob = `${messages.join('\n')}\n${stderr}`
  const assertion = /AssertionError|Assertion|expected |Expected |toEqual|toBe\(|toThrow|toMatch/i.test(blob)
  const infra = /Transform failed|Failed to load|Cannot find module|ECONNREFUSED|Connection terminated|password authentication failed|ENOENT|SyntaxError|error TS\d|PROBE_TIMEOUT|connect ECONN|database .* does not exist|role "postgres" does not exist/i.test(blob)
  const detail = failedNames.join(' | ').slice(0, 1400)
  if (!assertion && infra) return { kind: 'infra', detail: detail || 'env or compile', passed, failed, pending, total }
  return { kind: 'kill', detail, passed, failed, pending, total }
}

async function vitest(kind, files, nameFilter, timeoutMs) {
  const out = `/tmp/probe-${process.pid}-${kind}.json`
  fs.rmSync(out, { force: true })
  const common = ['run', '--no-cache', ...files, '--reporter=json', `--outputFile.json=${out}`]
  if (nameFilter) common.push('-t', nameFilter)
  let args
  if (kind === 'web') args = ['--filter', '@metasheet/web', 'exec', 'vitest', '--watch=false', ...common]
  else if (kind === 'db') args = ['--filter', '@metasheet/core-backend', 'exec', 'vitest', '--config', 'vitest.integration.config.ts', ...common]
  else args = ['--filter', '@metasheet/core-backend', 'exec', 'vitest', ...common]
  const env = kind === 'db'
    ? { DATABASE_URL: 'postgresql://postgres@localhost:5432/metasheet_test', EXPECT_DB: '1' }
    : {}
  const result = await run('pnpm', args, { timeoutMs, env })
  const jsonText = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : ''
  const judged = classify(jsonText, `${result.stdout}\n${result.stderr}`)
  return { ...judged, code: result.code }
}

function apply(item) {
  if (!item.old) return null
  const absolute = `${root}/${item.file}`
  const original = fs.readFileSync(absolute, 'utf8')
  const count = original.split(item.old).length - 1
  if (count !== 1) return { error: `match ${count}`, original: null }
  fs.writeFileSync(absolute, original.replace(item.old, item.new))
  return { error: null, original, absolute }
}

function restore(applied) {
  if (applied?.original != null) fs.writeFileSync(applied.absolute, applied.original)
}

async function one(item) {
  const applied = apply(item)
  if (applied?.error) {
    const row = { id: item.id, status: 'infra', detail: applied.error, layers: {} }
    results.push(row)
    console.log(`RESULT ${JSON.stringify(row)}`)
    return
  }
  const layers = {}
  let status = 'green'
  try {
    const plan = [
      ['unit', item.unit, item.unitName, item.unitTimeoutMs || 12 * 60 * 1000],
      ['db', item.db, item.dbName, item.dbTimeoutMs || 20 * 60 * 1000],
      ['web', item.web, item.webName, item.webTimeoutMs || 12 * 60 * 1000],
    ]
    for (const [kind, files, name, timeoutMs] of plan) {
      if (!files?.length) continue
      const judged = await vitest(kind, files, name, timeoutMs)
      layers[kind] = { kind: judged.kind, passed: judged.passed, failed: judged.failed, pending: judged.pending, total: judged.total, detail: judged.detail || '' }
      if (judged.kind === 'kill') status = 'kill'
      else if (judged.kind === 'infra' && status !== 'kill') status = 'infra'
      if (status === 'kill') break
    }
    if (!item.unit?.length && !item.db?.length && !item.web?.length) status = 'infra'
  } finally {
    restore(applied)
  }
  const row = { id: item.id, status, layers }
  results.push(row)
  console.log(`RESULT ${JSON.stringify(row)}`)
}

for (const item of manifest.items || []) await one(item)
fs.mkdirSync('artifacts', { recursive: true })
const outPath = `artifacts/${manifest.id || 'probe'}.json`
fs.writeFileSync(outPath, JSON.stringify({ id: manifest.id, results }, null, 2))
const bad = results.filter((row) => row.status !== 'green')
console.log(`SUMMARY ${manifest.id} total=${results.length} green=${results.length - bad.length} not_green=${bad.length}`)
process.exit(bad.length ? 1 : 0)

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { renderReport } from './qian-nlu-report.mjs'
import { readBenchmark, scoreBenchmark } from './qian-nlu-score.mjs'

const web = fileURLToPath(new URL('../../apps/web/', import.meta.url))

function replay(suites) {
  const dir = mkdtempSync(join(tmpdir(), 'qian-nlu-'))
  try {
    const file = join(dir, 'vitest.json')
    const child = spawnSync(process.execPath, [
      'node_modules/vitest/vitest.mjs', 'run', '--watch=false', '--retry=0', '--reporter=json',
      '--outputFile=' + file, ...suites.map(suite => suite.file),
    ], { cwd: web, env: { ...process.env, NODE_ENV: 'test' }, stdio: 'ignore', timeout: 120_000 })
    return { run: JSON.parse(readFileSync(file, 'utf8')), status: child.status }
  } catch {
    return { run: null, status: null }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function writeReports(dir, report) {
  const columns = ['scope', 'id', 'turn', 'category', 'expected', 'observed', 'code']
  // These fields only contain internal case IDs, turn numbers and enum values.
  const rows = report.findings.map(row => columns.map(key => row[key]).join(','))
  const files = {
    'report.json': JSON.stringify(report, null, 2) + '\n',
    'findings.csv': [columns.join(','), ...rows].join('\n') + '\n',
    'report.html': renderReport(report),
  }
  mkdirSync(dir, { recursive: true })
  const staging = mkdtempSync(join(dir, '.nlu-'))
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(staging, name), body, { mode: 0o600 })
    for (const name of Object.keys(files)) renameSync(join(staging, name), join(dir, name))
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function failure(code) {
  return { ok: false, codes: [code] }
}

export function runCli(args) {
  let output, responses
  try {
    const option = { type: 'string', multiple: true }
    const { values } = parseArgs({ args, options: { 'output-dir': option, responses: option } })
    if (Object.values(values).some(paths => paths.length !== 1 || !paths[0].trim())) return failure('INVALID_ARGUMENTS')
    output = values['output-dir']?.[0]
    responses = values.responses?.[0]
  } catch {
    return failure('INVALID_ARGUMENTS')
  }
  let capture
  if (responses) {
    try {
      if (output && ['report.json', 'report.html', 'findings.csv'].some(name => resolve(output, name) === resolve(responses))) {
        return failure('INPUT_OUTPUT_COLLISION')
      }
      capture = JSON.parse(readFileSync(responses, 'utf8'))
    } catch {
      return failure('RESPONSES_READ_OR_PARSE_ERROR')
    }
  }
  let benchmark
  try {
    benchmark = readBenchmark()
  } catch {
    return failure('INVALID_BENCHMARK')
  }
  const { run, status } = replay(benchmark.suites)
  const report = scoreBenchmark(benchmark, run, status, capture)
  if (!output) return report
  try {
    writeReports(output, report)
  } catch {
    return failure('REPORT_WRITE_FAILED')
  }
  const { findings, ...summary } = report
  return { ...summary, findingsCount: findings.length }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runCli(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = report.ok ? 0 : 1
}

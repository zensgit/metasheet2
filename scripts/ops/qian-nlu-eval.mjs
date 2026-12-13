import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isMainModule } from './qian-assistant-model-eval.mjs'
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
  if (report.findings.some(row => row.expectedRequest === 'count' || row.expectedRequest === 'list')) {
    columns.push('expectedRequest', 'observedRequest')
  }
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

function sameFile(left, right) {
  if (resolve(left) === resolve(right)) return true
  const a = statSync(left, { throwIfNoEntry: false, bigint: true })
  const b = statSync(right, { throwIfNoEntry: false, bigint: true })
  return a && b && a.dev === b.dev && a.ino === b.ino
}

export function runCli(args) {
  const inputs = ['responses', 'holdout-responses', 'validation-responses']
  let output, files
  try {
    const option = { type: 'string', multiple: true }
    const options = Object.fromEntries(['output-dir', ...inputs].map(name => [name, option]))
    const { values } = parseArgs({ args, options })
    if (Object.values(values).some(paths => paths.length !== 1 || !paths[0].trim())) return failure('INVALID_ARGUMENTS')
    output = values['output-dir']?.[0]
    files = inputs.map(name => values[name]?.[0])
    const paths = files.filter(Boolean)
    if (paths.some((path, i) => paths.slice(0, i).some(other => sameFile(path, other)))) return failure('INVALID_ARGUMENTS')
  } catch {
    return failure('INVALID_ARGUMENTS')
  }
  const captures = []
  for (const [index, file] of files.entries()) {
    if (!file) continue
    try {
      if (output && ['report.json', 'report.html', 'findings.csv'].some(name => sameFile(join(output, name), file))) {
        return failure('INPUT_OUTPUT_COLLISION')
      }
      captures[index] = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return failure(inputs[index].toUpperCase().replaceAll('-', '_') + '_READ_OR_PARSE_ERROR')
    }
  }
  let benchmark
  try {
    benchmark = readBenchmark()
  } catch {
    return failure('INVALID_BENCHMARK')
  }
  const { run, status } = replay(benchmark.suites)
  const report = scoreBenchmark(benchmark, run, status, ...captures)
  if (!output) return report
  try {
    writeReports(output, report)
  } catch {
    return failure('REPORT_WRITE_FAILED')
  }
  const { findings, ...summary } = report
  return { ...summary, findingsCount: findings.length }
}

if (isMainModule(import.meta.url)) {
  const report = runCli(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = report.ok ? 0 : 1
}

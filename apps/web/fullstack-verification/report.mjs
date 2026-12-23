import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const browsers = ['chromium', 'firefox', 'webkit']

// Storage state, request headers, error messages and traces stay on the runner.
export function summarize(report, expected) {
  const projects = { chromium: 0, firefox: 0, webkit: 0 }
  const cases = new Map()
  const { stats = {}, errors = [] } = report
  let valid = Number.isInteger(expected) && expected > 0 && expected % browsers.length === 0
    && errors.length === 0 && stats.expected === expected
    && stats.unexpected === 0 && stats.skipped === 0 && stats.flaky === 0
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      // Depending on the working directory Playwright can emit separate specs per project.
      const key = JSON.stringify([spec.file, spec.line, spec.column, spec.title])
      if (!cases.has(key)) cases.set(key, new Set())
      const seen = cases.get(key)
      for (const test of spec.tests) {
        const project = test.projectName
        if (!browsers.includes(project) || seen.has(project)
          || test.expectedStatus !== 'passed' || test.status !== 'expected'
          || test.results.length !== 1 || test.results[0].status !== 'passed'
          || test.results[0].retry !== 0) {
          valid = false
          continue
        }
        seen.add(project)
        projects[project]++
      }
    }
    for (const child of suite.suites ?? []) visit(child)
  }
  visit(report)
  const passed = valid && cases.size === expected / browsers.length
    && [...cases.values()].every(seen => seen.size === browsers.length)
  return { projects, passed }
}

// A raw trace includes login form parameters, cookies and network bodies. Keep only
// the order of actions and line numbers, with no arbitrary text from a failed test.
export function traceSteps(events) {
  const steps = []
  for (const event of events) {
    if (event.type === 'before' && ['pw:api', 'test.step', 'expect', 'hook'].includes(event.method)) {
      const line = event.stack?.[0]?.line
      steps.push({ action: event.method, line: Number.isInteger(line) ? line : null })
    }
    if (event.type === 'after' && event.error) steps.push({ action: 'failed' })
  }
  return steps
}

function failureTraces(output) {
  const dir = fileURLToPath(new URL('results/', output))
  if (!existsSync(dir)) return []
  return readdirSync(dir, { recursive: true }).filter(path => path.endsWith('/trace.zip')).map(path => {
    const trace = spawnSync('unzip', ['-p', join(dir, path), 'test.trace'], { encoding: 'utf8' })
    if (trace.status !== 0) return { unavailable: true }
    try {
      return traceSteps(trace.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
    } catch {
      return { unavailable: true }
    }
  })
}

function serviceLog(file) {
  if (!existsSync(file)) return { started: false }
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
  return { lines: lines.length, errors: lines.filter(line => /\b(?:error|fatal)\b/i.test(line)).length }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const output = new URL('../verification-output/_tasks-fullstack/', import.meta.url)
  mkdirSync(output, { recursive: true })
  const raw = new URL('report.json', output)
  let report = {}
  try {
    report = JSON.parse(readFileSync(raw, 'utf8'))
  } catch {
    // Missing or truncated reports fail the gate. Do not print a parser's excerpt.
    console.error('No complete Playwright report')
  }
  const result = summarize(report, Number(process.env.EXPECTED))
  result.backend = serviceLog(new URL('backend.log', output))
  result.vite = serviceLog(new URL('vite.log', output))
  if (!result.passed) result.traces = failureTraces(output)
  writeFileSync(new URL('summary.json', output), JSON.stringify(result, null, 2))
  console.log(result)
  if (!result.passed) process.exitCode = 1
}

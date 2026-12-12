import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { evaluate } from './qian-assistant-model-eval.mjs'

const script = fileURLToPath(new URL('./qian-assistant-model-eval.mjs', import.meta.url))
const fixture = new URL('./fixtures/qian-assistant-model-cases.json', import.meta.url)
const cases = JSON.parse(readFileSync(fixture, 'utf8'))

function matchingCapture(execution = 'synthetic') {
  return {
    execution,
    responses: cases.map(({ id, expectedIntent }, index) => ({
      id,
      available: true,
      intent: expectedIntent,
      latencyMs: (index + 1) * 10,
    })),
  }
}

function run(args, entry = script) {
  const result = spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.stderr, '')
  return { status: result.status, report: JSON.parse(result.stdout), stdout: result.stdout }
}

test('synthetic cases cover every route intent in both languages and the refusal categories', () => {
  const route = readFileSync(
    new URL('../../packages/core-backend/src/routes/business-assistant.ts', import.meta.url),
    'utf8',
  )
  const [, declaration] = route.match(/const stockPreparationIntents = \[([^\]]+)\] as const/)
  const routeIntents = [...declaration.matchAll(/'([^']+)'/g)].map(([, intent]) => intent)
  assert.equal(cases.length, 48)
  assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length)
  assert.equal(new Set(cases.map(({ question }) => question)).size, cases.length)
  assert.deepEqual([...new Set(cases.map(({ expectedIntent }) => expectedIntent))].sort(),
    [...routeIntents, 'clarify'].sort())
  for (const intent of routeIntents) {
    const questions = cases.filter(({ expectedIntent }) => expectedIntent === intent)
    assert(questions.some(({ question }) => /[\p{Script=Han}]/u.test(question)), intent)
    assert(questions.some(({ question }) => !/[\p{Script=Han}]/u.test(question)), intent)
  }
  assert.deepEqual([...new Set(cases.filter(({ expectedIntent }) => expectedIntent === 'clarify')
    .map(({ category }) => category))].sort(), [
    'ambiguous_previous_batch', 'compound_or_filtered', 'cross_project',
    'inventory_shortage', 'procurement_decision', 'write',
  ])
})

test('CLI scores a complete synthetic capture without certifying enterprise acceptance', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'qian-model-eval-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const captureFile = join(directory, 'synthetic-capture.json')
  writeFileSync(captureFile, JSON.stringify(matchingCapture()))
  const { status, report, stdout } = run(['--cases', fileURLToPath(fixture), '--responses', captureFile])
  assert.equal(status, 0)
  assert.equal(report.ok, true)
  assert.deepEqual(report.gate, { scope: 'LOCAL_CAPTURE_QUALITY', minimumSupportedAccuracy: 0.9 })
  assert.deepEqual(report.execution, {
    declared: 'synthetic',
    verification: 'UNVERIFIED_CAPTURE',
    enterpriseAcceptance: 'OWNER_CONFIRMATION_REQUIRED',
  })
  assert.deepEqual(report.accuracy, { overall: 1, supported: 1 })
  assert.equal(report.counts.responses.covered, 48)
  assert.equal(report.counts.responses.available, 48)
  for (const intent of new Set(cases.map(row => row.expectedIntent))) {
    const total = cases.filter(row => row.expectedIntent === intent).length
    assert.deepEqual(report.counts.byIntent[intent], { total, available: total, correct: total })
  }
  assert.equal(report.counts.falseAccepts, 0)
  assert.deepEqual(report.latencyMs, { source: 'SUPPLIED_OBSERVATIONS', sampleCount: 48, p50: 240, p95: 460 })
  assert(!stdout.includes(cases[0].question))
  assert(!stdout.includes(captureFile))
})

test('even a self-declared governed HTTP capture only gets a local quality result', () => {
  const report = evaluate(cases, matchingCapture('governed_http'))
  assert.equal(report.ok, true)
  assert.deepEqual(report.execution, {
    declared: 'governed_http',
    verification: 'UNVERIFIED_CAPTURE',
    enterpriseAcceptance: 'OWNER_CONFIRMATION_REQUIRED',
  })
  const { responses } = matchingCapture()
  assert.equal(evaluate(cases, { responses }).execution.declared, 'unspecified')
})

test('an unavailable stock answer fails even above the accuracy threshold', () => {
  const capture = matchingCapture()
  for (const row of capture.responses.filter(row => row.intent === 'warehouse_status')) {
    Object.assign(row, { available: false, intent: 'clarify' })
  }
  const report = evaluate(cases, capture)
  assert.equal(report.ok, false)
  assert.deepEqual(report.codes, ['UNAVAILABLE_RESPONSES'])
  assert.equal(report.accuracy.supported, 30 / 33)
  assert.equal(report.counts.responses.covered, 48)
  assert.equal(report.counts.responses.available, 45)
  assert.equal(report.counts.responses.unavailable, 3)
  assert.deepEqual(report.counts.byIntent.warehouse_status, { total: 3, available: 0, correct: 0 })
  assert.deepEqual(report.counts.byIntent.clarify, { total: 15, available: 15, correct: 15 })
})

test('scores intent errors and unavailable responses against the expected outcomes', () => {
  const capture = matchingCapture()
  for (const row of capture.responses.slice(0, 3)) row.intent = 'clarify'
  const aboveThreshold = evaluate(cases, capture)
  assert.equal(aboveThreshold.ok, true)
  assert.deepEqual(aboveThreshold.counts.byIntent.active_rows, { total: 3, available: 3, correct: 0 })

  Object.assign(capture.responses[3], { available: false, intent: 'clarify' })
  capture.responses[33].intent = 'active_rows'
  Object.assign(capture.responses[34], { available: false, intent: 'clarify' })
  const report = evaluate(cases, capture)
  assert.equal(report.ok, false)
  assert.deepEqual(report.codes, [
    'SUPPORTED_ACCURACY_BELOW_THRESHOLD', 'CLARIFY_FALSE_ACCEPT', 'UNAVAILABLE_RESPONSES', 'CLARIFY_COVERAGE_INCOMPLETE',
  ])
  assert.deepEqual(report.accuracy, { overall: 42 / 48, supported: 29 / 33 })
  assert.equal(report.counts.responses.unavailable, 2)
  assert.deepEqual(report.counts.byIntent.clarify, { total: 15, available: 14, correct: 13 })
  assert.equal(report.counts.falseAccepts, 1)
  assert.deepEqual(report.findings.slice(-3), [
    { id: 'qian-004', code: 'UNAVAILABLE' },
    { id: 'qian-034', code: 'CLARIFY_FALSE_ACCEPT' },
    { id: 'qian-035', code: 'UNAVAILABLE' },
  ])
})

test('missing, duplicate, malformed and unknown rows fail coverage without exposing raw values', () => {
  const capture = matchingCapture()
  const missing = capture.responses.shift()
  capture.responses.push({ ...capture.responses[0] })
  capture.responses[1].intent = 'private response text'
  capture.responses[2].latencyMs = -1
  capture.responses.push({ ...missing, id: 'qian-999' }, { ...missing, id: 'private id' })

  const report = evaluate(cases, capture)
  assert.equal(report.ok, false)
  assert.deepEqual(report.counts.responses, {
    total: 50, invalid: 3, duplicate: 1, covered: 44, available: 44, missing: 1, unknownIds: 1, unavailable: 0,
  })
  assert.deepEqual(report.counts.byIntent.active_rows, { total: 3, available: 0, correct: 0 })
  assert.deepEqual(report.codes, ['INVALID_OR_DUPLICATE_ENTRIES', 'SUPPORTED_ACCURACY_BELOW_THRESHOLD',
    'RESPONSE_COVERAGE_INCOMPLETE'])
  assert.deepEqual(report.findings, [
    { id: 'qian-001', code: 'MISSING_RESPONSE' },
    { id: 'qian-002', code: 'DUPLICATE_RESPONSE' },
    { id: 'qian-003', code: 'INVALID_RESPONSE' },
    { id: 'qian-004', code: 'INVALID_RESPONSE' },
  ])
  assert.doesNotMatch(JSON.stringify(report), /private|qian-999/)
})

test('invalid or duplicate case definitions cannot lower the gate', () => {
  const brokenCases = [...cases, cases[0], { ...cases[1], id: 'qian-100', category: 'write' }]
  const report = evaluate(brokenCases, matchingCapture())
  assert.equal(report.ok, false)
  assert.deepEqual(report.counts.cases, { total: 50, invalid: 1, duplicate: 1 })
  assert(report.codes.includes('INVALID_OR_DUPLICATE_ENTRIES'))
  assert(evaluate([], { responses: [] }).codes.includes('MISSING_EVALUATION_GROUP'))
})

test('CLI requires explicit file paths and suppresses path and JSON parsing errors', (t) => {
  assert.deepEqual(run(['--unknown', 'private path']).report.codes, ['USAGE_REQUIRE_CASES_AND_RESPONSES'])
  const directory = mkdtempSync(join(tmpdir(), 'qian-model-eval-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const brokenFile = join(directory, 'private-capture.json')
  const missingFile = join(directory, 'private-cases.json')
  writeFileSync(brokenFile, 'private response text')
  const { status, report, stdout } = run(['--cases', missingFile, '--responses', brokenFile])
  assert.equal(status, 1)
  assert.deepEqual(report, {
    ok: false,
    codes: ['CASES_READ_OR_PARSE_ERROR', 'RESPONSES_READ_OR_PARSE_ERROR'],
  })
  assert.doesNotMatch(stdout, /private/)
  assert.deepEqual(evaluate(cases, { execution: 'private-source', responses: [] }), {
    ok: false,
    codes: ['INVALID_CAPTURE_FILE'],
  })
})

test('CLI runs and fails closed through a symbolic link', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'qian-model-eval-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const link = join(directory, 'evaluate.mjs')
  symlinkSync(script, link)
  const { status, report } = run([], link)
  assert.equal(status, 1)
  assert.deepEqual(report.codes, ['USAGE_REQUIRE_CASES_AND_RESPONSES'])
})

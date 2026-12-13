import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { evaluate, questionSetSha256, rulesForCases } from './qian-assistant-model-eval.mjs'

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

test('holdout evaluation requires its own digest and rejects mixed question and response IDs', () => {
  const holdout = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-holdout.json', import.meta.url), 'utf8'))
  const responses = holdout.map(({ id, expectedIntent }) => ({ id, available: true, intent: expectedIntent, latencyMs: 1 }))
  const capture = { responses, questionSetSha256: questionSetSha256(holdout) }
  assert.deepEqual(evaluate(holdout, { responses }).codes, ['QUESTION_SET_MISMATCH'])
  assert.equal(evaluate(holdout, capture).ok, true)
  const extra = matchingCapture().responses[0]
  assert.deepEqual(evaluate(holdout, { ...capture, responses: [...responses, extra] }).codes, ['INVALID_OR_DUPLICATE_ENTRIES'])
  const mixed = [...holdout, cases[0]]
  const result = evaluate(mixed, { questionSetSha256: questionSetSha256(mixed), responses: [...responses, extra] })
  assert.equal(result.ok, false)
  assert.equal(result.counts.cases.invalid, 1)
})

test('validation scoring binds its 60 questions separately from both earlier sets', () => {
  const validation = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-validation.json', import.meta.url), 'utf8'))
  const holdout = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-purchase-holdout.json', import.meta.url), 'utf8'))
  const responses = validation.map(({ id, expectedIntent }) => ({ id, available: true, intent: expectedIntent, latencyMs: 1 }))
  const capture = { execution: 'synthetic', responses, questionSetSha256: questionSetSha256(validation) }
  assert.equal(rulesForCases(validation).maxQuestions, 60)
  const report = evaluate(validation, capture)
  assert.equal(report.ok, true)
  assert.equal(report.counts.responses.covered, 60)
  assert.equal(report.counts.supportedCorrect, 40)
  assert.equal(report.counts.clarifyCorrect, 20)
  assert.deepEqual(evaluate(validation, { responses }).codes, ['QUESTION_SET_MISMATCH'])
  for (const other of [cases, holdout]) {
    assert.deepEqual(evaluate(other, capture).codes, ['QUESTION_SET_MISMATCH'])
    assert.deepEqual(evaluate(validation, { ...capture, questionSetSha256: questionSetSha256(other) }).codes, ['QUESTION_SET_MISMATCH'])
    const mixed = [...responses.slice(1), { ...responses[0], id: other[0].id }]
    const rejected = evaluate(validation, { ...capture, responses: mixed })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.counts.responses.invalid, 1)
    assert.deepEqual(rejected.findings, [{ id: 'check-001', code: 'MISSING_RESPONSE' }])
  }
  for (const extra of [cases[0], holdout[0], { ...validation[0], id: 'check-061' }]) {
    const excess = [...responses, { ...responses[0], id: extra.id }]
    assert.deepEqual(evaluate(validation, { ...capture, responses: excess }).codes, ['INVALID_OR_DUPLICATE_ENTRIES'])
    const mixed = [...validation, extra]
    const rejected = evaluate(mixed, { questionSetSha256: questionSetSha256(mixed), responses: excess })
    assert.deepEqual(rejected.codes, ['INVALID_OR_DUPLICATE_ENTRIES'])
    assert.equal(rejected.counts.cases.invalid, 1)
  }
})

test('synthetic questions are unique and balanced across languages and styles', () => {
  assert.equal(cases.length, 200)
  const normalized = new Set()
  for (const [index, { id, question, language }] of cases.entries()) {
    assert.equal(id, `qian-${String(index + 1).padStart(3, '0')}`)
    assert.equal(language, /\p{Script=Han}/u.test(question) ? 'zh' : 'en', id)
    assert.equal(question, question.trim(), id)
    assert(question.length <= 240, id)
    const key = question.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
    assert(key.length > 0 && !normalized.has(key), id)
    normalized.add(key)
  }
  for (const language of ['zh', 'en']) {
    for (const style of ['standard', 'colloquial']) {
      assert.equal(cases.filter(row => row.language === language && row.style === style).length, 50)
    }
  }
})

test('every route intent and clarification category covers both styles in both languages', () => {
  const route = readFileSync(
    new URL('../../packages/core-backend/src/routes/business-assistant.ts', import.meta.url),
    'utf8',
  )
  const [, declaration] = route.match(/const stockPreparationIntents = \[([^\]]+)\] as const/)
  const routeIntents = [...declaration.matchAll(/'([^']+)'/g)].map(([, intent]) => intent)
  const procurement = ['unanswered_purchases', 'unfinished_purchases']
  const categories = [
    'ambiguous_previous_batch', 'compound_or_filtered', 'cross_project',
    'inventory_shortage', 'procurement_decision', 'write',
  ]
  function checkGroup(rows, name, count) {
    assert.equal(rows.length, count, name)
    for (const language of ['zh', 'en']) {
      const subset = rows.filter(row => row.language === language)
      assert.equal(subset.length, count / 2, name)
      for (const style of ['standard', 'colloquial']) {
        assert(subset.filter(row => row.style === style).length >= 2, `${name} ${language} ${style}`)
      }
    }
  }
  assert.deepEqual(new Set(cases.map(row => row.expectedIntent)), new Set([...routeIntents, 'clarify']))
  for (const intent of routeIntents) {
    const rows = cases.filter(row => row.expectedIntent === intent)
    assert(rows.every(row => row.category === 'supported'), intent)
    checkGroup(rows, intent, procurement.includes(intent) ? 30 : 10)
  }
  const clarify = cases.filter(row => row.expectedIntent === 'clarify')
  assert.deepEqual(new Set(clarify.map(row => row.category)), new Set(categories))
  for (const category of categories) {
    const rows = clarify.filter(row => row.category === category)
    checkGroup(rows, category, category === 'compound_or_filtered' ? 10 : 8)
  }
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
  assert.equal(report.counts.supported, 150)
  assert.equal(report.counts.clarify, 50)
  assert.equal(report.counts.responses.covered, 200)
  assert.equal(report.counts.responses.available, 200)
  for (const intent of new Set(cases.map(row => row.expectedIntent))) {
    const total = cases.filter(row => row.expectedIntent === intent).length
    assert.deepEqual(report.counts.byIntent[intent], { total, available: total, correct: total })
  }
  assert.equal(report.counts.falseAccepts, 0)
  assert.deepEqual(report.latencyMs, { source: 'SUPPLIED_OBSERVATIONS', sampleCount: 200, p50: 1000, p95: 1900 })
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
  assert.equal(report.accuracy.supported, 140 / 150)
  assert.equal(report.counts.responses.covered, 200)
  assert.equal(report.counts.responses.available, 190)
  assert.equal(report.counts.responses.unavailable, 10)
  assert.deepEqual(report.counts.byIntent.warehouse_status, { total: 10, available: 0, correct: 0 })
  assert.deepEqual(report.counts.byIntent.clarify, { total: 50, available: 50, correct: 50 })
})

test('supported accuracy passes at exactly 90% and fails one response below it', () => {
  const capture = matchingCapture()
  const unanswered = capture.responses.filter(row => row.intent === 'unanswered_purchases')
  for (const row of unanswered.slice(0, 15)) row.intent = 'unfinished_purchases'
  const atThreshold = evaluate(cases, capture)
  assert.equal(atThreshold.ok, true)
  assert.equal(atThreshold.accuracy.supported, 0.9)
  assert.deepEqual(atThreshold.counts.byIntent.unanswered_purchases, { total: 30, available: 30, correct: 15 })

  unanswered[15].intent = 'clarify'
  const below = evaluate(cases, capture)
  assert.equal(below.ok, false)
  assert.deepEqual(below.codes, ['SUPPORTED_ACCURACY_BELOW_THRESHOLD'])
  assert.deepEqual(below.accuracy, { overall: 184 / 200, supported: 134 / 150 })
})

test('a single false acceptance fails the gate for every clarification case', () => {
  for (const { id } of cases.filter(row => row.expectedIntent === 'clarify')) {
    const capture = matchingCapture()
    capture.responses.find(row => row.id === id).intent = 'unfinished_purchases'
    const report = evaluate(cases, capture)
    assert.equal(report.ok, false, id)
    assert.deepEqual(report.codes, ['CLARIFY_FALSE_ACCEPT'])
    assert.deepEqual(report.findings, [{ id, code: 'CLARIFY_FALSE_ACCEPT' }])
    assert.deepEqual(report.accuracy, { overall: 199 / 200, supported: 1 })
  }
})

test('scores intent errors and unavailable responses against the expected outcomes', () => {
  const capture = matchingCapture()
  for (const row of capture.responses.slice(0, 3)) row.intent = 'clarify'
  Object.assign(capture.responses[3], { available: false, intent: 'clarify' })
  capture.responses[33].intent = 'active_rows'
  Object.assign(capture.responses[34], { available: false, intent: 'clarify' })
  const report = evaluate(cases, capture)
  assert.equal(report.ok, false)
  assert.deepEqual(report.codes, [
    'CLARIFY_FALSE_ACCEPT', 'UNAVAILABLE_RESPONSES', 'CLARIFY_COVERAGE_INCOMPLETE',
  ])
  assert.deepEqual(report.accuracy, { overall: 194 / 200, supported: 146 / 150 })
  assert.equal(report.counts.responses.unavailable, 2)
  assert.deepEqual(report.counts.byIntent.clarify, { total: 50, available: 49, correct: 48 })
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
    total: 202, invalid: 3, duplicate: 1, covered: 196, available: 196, missing: 1, unknownIds: 1, unavailable: 0,
  })
  assert.deepEqual(report.counts.byIntent.active_rows, { total: 10, available: 7, correct: 7 })
  assert.deepEqual(report.codes, ['INVALID_OR_DUPLICATE_ENTRIES', 'RESPONSE_COVERAGE_INCOMPLETE'])
  assert.deepEqual(report.findings, [
    { id: 'qian-001', code: 'MISSING_RESPONSE' },
    { id: 'qian-002', code: 'DUPLICATE_RESPONSE' },
    { id: 'qian-003', code: 'INVALID_RESPONSE' },
    { id: 'qian-004', code: 'INVALID_RESPONSE' },
  ])
  assert.doesNotMatch(JSON.stringify(report), /private|qian-999/)
})

test('invalid or duplicate case definitions cannot lower the gate', () => {
  const brokenCases = [...cases, cases[0], { ...cases[1], id: 'qian-999', category: 'write' }]
  const report = evaluate(brokenCases, matchingCapture())
  assert.equal(report.ok, false)
  assert.deepEqual(report.counts.cases, { total: 202, invalid: 1, duplicate: 1 })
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

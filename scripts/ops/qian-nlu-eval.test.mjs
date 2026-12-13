import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { questionSetSha256 } from './qian-assistant-model-eval.mjs'
import { runCli, writeReports } from './qian-nlu-eval.mjs'
import { renderReport } from './qian-nlu-report.mjs'
import { readBenchmark, scoreBenchmark, scoreCapture, scoreDialogues, scoreLocal, validatePurchaseSets } from './qian-nlu-score.mjs'

const benchmark = readBenchmark()
const { cases, suites } = benchmark

// Synthetic runner output and response observations exercise scoring only.
function successfulRun() {
  return {
    success: true, numTotalTests: 50, numPassedTests: 50, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numTotalTestSuites: 2, numPassedTestSuites: 2, numFailedTestSuites: 0, numPendingTestSuites: 0,
    testResults: suites.map(suite => ({
      name: '/web/' + suite.file, status: 'passed',
      assertionResults: suite.rows.map(({ id }) => ({ title: id, status: 'passed', failureMessages: [] })),
    })),
  }
}

function observations(rows = cases) {
  return {
    execution: 'synthetic',
    responses: rows.map(({ id, expectedIntent }) => ({ id, intent: expectedIntent, available: true, latencyMs: 3000 })),
  }
}

function holdoutObservations() {
  return { ...observations(benchmark.holdout), questionSetSha256: questionSetSha256(benchmark.holdout) }
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'qian-nlu-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('real single-turn routing distinguishes unrecognized, answerable and explicit clarification cases', () => {
  const report = scoreBenchmark(benchmark, successfulRun(), 0)
  const { single, dialogues, model } = report
  assert.equal(report.ok, true)
  assert.equal(model, null)
  assert.equal(report.holdoutModel, null)
  assert(!renderReport(report).includes('题需要模型建议'))
  assert.equal(single.supported.total, 150)
  assert.equal(single.clarify.total, 50)
  assert.equal(single.wrong, 0)
  assert.equal(single.falseAccepts, 0)
  assert.equal(single.needsModel, 200 - single.supported.correct - single.clarify.correct)
  assert.equal(single.needsModel, report.findings.filter(row => row.scope === 'local').length)
  assert(single.byIntent.unanswered_purchases.correct >= 25)
  assert(single.byIntent.unfinished_purchases.correct >= 28)
  assert(single.byStyle.colloquial.correct >= 23)
  assert(single.byClarification.ambiguous_previous_batch.correct >= 1)
  assert.equal(single.byStyle.colloquial.total, 75)
  assert.equal(single.byLanguage.en.total, 75)
  assert.deepEqual(dialogues.bySuite, { board: { total: 30, passed: 30 }, follow: { total: 20, passed: 20 } })
  assert.equal(dialogues.verifiedTurns, dialogues.turns)
  assert(dialogues.turns >= 193)
  assert(dialogues.exactResultsVerified)
})

test('checks the original purchase regression set without changing the 200-response model contract', () => {
  const report = scoreBenchmark(benchmark, successfulRun(), 0, observations())
  const { holdout, model } = report
  assert(report.ok)
  assert.equal(report.holdoutModel, null)
  assert.equal(model.counts.cases.total, 200)
  assert.equal(model.latencyMs.sampleCount, 200)
  assert.equal(holdout.supported.total, 40)
  assert.equal(holdout.clarify.total, 20)
  assert.equal(holdout.byLanguage.en.total, 20)
  assert.equal(holdout.byLanguage.zh.total, 20)
  assert.equal(holdout.byStyle.colloquial.total, 40)
  assert(holdout.byIntent.unanswered_purchases.correct >= 19)
  assert(holdout.byIntent.unfinished_purchases.correct >= 18)
  assert.equal(holdout.falseAccepts, 0)
  assert.equal(holdout.wrong, 0)
  assert.equal(holdout.needsModel, 60 - holdout.supported.correct - holdout.clarify.correct)
  const gaps = report.findings.filter(row => row.scope === 'holdout')
  assert.equal(gaps.length, holdout.needsModel)
  assert(gaps.every(row => row.id.startsWith('probe-') && row.code === 'REQUIRES_MODEL'))
})

test('blind prompts must be balanced and distinct from each other, prior sets and all dialogue turns', () => {
  const { blind, holdout } = benchmark
  for (const source of [cases[0], holdout[0], blind[1], ...suites.map(suite => suite.rows[0].turns[1])]) {
    const changed = structuredClone(benchmark)
    changed.blind[0].question = '  ' + source.question.toUpperCase() + '？！'
    assert.throws(() => validatePurchaseSets(changed), /INVALID_BLIND_FIXTURE/)
  }
  for (const change of [
    rows => rows.pop(),
    rows => { rows[0].id = holdout[0].id },
    rows => { rows[0].question = null },
    rows => { rows[0].question = '？！' },
    rows => { rows[0].style = 'standard' },
    rows => { rows[0].language = rows[0].language === 'en' ? 'zh' : 'en' },
  ]) {
    const changed = structuredClone(benchmark)
    change(changed.blind)
    assert.throws(() => validatePurchaseSets(changed), /INVALID_BLIND_FIXTURE/)
  }
})

test('blind purchase prompts score only on the local router, outside both model captures', () => {
  const local = scoreBenchmark(benchmark, successfulRun(), 0)
  const report = scoreBenchmark(benchmark, successfulRun(), 0, observations(), holdoutObservations())
  const { blind, model, holdoutModel } = report
  assert.deepEqual(blind, local.blind)
  assert.equal(blind.supported.total, 40)
  assert.equal(blind.clarify.total, 20)
  assert.equal(blind.byStyle.colloquial.total, 40)
  assert.equal(blind.byIntent.unanswered_purchases.total, 20)
  assert.equal(blind.byIntent.unfinished_purchases.total, 20)
  assert.equal(blind.byLanguage.en.total, 20)
  assert.equal(blind.byLanguage.zh.total, 20)
  // Preserve the first unseen run of 7e535f55d as a regression floor. A
  // future generalization claim needs a different, independently frozen set.
  assert(blind.byIntent.unanswered_purchases.correct >= 9)
  assert(blind.byIntent.unfinished_purchases.correct >= 4)
  assert.equal(blind.wrong, 0)
  assert.equal(blind.falseAccepts, 0)
  assert.equal(blind.supported.correct + blind.clarify.correct + blind.needsModel + blind.wrong, 60)
  const findings = report.findings.filter(row => row.scope === 'blind')
  assert.equal(findings.length, blind.needsModel + blind.wrong)
  assert(findings.every(row => /^blind-\d{3}$/.test(row.id)))
  assert.equal(report.findings.filter(row => row.id.startsWith('blind-')).length, findings.length)
  assert.equal('blindModel' in report, false)
  assert.equal(model.counts.cases.total, 200)
  assert.equal(holdoutModel.counts.cases.total, 60)
  assert.equal(model.fallback.total, local.single.needsModel)
  assert.equal(holdoutModel.fallback.total, local.holdout.needsModel)
  const html = renderReport(report)
  assert(html.includes('采购口语回归题 · 原留出集'))
  assert(html.includes('采购口语盲测题 · 仅本地评分'))
  const explicit = local.single.clarify.correct + local.holdout.clarify.correct + blind.clarify.correct
  assert(html.includes(`共 90 题，明确提示澄清 ${explicit} 题，未识别 ${90 - explicit} 题，误接收 0 题。`))
  assert(!renderReport({ ...report, blind: undefined, findings: [] }).includes('采购口语盲测题'))
  assert.equal(html.match(/data-scope="blind"/g)?.length ?? 0, findings.length)
  assert(!html.includes('blind_fallback'))
  assert.deepEqual(runCli(['--blind-responses', 'ignored']), { ok: false, codes: ['INVALID_ARGUMENTS'] })
})

test('a false acceptance on a blind boundary blocks the report without creating any model credit', () => {
  const changed = structuredClone(benchmark)
  const row = changed.blind.find(row => row.category === 'write')
  row.question = '查未回复'
  const report = scoreBenchmark(changed, successfulRun(), 0, observations(), holdoutObservations())
  assert.equal(report.ok, false)
  assert(report.codes.includes('LOCAL_ROUTING_ERROR'))
  const finding = report.findings.find(entry => entry.id === row.id)
  assert.equal(finding.scope, 'blind')
  assert.equal(finding.code, 'CLARIFY_FALSE_ACCEPT')
  assert.equal(report.model.ok, true)
  assert.equal(report.holdoutModel.ok, true)
  const html = renderReport(report)
  assert(html.includes('value="blind"'))
  const explicit = report.single.clarify.correct + report.holdout.clarify.correct + report.blind.clarify.correct
  assert(html.includes(`共 90 题，明确提示澄清 ${explicit} 题，未识别 ${89 - explicit} 题，误接收 1 题。`))
  assert(html.includes(`data-id="${row.id}" data-scope="blind" data-code="CLARIFY_FALSE_ACCEPT"`))
})

test('a holdout-only capture scores its own local misses without claiming a primary model score', () => {
  const report = scoreBenchmark(benchmark, successfulRun(), 0, undefined, holdoutObservations())
  const { holdout, holdoutModel } = report
  assert.equal(report.ok, true)
  assert.equal(report.model, null)
  assert.equal(holdoutModel.counts.cases.total, 60)
  assert.equal(holdoutModel.latencyMs.sampleCount, 60)
  assert.deepEqual(holdoutModel.byStyle, { colloquial: { total: 40, correct: 40 } })
  assert.equal(holdoutModel.execution.verification, 'UNVERIFIED_CAPTURE')
  assert.equal(holdoutModel.execution.enterpriseAcceptance, 'OWNER_CONFIRMATION_REQUIRED')
  const supported = 40 - holdout.supported.correct
  const clarify = 20 - holdout.clarify.correct
  assert.deepEqual(holdoutModel.fallback, {
    total: holdout.needsModel, supported, supportedCorrect: supported, clarify, clarifyCorrect: clarify,
    falseAccepts: 0, unscorable: 0,
  })
  const html = renderReport(report)
  assert(html.includes('模型回放<span>未评估</span>'))
  assert(html.includes('采购口语留出题 · 模型回放'))
  assert(html.includes('全部 60 题'))
  assert(!html.includes('全部 200 题'))
})

test('holdout errors fail the combined report without changing the 200-question gate or findings', () => {
  const primary = scoreBenchmark(benchmark, successfulRun(), 0, observations())
  const capture = holdoutObservations()
  const gap = primary.findings.find(row => row.scope === 'holdout' && row.expected === 'clarify')
  capture.responses.find(row => row.id === gap.id).intent = 'warehouse_status'
  for (const row of capture.responses.slice(0, 4)) row.latencyMs++
  const report = scoreBenchmark(benchmark, successfulRun(), 0, observations(), capture)
  assert.equal(report.ok, false)
  assert.deepEqual(report.model, primary.model)
  assert.deepEqual(report.codes, ['HOLDOUT_CLARIFY_FALSE_ACCEPT', 'HOLDOUT_P95_ABOVE_THRESHOLD'])
  assert.deepEqual(report.holdoutModel.codes, ['CLARIFY_FALSE_ACCEPT', 'P95_ABOVE_THRESHOLD'])
  assert.equal(report.holdoutModel.fallback.falseAccepts, 1)
  assert.equal(report.holdoutModel.latencyMs.p95, 3001)
  assert.deepEqual(report.findings.slice(1), primary.findings)
  assert.deepEqual(report.findings[0], {
    scope: 'holdout_model', id: gap.id, category: gap.category, expected: 'clarify',
    observed: 'warehouse_status', code: 'CLARIFY_FALSE_ACCEPT',
  })
  const html = renderReport(report)
  assert(html.includes('value="holdout_model"'))
  assert(html.includes('value="holdout_fallback"'))
  assert(!html.includes('value="fallback"'))
})

test('holdout captures require their own question digest and cannot mix case IDs', () => {
  for (const capture of [observations(benchmark.holdout), { ...holdoutObservations(), questionSetSha256: questionSetSha256(cases) }]) {
    const report = scoreBenchmark(benchmark, successfulRun(), 0, observations(), capture)
    assert.equal(report.ok, false)
    assert.equal(report.model.ok, true)
    assert.equal(report.holdoutModel, null)
    assert.deepEqual(report.codes, ['HOLDOUT_QUESTION_SET_MISMATCH'])
    assert(!report.findings.some(row => row.scope === 'holdout_model'))
  }
  const swapped = scoreBenchmark(benchmark, successfulRun(), 0, holdoutObservations(), observations())
  assert.deepEqual(swapped.codes, ['QUESTION_SET_MISMATCH', 'HOLDOUT_QUESTION_SET_MISMATCH'])
  assert.equal(swapped.model, null)
  assert.equal(swapped.holdoutModel, null)

  const mixed = holdoutObservations()
  mixed.responses[0] = observations().responses[0]
  const report = scoreBenchmark(benchmark, successfulRun(), 0, observations(), mixed)
  assert.equal(report.ok, false)
  assert(report.codes.includes('HOLDOUT_INVALID_OR_DUPLICATE_ENTRIES'))
  assert(report.codes.includes('HOLDOUT_RESPONSE_COVERAGE_INCOMPLETE'))
  assert.equal(report.holdoutModel.counts.responses.missing, 1)
  assert.equal(report.model.counts.responses.missing, 0)
  assert.equal(report.findings[0].scope, 'holdout_model')
  assert.equal(report.findings[0].code, 'MISSING_RESPONSE')
})

test('a holdout false acceptance alone blocks the local report', () => {
  const changed = structuredClone(benchmark)
  const row = changed.holdout.find(row => row.category === 'write')
  row.question = '查未回复'
  const report = scoreBenchmark(changed, successfulRun(), 0)
  assert.equal(report.ok, false)
  assert.equal(report.single.wrong, 0)
  assert.equal(report.holdout.falseAccepts, 1)
  assert.equal(report.findings[0].id, row.id)
  assert.equal(report.findings[0].scope, 'holdout')
  assert.equal(report.findings[0].code, 'CLARIFY_FALSE_ACCEPT')
})

test('the shared board router never reads labels and an unknown is not a successful clarification', () => {
  const result = scoreLocal([
    { ...cases[0], question: '查未完成' },
    { ...cases[1], question: '查未回复', expectedIntent: 'clarify', category: 'write' },
    { ...cases[2], question: 'Something unspecified', expectedIntent: 'clarify', category: 'cross_project' },
  ])
  assert.deepEqual(result.codes, ['LOCAL_ROUTING_ERROR'])
  assert.equal(result.single.wrong, 2)
  assert.equal(result.single.falseAccepts, 1)
  assert.equal(result.single.clarify.correct, 0)
  assert.equal(result.single.needsModel, 1)
  assert.deepEqual(result.findings.map(row => row.code), [
    'SUPPORTED_INTENT_MISMATCH', 'CLARIFY_FALSE_ACCEPT', 'REQUIRES_MODEL',
  ])
})

test('the purchase preview only contains the exact intersection after an explicit external purchase choice', () => {
  const business = JSON.parse(readFileSync(new URL('./fixtures/qian-nlu-business.json', import.meta.url)))
  const eligible = business.purchases.filter(p => p.active && p.project === business.project && p.choice === business.purchaseOption)
  assert.deepEqual(eligible.filter(p => !p.reply).map(p => p.id), ['A', 'C'])
  assert.deepEqual(eligible.filter(p => !p.done).map(p => p.id), ['A', 'B'])
  const example = suites[0].rows.find(row => row.id === 'board-029')
  assert.equal(example.turns[0].select, business.purchaseOption)
  assert.deepEqual(example.turns.map(turn => [turn.expect, turn.rows]), [
    ['list', ['A', 'C']], ['list', ['A']], ['count', ['A']], ['preview', ['A']], ['disabled', []],
  ])
})

test('missing, duplicate, swapped, skipped, extra and unsuccessful runs never certify complete results', () => {
  for (const mutate of [
    run => run.testResults.pop(),
    run => run.testResults[0].assertionResults.pop(),
    run => { run.testResults[0].assertionResults[0].title = 'board-002' },
    run => { run.testResults[0].assertionResults[0].title = 'follow-001' },
    run => { run.testResults[0].assertionResults[0].status = 'pending' },
    run => run.testResults[0].assertionResults.push({ title: 'other', status: 'passed' }),
    run => { run.success = false },
    run => { run.numPassedTests = 49 },
    run => { run.numTodoTests = 1 },
    run => { run.numPendingTestSuites = 1 },
    run => { run.testResults[0].status = 'failed' },
  ]) {
    const run = successfulRun()
    mutate(run)
    const { codes, dialogues } = scoreDialogues(suites, run, 0)
    assert(codes.includes('REPLAY_INCOMPLETE'))
    assert.equal(dialogues.exactResultsVerified, false)
  }
  assert(scoreDialogues(suites, successfulRun(), 1).codes.includes('REPLAY_INCOMPLETE'))
  assert.equal(scoreDialogues(suites, null, null).findings.length, 50)
})

test('one bad result blocks a 98% run and reports only a valid first failing turn and code', () => {
  for (const [message, expected] of [
    ['Error: TURN_2_ROW_IDS\n    at private-value', { turn: 2, code: 'ROW_IDS' }],
    ['TURN_3_SIDE_EFFECT', { turn: 3, code: 'SIDE_EFFECT' }],
    ['TURN_900_ROW_IDS', { code: 'TEST_FAILED' }],
    ['TURN_2_PRIVATE_VALUE', { code: 'TEST_FAILED' }],
    ['not a replay error', { code: 'TEST_FAILED' }],
  ]) {
    const run = successfulRun()
    Object.assign(run, { success: false, numFailedTests: 1, numPassedTests: 49, numFailedTestSuites: 1, numPassedTestSuites: 1 })
    run.testResults[0].status = 'failed'
    Object.assign(run.testResults[0].assertionResults[0], { status: 'failed', failureMessages: [message] })
    const report = scoreBenchmark(benchmark, run, 1)
    assert.equal(report.ok, false)
    assert.equal(report.dialogues.accuracy, 0.98)
    assert.equal(report.dialogues.exactResultsVerified, false)
    assert.equal(report.dialogues.verifiedTurns, report.dialogues.turns - 3)
    assert.deepEqual(report.codes, ['DIALOGUE_MISMATCH'])
    assert.deepEqual(report.findings[0], { scope: 'dialogue', id: 'board-001', category: 'unanswered', ...expected })
  }
})

test('standard and colloquial capture thresholds are applied independently of the overall model score', () => {
  for (const [style, maxErrors] of [['standard', 3], ['colloquial', 7]]) {
    const capture = observations()
    const subset = capture.responses.filter((_, i) => cases[i].category === 'supported' && cases[i].style === style)
    for (const row of subset.slice(0, maxErrors)) row.intent = 'clarify'
    const passing = scoreCapture(cases, capture)
    assert.equal(passing.model.ok, true)
    assert.equal(passing.model.execution.verification, 'UNVERIFIED_CAPTURE')
    assert.equal(passing.model.execution.enterpriseAcceptance, 'OWNER_CONFIRMATION_REQUIRED')
    subset[maxErrors].intent = 'clarify'
    const failing = scoreCapture(cases, capture)
    assert.equal(failing.model.ok, false)
    assert.deepEqual(failing.codes, [style.toUpperCase() + '_ACCURACY_BELOW_THRESHOLD'])
    assert.equal(failing.findings.length, maxErrors + 1)
    assert.equal(failing.findings[0].observed, 'clarify')
  }
})

test('only current board misses contribute to suggested intents, while the full capture still gates', () => {
  const capture = observations()
  const { single, findings } = scoreLocal(cases)
  const supported = single.supported.total - single.supported.correct
  const clarify = single.clarify.total - single.clarify.correct
  const direct = capture.responses.find(row => row.intent === 'clarify' && !findings.some(gap => gap.id === row.id))
  direct.intent = 'warehouse_status'
  const report = scoreBenchmark(benchmark, successfulRun(), 0, capture)
  assert.deepEqual(report.model.fallback, {
    total: single.needsModel, supported, supportedCorrect: supported, clarify, clarifyCorrect: clarify,
    falseAccepts: 0, unscorable: 0,
  })
  assert.equal(report.model.counts.falseAccepts, 1)
  assert(!renderReport(report).includes('value="fallback"'))
  assert.deepEqual(report.codes, ['CLARIFY_FALSE_ACCEPT'])
  assert.equal(report.ok, false)

  // A local misroute must not be credited as a correct model suggestion.
  const changed = structuredClone(benchmark)
  const gap = findings.find(row => row.expected === 'clarify')
  changed.cases.find(row => row.id === gap.id).question = '查未回复'
  const rerouted = scoreBenchmark(changed, successfulRun(), 0, observations())
  assert.equal(rerouted.single.falseAccepts, 1)
  assert.equal(rerouted.model.fallback.total, single.needsModel - 1)
  assert.equal(rerouted.model.fallback.clarifyCorrect, clarify - 1)
  assert.equal(rerouted.model.counts.cases.total, 200)
})

test('absent observations cannot count as model suggestions or clarifications', () => {
  const invalid = scoreBenchmark(benchmark, successfulRun(), 0, { responses: null })
  assert.deepEqual(invalid.codes, ['INVALID_CAPTURE_FILE'])
  assert.equal(invalid.model, null)
  assert(!renderReport(invalid).includes('题需要模型建议'))

  const empty = scoreBenchmark(benchmark, successfulRun(), 0, { responses: [] })
  assert.equal(empty.model.fallback.unscorable, empty.single.needsModel)
  assert.equal(empty.model.fallback.supportedCorrect, 0)
  assert.equal(empty.model.fallback.clarifyCorrect, 0)
  assert.equal(empty.model.fallback.falseAccepts, 0)
  assert(empty.codes.includes('CLARIFY_COVERAGE_INCOMPLETE'))
})

test('fallback uses one validated outcome per question and excludes unknown response IDs', () => {
  const capture = observations()
  const gaps = new Set(scoreLocal(cases).findings.filter(row => row.code === 'REQUIRES_MODEL').map(row => row.id))
  const subset = capture.responses.filter(row => gaps.has(row.id))
  const supported = subset.filter(row => row.intent !== 'clarify')
  const clarify = subset.filter(row => row.intent === 'clarify')
  capture.responses = capture.responses.filter(row => row !== supported[0])
  capture.responses.push({ ...supported[1], latencyMs: -1 }, { ...supported[1], id: 'qian-999' })
  supported[2].intent = 'clarify'
  clarify[0].intent = 'warehouse_status'
  clarify[1].available = false
  clarify[2].intent = 'private-value'
  capture.responses.reverse()

  const report = scoreBenchmark(benchmark, successfulRun(), 0, capture)
  assert.deepEqual(report.model.fallback, {
    total: gaps.size, supported: supported.length, supportedCorrect: supported.length - 3,
    clarify: clarify.length, clarifyCorrect: clarify.length - 3, falseAccepts: 1, unscorable: 4,
  })
  assert.equal(report.model.counts.responses.unknownIds, 1)
  assert.equal(report.model.execution.verification, 'UNVERIFIED_CAPTURE')
  assert(report.codes.includes('INVALID_OR_DUPLICATE_ENTRIES'))
  assert(report.codes.includes('RESPONSE_COVERAGE_INCOMPLETE'))
  assert.deepEqual(report.findings.filter(row => row.scope === 'model').map(row => row.code).sort(), [
    'CLARIFY_FALSE_ACCEPT', 'DUPLICATE_RESPONSE', 'INVALID_RESPONSE', 'MISSING_RESPONSE',
    'SUPPORTED_INTENT_MISMATCH', 'UNAVAILABLE',
  ])
  const html = renderReport(report)
  assert(html.includes(`${gaps.size} 题需要模型建议`))
  assert(html.includes(`${supported.length - 3} / ${supported.length}`))
  assert(html.includes(`${clarify.length - 3} / ${clarify.length}`))
  assert(html.includes('误接收 1 题 · 不可评分 4 题'))
  assert(html.includes('value="fallback"'))
  assert.equal(html.match(/data-scope="model" data-fallback/g)?.length, 6)
  assert(!html.includes('private-value'))
})

test('supplied P95 uses the 190th sorted observation and a single false acceptance fails', () => {
  const capture = observations()
  for (const row of capture.responses.slice(0, 10)) row.latencyMs++
  assert.equal(scoreCapture(cases, capture).model.ok, true)
  capture.responses[10].latencyMs++
  const row = capture.responses.find(row => row.intent === 'clarify')
  row.intent = 'warehouse_status'
  const report = scoreBenchmark(benchmark, successfulRun(), 0, capture)
  assert.deepEqual(report.codes, ['CLARIFY_FALSE_ACCEPT', 'P95_ABOVE_THRESHOLD'])
  assert.equal(report.model.latencyMs.p95, 3001)
  assert.equal(report.findings[0].id, row.id)
  assert.equal(report.findings[0].observed, row.intent)
  assert.equal(report.ok, false)
})

test('offline files include case references and exclude all free-text values and runner output', t => {
  const dir = temporary(t)
  const capture = observations()
  capture.responses[0].intent = 'private-value'
  capture.responses.push({ id: 'private-value' })
  capture.responses[1].reply = '<script>private-value</script>'
  const report = scoreBenchmark(benchmark, successfulRun(), 0, capture)
  assert.equal(report.ok, false)
  assert.equal(report.findings[0].code, 'INVALID_RESPONSE')
  writeReports(dir, report)
  for (const name of ['report.json', 'report.html', 'findings.csv']) {
    const output = readFileSync(join(dir, name), 'utf8')
    assert(!output.includes('private-value'))
    assert(!output.includes(cases[0].question))
    assert(benchmark.holdout.every(row => !output.includes(row.question)))
    assert(benchmark.blind.every(row => !output.includes(row.question)))
    assert(report.findings.filter(row => row.scope === 'blind').every(row => output.includes(row.id)))
    assert(output.includes('probe-'))
    assert(!output.includes(dir))
    assert(output.includes('qian-001'))
    assert(output.includes('INVALID_RESPONSE'))
    if (name === 'report.json') assert.deepEqual(JSON.parse(output), report)
    if (name === 'findings.csv') assert.equal(output.trimEnd().split('\n').length, report.findings.length + 1)
  }
})

test('invalid options, missing captures and clashing output paths fail without leaking paths', t => {
  const dir = temporary(t)
  const input = join(dir, 'report.json')
  writeFileSync(input, 'private-value')
  assert.deepEqual(runCli(['--responses', input]).codes, ['RESPONSES_READ_OR_PARSE_ERROR'])
  assert.deepEqual(runCli(['--responses', input, '--output-dir', dir]).codes, ['INPUT_OUTPUT_COLLISION'])
  assert.deepEqual(runCli(['--responses', input, '--responses', input]).codes, ['INVALID_ARGUMENTS'])
  assert.deepEqual(runCli(['--holdout-responses', input]).codes, ['HOLDOUT_RESPONSES_READ_OR_PARSE_ERROR'])
  assert.deepEqual(runCli(['--holdout-responses', input, '--output-dir', dir]).codes, ['INPUT_OUTPUT_COLLISION'])
  assert.deepEqual(runCli(['--holdout-responses', input, '--holdout-responses', input]).codes, ['INVALID_ARGUMENTS'])
  assert.deepEqual(runCli(['--responses', input, '--holdout-responses', input]).codes, ['INVALID_ARGUMENTS'])
  const alias = join(dir, 'alias.json')
  linkSync(input, alias)
  assert.deepEqual(runCli(['--responses', input, '--holdout-responses', alias]).codes, ['INVALID_ARGUMENTS'])
  assert.deepEqual(runCli(['--invalid']).codes, ['INVALID_ARGUMENTS'])
  assert.equal(readFileSync(input, 'utf8'), 'private-value')
  assert.deepEqual(scoreCapture(cases, { execution: 'private-value', responses: [] }).codes, ['INVALID_CAPTURE_FILE'])
})

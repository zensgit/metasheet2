import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { questionSetSha256 } from './qian-assistant-model-eval.mjs'
import { runCli, writeReports } from './qian-nlu-eval.mjs'
import { renderReport } from './qian-nlu-report.mjs'
import { indexLocalReads, readBenchmark, scoreBenchmark, scoreCapture, scoreDialogues, scoreLocal, validatePurchaseSets } from './qian-nlu-score.mjs'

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

function validationObservations(rows = benchmark.validation) {
  return { ...observations(rows), questionSetSha256: questionSetSha256(rows) }
}

// Keep negative controls independent of future changes to recognition coverage.
function withLocalGaps() {
  const copy = structuredClone(benchmark)
  const quantities = copy.validation.filter(row => row.request === 'count' && row.expectedIntent === 'unanswered_purchases')
  quantities[0].question = '有几条采购还没回复？'
  for (const row of quantities.slice(1, 5)) row.question = 'Unresolved test question ' + row.id
  return copy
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

test('validation rejects overlap with all previous sets and checks each language, intent and request', () => {
  const { holdout, blind, validation } = benchmark
  for (const source of [cases[0], holdout[0], blind[0], validation[1], ...suites.map(suite => suite.rows[0].turns[1])]) {
    const changed = structuredClone(benchmark)
    changed.validation[0].question = '  ' + source.question.toUpperCase() + '？！'
    assert.throws(() => validatePurchaseSets(changed), /INVALID_VALIDATION_FIXTURE/)
  }
  for (const change of [
    rows => rows.pop(),
    rows => { rows[0].id = blind[0].id },
    rows => { rows[0].style = 'standard' },
    rows => { rows[0].language = rows[0].language === 'en' ? 'zh' : 'en' },
    rows => { delete rows[0].request },
    rows => { rows.find(row => row.request === 'clarify').request = 'list' },
    rows => { rows.find(row => row.request === 'list').request = 'clarify' },
    rows => {
      // Preserve the overall request totals while breaking the split within each language.
      rows.find(row => row.language === 'en' && row.request === 'list').request = 'count'
      rows.find(row => row.language === 'zh' && row.request === 'count').request = 'list'
    },
  ]) {
    const changed = structuredClone(benchmark)
    change(changed.validation)
    assert.throws(() => validatePurchaseSets(changed), /INVALID_VALIDATION_FIXTURE/)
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
  // The original blind questions have since been used for development.
  assert.equal(blind.byIntent.unanswered_purchases.correct, 20)
  assert(blind.byIntent.unfinished_purchases.correct >= 19)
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
  // Reports from before the new validation set still include all 90 earlier boundaries.
  const historical = { ...report, validation: undefined, findings: report.findings.filter(row => row.scope !== 'validation') }
  const html = renderReport(historical)
  assert(html.includes('采购口语回归题 · 原留出集'))
  assert(html.includes('采购口语回归题 · 原盲测集'))
  assert(!html.includes('采购口语验证题'))
  const explicit = local.single.clarify.correct + local.holdout.clarify.correct + blind.clarify.correct
  assert(html.includes(`共 90 题，明确提示澄清 ${explicit} 题，未识别 ${90 - explicit} 题，误接收 0 题。`))
  assert(!renderReport({ ...historical, blind: undefined, findings: [] }).includes('原盲测集'))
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
  const html = renderReport({ ...report, validation: undefined })
  assert(html.includes('value="blind"'))
  const explicit = report.single.clarify.correct + report.holdout.clarify.correct + report.blind.clarify.correct
  assert(html.includes(`共 90 题，明确提示澄清 ${explicit} 题，未识别 ${89 - explicit} 题，误接收 1 题。`))
  assert(html.includes(`data-id="${row.id}" data-scope="blind" data-code="CLARIFY_FALSE_ACCEPT"`))
})

test('validation scores both intent and request locally, independent of previous model captures', () => {
  const local = scoreBenchmark(benchmark, successfulRun(), 0)
  const report = scoreBenchmark(benchmark, successfulRun(), 0, observations(), holdoutObservations())
  const { validation, model, holdoutModel } = report
  assert.deepEqual(validation, local.validation)
  assert.equal(benchmark.validation.filter(row => row.category === 'supported').length, 40)
  assert.equal(benchmark.validation.filter(row => row.expectedIntent === 'clarify').length, 20)
  // The board can now group unfinished purchases by supplier. The model cannot.
  assert.equal(validation.supported.total, 41)
  assert.equal(validation.clarify.total, 19)
  assert.equal(validation.byLanguage.en.total, 20)
  assert.equal(validation.byLanguage.zh.total, 21)
  assert.equal(validation.wrong, 0)
  assert.equal(validation.falseAccepts, 0)
  assert.equal(validation.supported.correct + validation.clarify.correct + validation.needsModel + validation.wrong, 60)
  const { count, list } = validation.byRequest
  assert.equal(count.total, 20)
  assert.equal(list.total, 21)
  // Preserve the initial offline baseline against the independently frozen questions.
  assert(count.correct >= 6)
  assert(list.correct >= 4)
  assert(validation.byIntent.unanswered_purchases.correct >= 6)
  assert(validation.byIntent.unfinished_purchases.correct >= 4)
  assert.equal(count.correct + list.correct, validation.supported.correct)
  const findings = report.findings.filter(row => row.scope === 'validation')
  assert.equal(findings.length, validation.needsModel + validation.wrong)
  assert(findings.every(row => /^check-\d{3}$/.test(row.id) && row.code === 'REQUIRES_MODEL'))
  for (const [request, { total, correct }] of Object.entries(validation.byRequest)) {
    assert.equal(findings.filter(row => row.expectedRequest === request).length, total - correct)
  }
  assert(report.findings.every(row => row.scope === 'validation' && row.category === 'supported'
    ? row.expectedRequest === benchmark.validation.find(item => item.id === row.id).request
    : !('expectedRequest' in row)))
  assert.equal(report.findings.filter(row => row.id.startsWith('check-')).length, findings.length)
  assert.equal(report.validationModel, null)
  assert.equal(model.counts.cases.total, 200)
  assert.equal(holdoutModel.counts.cases.total, 60)
  assert.equal(model.fallback.total, local.single.needsModel)
  assert.equal(holdoutModel.fallback.total, local.holdout.needsModel)
  const html = renderReport(report)
  assert(html.includes('采购口语验证题 · 本地评分'))
  assert(html.includes('采购口语验证题 · 模型回放<span>未评估</span>'))
  assert(html.includes('查数量') && html.includes('看清单'))
  const explicit = report.single.clarify.correct + report.holdout.clarify.correct + report.blind.clarify.correct + validation.clarify.correct
  assert(html.includes(`共 109 题，明确提示澄清 ${explicit} 题，未识别 ${109 - explicit} 题，误接收 0 题。`))
  assert.equal(html.match(/data-scope="validation"/g)?.length ?? 0, findings.length)
  assert(!html.includes('validation_fallback'))
})

test('validation-only replay measures intent on the local misses by requested presentation', () => {
  const report = scoreBenchmark(benchmark, successfulRun(), 0, undefined, undefined, validationObservations())
  assert.equal(report.ok, true)
  assert.equal(report.model, null)
  assert.equal(report.holdoutModel, null)
  const { validation, validationModel: replay } = report
  assert.equal(replay.execution.declared, 'synthetic')
  assert.equal(replay.execution.verification, 'UNVERIFIED_CAPTURE')
  assert.equal(replay.counts.cases.total, 60)
  assert.equal(replay.fallback.total, validation.needsModel)
  assert.equal(replay.fallback.supportedCorrect, 41 - validation.supported.correct)
  assert.equal(replay.fallback.clarifyCorrect, 19 - validation.clarify.correct)
  for (const [name, { correct, total }] of Object.entries(validation.byRequest)) {
    assert.deepEqual(replay.fallback.byRequest[name], { total: total - correct, correct: total - correct })
  }
  const html = renderReport(report)
  assert(html.includes('模型只建议意图，未评估展示形式。'))
  assert(html.includes('数量题 · 意图命中') && html.includes('清单题 · 意图命中'))
  assert(!html.includes('value="validation_fallback"'))
})

test('local purchase clarifications stay outside fallback even if the full model replay fails them', () => {
  const capture = validationObservations()
  capture.responses.find(row => row.id === 'check-039').intent = 'unfinished_purchases'
  const report = scoreBenchmark(benchmark, successfulRun(), 0, undefined, undefined, capture)
  assert.deepEqual(report.codes, ['VALIDATION_CLARIFY_FALSE_ACCEPT'])
  assert.equal(report.validationModel.counts.falseAccepts, 1)
  assert.equal(report.validationModel.fallback.falseAccepts, 0)
  assert.equal(report.validationModel.fallback.total, report.validation.needsModel)
  assert.deepEqual(report.findings.filter(row => row.id === 'check-039').map(row => row.scope), ['validation_model'])
  for (const id of ['qian-196', 'blind-017', 'blind-047']) {
    assert(!report.findings.some(row => row.id === id))
  }
})

test('filtered reads use the parsed presentation even when a supplier name contains count words', () => {
  const supported = { category: 'supported', expectedIntent: 'unanswered_purchases' }
  const list = 'Which unanswered purchases from supplier "how many"?'
  const result = scoreLocal([
    { ...supported, id: 'check-001', question: list, filters: { supplier: 'how many' }, request: 'list' },
    { ...supported, id: 'check-002', question: '统计供应商“星河”的未回复外购件', filters: { supplier: '星河' }, request: 'count' },
    { ...supported, id: 'check-003', question: list, filters: { supplier: 'how many' }, request: 'count' },
    { ...supported, id: 'check-004', question: 'Count unanswered purchases from supplier', request: 'count' },
  ], 'validation')
  assert.equal(result.single.needsModel, 0)
  assert.deepEqual(result.single.byRequest, { list: { total: 1, correct: 1 }, count: { total: 3, correct: 1 } })
  assert.deepEqual(result.findings.map(row => [row.code, row.observed, row.observedRequest]), [
    ['PURCHASE_REQUEST_MISMATCH', 'unanswered_purchases', 'list'],
    ['SUPPORTED_INTENT_MISMATCH', 'clarify', undefined],
  ])
  assert(!JSON.stringify(result).includes('how many'))
})

test('a fresh board distinguishes commands, reads, explicit clarification and unresolved boundaries', () => {
  const questions = [
    '只看未回复的', '只看供应商“星河”', 'Remove the supplier filter',
    'Show all purchases', 'Which purchases are unanswered and unfinished?',
    '上一批呢', 'Something unspecified', '采购项的回复日期在2026-02-30有哪些？',
  ]
  const result = scoreLocal(questions.map((question, index) => ({
    id: 'check-00' + (index + 1), category: 'compound_or_filtered', expectedIntent: 'clarify', question,
  })), 'validation')
  assert.equal(result.single.clarify.correct, 1)
  assert.equal(result.single.needsModel, 1)
  assert.equal(result.single.falseAccepts, 6)
  assert.deepEqual(result.findings.map(row => row.observed), [
    'command', 'command', 'command', 'all_purchases', 'unanswered_unfinished_purchases', 'clarify', undefined,
  ])
  assert.equal(result.findings.at(-1).code, 'REQUIRES_MODEL')
  const html = renderReport({ ...scoreBenchmark(benchmark, successfulRun(), 0), findings: result.findings })
  assert(html.includes('全部外购件') && html.includes('采购未回复且未完成') && html.includes('上下文指令'))
  assert(!html.includes('星河'))
})

test('validation rejects mixed captures and never credits the other 60-question set', () => {
  for (const capture of [observations(benchmark.validation), holdoutObservations()]) {
    const report = scoreBenchmark(benchmark, successfulRun(), 0, undefined, undefined, capture)
    assert.deepEqual(report.codes, ['VALIDATION_QUESTION_SET_MISMATCH'])
    assert.equal(report.validationModel, null)
    assert(!report.findings.some(row => row.scope === 'validation_model'))
  }
  const swapped = scoreBenchmark(benchmark, successfulRun(), 0, observations(), validationObservations(), holdoutObservations())
  assert.deepEqual(swapped.codes, ['HOLDOUT_QUESTION_SET_MISMATCH', 'VALIDATION_QUESTION_SET_MISMATCH'])
  assert.equal(swapped.model.ok, true)
})

// Fix the local verdicts so the fallback distribution stays independent
// of future routing improvements. The full capture still covers all 60 IDs.
function fallbackReplay(rows, capture) {
  const gaps = rows.map(({ id, expectedIntent, request }) => ({
    id, scope: 'validation', code: 'REQUIRES_MODEL', expected: expectedIntent, expectedRequest: request,
  }))
  return scoreCapture(benchmark.validation, capture, gaps, 'validation').model
}

test('a single slow wrong fallback remains visible when the full replay passes', () => {
  const target = benchmark.validation.find(row => row.request === 'count')
  const capture = validationObservations()
  for (const row of capture.responses) row.latencyMs = 30
  Object.assign(capture.responses.find(row => row.id === target.id), { latencyMs: 10000, intent: 'warehouse_status' })
  const model = fallbackReplay([target], capture)
  assert(model.ok)
  assert.equal(model.accuracy.supported, 39 / 40)
  assert.equal(model.latencyMs.p95, 30)
  assert.equal(model.fallback.needsReview, true)
  assert.equal(model.fallback.supportedWrong, 1)
  assert.equal(model.fallback.supportedAccuracy, 0)
  assert.deepEqual(model.fallback.byRequest.count, { correct: 0, total: 1 })
  assert.deepEqual(model.fallback.latencyMs, { sampleCount: 1, p95: 10000, thresholdMs: 3000, overThreshold: 1, overThresholdIds: [target.id] })
  const html = renderReport({ ...scoreBenchmark(benchmark, successfulRun(), 0), validationModel: model })
  assert(html.includes('离线回归通过'))
  assert(html.includes('回退题待复核'))
  assert(html.includes('支持题意图正确率 0%'))
  assert(html.includes('支持题意图答错 1 题'))
  assert(html.includes('有效耗时样本 1 / 1 · P95 为 10000 ms · 超过 3000 ms 的请求 1 次'))
  capture.responses.find(row => row.id === target.id).latencyMs = 30
  const wrongOnly = fallbackReplay([target], capture)
  assert(wrongOnly.ok)
  assert.equal(wrongOnly.fallback.latencyMs.overThreshold, 0)
  assert.equal(wrongOnly.fallback.needsReview, true)
})

test('no local misses, boundary-only misses, and zero durations have distinct results', () => {
  const capture = validationObservations()
  const empty = fallbackReplay([], capture)
  assert.equal(empty.fallback.total, 0)
  assert.equal(empty.fallback.supportedAccuracy, null)
  assert.equal(empty.fallback.needsReview, null)
  assert.deepEqual(empty.fallback.latencyMs, { sampleCount: 0, p95: null, thresholdMs: 3000, overThreshold: null, overThresholdIds: [] })
  const report = scoreBenchmark(benchmark, successfulRun(), 0)
  const html = renderReport({ ...report, validationModel: empty })
  assert(html.includes('回退准确率和延迟未测'))
  assert(!html.includes('回退题待复核'))

  const boundary = benchmark.validation.find(row => row.expectedIntent === 'clarify')
  const observed = capture.responses.find(row => row.id === boundary.id)
  observed.latencyMs = 0
  const measured = fallbackReplay([boundary], capture)
  assert.equal(measured.fallback.needsReview, false)
  assert.equal(measured.fallback.supportedAccuracy, null)
  assert.deepEqual(measured.fallback.latencyMs, { sampleCount: 1, p95: 0, thresholdMs: 3000, overThreshold: 0, overThresholdIds: [] })
  const zero = renderReport({ ...report, validationModel: measured })
  assert(zero.includes('P95 为 0 ms · 超过 3000 ms 的请求 0 次'))
  assert(zero.includes('支持题意图正确率 未测'))
  observed.intent = 'warehouse_status'
  const failed = fallbackReplay([boundary], capture)
  assert.equal(failed.fallback.falseAccepts, 1)
  assert.equal(failed.fallback.supportedWrong, 0)
  assert.equal(failed.fallback.needsReview, true)
})

test('an isolated overrun triggers review even at the fallback P95 boundary', () => {
  const capture = validationObservations()
  const rows = benchmark.validation.slice(0, 20)
  capture.responses[0].latencyMs = 3001
  capture.responses.at(-1).latencyMs = 9000
  capture.responses.reverse()
  const model = fallbackReplay(rows, capture)
  assert(model.ok)
  assert.deepEqual(model.fallback.latencyMs, { sampleCount: 20, p95: 3000, thresholdMs: 3000, overThreshold: 1, overThresholdIds: [rows[0].id] })
  assert.equal(model.fallback.needsReview, true)
  assert.equal(model.fallback.unscorable, 0)
  assert.equal(model.fallback.supportedWrong, 0)
  const html = renderReport({ ...scoreBenchmark(benchmark, successfulRun(), 0), validationModel: model })
  assert(html.includes('超限题号（最多 5 条） ' + rows[0].id))
  assert.equal(fallbackReplay(rows.slice(0, 19), capture).fallback.latencyMs.p95, 3001)
  for (const row of capture.responses) row.latencyMs = 4000
  const slow = fallbackReplay(rows, capture).fallback.latencyMs
  assert.equal(slow.overThreshold, 20)
  assert.deepEqual(slow.overThresholdIds, rows.slice(0, 5).map(row => row.id))
})

test('a missing, duplicate, unavailable or invalid response cannot improve validation fallback scores', () => {
  const fixed = withLocalGaps()
  const local = scoreLocal(fixed.validation, 'validation')
  const ids = local.findings.filter(row => row.expectedRequest).slice(0, 4).map(row => row.id)
  const capture = validationObservations(fixed.validation)
  const response = id => capture.responses.find(row => row.id === id)
  capture.responses = capture.responses.filter(row => row.id !== ids[0])
  capture.responses.push({ ...response(ids[1]) })
  Object.assign(response(ids[2]), { available: false, intent: 'clarify', latencyMs: 4000 })
  response(ids[1]).latencyMs = 9000
  response(ids[3]).latencyMs = 9000
  response(ids[3]).intent = 'private-value'
  const report = scoreBenchmark(fixed, successfulRun(), 0, undefined, undefined, capture)
  assert.equal(report.ok, false)
  assert(report.codes.includes('VALIDATION_INVALID_OR_DUPLICATE_ENTRIES'))
  const { fallback } = report.validationModel
  assert.equal(fallback.unscorable, 4)
  assert.equal(fallback.scorable, fallback.total - 4)
  assert.equal(fallback.supportedWrong, 0)
  assert.equal(fallback.needsReview, true)
  assert.equal(fallback.latencyMs.sampleCount, fallback.total - 3)
  assert.equal(fallback.latencyMs.overThreshold, 1)
  assert.equal(fallback.supportedAccuracy, fallback.supported > 4 ? (fallback.supported - 4) / fallback.supported : null)
  assert.equal(fallback.supportedCorrect, fallback.supported - 4)
  assert.equal(fallback.byRequest.list.correct + fallback.byRequest.count.correct, fallback.supportedCorrect)
  const errors = report.findings.filter(row => row.scope === 'validation_model')
  assert.deepEqual(errors.map(row => row.code), ['MISSING_RESPONSE', 'DUPLICATE_RESPONSE', 'UNAVAILABLE', 'INVALID_RESPONSE'])
  assert(errors.every(row => row.expectedRequest && !('observedRequest' in row)))
  assert(!JSON.stringify(report).includes('private-value'))
  assert(renderReport(report).includes('缺失响应 1 题'))
})

test('validation errors are isolated from earlier replays and local hits are excluded from the fallback filter', t => {
  const fixed = withLocalGaps()
  const earlier = scoreBenchmark(fixed, successfulRun(), 0, observations(), holdoutObservations())
  const capture = validationObservations(fixed.validation)
  const gaps = earlier.findings.filter(row => row.scope === 'validation')
  const missed = gaps.find(row => row.expectedRequest === 'count')
  const boundary = gaps.find(row => row.expected === 'clarify')
  const hit = fixed.validation.find(row => row.request === 'count' && !gaps.some(gap => gap.id === row.id))
  for (const { id } of [missed, boundary, hit]) capture.responses.find(row => row.id === id).intent = 'warehouse_status'
  for (const row of capture.responses.slice(0, 4)) row.latencyMs++
  const report = scoreBenchmark(fixed, successfulRun(), 0, observations(), holdoutObservations(), capture)
  assert.deepEqual(report.codes, ['VALIDATION_CLARIFY_FALSE_ACCEPT', 'VALIDATION_P95_ABOVE_THRESHOLD'])
  assert.equal(report.ok, false)
  for (const field of ['model', 'holdoutModel', 'validation']) assert.deepEqual(report[field], earlier[field])
  const { fallback } = report.validationModel
  assert.equal(fallback.falseAccepts, 1)
  assert.equal(fallback.byRequest.count.correct, fallback.byRequest.count.total - 1)
  assert.equal(fallback.byRequest.list.correct, fallback.byRequest.list.total)
  assert.deepEqual(report.findings.filter(row => row.scope !== 'validation_model'), earlier.findings)
  const { JSDOM } = createRequire(new URL('../../apps/web/package.json', import.meta.url))('jsdom')
  const { window } = new JSDOM(renderReport(report), { runScripts: 'dangerously' })
  t.after(() => window.close())
  const select = (id, value) => {
    const field = window.document.getElementById(id)
    field.value = value
    field.dispatchEvent(new window.Event('change'))
  }
  const visible = () => [...window.document.querySelectorAll('tbody tr:not([hidden])')].map(row => row.dataset.id).sort()
  select('scope', 'validation_model')
  assert.deepEqual(visible(), [boundary.id, hit.id, missed.id].sort())
  select('scope', 'validation_fallback')
  assert.deepEqual(visible(), [boundary.id, missed.id].sort())
  select('request', 'count')
  assert.deepEqual(visible(), [missed.id])
  select('expected', 'clarify')
  assert.deepEqual(visible(), [])
  window.document.getElementById('reset').click()
  assert.equal(visible().length, report.findings.length)
})

test('request scoring only follows a correct purchase route and keeps misses in the denominator', t => {
  const supported = { category: 'supported', expectedIntent: 'unanswered_purchases' }
  const result = scoreLocal([
    { ...supported, id: 'check-001', question: '查未回复', request: 'list' },
    { ...supported, id: 'check-002', question: '查未回复', request: 'count' },
    { ...supported, id: 'check-003', question: '查未完成', request: 'list' },
    { ...supported, id: 'check-004', question: 'Something unspecified', request: 'count' },
  ], 'validation')
  assert.deepEqual(result.single.byRequest, { list: { total: 2, correct: 1 }, count: { total: 2, correct: 0 } })
  assert.equal(result.single.wrong, 2)
  assert.equal(result.single.falseAccepts, 0)
  assert.equal(result.single.needsModel, 1)
  assert.deepEqual(result.findings.map(row => row.code), [
    'PURCHASE_REQUEST_MISMATCH', 'SUPPORTED_INTENT_MISMATCH', 'REQUIRES_MODEL',
  ])
  const misses = result.findings.slice(1)
  assert.deepEqual(misses.map(row => row.expectedRequest), ['list', 'count'])
  assert(misses.every(row => !('observedRequest' in row)))
  const dir = temporary(t)
  writeReports(dir, { ...scoreBenchmark(benchmark, successfulRun(), 0), findings: misses })
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).findings, misses)
  const csv = readFileSync(join(dir, 'findings.csv'), 'utf8').trimEnd().split('\n')
  assert(csv[0].endsWith(',expectedRequest,observedRequest'))
  assert(csv[1].endsWith(',SUPPORTED_INTENT_MISMATCH,list,'))
  assert(csv[2].endsWith(',REQUIRES_MODEL,count,'))
  assert.throws(() => scoreLocal([{ ...supported, request: 'private-value' }], 'validation'), /INVALID_VALIDATION_FIXTURE/)
})

test('request filter combines with the intent filter and reset also works without request metadata', t => {
  const { JSDOM } = createRequire(new URL('../../apps/web/package.json', import.meta.url))('jsdom')
  const base = scoreBenchmark(benchmark, successfulRun(), 0)
  const gap = { scope: 'validation', category: 'supported', expected: 'unanswered_purchases', code: 'REQUIRES_MODEL' }
  const findings = [
    { ...gap, id: 'check-001', expectedRequest: 'list' },
    { ...gap, id: 'check-002', expectedRequest: 'count' },
    { ...gap, id: 'check-003', expectedRequest: 'count', expected: 'unfinished_purchases' },
    { ...gap, id: 'check-004', expectedRequest: 'private-value' },
    { ...gap, id: 'check-005', expectedRequest: 'list', expected: 'clarify', category: 'write' },
    { ...gap, id: 'blind-001', expectedRequest: 'count', scope: 'blind' },
  ]
  function openReport(report) {
    const html = renderReport(report)
    assert(!html.includes('private-value'))
    const { window } = new JSDOM(html, { runScripts: 'dangerously' })
    t.after(() => window.close())
    return window.document
  }
  const doc = openReport({ ...base, findings })
  const visible = () => [...doc.querySelectorAll('tbody tr:not([hidden])')].map(row => row.dataset.id)
  function select(id, value) {
    const field = doc.getElementById(id)
    field.value = value
    field.dispatchEvent(new doc.defaultView.Event('change'))
  }
  select('request', 'count')
  assert.deepEqual(visible(), ['check-002', 'check-003'])
  select('expected', 'unanswered_purchases')
  assert.deepEqual(visible(), ['check-002'])
  select('request', 'list')
  assert.deepEqual(visible(), ['check-001'])
  assert.equal(doc.getElementById('count').textContent, '1 / 6 条')
  doc.getElementById('reset').click()
  assert.equal(doc.getElementById('request').value, '')
  assert.equal(visible().length, findings.length)
  for (const rows of [[], [{ ...gap, id: 'check-001' }]]) {
    const old = openReport({ ...base, validation: undefined, findings: rows })
    assert(old.getElementById('request').disabled)
    old.getElementById('reset').click()
    assert.equal(old.querySelectorAll('tbody tr:not([hidden])').length, rows.length)
  }
})

test('a validation request mismatch blocks the report even with successful model replays', t => {
  const changed = structuredClone(benchmark)
  const row = changed.validation.find(row => row.expectedIntent === 'unanswered_purchases' && row.request === 'count')
  row.question = '查未回复'
  const report = scoreBenchmark(changed, successfulRun(), 0, observations(), holdoutObservations())
  assert.equal(report.ok, false)
  assert(report.codes.includes('PURCHASE_REQUEST_MISMATCH'))
  assert.equal(report.model.ok, true)
  assert.equal(report.holdoutModel.ok, true)
  const finding = report.findings.find(entry => entry.id === row.id)
  assert.equal(finding.scope, 'validation')
  assert.equal(finding.code, 'PURCHASE_REQUEST_MISMATCH')
  assert.equal(finding.expectedRequest, 'count')
  assert.equal(finding.observedRequest, 'list')
  const html = renderReport(report)
  assert(html.includes(`data-id="${row.id}" data-scope="validation" data-code="PURCHASE_REQUEST_MISMATCH"`))
  assert(html.includes('采购未回复 · 数量') && html.includes('采购未回复 · 清单'))
  const dir = temporary(t)
  writeReports(dir, report)
  const csv = readFileSync(join(dir, 'findings.csv'), 'utf8').trimEnd().split('\n')
  assert(csv[0].endsWith(',expectedRequest,observedRequest'))
  assert(csv.some(line => line.startsWith(`validation,${row.id},`) && line.endsWith(',PURCHASE_REQUEST_MISMATCH,count,list')))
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
    scorable: holdout.needsModel, supportedWrong: 0, supportedAccuracy: supported ? 1 : null, needsReview: false,
    latencyMs: { sampleCount: holdout.needsModel, p95: 3000, thresholdMs: 3000, overThreshold: 0, overThresholdIds: [] },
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
    scorable: single.needsModel, supportedWrong: 0, supportedAccuracy: supported ? 1 : null, needsReview: false,
    latencyMs: { sampleCount: single.needsModel, p95: 3000, thresholdMs: 3000, overThreshold: 0, overThresholdIds: [] },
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
  assert.equal(empty.model.fallback.needsReview, true)
  assert.equal(empty.model.fallback.scorable, 0)
  assert.equal(empty.model.fallback.supportedAccuracy, null)
  assert.deepEqual(empty.model.fallback.latencyMs, { sampleCount: 0, p95: null, thresholdMs: 3000, overThreshold: null, overThresholdIds: [] })
  assert(renderReport(empty).includes('P95 和超限次数未测'))
  assert(renderReport(empty).includes('回退题待复核'))
  assert(renderReport(empty).includes('支持题意图正确率 未测（无可评分的支持题响应）'))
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
    scorable: gaps.size - 4, supportedWrong: 1, supportedAccuracy: (supported.length - 3) / supported.length, needsReview: true,
    latencyMs: { sampleCount: gaps.size - 3, p95: 3000, thresholdMs: 3000, overThreshold: 0, overThresholdIds: [] },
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
    assert(benchmark.validation.every(row => !output.includes(row.question)))
    assert(report.findings.filter(row => row.scope === 'blind').every(row => output.includes(row.id)))
    assert(report.findings.filter(row => row.scope === 'validation').every(row => output.includes(row.id)))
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
  assert.deepEqual(runCli(['--validation-responses', input]).codes, ['VALIDATION_RESPONSES_READ_OR_PARSE_ERROR'])
  assert.deepEqual(runCli(['--validation-responses', input, '--output-dir', dir]).codes, ['INPUT_OUTPUT_COLLISION'])
  assert.deepEqual(runCli(['--validation-responses', input, '--validation-responses', input]).codes, ['INVALID_ARGUMENTS'])
  assert.deepEqual(runCli(['--responses', input, '--holdout-responses', input]).codes, ['INVALID_ARGUMENTS'])
  const alias = join(dir, 'alias.json')
  linkSync(input, alias)
  assert.deepEqual(runCli(['--responses', input, '--holdout-responses', alias]).codes, ['INVALID_ARGUMENTS'])
  for (const flag of ['--responses', '--holdout-responses']) {
    assert.deepEqual(runCli([flag, input, '--validation-responses', alias]).codes, ['INVALID_ARGUMENTS'])
  }
  assert.deepEqual(runCli(['--invalid']).codes, ['INVALID_ARGUMENTS'])
  assert.equal(readFileSync(input, 'utf8'), 'private-value')
  assert.deepEqual(scoreCapture(cases, { execution: 'private-value', responses: [] }).codes, ['INVALID_CAPTURE_FILE'])
})

test('supplier grouping requires an exact local list and remains out of scope for intent-only replay', () => {
  const frozen = benchmark.validation.find(row => row.id === 'check-041')
  assert.equal(frozen.expectedIntent, 'clarify')
  assert.equal(frozen.request, 'clarify')
  const local = scoreLocal([frozen], 'validation')
  assert.deepEqual(local.single.byRequest.list, { total: 1, correct: 1 })
  assert.deepEqual(local.single.byIntent.unfinished_purchases, { total: 1, correct: 1 })
  const list = { ...frozen, category: 'supported', expectedIntent: 'unfinished_purchases', request: 'list' }
  const wrong = scoreLocal([
    { ...list, id: 'missing', filters: {} },
    { ...list, id: 'extra', filters: { groupSupplier: true, supplier: 'Unreported value' } },
    { ...list, id: 'count', filters: { groupSupplier: true }, request: 'count' },
    { ...list, id: 'unknown', filters: { groupSupplier: true }, question: 'Unresolved test question' },
  ], 'validation')
  assert.deepEqual(wrong.findings.map(f => f.code), [
    'PURCHASE_FILTER_MISMATCH', 'PURCHASE_FILTER_MISMATCH', 'PURCHASE_REQUEST_MISMATCH', 'FILTERED_READ_MISSING',
  ])
  assert.equal(wrong.single.wrong, 4)
  assert.equal(wrong.single.needsModel, 0)
  assert(!JSON.stringify(wrong).includes('Unreported value'))
  assert.equal(scoreLocal([{ ...frozen, question: '查未回复' }], 'validation').single.falseAccepts, 1)
  assert.equal(scoreLocal([{ ...frozen, id: 'other' }], 'validation').single.falseAccepts, 1)

  const capture = validationObservations()
  capture.responses.find(row => row.id === frozen.id).intent = 'unfinished_purchases'
  const report = scoreBenchmark(benchmark, successfulRun(), 0, undefined, undefined, capture)
  assert.deepEqual(report.codes, ['VALIDATION_CLARIFY_FALSE_ACCEPT'])
  assert.equal(report.validationModel.counts.falseAccepts, 1)
  assert.equal(report.validationModel.fallback.falseAccepts, 0)
  assert.equal(frozen.expectedIntent, 'clarify')
})

test('the local answer key must identify a frozen prompt and a concrete filtered read', () => {
  const { id, question } = benchmark.validation.find(row => row.id === 'check-041')
  const list = { id, question, expectedIntent: 'unfinished_purchases', request: 'list', filters: { groupSupplier: true } }
  for (const rows of [
    [list, list], [{ ...list, id: 'unknown' }], [{ ...list, question: 'Edited prompt' }],
    [{ ...list, expectedIntent: 'clarify' }], [{ ...list, request: 'count' }],
    [{ ...list, filters: {} }], [{ ...list, filters: { groupSupplier: false } }],
    [{ ...list, filters: { arbitrary: true } }],
  ]) {
    assert.throws(() => indexLocalReads(rows, benchmark.validation), /INVALID_LOCAL_READ_FIXTURE/)
  }
})

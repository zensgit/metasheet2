import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { require as loadTs } from 'tsx/cjs/api'
import { evaluate, percentile, validCase } from './qian-assistant-model-eval.mjs'

const { routeBoardQuestion, isProcurementQuestion, BOARD_QUESTIONS } = loadTs(
  '../../apps/web/src/services/integration/stockPreparation/boardAssistant.ts', import.meta.url,
)
const { isPurchaseCountRequest } = loadTs(
  '../../apps/web/src/services/integration/stockPreparation/purchaseLanguage.ts', import.meta.url,
)
const { parsePurchaseQuery } = loadTs(
  '../../apps/web/src/services/integration/stockPreparation/purchaseQueryLanguage.ts', import.meta.url,
)

export const targets = {
  standard: 0.95, colloquial: 0.9, dialogues: 0.95, exactResults: 1, falseAccepts: 0, p95Ms: 3000,
}
const turnCodes = new Set([
  'INPUT', 'CHOICE', 'BOARD_REQUEST', 'INTENT', 'VIEW_REQUEST', 'RESPONSE', 'ROW_IDS', 'PREVIEW', 'SIDE_EFFECT',
  'REQUEST', 'STALE', 'FIXTURE', 'MODEL', 'ACCESS', 'SCOPE', 'COUNT', 'FORMAT', 'NOTICE',
])

function fixture(name) {
  return JSON.parse(readFileSync(new URL('./fixtures/' + name + '.json', import.meta.url), 'utf8'))
}

function uniqueCases(rows, prefix, size, key) {
  return Array.isArray(rows) && rows.length === size
    && rows.every((row, index) => row?.id === prefix + '-' + String(index + 1).padStart(3, '0'))
    && new Set(rows.map(key)).size === size
}

const normalize = text => typeof text === 'string' ? text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '') : ''

// Check each purchase set against every earlier prompt, including individual dialogue turns.
export function validatePurchaseSets({ cases, suites, holdout, blind, validation }) {
  const seen = new Set([...cases, ...suites.flatMap(suite => suite.rows.flatMap(row => row.turns))]
    .map(row => normalize(row.question)))
  seen.add('') // Reject punctuation-only prompts too.
  const intents = ['unanswered_purchases', 'unfinished_purchases', 'clarify']
  for (const [rows, prefix, error] of [
    [holdout, 'probe', 'INVALID_HOLDOUT_FIXTURE'],
    [blind, 'blind', 'INVALID_BLIND_FIXTURE'],
    [validation, 'check', 'INVALID_VALIDATION_FIXTURE'],
  ]) {
    if (!uniqueCases(rows, prefix, 60, row => normalize(row.question))
      || !rows.every(row => validCase(row) && row.style === 'colloquial'
        && row.question.length <= 240 && !seen.has(normalize(row.question)))
      || !intents.every(intent => ['zh', 'en'].every(language => {
        const group = rows.filter(row => row.expectedIntent === intent && row.language === language)
        if (group.length !== 10) return false
        if (prefix !== 'check') return true
        if (intent === 'clarify') return group.every(row => row.request === 'clarify')
        return ['count', 'list'].every(request => group.filter(row => row.request === request).length === 5)
      }))) {
      throw new Error(error)
    }
    for (const row of rows) seen.add(normalize(row.question))
  }
}

export function readBenchmark() {
  const cases = fixture('qian-assistant-model-cases')
  const holdout = fixture('qian-nlu-purchase-holdout')
  const blind = fixture('qian-nlu-purchase-blind')
  const validation = fixture('qian-nlu-purchase-validation')
  const suites = [
    { id: 'board', file: 'tests/qian-nlu-board.spec.ts', size: 30, rows: fixture('qian-nlu-board-dialogues') },
    { id: 'follow', file: 'tests/qian-nlu-follow-up.spec.ts', size: 20, rows: fixture('qian-nlu-follow-up-dialogues') },
  ]
  if (!uniqueCases(cases, 'qian', 200, row => normalize(row.question))
    || !cases.every(row => validCase(row) && ['zh', 'en'].includes(row.language) && ['standard', 'colloquial'].includes(row.style))
    || cases.filter(row => row.category === 'supported').length !== 150
    || !BOARD_QUESTIONS.every(({ id, zh, en }) => [zh, en].every(question =>
      cases.some(row => row.expectedIntent === id && row.question === question)))) {
    throw new Error('INVALID_SINGLE_FIXTURE')
  }
  for (const suite of suites) {
    if (!uniqueCases(suite.rows, suite.id, suite.size, row => JSON.stringify(row.turns.map(t => normalize(t.question))))
      || !suite.rows.every(row => /^[a-z_]+$/.test(row.category) && row.turns.length >= 2
        && row.turns.every(t => t.question.trim() && Array.isArray(suite.id === 'board' ? t.rows : t.ids)))) {
      throw new Error('INVALID_DIALOGUE_FIXTURE')
    }
  }
  const benchmark = { cases, holdout, blind, validation, suites }
  validatePurchaseSets(benchmark)
  return benchmark
}

function tally(rows, group, correct) {
  const counts = {}
  for (const row of rows) {
    const item = counts[row[group]] ??= { total: 0, correct: 0 }
    item.total++
    if (correct(row)) item.correct++
  }
  return counts
}

function breakdown(cases, correct) {
  const supported = cases.filter(row => row.category === 'supported')
  const clarify = cases.filter(row => row.expectedIntent === 'clarify')
  return {
    byStyle: tally(supported, 'style', correct),
    byLanguage: tally(supported, 'language', correct),
    byClarification: tally(clarify, 'category', correct),
  }
}

// Mirror StockPreparationBoardAssistant.submit with no prior purchase result.
// Only unresolved inputs reach interpretation. Never include filter values in findings.
export function routeFreshBoard(question) {
  const route = routeBoardQuestion(question)
  if (route.kind === 'question') {
    return { intent: route.intent, showCount: isProcurementQuestion(route.intent) && isPurchaseCountRequest(question) }
  }
  if (route.kind === 'batch') return { intent: 'clarify', batch: true }
  if (route.kind === 'command') {
    // Only this command starts a read in a fresh session.
    return route.command === 'all_purchases'
      ? { intent: route.command, showCount: isPurchaseCountRequest(question) }
      : { intent: 'command' }
  }
  const purchase = parsePurchaseQuery(question, false)
  if (!purchase) return
  if (purchase.kind === 'query') return { intent: purchase.intent, showCount: purchase.showCount, filters: purchase.filters }
  return { intent: purchase.kind === 'clarify' ? 'clarify' : 'command' }
}

// The intent-only model has no way to express a filter. Keep its question
// sets immutable and check richer local reads against a separate answer key.
export function indexLocalReads(reads, frozen) {
  const byQuestion = new Map()
  for (const read of reads) {
    const source = frozen.find(row => row.id === read.id)
    if (!source || source.expectedIntent !== 'clarify' || source.question !== read.question
      || byQuestion.has(read.question) || read.request !== 'list'
      || !['unfinished_purchases', 'all_purchases'].includes(read.expectedIntent)
      || !read.filters || !Object.keys(read.filters).length
      || !Object.entries(read.filters).every(([key, value]) =>
        (key === 'groupSupplier' && value === true) || (key === 'deliveryWindow' && value === 'overdue'))) {
      throw new Error('INVALID_LOCAL_READ_FIXTURE')
    }
    byQuestion.set(read.question, read)
  }
  return byQuestion
}

const localReads = indexLocalReads(fixture('qian-local-purchase-reads'), [
  ...fixture('qian-nlu-purchase-validation'), ...fixture('qian-nlu-purchase-smoke'),
])

export function boardExpectation(row) {
  const read = localReads.get(row.question)
  if (!read || row.expectedIntent !== 'clarify' || row.id !== read.id) return row
  return { ...row, expectedIntent: read.expectedIntent, category: 'supported', request: read.request, filters: read.filters }
}

export function scoreLocal(rows, scope = 'local') {
  const cases = rows.map(boardExpectation)
  const findings = []
  const hits = new Set()
  const shortcuts = new Set(BOARD_QUESTIONS.flatMap(({ zh, en }) => [zh, en]))
  const codes = new Set()
  let needsModel = 0
  let falseAccepts = 0
  for (const { id, question, expectedIntent: expected, category, request, filters } of cases) {
    const finding = { scope, id, category, expected }
    if (scope === 'validation' && category === 'supported') {
      if (request !== 'count' && request !== 'list') throw new Error('INVALID_VALIDATION_FIXTURE')
      finding.expectedRequest = request
    }
    const route = routeFreshBoard(question)
    if (!route && filters) {
      findings.push({ ...finding, code: 'FILTERED_READ_MISSING' })
      continue
    }
    if (!route) {
      const shortcut = shortcuts.has(question)
      if (shortcut) codes.add('SHORTCUT_NOT_RECOGNIZED')
      else needsModel++
      findings.push({ ...finding, code: shortcut ? 'SHORTCUT_NOT_RECOGNIZED' : 'REQUIRES_MODEL' })
      continue
    }
    // A batch prompt only resolves a batch ambiguity. Context commands earn no clarification credit.
    const observed = route.intent
    if (observed === expected && !isDeepStrictEqual(route.filters ?? {}, filters ?? {})) {
      findings.push({ ...finding, observed, code: 'PURCHASE_FILTER_MISMATCH' })
      continue
    }
    if (observed === expected && (!route.batch || category === 'ambiguous_previous_batch')) {
      // Match the board's presentation only after a successful purchase route.
      if (finding.expectedRequest) {
        const observedRequest = route.showCount ? 'count' : 'list'
        if (observedRequest !== request) {
          const code = 'PURCHASE_REQUEST_MISMATCH'
          codes.add(code)
          findings.push({ ...finding, observed, observedRequest, code })
          continue
        }
      }
      hits.add(id)
      continue
    }
    if (expected === 'clarify') falseAccepts++
    const code = expected === 'clarify' ? 'CLARIFY_FALSE_ACCEPT' : 'SUPPORTED_INTENT_MISMATCH'
    findings.push({ ...finding, observed, code })
  }
  const correct = row => hits.has(row.id)
  const byIntent = tally(cases, 'expectedIntent', correct)
  const clarify = byIntent.clarify ?? { total: 0, correct: 0 }
  const supported = { total: cases.length - clarify.total, correct: hits.size - clarify.correct }
  const wrong = findings.length - needsModel
  if (wrong) codes.add('LOCAL_ROUTING_ERROR')
  const single = { supported, clarify, needsModel, falseAccepts, wrong, byIntent, ...breakdown(cases, correct) }
  if (scope === 'validation') single.byRequest = tally(cases.filter(row => row.category === 'supported'), 'request', correct)
  return { single, findings, codes: [...codes] }
}

// Use evaluate's single verdict per case, not raw response rows. A duplicate can
// also be invalid, and extra IDs must still fail the full gate without adding cases.
function fallbackCounts(localFindings, failures, localScope, latencyById) {
  const samples = []
  const overThresholdIds = []
  const counts = {
    total: 0, supported: 0, supportedCorrect: 0, supportedWrong: 0,
    clarify: 0, clarifyCorrect: 0, falseAccepts: 0, unscorable: 0,
  }
  if (localScope === 'validation') {
    // Group by the fixture's requested presentation. The model returns only an intent.
    counts.byRequest = { count: { total: 0, correct: 0 }, list: { total: 0, correct: 0 } }
  }
  for (const { scope, code, id, expected, expectedRequest } of localFindings) {
    if (scope !== localScope || code !== 'REQUIRES_MODEL') continue
    const group = expected === 'clarify' ? 'clarify' : 'supported'
    counts.total++
    counts[group]++
    const failure = failures.get(id)
    const ms = latencyById.get(id)
    if (ms !== undefined) {
      samples.push(ms)
      if (ms > targets.p95Ms && /^(?:qian|probe|check)-\d{3}$/.test(id)) overThresholdIds.push(id)
    }
    if (counts.byRequest && group === 'supported') {
      if (expectedRequest !== 'count' && expectedRequest !== 'list') throw new Error('INVALID_VALIDATION_FIXTURE')
      const bucket = counts.byRequest[expectedRequest]
      bucket.total++
      if (!failure) bucket.correct++
    }
    if (!failure) counts[group + 'Correct']++
    else if (failure === 'CLARIFY_FALSE_ACCEPT') counts.falseAccepts++
    else if (failure === 'SUPPORTED_INTENT_MISMATCH') counts.supportedWrong++
    else counts.unscorable++
  }
  samples.sort((a, b) => a - b)
  const overThreshold = samples.length ? samples.filter(ms => ms > targets.p95Ms).length : null
  return {
    ...counts, scorable: counts.total - counts.unscorable,
    // Keep all supported questions in the denominator. With no scorable
    // supported response there is no measured accuracy to display.
    supportedAccuracy: counts.supportedCorrect + counts.supportedWrong > 0
      ? counts.supportedCorrect / counts.supported : null,
    latencyMs: {
      sampleCount: samples.length, p95: percentile(samples, 0.95), thresholdMs: targets.p95Ms, overThreshold,
      overThresholdIds: overThresholdIds.slice(0, 5),
    },
    // Advisory only. A single slow request or miss can be hidden by the full
    // capture's P95 or accuracy, even when both meet their existing targets.
    needsReview: counts.total ? Boolean(counts.supportedWrong || counts.falseAccepts || counts.unscorable || overThreshold) : null,
  }
}

export function scoreCapture(cases, capture, localFindings, localScope = 'local') {
  const latencyById = new Map()
  const result = evaluate(cases, capture, (id, ms) => latencyById.set(id, ms))
  if (!result.counts) return { model: null, codes: result.codes, findings: [] }
  const { findings: errors, ...model } = result
  const failures = new Map(errors.map(error => [error.id, error.code]))
  if (localFindings) model.fallback = fallbackCounts(localFindings, failures, localScope, latencyById)
  Object.assign(model, breakdown(cases, row => !failures.has(row.id)))
  for (const [style, { correct, total }] of Object.entries(model.byStyle)) {
    if (correct / total < targets[style]) model.codes.push(style.toUpperCase() + '_ACCURACY_BELOW_THRESHOLD')
  }
  if (model.latencyMs.p95 > targets.p95Ms) model.codes.push('P95_ABOVE_THRESHOLD')
  model.ok = model.codes.length === 0
  // Only the two mismatch codes have an available, unique response with a validated intent.
  const modelScope = localScope === 'local' ? 'model' : localScope + '_model'
  const findings = cases.filter(row => failures.has(row.id)).map(({ id, category, expectedIntent: expected, request }) => {
    const code = failures.get(id)
    const entry = { scope: modelScope, id, category, expected, code }
    if (localScope === 'validation' && category === 'supported' && (request === 'count' || request === 'list')) {
      entry.expectedRequest = request
    }
    if (code === 'SUPPORTED_INTENT_MISMATCH' || code === 'CLARIFY_FALSE_ACCEPT') {
      entry.observed = capture.responses.find(row => row?.id === id).intent
    }
    return entry
  })
  return { model, codes: model.codes, findings }
}

// Only publish known case IDs and failure codes. The runner's output can contain absolute paths,
// assertion values and stacks. A missing, duplicate, skipped or unexpected test invalidates the run.
function firstFailure(test, turns) {
  if (test?.status !== 'failed') return { code: 'NOT_RUN' }
  const match = /^(?:Error: )?TURN_([1-9]\d*)_([A-Z_]+)(?:\r?\n|$)/.exec(test.failureMessages?.[0])
  if (match && Number(match[1]) <= turns && turnCodes.has(match[2])) {
    return { turn: Number(match[1]), code: match[2] }
  }
  return { code: 'TEST_FAILED' }
}

export function scoreDialogues(suites, run, exitCode) {
  const findings = []
  const dialogues = { total: 0, passed: 0, turns: 0, verifiedTurns: 0, bySuite: {} }
  const files = Array.isArray(run?.testResults) ? run.testResults : []
  let complete = files.length === suites.length
  for (const { id, file, rows } of suites) {
    const matches = files.filter(entry => typeof entry?.name === 'string' && entry.name.replaceAll('\\', '/').endsWith('/' + file))
    const tests = matches.length === 1 && Array.isArray(matches[0].assertionResults) ? matches[0].assertionResults : []
    const group = dialogues.bySuite[id] = { total: rows.length, passed: 0 }
    if (tests.length !== rows.length) complete = false
    for (const row of rows) {
      const entries = tests.filter(t => t?.title === row.id)
      const test = entries.length === 1 ? entries[0] : undefined
      dialogues.total++
      dialogues.turns += row.turns.length
      if (test?.status === 'passed' && !test.failureMessages?.length) {
        group.passed++
        dialogues.passed++
        dialogues.verifiedTurns += row.turns.length
      } else {
        const failure = firstFailure(test, row.turns.length)
        if (failure.code === 'NOT_RUN') complete = false
        findings.push({ scope: 'dialogue', id: row.id, category: row.category, ...failure })
      }
    }
    if (matches[0]?.status !== (group.passed === group.total ? 'passed' : 'failed')) complete = false
  }
  const codes = []
  // Every replay checks exact row sets, permission changes and allowed effects. Even one failed
  // group blocks the offline check regardless of the separate conversation-rate target.
  dialogues.accuracy = dialogues.passed / dialogues.total
  if (dialogues.accuracy < targets.dialogues) codes.push('DIALOGUE_ACCURACY_BELOW_THRESHOLD')
  if (findings.length) codes.push('DIALOGUE_MISMATCH')
  const failedSuites = files.filter(file => file?.status === 'failed').length
  if (!complete || exitCode !== (findings.length ? 1 : 0) || run?.success !== (findings.length === 0)
    || run?.numTotalTestSuites !== suites.length || run.numPendingTestSuites !== 0
    || run.numFailedTestSuites !== failedSuites || run.numPassedTestSuites !== suites.length - failedSuites
    || run?.numTotalTests !== dialogues.total || run.numPassedTests !== dialogues.passed
    || run.numFailedTests !== findings.length || run.numPendingTests !== 0 || run.numTodoTests !== 0) {
    codes.push('REPLAY_INCOMPLETE')
  }
  dialogues.exactResultsVerified = codes.length === 0
  return { dialogues, codes, findings }
}

export function scoreBenchmark({ cases, holdout, blind, validation, suites }, run, exitCode, capture, holdoutCapture, validationCapture) {
  const local = scoreLocal(cases)
  const probe = scoreLocal(holdout, 'holdout')
  const regression = scoreLocal(blind, 'blind')
  const check = scoreLocal(validation, 'validation')
  const replay = scoreDialogues(suites, run, exitCode)
  const omitted = { model: null, codes: [], findings: [] }
  const supplied = capture === undefined ? omitted : scoreCapture(cases, capture, local.findings)
  const suppliedProbe = holdoutCapture === undefined ? omitted : scoreCapture(holdout, holdoutCapture, probe.findings, 'holdout')
  const suppliedCheck = validationCapture === undefined
    ? omitted : scoreCapture(validation, validationCapture, check.findings, 'validation')
  const codes = [...new Set([
    ...local.codes, ...probe.codes, ...regression.codes, ...check.codes, ...replay.codes, ...supplied.codes,
    ...suppliedProbe.codes.map(code => 'HOLDOUT_' + code),
    ...suppliedCheck.codes.map(code => 'VALIDATION_' + code),
  ])]
  return {
    schema: 'qian-nlu/v2', scope: 'OFFLINE_REGRESSION', ok: !codes.length, codes, targets,
    single: local.single, holdout: probe.single, blind: regression.single, validation: check.single, dialogues: replay.dialogues,
    model: supplied.model, holdoutModel: suppliedProbe.model, validationModel: suppliedCheck.model,
    findings: [
      ...replay.findings, ...supplied.findings, ...suppliedProbe.findings, ...suppliedCheck.findings,
      ...local.findings, ...probe.findings, ...regression.findings, ...check.findings,
    ].sort((a, b) => Number(a.code === 'REQUIRES_MODEL') - Number(b.code === 'REQUIRES_MODEL')),
  }
}

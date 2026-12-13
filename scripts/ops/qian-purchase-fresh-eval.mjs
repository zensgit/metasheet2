import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { require as loadTs } from 'tsx/cjs/api'
import { readBenchmark } from './qian-nlu-score.mjs'

const { routeBoardQuestion } = loadTs('../../apps/web/src/services/integration/stockPreparation/boardAssistant.ts', import.meta.url)
const { parsePurchaseQuery } = loadTs('../../apps/web/src/services/integration/stockPreparation/purchaseQueryLanguage.ts', import.meta.url)
const { isPurchaseCountRequest } = loadTs('../../apps/web/src/services/integration/stockPreparation/purchaseLanguage.ts', import.meta.url)

// The independent set was frozen before developing the spoken grammar. Keep it
// separate from the annotated model pilot, which has its own immutable inputs.
const sha256 = '42be98d82944011a6d5831ba2ba78cbb2ad45513f8714fc4d1588e443f87c1d4'
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')

export function readFresh() {
  const data = readFileSync(new URL('./fixtures/qian-nlu-purchase-fresh.json', import.meta.url))
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('FRESH_FIXTURE_CHANGED')
  const rows = JSON.parse(data)
  const { cases, holdout, blind, validation, suites } = readBenchmark()
  const singles = [...cases, ...holdout, ...blind, ...validation]
  const turns = suites.flatMap(suite => suite.rows.flatMap(row => row.turns))
  const seen = new Set([...singles, ...turns].map(row => normalize(row.question)))
  for (const row of rows) {
    const key = normalize(row.question)
    if (!key || seen.has(key)) throw new Error('FRESH_FIXTURE_OVERLAP')
    seen.add(key)
  }
  return { rows, boundaries: singles.filter(row => row.expectedIntent === 'clarify') }
}

// Mirror the two local routes in the board's submit handler. Unknown inputs
// defer to a suggestion or a clarification and earn no direct-answer credit.
function route(question) {
  const first = routeBoardQuestion(question)
  if (first.kind === 'question') return { intent: first.intent, count: isPurchaseCountRequest(question) }
  if (first.kind === 'batch') return null
  if (first.kind === 'unrecognized') {
    const extra = parsePurchaseQuery(question)
    if (!extra || extra.kind === 'clarify') return null
    if (extra.kind === 'query') return { intent: extra.intent, count: extra.showCount }
  }
  return { intent: 'command' }
}

export function scoreFresh(rows) {
  const report = { supported: 0, correct: 0, byLanguage: {}, byRequest: {}, boundaries: 0, falseAccepts: [], wrong: [], deferred: [] }
  for (const { id, question, expectedIntent, request, language } of rows) {
    const answer = route(question)
    if (expectedIntent === 'clarify') {
      report.boundaries++
      if (answer) report.falseAccepts.push(id)
      continue
    }
    report.supported++
    const lang = report.byLanguage[language] ??= { correct: 0, total: 0 }
    const mode = report.byRequest[request] ??= { correct: 0, total: 0 }
    lang.total++
    mode.total++
    if (!answer) report.deferred.push(id)
    else if (answer.intent !== expectedIntent || answer.count !== (request === 'count')) report.wrong.push(id)
    else {
      report.correct++
      lang.correct++
      mode.correct++
    }
  }
  return report
}

export function evaluateFresh() {
  const { rows, boundaries } = readFresh()
  const fresh = scoreFresh(rows)
  const previous = scoreFresh(boundaries)
  return { fresh, priorBoundaries: previous.boundaries, priorFalseAccepts: previous.falseAccepts }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = evaluateFresh()
  console.log(JSON.stringify(report, null, 2))
  if (report.fresh.falseAccepts.length || report.fresh.wrong.length || report.priorFalseAccepts.length) process.exitCode = 1
}

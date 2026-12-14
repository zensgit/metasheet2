import { isDeepStrictEqual } from 'node:util'
import { boardExpectation } from './qian-board-expectations.mjs'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { readBenchmark, routeFreshBoard } from './qian-nlu-score.mjs'

// First runs are recorded separately. Keep these synthetic regressions
// separate from the model pilot, which has its own immutable inputs.
const digests = {
  'english-office': '824a42cfb18c346378d0b367e3ff08216c5ae67bfe27baa265469b18d6ad2f0f',
  'english-transfer': '1592a385961cb86fc9850aef456015980d8fbb1ecfeffda5ff9332c6661baaf0',
  english: '00b86f9e528f7804f9db1e6708f47a360e42f6cbaa4c95464a67c14a20922ba9',
  'english-recheck': 'a4502629d5e4a5ae471d935693360de5ba8703ce2a8b043818514eba4b7e7f76',
  'english-spot': 'f82964419b9dea19e0e6318a41b7c3d40a198dc9ab286bf15c87a8540117d6e1',
  fresh: '42be98d82944011a6d5831ba2ba78cbb2ad45513f8714fc4d1588e443f87c1d4',
  audit: 'e0e6c8ef1ebdb9508e7462b673641ad534c5d6c5010cff9e53218e17739fedf7',
  smoke: '7b2791baeb96ce37186f791e8e71c3264327b39a59d6cc85d32c23add1f08fe0',
}
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')

function frozen(name) {
  const data = readFileSync(new URL(`./fixtures/qian-nlu-purchase-${name}.json`, import.meta.url))
  if (createHash('sha256').update(data).digest('hex') !== digests[name]) throw new Error('FRESH_FIXTURE_CHANGED')
  return JSON.parse(data)
}

export function readFresh() {
  const groups = {
    rows: frozen('fresh'), audit: frozen('audit'), smoke: frozen('smoke'),
    english: frozen('english'), recheck: frozen('english-recheck'), spot: frozen('english-spot'),
    transfer: frozen('english-transfer'), office: frozen('english-office'),
  }
  const { cases, holdout, blind, validation, suites } = readBenchmark()
  const singles = [...cases, ...holdout, ...blind, ...validation]
  const turns = suites.flatMap(suite => suite.rows.flatMap(row => row.turns))
  const seen = new Set([...singles, ...turns].map(row => normalize(row.question)))
  for (const row of Object.values(groups).flat()) {
    const key = normalize(row.question)
    if (!key || seen.has(key)) throw new Error('FRESH_FIXTURE_OVERLAP')
    seen.add(key)
  }
  return { ...groups, boundaries: singles.filter(row => row.expectedIntent === 'clarify') }
}

// A local clarification and an unrecognized request both defer the answer.
// Count only correct direct reads, with the requested presentation.
export function scoreFresh(rows) {
  const report = { supported: 0, correct: 0, byLanguage: {}, byRequest: {}, boundaries: 0, falseAccepts: [], wrong: [], deferred: [] }
  for (const { id, question, expectedIntent, request, language, filters } of rows.map(boardExpectation)) {
    const resolved = routeFreshBoard(question)
    const answer = resolved?.intent === 'clarify' ? undefined : resolved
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
    if (!answer && !filters) report.deferred.push(id)
    else if (!answer || answer.intent !== expectedIntent || !isDeepStrictEqual(answer.filters ?? {}, filters ?? {})
      || answer.showCount !== (request === 'count')) report.wrong.push(id)
    else {
      report.correct++
      lang.correct++
      mode.correct++
    }
  }
  return report
}

export function evaluateFresh() {
  const { rows, boundaries, ...groups } = readFresh()
  const previous = scoreFresh(boundaries.filter(row => boardExpectation(row) === row))
  const priorReads = scoreFresh(boundaries.filter(row => boardExpectation(row) !== row))
  return {
    fresh: scoreFresh(rows),
    ...Object.fromEntries(Object.entries(groups).map(([key, set]) => [key, scoreFresh(set)])),
    priorBoundaries: previous.boundaries, priorReads, priorFalseAccepts: previous.falseAccepts,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = evaluateFresh()
  console.log(JSON.stringify(report, null, 2))
  const { priorBoundaries: _priorBoundaries, priorFalseAccepts, ...groups } = report
  if (priorFalseAccepts.length || Object.values(groups).some(set => set.falseAccepts.length || set.wrong.length)) process.exitCode = 1
}

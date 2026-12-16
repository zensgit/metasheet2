import { pairedScores } from './qian-p43-paired.mjs'
import { scoreBlindSuite } from './qian-p44-report.mjs'

const clarifyCategories = new Set(['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous'])
const P50 = {
  total: 500,
  idPattern: /^q50-(\d{3})$/,
  perIntent: 30,
  clarify: 170,
  validCategory: (category, expectedIntent) => expectedIntent === 'clarify'
    ? clarifyCategories.has(category)
    : category === 'supported',
}

export function scoreBlind(cases, observations) {
  const score = scoreBlindSuite(cases, observations, P50)
  // As in P46, a Chinese question may also contain Latin product names.
  let chinese = 0
  let english = 0
  for (const { question } of cases) {
    if (/\p{Script=Han}/u.test(question)) chinese++
    else if (/\p{Script=Latin}/u.test(question)) english++
  }
  if (chinese !== 375 || english !== 125) throw new TypeError('INVALID_LANGUAGE_DISTRIBUTION')
  return score
}

// Use the same 1-based nearest ranks as P42 for the individual run percentiles.
export function timing(ms) {
  if (!Array.isArray(ms) || !ms.length) throw new TypeError('INVALID_TIMING')
  let sum = 0
  let atLeast3000 = 0
  for (const sample of ms) {
    if (!Number.isFinite(sample) || sample < 0) throw new TypeError('INVALID_TIMING')
    sum += sample
    if (sample >= 3000) atLeast3000++
  }
  if (!Number.isFinite(sum)) throw new TypeError('INVALID_TIMING')
  const sorted = [...ms].sort((a, b) => a - b)
  const percentile = p => sorted[Math.ceil(p * sorted.length / 100) - 1]
  return {
    mean: sum / sorted.length,
    p50: percentile(50),
    p95: percentile(95),
    p99: percentile(99),
    max: sorted.at(-1),
    atLeast3000,
  }
}

// Both deltas are right minus left. An unavailable response is incorrect
// but still has a measured server duration. Missing pairs are never imputed.
export function compareRuns(cases, leftObs, rightObs) {
  const left = scoreBlind(cases, leftObs)
  const right = scoreBlind(cases, rightObs)
  if (left.missing || right.missing) throw new TypeError('INCOMPLETE_RUN')

  const pair = pairedScores(cases, leftObs, rightObs)
  const leftMs = new Map(leftObs.map(row => [row.id, row.latencyMs]))
  const deltas = rightObs.map(row => row.latencyMs - leftMs.get(row.id)).sort((a, b) => a - b)
  // Average the central pair for a median that changes sign if runs are swapped.
  const mid = deltas.length / 2
  return {
    total: pair.total,
    bothCorrect: pair.bothCorrect,
    leftOnlyCorrect: pair.regressed,
    rightOnlyCorrect: pair.improved,
    bothWrong: pair.bothWrong,
    accuracyDelta: (right.correct - left.correct) / pair.total,
    medianLatencyDeltaMs: deltas[mid - 1] / 2 + deltas[mid] / 2,
  }
}

import assert from 'node:assert/strict'
import test from 'node:test'
import { compareRuns, scoreBlind, timing } from './qian-p50-report.mjs'

const intents = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]
const categories = ['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous']

function fixture() {
  const cases = Array.from({ length: 500 }, (_, i) => ({
    id: 'q50-' + String(i + 1).padStart(3, '0'),
    question: (i < 375 ? '合成样例 A' : 'Synthetic example ') + i,
    expectedIntent: i < 330 ? intents[i % intents.length] : 'clarify',
    category: i < 330 ? 'supported' : categories[i % categories.length],
  }))
  const rows = cases.map(({ id, expectedIntent }, i) => ({
    id, intent: expectedIntent, available: true, source: i % 2 ? 'model' : 'local',
    latencyMs: i + 100, clientMs: i + 4000,
  }))
  return { cases, rows }
}

test('scores 500 cases on separate clocks and gates on the server P95 only', () => {
  const { cases, rows } = fixture()
  const score = scoreBlind(cases, rows)
  assert.equal(score.total, 500)
  assert.equal(score.supportedCorrect, 330)
  assert.equal(score.clarifyCorrect, 170)
  assert.deepEqual(score.latencyMs, { mean: 349.5, p50: 349, p95: 574 })
  assert.deepEqual(score.clientLatencyMs, { mean: 4249.5, p50: 4249, p95: 4474 })
  assert.equal(score.meetsTarget, true)
  for (const row of rows.slice(0, 25)) {
    row.intent = 'clarify'
    row.latencyMs = 3000
  }
  assert.equal(scoreBlind(cases, rows).meetsTarget, true)
  rows[25].latencyMs = 3000
  assert.equal(scoreBlind(cases, rows).meetsTarget, false)
})

test('a low P95 cannot hide overflow on either clock', () => {
  for (const clock of ['latencyMs', 'clientMs']) {
    const { cases, rows } = fixture()
    rows[0][clock] = rows[1][clock] = 1e308
    assert.throws(() => scoreBlind(cases, rows), /INVALID_TIMING/)
  }
})

test('retains single-run failures without revealing the questions', () => {
  const { cases, rows } = fixture()
  rows[0].available = false
  rows[330].intent = 'active_rows'
  rows.pop()
  const score = scoreBlind(cases.reverse(), rows.reverse())
  assert.equal(score.correct, 497)
  assert.equal(score.meetsTarget, false)
  assert.deepEqual(score.failures, [
    { id: 'q50-001', reason: 'unavailable' },
    { id: 'q50-331', reason: 'false_accept' },
    { id: 'q50-500', reason: 'missing' },
  ])
  assert.doesNotMatch(JSON.stringify(score), /合成样例|Synthetic/)
})

test('rejects bad IDs, labels, distributions, duplicates and non-language input', () => {
  for (const change of [
    cases => cases.pop(),
    cases => { cases[0].id = 'q50-000' },
    cases => { cases[0].id = 'q50-501' },
    cases => { cases[0].id = cases[1].id },
    cases => { cases[0].category = 'write' },
    cases => { cases[330].category = 'supported' },
    cases => { cases[330].category = 'unknown' },
    cases => { cases[0].expectedIntent = intents[1] },
    cases => { for (const row of cases) if (row.expectedIntent === intents[0]) row.expectedIntent = 'unknown' },
    cases => { cases[0].question = '合成样例 ａ１？' },
    cases => { cases[0].question = 'One extra English question' },
    cases => { cases[375].question = '额外的合成样例' },
    cases => { cases[375].question = '123456' },
  ]) {
    const { cases } = fixture()
    change(cases)
    assert.throws(() => scoreBlind(cases, []), error => {
      assert(error instanceof TypeError)
      assert.doesNotMatch(error.message, /合成样例|Synthetic|q50-/)
      return true
    })
  }
})

test('pairs by ID, counts unavailable as wrong, and computes the median of signed server deltas', () => {
  const { cases, rows: left } = fixture()
  const right = structuredClone(left)
  left[0].available = false
  left[1].intent = 'clarify'
  right[2].intent = 'clarify'
  left[330].intent = 'active_rows'
  right[330].available = false
  for (const [i, row] of right.entries()) {
    row.latencyMs += i >= 250 ? -20 : i === 0 ? -3 : 7
    row.clientMs += 100
  }
  right.reverse()
  const before = structuredClone({ cases, left, right })
  assert.deepEqual(compareRuns(cases, left, right), {
    total: 500, bothCorrect: 496, leftOnlyCorrect: 1, rightOnlyCorrect: 2, bothWrong: 1,
    accuracyDelta: 1 / 500, medianLatencyDeltaMs: -11.5,
  })
  assert.deepEqual({ cases, left, right }, before)
  assert.deepEqual(compareRuns(cases.reverse(), right, left), {
    total: 500, bothCorrect: 496, leftOnlyCorrect: 2, rightOnlyCorrect: 1, bothWrong: 1,
    accuracyDelta: -1 / 500, medianLatencyDeltaMs: 11.5,
  })
})

test('rejects incomplete or invalid runs on either side of a pair', () => {
  const { cases, rows } = fixture()
  for (const change of [
    obs => obs.pop(),
    obs => { obs[0].id = 'q50-501' },
    obs => { obs[0].id = obs[1].id },
    obs => { obs[0].intent = 'unknown' },
    obs => { obs[0].source = 'unknown' },
    obs => { obs[0].available = 1 },
    obs => { obs[0].latencyMs = -1 },
    obs => { obs[0].clientMs = Infinity },
    obs => { obs[0].extra = true },
  ]) {
    const invalid = structuredClone(rows)
    change(invalid)
    assert.throws(() => compareRuns(cases, rows, invalid), TypeError)
    assert.throws(() => compareRuns(cases, invalid, rows), TypeError)
  }
})

test('timing uses nearest ranks, counts the inclusive threshold and leaves samples unchanged', () => {
  const ms = Array.from({ length: 495 }, (_, i) => i + 1)
  ms.push(2999, 3000, 3001, 3300, 3500)
  Object.freeze(ms.reverse())
  assert.deepEqual(timing(ms), {
    mean: (495 * 248 + 15800) / 500,
    p50: 250, p95: 475, p99: 495, max: 3500, atLeast3000: 4,
  })
  assert.deepEqual(timing([0.25]), {
    mean: 0.25, p50: 0.25, p95: 0.25, p99: 0.25, max: 0.25, atLeast3000: 0,
  })
  for (const invalid of [
    null, [], '1', Array(2), [null], ['1'], [-0.01], [NaN], [Infinity], [Number.MAX_VALUE, Number.MAX_VALUE],
  ]) {
    assert.throws(() => timing(invalid), /INVALID_TIMING/)
  }
})

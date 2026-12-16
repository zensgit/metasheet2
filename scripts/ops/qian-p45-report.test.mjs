import assert from 'node:assert/strict'
import test from 'node:test'
import { scoreBlind } from './qian-p45-report.mjs'

const supported = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]
const categories = ['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous']

function fixture() {
  const cases = Array.from({ length: 300 }, (_, i) => ({
    id: 'q45-' + String(i + 1).padStart(3, '0'),
    question: '合成样例A' + i,
    expectedIntent: i < 198 ? supported[i % supported.length] : 'clarify',
    category: i < 198 ? 'supported' : categories[i % categories.length],
  }))
  const observations = cases.map(({ id, expectedIntent }, i) => ({
    id, intent: expectedIntent, source: i % 2 ? 'model' : 'local', available: true,
    latencyMs: i + 1, clientMs: 5001 + i,
  }))
  return { cases, observations }
}

function rejects(change) {
  const { cases, observations } = fixture()
  change(cases, observations)
  assert.throws(() => scoreBlind(cases, observations), error => {
    assert(error instanceof TypeError)
    assert.doesNotMatch(error.message, /合成样例|q45-/)
    return true
  })
}

test('returns the P4.4 report shape with separate server and client clocks for 300 cases', () => {
  const { cases, observations } = fixture()
  const before = structuredClone({ cases, observations })
  const result = scoreBlind(cases, observations)
  assert.deepEqual({ cases, observations }, before)
  assert.deepEqual(result, {
    total: 300, correct: 300, missing: 0, unavailable: 0, falseAccepts: 0, falseRejects: 0, wrongIntents: 0,
    latencyMs: { mean: 150.5, p50: 150, p95: 285 },
    bySource: {
      local: { total: 150, correct: 150, latencyMs: { mean: 150, p50: 149, p95: 285 } },
      model: { total: 150, correct: 150, latencyMs: { mean: 151, p50: 150, p95: 286 } },
    },
    clientLatencyMs: { mean: 5150.5, p50: 5150, p95: 5285 },
    supportedCorrect: 198, clarifyCorrect: 102, failures: [], meetsTarget: true,
  })
})

test('matches by ID, sorts failures and omits question text', () => {
  const { cases, observations } = fixture()
  observations[0].intent = 'clarify'
  observations[1].intent = 'active_rows'
  observations[198].intent = 'active_rows'
  observations[199].available = false
  observations.pop()
  const result = scoreBlind(cases.reverse(), observations)
  assert.equal(result.correct, 295)
  assert.equal(result.supportedCorrect, 196)
  assert.equal(result.clarifyCorrect, 99)
  assert.equal(result.meetsTarget, false)
  assert.deepEqual(result.failures, [
    { id: 'q45-001', reason: 'false_reject' },
    { id: 'q45-002', reason: 'wrong_intent' },
    { id: 'q45-199', reason: 'false_accept' },
    { id: 'q45-200', reason: 'unavailable' },
    { id: 'q45-300', reason: 'missing' },
  ])
  assert.doesNotMatch(JSON.stringify(result), /合成样例/)
})

test('accepts exactly 95% correct and requires server P95 below 3000 ms', () => {
  const { cases, observations } = fixture()
  for (const row of observations.slice(0, 15)) {
    row.intent = 'clarify'
    row.latencyMs = 5000
  }
  observations[15].latencyMs = 2999.99
  assert.equal(scoreBlind(cases, observations).meetsTarget, true)
  observations[15].latencyMs = 3000
  assert.equal(scoreBlind(cases, observations).meetsTarget, false)
  observations[15].latencyMs = 0
  observations[15].intent = 'clarify'
  assert.equal(scoreBlind(cases, observations).meetsTarget, false)
})

test('one false accept, unavailable response or missing response fails the target', () => {
  for (const change of [
    rows => { rows[198].intent = 'archive_batches' },
    rows => { rows[1].available = false },
    rows => { rows.pop() },
  ]) {
    const { cases, observations } = fixture()
    change(observations)
    const result = scoreBlind(cases, observations)
    assert.equal(result.correct, 299)
    assert.equal(result.meetsTarget, false)
  }
})

test('requires unique q45-001 through q45-300 IDs and unique normalized, nonempty questions', () => {
  rejects(cases => { cases[0] = null })
  rejects(cases => { cases.pop() })
  rejects(cases => { cases.push(cases[0]) })
  for (const id of ['q45-000', 'q45-301', 'q44-001', 'q45-1', 'q45-0001', 'q45-002', 1]) {
    rejects(cases => { cases[0].id = id })
  }
  rejects(cases => { cases[1].question = '合成 样例ａ０？' })
  rejects(cases => { cases[1].question = '！？ ' })
})

test('requires 18 per known supported intent, 102 clarifications and consistent categories', () => {
  rejects(cases => { cases[0].expectedIntent = 'pending_decisions' })
  rejects(cases => { Object.assign(cases[0], { expectedIntent: 'clarify', category: 'scope' }) })
  rejects(cases => {
    for (const row of cases) if (row.expectedIntent === 'active_rows') row.expectedIntent = '合成样例'
  })
  rejects(cases => { cases[0].category = 'write' })
  for (const category of ['supported', 'clarify', ' write', '合成样例', null]) {
    rejects(cases => { cases[198].category = category })
  }
})

test('rejects invalid or duplicate observations and invalid latency on either clock', () => {
  assert.throws(() => scoreBlind(fixture().cases, null), TypeError)
  rejects((_, rows) => { rows[0] = [] })
  for (const patch of [
    { id: 'q45-002' }, { id: 'q45-301' }, { intent: '合成样例' }, { source: '合成样例' }, { available: 1 },
    { latencyMs: -1 }, { clientMs: NaN },
  ]) rejects((_, rows) => Object.assign(rows[0], patch))
})

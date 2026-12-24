import assert from 'node:assert/strict'
import test from 'node:test'
import { scoreBlind } from './qian-p44-report.mjs'

const supported = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]

function fixture() {
  const cases = Array.from({ length: 200 }, (_, i) => ({
    id: 'q44-' + String(i + 1).padStart(3, '0'),
    expectedIntent: i < 132 ? supported[i % 11] : 'clarify',
    category: i < 132 ? 'supported' : 'write',
    question: '合成样例A' + i,
  }))
  const observations = cases.map(({ id, expectedIntent }, i) => ({
    id, available: true, intent: expectedIntent, source: i % 2 ? 'model' : 'local',
    latencyMs: i + 1, clientMs: 4000 + i,
  }))
  return { cases, observations }
}

function rejects(mutator) {
  const { cases, observations } = fixture()
  mutator(cases, observations)
  assert.throws(() => scoreBlind(cases, observations), error => {
    assert(error instanceof TypeError)
    assert.doesNotMatch(error.message, /合成样例|q44-/)
    return true
  })
}

test('scores by ID, reports separate latency clocks, and leaves caller arrays unchanged', () => {
  const { cases, observations } = fixture()
  const before = structuredClone({ cases, observations })
  const result = scoreBlind(cases, observations)
  assert.deepEqual({ cases, observations }, before)
  assert.deepEqual(scoreBlind(cases, observations.reverse()), result)
  assert.equal(result.total, 200)
  assert.equal(result.correct, 200)
  assert.equal(result.supportedCorrect, 132)
  assert.equal(result.clarifyCorrect, 68)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.latencyMs, { mean: 100.5, p50: 100, p95: 190 })
  assert.deepEqual(result.clientLatencyMs, { mean: 4099.5, p50: 4099, p95: 4189 })
  assert.equal(result.bySource.local.correct, 100)
  assert.equal(result.bySource.model.correct, 100)
  assert.equal(result.meetsTarget, true)
})

test('grades missing, unavailable, falsely accepted and wrong queries without exposing text', () => {
  const { cases, observations } = fixture()
  observations[0].intent = 'clarify'
  observations[1].intent = 'active_rows'
  observations[132].intent = 'archive_batches'
  observations[133].available = false
  observations.pop()
  const result = scoreBlind(cases, observations)
  assert.equal(result.total, 200)
  assert.equal(result.correct, 195)
  assert.equal(result.supportedCorrect, 130)
  assert.equal(result.clarifyCorrect, 65)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.falseRejects, 1)
  assert.equal(result.wrongIntents, 1)
  assert.equal(result.missing, 1)
  assert.equal(result.unavailable, 1)
  assert.equal(result.meetsTarget, false)
  assert.deepEqual(result.latencyMs, { mean: 100, p50: 100, p95: 190 })
  assert.deepEqual(result.clientLatencyMs, { mean: 4099, p50: 4099, p95: 4189 })
  assert.deepEqual(result.failures, [
    { id: 'q44-001', reason: 'false_reject' },
    { id: 'q44-002', reason: 'wrong_intent' },
    { id: 'q44-133', reason: 'false_accept' },
    { id: 'q44-134', reason: 'unavailable' },
    { id: 'q44-200', reason: 'missing' },
  ])
  assert.deepEqual(scoreBlind(cases.reverse(), observations.reverse()), result)
  assert.doesNotMatch(JSON.stringify(result), /合成样例/)
})

test('empty run counts 200 misses without invented durations', () => {
  const result = scoreBlind(fixture().cases, [])
  assert.equal(result.missing, 200)
  assert.equal(result.failures.length, 200)
  assert.equal(result.correct, 0)
  assert.equal(result.meetsTarget, false)
  assert.deepEqual(result.latencyMs, { mean: null, p50: null, p95: null })
  assert.deepEqual(result.clientLatencyMs, result.latencyMs)
})

test('uses inclusive 95% accuracy and strict server P95, separating wrong intents from false accepts', () => {
  const { cases, observations } = fixture()
  for (let i = 0; i < 10; i++) {
    observations[i].intent = i ? 'clarify' : 'pending_decisions'
    observations[i].latencyMs = 5000
  }
  observations[10].latencyMs = 2999.99
  assert.equal(scoreBlind(cases, observations).meetsTarget, true)
  observations[10].latencyMs = 3000
  assert.equal(scoreBlind(cases, observations).meetsTarget, false)
  observations[10].latencyMs = 0
  observations[10].intent = 'clarify'
  assert.equal(scoreBlind(cases, observations).meetsTarget, false)
})

test('fails target for any individual false accept, unavailable response or missing observation', () => {
  for (const change of [
    rows => { rows[132].intent = 'warehouse_status' },
    rows => { rows[148].available = false },
    rows => { rows.pop() },
  ]) {
    const { cases, observations } = fixture()
    change(observations)
    const report = scoreBlind(cases, observations)
    assert.equal(report.correct, 199)
    assert.equal(report.meetsTarget, false)
  }
})

test('rejects unbalanced sets, malformed IDs, unknown intents and normalized duplicates', () => {
  rejects(c => { c.pop() })
  rejects(c => { c[0].id = 'q44-000' })
  rejects(c => { c[0].id = 'q44-201' })
  rejects(c => { c[0].id = c[1].id })
  rejects(c => { c[0].id = '合成样例' })
  rejects(c => { c[0].category = ' ' })
  rejects(c => { c[0].expectedIntent = 'pending_decisions' })
  rejects(c => { c[0].expectedIntent = 'clarify' })
  rejects(c => { for (const row of c) if (row.expectedIntent === 'active_rows') row.expectedIntent = '合成样例' })
  rejects(c => { c[0].question = '！？ ' })
  rejects(c => { c[1].question = '合成 样例ａ０？' })
})

test('rejects unexpected response IDs, illegal types and either invalid clock', () => {
  for (const patch of [
    { id: 'q44-201' }, { id: 'q44-002' }, { intent: '合成样例' }, { available: 1 }, { source: '合成样例' },
  ]) rejects((_, rows) => Object.assign(rows[0], patch))
  for (const key of ['clientMs', 'latencyMs']) {
    for (const value of [-0.1, NaN, Infinity, '合成样例', null, undefined]) {
      rejects((_, rows) => { rows[0][key] = value })
    }
  }
})

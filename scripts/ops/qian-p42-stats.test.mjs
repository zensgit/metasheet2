import assert from 'node:assert/strict'
import test from 'node:test'
import { summarize } from './qian-p42-stats.mjs'

function row(id, intent, source, latencyMs, available) {
  return { id, intent, source, latencyMs, available }
}

function mixedInputs() {
  const cases = [
    { id: 'c-ok-local', expectedIntent: 'alpha' },
    { id: 'c-wrong', expectedIntent: 'alpha' },
    { id: 'c-accept', expectedIntent: 'clarify' },
    { id: 'c-reject', expectedIntent: 'beta' },
    { id: 'c-down', expectedIntent: 'alpha' },
    { id: 'c-miss', expectedIntent: 'clarify' },
    { id: 'c-ok-model', expectedIntent: 'clarify' },
  ]
  const observations = [
    row('c-ok-local', 'alpha', 'local', 10, true),
    row('c-wrong', 'beta', 'local', 30, true),
    row('c-accept', 'alpha', 'model', 20, true),
    row('c-reject', 'clarify', 'model', 40, true),
    row('c-down', 'alpha', 'local', 50, false),
    row('c-ok-model', 'clarify', 'model', 5, true),
  ]
  return { cases, observations }
}

const mixedReport = {
  total: 7,
  correct: 2,
  missing: 1,
  unavailable: 1,
  falseAccepts: 1,
  falseRejects: 1,
  wrongIntents: 1,
  // Samples are 5, 10, 20, 30, 40, 50. The missing case is excluded.
  // The unavailable 50 ms sample stays. Nearest rank: p50 = 20, p95 = 50.
  latencyMs: { mean: 155 / 6, p50: 20, p95: 50 },
  bySource: {
    local: {
      total: 3,
      correct: 1,
      latencyMs: { mean: 30, p50: 30, p95: 50 },
    },
    model: {
      total: 3,
      correct: 1,
      latencyMs: { mean: 65 / 3, p50: 20, p95: 40 },
    },
  },
}

test('scores alignment, typed errors, and latency without rounding', () => {
  const { cases, observations } = mixedInputs()
  const beforeCases = JSON.stringify(cases)
  const beforeObservations = JSON.stringify(observations)
  const report = summarize(cases, observations)
  assert.deepEqual(report, mixedReport)
  assert.equal(
    report.correct + report.missing + report.unavailable
      + report.falseAccepts + report.falseRejects + report.wrongIntents,
    report.total,
  )
  assert.equal(report.bySource.local.correct + report.bySource.model.correct, report.correct)
  assert.equal(report.bySource.local.total + report.bySource.model.total + report.missing, report.total)
  assert.deepEqual(summarize(cases, [...observations].reverse()), report)
  assert.equal(JSON.stringify(cases), beforeCases)
  assert.equal(JSON.stringify(observations), beforeObservations)
})

test('uses nearest rank and leaves an unused source empty', () => {
  const cases = Array.from({ length: 20 }, (_, index) => ({
    id: 'p' + String(index + 1),
    expectedIntent: 'alpha',
  }))
  const observations = cases.map((item, index) => row(item.id, 'alpha', 'local', index + 1, true))
  assert.deepEqual(summarize(cases, observations), {
    total: 20,
    correct: 20,
    missing: 0,
    unavailable: 0,
    falseAccepts: 0,
    falseRejects: 0,
    wrongIntents: 0,
    latencyMs: { mean: 10.5, p50: 10, p95: 19 },
    bySource: {
      local: { total: 20, correct: 20, latencyMs: { mean: 10.5, p50: 10, p95: 19 } },
      model: { total: 0, correct: 0, latencyMs: { mean: null, p50: null, p95: null } },
    },
  })

  const even = summarize(
    [
      { id: 'a', expectedIntent: 'alpha' },
      { id: 'b', expectedIntent: 'alpha' },
      { id: 'c', expectedIntent: 'alpha' },
      { id: 'd', expectedIntent: 'alpha' },
    ],
    [
      row('a', 'alpha', 'model', 40, true),
      row('b', 'alpha', 'model', 10, true),
      row('c', 'alpha', 'model', 30, true),
      row('d', 'alpha', 'model', 20, true),
    ],
  )
  assert.deepEqual(even.latencyMs, { mean: 25, p50: 20, p95: 40 })
  assert.deepEqual(even.bySource.local.latencyMs, { mean: null, p50: null, p95: null })
})

test('does not round a two-point mean and accepts zero milliseconds', () => {
  const halved = summarize(
    [
      { id: 'a', expectedIntent: 'alpha' },
      { id: 'b', expectedIntent: 'beta' },
    ],
    [
      row('a', 'alpha', 'local', 1, true),
      row('b', 'beta', 'local', 2, true),
    ],
  )
  assert.deepEqual(halved.latencyMs, { mean: 1.5, p50: 1, p95: 2 })

  const zero = summarize(
    [{ id: 'a', expectedIntent: 'alpha' }],
    [row('a', 'alpha', 'model', 0, true)],
  )
  assert.equal(zero.correct, 1)
  assert.deepEqual(zero.latencyMs, { mean: 0, p50: 0, p95: 0 })
  assert.deepEqual(zero.bySource.local, {
    total: 0,
    correct: 0,
    latencyMs: { mean: null, p50: null, p95: null },
  })
})

test('counts every unobserved case wrong and drops it from latency', () => {
  assert.deepEqual(summarize([{ id: 'only', expectedIntent: 'alpha' }], []), {
    total: 1,
    correct: 0,
    missing: 1,
    unavailable: 0,
    falseAccepts: 0,
    falseRejects: 0,
    wrongIntents: 0,
    latencyMs: { mean: null, p50: null, p95: null },
    bySource: {
      local: { total: 0, correct: 0, latencyMs: { mean: null, p50: null, p95: null } },
      model: { total: 0, correct: 0, latencyMs: { mean: null, p50: null, p95: null } },
    },
  })
})

test('counts unavailable rows wrong without typed intent errors and keeps their latency', () => {
  const report = summarize(
    [
      { id: 'match', expectedIntent: 'alpha' },
      { id: 'accept', expectedIntent: 'clarify' },
      { id: 'reject', expectedIntent: 'alpha' },
    ],
    [
      row('match', 'alpha', 'model', 8, false),
      row('accept', 'beta', 'model', 12, false),
      row('reject', 'clarify', 'local', 4, false),
    ],
  )
  assert.equal(report.correct, 0)
  assert.equal(report.unavailable, 3)
  assert.equal(report.falseAccepts, 0)
  assert.equal(report.falseRejects, 0)
  assert.equal(report.wrongIntents, 0)
  assert.equal(report.missing, 0)
  assert.deepEqual(report.latencyMs, { mean: 8, p50: 8, p95: 12 })
})

test('treats only the exact string clarify as a clarification', () => {
  const report = summarize(
    [
      { id: 'same', expectedIntent: 'clarify' },
      { id: 'cased', expectedIntent: 'clarify' },
      { id: 'business', expectedIntent: 'Clarify' },
      { id: 'other', expectedIntent: 'alpha' },
    ],
    [
      row('same', 'clarify', 'local', 1, true),
      row('cased', 'Clarify', 'local', 2, true),
      row('business', 'clarify', 'model', 3, true),
      row('other', 'beta', 'model', 4, true),
    ],
  )
  assert.equal(report.correct, 1)
  assert.equal(report.falseAccepts, 1)
  assert.equal(report.falseRejects, 1)
  assert.equal(report.wrongIntents, 1)
})

test('rejects empty, duplicate, and malformed cases', () => {
  const validObservation = []
  assert.throws(() => summarize([], validObservation), { name: 'TypeError', message: 'INVALID_CASES' })
  assert.throws(() => summarize(undefined, validObservation), { name: 'TypeError', message: 'INVALID_CASES' })
  assert.throws(() => summarize(null, validObservation), { name: 'TypeError', message: 'INVALID_CASES' })
  assert.throws(() => summarize([{ id: 'c1' }], validObservation), { name: 'TypeError', message: 'INVALID_CASES' })
  assert.throws(() => summarize([{ id: 'c1', expectedIntent: 'alpha', extra: 1 }], validObservation), {
    name: 'TypeError',
    message: 'INVALID_CASES',
  })
  assert.throws(() => summarize([{ id: '', expectedIntent: 'alpha' }], validObservation), {
    name: 'TypeError',
    message: 'INVALID_CASES',
  })
  assert.throws(() => summarize([{ id: 'c1', expectedIntent: '' }], validObservation), {
    name: 'TypeError',
    message: 'INVALID_CASES',
  })
  assert.throws(() => summarize([{ id: 'c1', expectedIntent: 1 }], validObservation), {
    name: 'TypeError',
    message: 'INVALID_CASES',
  })
  assert.throws(() => summarize([{ id: 1, expectedIntent: 'alpha' }], validObservation), {
    name: 'TypeError',
    message: 'INVALID_CASES',
  })
  assert.throws(() => summarize([['c1', 'alpha']], validObservation), { name: 'TypeError', message: 'INVALID_CASES' })
  assert.throws(() => summarize([
    { id: 'c1', expectedIntent: 'alpha' },
    { id: 'c1', expectedIntent: 'beta' },
  ], validObservation), { name: 'TypeError', message: 'DUPLICATE_ID' })
})

test('rejects duplicate ids, unknown ids, and illegal observations', () => {
  const cases = [
    { id: 'c1', expectedIntent: 'alpha' },
    { id: 'c2', expectedIntent: 'beta' },
  ]
  const good = row('c1', 'alpha', 'local', 1, true)
  assert.throws(() => summarize(cases, [good, row('c1', 'alpha', 'model', 2, true)]), {
    name: 'TypeError',
    message: 'DUPLICATE_ID',
  })
  assert.throws(() => summarize(cases, [row('nope', 'alpha', 'local', 1, true)]), {
    name: 'TypeError',
    message: 'UNKNOWN_ID',
  })
  assert.throws(() => summarize(cases, null), { name: 'TypeError', message: 'INVALID_OBSERVATION' })
  assert.throws(() => summarize(cases, [null]), { name: 'TypeError', message: 'INVALID_OBSERVATION' })
  assert.throws(() => summarize(cases, [{ ...good, note: 'extra' }]), {
    name: 'TypeError',
    message: 'INVALID_OBSERVATION',
  })
  const missingAvailable = { ...good }
  delete missingAvailable.available
  assert.throws(() => summarize(cases, [missingAvailable]), { name: 'TypeError', message: 'INVALID_OBSERVATION' })
  for (const available of [1, 0, 'true', 'false', null]) {
    assert.throws(() => summarize(cases, [row('c1', 'alpha', 'local', 1, available)]), {
      name: 'TypeError',
      message: 'INVALID_OBSERVATION',
    })
  }
  for (const latencyMs of [-1, -0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, '4']) {
    assert.throws(() => summarize(cases, [{ ...good, latencyMs }]), {
      name: 'TypeError',
      message: 'INVALID_OBSERVATION',
    })
  }
  for (const source of ['remote', 'Local', 'MODEL', '']) {
    assert.throws(() => summarize(cases, [row('c1', 'alpha', source, 1, true)]), {
      name: 'TypeError',
      message: 'INVALID_OBSERVATION',
    })
  }
  assert.throws(() => summarize(cases, [row('c1', '', 'local', 1, true)]), {
    name: 'TypeError',
    message: 'INVALID_OBSERVATION',
  })
})

test('accepts any non-empty business intent without an enum', () => {
  const report = summarize(
    [{ id: 'c1', expectedIntent: 'alpha' }],
    [row('c1', 'not-an-enum', 'local', 1, true)],
  )
  assert.equal(report.wrongIntents, 1)
  assert.equal(report.correct, 0)
  assert.equal(report.falseAccepts, 0)
  assert.equal(report.falseRejects, 0)
})

test('matches the pinned suite before computing a score and identifying missing IDs', async () => {
  const { createHash } = await import('node:crypto')
  const { readFileSync } = await import('node:fs')
  const { scoreCapture } = await import('./qian-p42-report.mjs')
  const fixture = readFileSync(new URL('./fixtures/qian-p42-limits.json', import.meta.url))
  const capture = {
    suite: 'limits',
    caseSetSha256: createHash('sha256').update(fixture).digest('hex'),
    observations: [row('limit-001', 'clarify', 'local', 0, true)],
  }
  const result = scoreCapture(capture)
  assert.equal(result.correct, 1)
  assert.equal(result.missing, 49)
  assert.equal(result.misses.length, 49)
  assert.equal(result.misses.includes('limit-001'), false)
  assert.throws(() => scoreCapture({ ...capture, caseSetSha256: 'wrong' }), /DIGEST_MISMATCH/)
  assert.throws(() => scoreCapture({ ...capture, suite: '../limits' }), /UNKNOWN_SUITE/)
})

// Offline P4.2 scorer. No I/O. Unobserved rows are wrong and omit latency.
// Unavailable rows are wrong and keep latency. Only the exact string "clarify" is a clarification.

const CASE_KEYS = ['id', 'expectedIntent']
const OBSERVATION_KEYS = ['id', 'intent', 'source', 'latencyMs', 'available']
const SOURCES = new Set(['local', 'model'])

export function summarize(cases, observations) {
  const caseIds = validateCases(cases)
  validateObservations(observations, caseIds)
  return score(cases, observations)
}

function fail(code) {
  throw new TypeError(code)
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertExactKeys(value, keys, code) {
  if (!isPlainRecord(value)) fail(code)
  const present = Object.keys(value)
  if (present.length !== keys.length) fail(code)
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail(code)
  }
}

function assertNonEmptyString(value, code) {
  if (typeof value !== 'string' || value.length === 0) fail(code)
}

function validateCases(cases) {
  if (!Array.isArray(cases) || cases.length === 0) fail('INVALID_CASES')
  const caseIds = new Set()
  for (const item of cases) {
    assertExactKeys(item, CASE_KEYS, 'INVALID_CASES')
    assertNonEmptyString(item.id, 'INVALID_CASES')
    assertNonEmptyString(item.expectedIntent, 'INVALID_CASES')
    if (caseIds.has(item.id)) fail('DUPLICATE_ID')
    caseIds.add(item.id)
  }
  return caseIds
}

function validateObservations(observations, caseIds) {
  if (!Array.isArray(observations)) fail('INVALID_OBSERVATION')
  const seen = new Set()
  for (const item of observations) {
    assertExactKeys(item, OBSERVATION_KEYS, 'INVALID_OBSERVATION')
    assertNonEmptyString(item.id, 'INVALID_OBSERVATION')
    assertNonEmptyString(item.intent, 'INVALID_OBSERVATION')
    if (!SOURCES.has(item.source)) fail('INVALID_OBSERVATION')
    if (typeof item.available !== 'boolean') fail('INVALID_OBSERVATION')
    if (typeof item.latencyMs !== 'number' || !Number.isFinite(item.latencyMs) || item.latencyMs < 0) {
      fail('INVALID_OBSERVATION')
    }
    if (!caseIds.has(item.id)) fail('UNKNOWN_ID')
    if (seen.has(item.id)) fail('DUPLICATE_ID')
    seen.add(item.id)
  }
}

function emptyLatency() {
  return { mean: null, p50: null, p95: null }
}

// Nearest rank, 1-based: ceil(percentile * n / 100), in integers so exact boundaries do not drift.
function nearestRank(sorted, percentile) {
  const rank = Math.floor((percentile * sorted.length + 99) / 100)
  return sorted[rank - 1]
}

function latencyOf(samples) {
  if (samples.length === 0) return emptyLatency()
  const sorted = [...samples].sort((left, right) => left - right)
  let sum = 0
  for (const sample of sorted) sum += sample
  if (!Number.isFinite(sum)) fail('INVALID_TIMING')
  return {
    mean: sum / sorted.length,
    p50: nearestRank(sorted, 50),
    p95: nearestRank(sorted, 95),
  }
}

function score(cases, observations) {
  const byId = new Map(observations.map(item => [item.id, item]))
  let correct = 0
  let missing = 0
  let unavailable = 0
  let falseAccepts = 0
  let falseRejects = 0
  let wrongIntents = 0
  const samples = []
  const sources = {
    local: { total: 0, correct: 0, samples: [] },
    model: { total: 0, correct: 0, samples: [] },
  }

  for (const item of cases) {
    const observation = byId.get(item.id)
    if (observation === undefined) {
      missing += 1
      continue
    }
    const bucket = sources[observation.source]
    bucket.total += 1
    bucket.samples.push(observation.latencyMs)
    samples.push(observation.latencyMs)
    if (!observation.available) {
      unavailable += 1
      continue
    }
    if (observation.intent === item.expectedIntent) {
      correct += 1
      bucket.correct += 1
      continue
    }
    if (item.expectedIntent === 'clarify') {
      falseAccepts += 1
      continue
    }
    if (observation.intent === 'clarify') {
      falseRejects += 1
      continue
    }
    wrongIntents += 1
  }

  return {
    total: cases.length,
    correct,
    missing,
    unavailable,
    falseAccepts,
    falseRejects,
    wrongIntents,
    latencyMs: latencyOf(samples),
    bySource: {
      local: {
        total: sources.local.total,
        correct: sources.local.correct,
        latencyMs: latencyOf(sources.local.samples),
      },
      model: {
        total: sources.model.total,
        correct: sources.model.correct,
        latencyMs: latencyOf(sources.model.samples),
      },
    },
  }
}

// Pair predictions by ID. Missing and unavailable responses count as wrong.
// Agreement requires two usable predictions. A false accept is a usable
// non-clarification where the expected response was to ask for clarification.
// Report only aggregate counts and never include an input value in an error.

const INTENTS = new Set([
  'unanswered_purchases',
  'unfinished_purchases',
  'active_rows',
  'pending_decisions',
  'archive_batches',
  'bom_review_candidates',
  'live_changes',
  'archive_changes',
  'missing_components',
  'handoff_status',
  'warehouse_status',
  'clarify',
])

function reject(message) {
  const error = new TypeError(message)
  error.code = 'QIAN_P43_PAIRED_REJECT'
  throw error
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertId(id, role) {
  if (typeof id !== 'string' || id.trim() === '') {
    reject(`${role} id must be a non-empty string`)
  }
}

function assertIntent(intent, role) {
  if (typeof intent !== 'string' || !INTENTS.has(intent)) {
    reject(`${role} intent is illegal`)
  }
}

function indexCases(cases) {
  if (!Array.isArray(cases) || cases.length === 0) {
    reject('cases must be a non-empty array')
  }
  const expectedById = new Map()
  for (const row of cases) {
    if (!isRecord(row)) reject('case entry must be an object')
    assertId(row.id, 'case')
    if (expectedById.has(row.id)) reject('case duplicate id')
    assertIntent(row.expectedIntent, 'case')
    expectedById.set(row.id, row.expectedIntent)
  }
  return expectedById
}

function indexPredictions(rows, caseIds, role) {
  if (!Array.isArray(rows)) reject(`${role} must be an array`)
  const byId = new Map()
  for (const row of rows) {
    if (!isRecord(row)) reject(`${role} entry must be an object`)
    assertId(row.id, role)
    if (byId.has(row.id)) reject(`${role} duplicate id`)
    if (!caseIds.has(row.id)) reject(`${role} extra id`)
    assertIntent(row.intent, role)
    if (
      Object.prototype.hasOwnProperty.call(row, 'available')
      && typeof row.available !== 'boolean'
    ) {
      reject(`${role} available must be a boolean`)
    }
    byId.set(row.id, row)
  }
  return byId
}

function judge(row, expectedIntent) {
  if (row === undefined) {
    return { correct: false, usable: false, falseAccept: false, intent: undefined }
  }
  const usable = row.available !== false
  const intent = row.intent
  return {
    correct: usable && intent === expectedIntent,
    usable,
    falseAccept: usable && expectedIntent === 'clarify' && intent !== 'clarify',
    intent,
  }
}

export function pairedScores(cases, baseline, candidate) {
  const expectedById = indexCases(cases)
  const caseIds = new Set(expectedById.keys())
  const baselineById = indexPredictions(baseline, caseIds, 'baseline')
  const candidateById = indexPredictions(candidate, caseIds, 'candidate')
  const scores = {
    total: expectedById.size,
    baselineCorrect: 0,
    candidateCorrect: 0,
    bothCorrect: 0,
    bothWrong: 0,
    improved: 0,
    regressed: 0,
    agreed: 0,
    baselineFalseAccept: 0,
    candidateFalseAccept: 0,
  }

  for (const [id, expectedIntent] of expectedById) {
    const base = judge(baselineById.get(id), expectedIntent)
    const cand = judge(candidateById.get(id), expectedIntent)
    if (base.correct) scores.baselineCorrect += 1
    if (cand.correct) scores.candidateCorrect += 1
    if (base.correct && cand.correct) scores.bothCorrect += 1
    else if (!base.correct && !cand.correct) scores.bothWrong += 1
    else if (cand.correct) scores.improved += 1
    else scores.regressed += 1
    if (base.usable && cand.usable && base.intent === cand.intent) scores.agreed += 1
    if (base.falseAccept) scores.baselineFalseAccept += 1
    if (cand.falseAccept) scores.candidateFalseAccept += 1
  }

  return scores
}

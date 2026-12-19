import { summarize } from './qian-p42-stats.mjs'
import { pairedScores } from './qian-p43-paired.mjs'

const P44 = {
  total: 200,
  idPattern: /^q44-(\d{3})$/,
  perIntent: 12,
  clarify: 68,
  validCategory: category => category.trim() !== '',
}

export function scoreBlind(cases, observations) {
  return scoreBlindSuite(cases, observations, P44)
}

function validRecord(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false
  const proto = Object.getPrototypeOf(row)
  return proto === null || proto === Object.prototype
}

function blindCases(cases, { total, idPattern, perIntent, clarify, validCategory }) {
  if (!Array.isArray(cases) || cases.length !== total) throw new TypeError('INVALID_CASES')
  const questions = new Set()
  const counts = new Map()
  const rows = []
  for (const item of cases) {
    if (!validRecord(item)) throw new TypeError('INVALID_CASES')
    const { id, question, expectedIntent, category } = item
    const number = typeof id === 'string' ? Number(idPattern.exec(id)?.[1]) : NaN
    if (!(number >= 1 && number <= total) || typeof question !== 'string'
      || typeof category !== 'string' || !validCategory(category, expectedIntent)) {
      throw new TypeError('INVALID_CASES')
    }
    const key = question.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
    if (!key) throw new TypeError('INVALID_QUESTION')
    if (questions.has(key)) throw new TypeError('DUPLICATE_QUESTION')
    questions.add(key)
    counts.set(expectedIntent, (counts.get(expectedIntent) ?? 0) + 1)
    rows.push({ id, expectedIntent })
  }
  if (counts.get('clarify') !== clarify || counts.size !== 12) throw new TypeError('INVALID_DISTRIBUTION')
  for (const [intent, count] of counts) {
    if (intent !== 'clarify' && count !== perIntent) throw new TypeError('INVALID_DISTRIBUTION')
  }
  // Both scorers verify unique IDs. Sorting keeps the failures list stable.
  return rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function failureReason(expected, row) {
  if (!row) return 'missing'
  if (!row.available) return 'unavailable'
  if (row.intent === expected) return null
  if (expected === 'clarify') return 'false_accept'
  return row.intent === 'clarify' ? 'false_reject' : 'wrong_intent'
}

// Single-run blind scoring. Only the server clock applies to the P95 target.
// Missing responses count as failures but supply neither server nor client times.
export function scoreBlindSuite(cases, observations, rules) {
  const suite = blindCases(cases, rules)
  if (!Array.isArray(observations)) throw new TypeError('INVALID_OBSERVATION')
  const backend = []
  const client = []
  for (const row of observations) {
    if (!validRecord(row)) throw new TypeError('INVALID_OBSERVATION')
    const { clientMs, ...server } = row
    backend.push(server)
    client.push({ ...server, latencyMs: clientMs })
  }
  const summary = summarize(suite, backend)
  const clientLatencyMs = summarize(suite, client).latencyMs
  // Partition the same run by returned intent. pairedScores validates the
  // allowed vocabulary and only credits available matches in each partition.
  const { baselineCorrect: supportedCorrect, candidateCorrect: clarifyCorrect } = pairedScores(
    suite, backend.filter(r => r.intent !== 'clarify'), backend.filter(r => r.intent === 'clarify'),
  )
  const observed = new Map(backend.map(r => [r.id, r]))
  const failures = []
  for (const { id, expectedIntent } of suite) {
    const reason = failureReason(expectedIntent, observed.get(id))
    if (reason) failures.push({ id, reason })
  }
  const meetsTarget = summary.missing === 0 && summary.unavailable === 0 && summary.falseAccepts === 0
    && summary.correct / summary.total >= 0.95 && summary.latencyMs.p95 < 3000
  return { ...summary, clientLatencyMs, supportedCorrect, clarifyCorrect, failures, meetsTarget }
}

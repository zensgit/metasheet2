// node scripts/ops/qian-p51-report.mjs <shard.ndjson> [...]
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isMainModule } from './qian-assistant-model-eval.mjs'
import { pairedScores } from './qian-p43-paired.mjs'
import { scoreBlindSuite } from './qian-p44-report.mjs'
import { timing } from './qian-p50-report.mjs'

export const digest = 'a32d9558eaa26b52f9ddbdf324f4b11dc7ca5778e71231268f3dd27da6fab761'
const clarifyCategories = new Set(['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous'])
const P51 = {
  total: 500,
  idPattern: /^q51-(\d{3})$/,
  perIntent: 30,
  clarify: 170,
  validCategory: (category, expectedIntent) => expectedIntent === 'clarify'
    ? clarifyCategories.has(category)
    : category === 'supported',
}

export function sealedCases(bytes = readFileSync(new URL('./fixtures/qian-p51-blind.json', import.meta.url))) {
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new TypeError('CASE_HASH_MISMATCH')
  return JSON.parse(bytes)
}

function clock(observations, key) {
  if (observations.length) return timing(observations.map(row => row[key]))
  return { mean: null, p50: null, p95: null, p99: null, max: null, atLeast3000: 0 }
}

function tally(groups, key, correct) {
  const bucket = groups[key] ??= { total: 0, correct: 0 }
  bucket.total++
  if (correct) bucket.correct++
}

export function scoreBlind(cases, observations) {
  const score = scoreBlindSuite(cases, observations, P51)
  const failed = new Set(score.failures.map(row => row.id))
  const byLanguage = {}
  const byIntent = {}
  const byCategory = {}
  // Count all expected cases, including missing or unavailable answers.
  for (const { id, question, expectedIntent, category } of cases) {
    const language = /\p{Script=Han}/u.test(question) ? 'zh' : 'en'
    if (language === 'en' && !/\p{Script=Latin}/u.test(question)) throw new TypeError('INVALID_LANGUAGE_DISTRIBUTION')
    const correct = !failed.has(id)
    tally(byLanguage, language, correct)
    tally(byIntent, expectedIntent, correct)
    tally(byCategory, category, correct)
  }
  if (byLanguage.zh?.total !== 375 || byLanguage.en?.total !== 125) throw new TypeError('INVALID_LANGUAGE_DISTRIBUTION')
  return {
    ...score,
    server: clock(observations, 'latencyMs'),
    client: clock(observations, 'clientMs'),
    accuracy: score.correct / score.total,
    byLanguage, byIntent, byCategory,
  }
}

export function compareRuns(cases, baseline, candidate) {
  const left = scoreBlind(cases, baseline)
  const right = scoreBlind(cases, candidate)
  if (left.missing || right.missing) throw new TypeError('INCOMPLETE_RUN')
  const pair = pairedScores(cases, baseline, candidate)
  return { ...pair, accuracyDelta: (pair.improved - pair.regressed) / pair.total }
}

const observationKeys = ['id', 'intent', 'source', 'available', 'latencyMs', 'clientMs']

// The same sequence of IDs could describe a different packet. Check the
// binding and reject extra fields before exposing an observation to callers.
export function parseShards(shards) {
  if (!Array.isArray(shards) || !shards.length) throw new TypeError('EXPECTED_NDJSON_FILES')
  const rows = []
  const seen = new Set()
  for (const shard of shards) {
    if (typeof shard !== 'string' || !shard.trim()) throw new TypeError('INVALID_SHARD')
    for (const line of shard.split(/\r?\n/)) {
      if (!line.trim()) continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        throw new TypeError('INVALID_JSON')
      }
      if (!Array.isArray(entry) || entry.length !== 3 || entry[0] !== 'blind51'
        || typeof entry[1] !== 'string') throw new TypeError('INVALID_SUITE')
      if (entry[1] !== digest) throw new TypeError('CASE_HASH_MISMATCH')
      const row = entry[2]
      if (!row || typeof row !== 'object' || Array.isArray(row)
        || Object.keys(row).length !== observationKeys.length || !observationKeys.every(k => Object.hasOwn(row, k))
        || typeof row.intent !== 'string' || !row.intent || !['local', 'model'].includes(row.source)
        || typeof row.available !== 'boolean'
        || ![row.latencyMs, row.clientMs].every(n => Number.isFinite(n) && n >= 0)) {
        throw new TypeError('INVALID_OBSERVATION')
      }
      const number = typeof row.id === 'string' ? Number(P51.idPattern.exec(row.id)?.[1]) : NaN
      if (!(number >= 1 && number <= P51.total)) throw new TypeError('UNKNOWN_ID')
      if (seen.has(row.id)) throw new TypeError('DUPLICATE_ID')
      seen.add(row.id)
      rows.push(row)
    }
  }
  return rows
}

export function scoreShards(shards) {
  const rows = parseShards(shards)
  return scoreBlind(sealedCases(), rows)
}

if (isMainModule(import.meta.url)) {
  try {
    const score = scoreShards(process.argv.slice(2).map(path => readFileSync(path, 'utf8')))
    console.log(JSON.stringify(score, null, 2))
    if (score.missing) process.exitCode = 1
  } catch (error) {
    // Never echo a filesystem path, question or raw capture line.
    console.error(error instanceof TypeError && /^[A-Z_]+$/.test(error.message) ? error.message : 'INPUT_ERROR')
    process.exitCode = 1
  }
}

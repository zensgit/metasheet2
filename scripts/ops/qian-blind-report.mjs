import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pairedScores } from './qian-p43-paired.mjs'
import { scoreBlindSuite } from './qian-p44-report.mjs'
import { timing } from './qian-p50-report.mjs'

const clarifyCategories = new Set(['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous'])
const distribution = {
  total: 500,
  perIntent: 30,
  clarify: 170,
  validCategory: (category, expectedIntent) => expectedIntent === 'clarify'
    ? clarifyCategories.has(category)
    : category === 'supported',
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

function measure(cases, observations, rules) {
  const score = scoreBlindSuite(cases, observations, rules)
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

function parse(shards, suite) {
  if (!Array.isArray(shards) || !shards.length) throw new TypeError('EXPECTED_NDJSON_FILES')
  const rows = []
  for (const shard of shards) {
    if (typeof shard !== 'string') throw new TypeError('INVALID_SHARD')
    for (const line of shard.split(/\r?\n/)) {
      if (!line.trim()) continue
      let pair
      try {
        pair = JSON.parse(line)
      } catch {
        throw new TypeError('INVALID_JSON')
      }
      if (!Array.isArray(pair) || pair.length !== 2 || pair[0] !== suite) throw new TypeError('INVALID_SUITE')
      rows.push(pair[1])
    }
  }
  return rows
}

// One version controls the case file, ID prefix and capture tag. Importing a
// report must not read its sealed packet, even when no CLI inputs are supplied.
export function createBlindReport(version, digest) {
  if (!Number.isSafeInteger(version) || version < 1) throw new TypeError('INVALID_VERSION')
  const packet = new URL(`./fixtures/qian-p${version}-blind.json`, import.meta.url)
  const rules = { ...distribution, idPattern: new RegExp(`^q${version}-([0-9]{3})$`) }
  const parseShards = shards => parse(shards, `blind${version}`)
  const scoreBlind = (cases, observations) => measure(cases, observations, rules)

  function sealedCases(bytes = readFileSync(packet)) {
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new TypeError('CASE_HASH_MISMATCH')
    return JSON.parse(bytes)
  }

  function compareRuns(cases, baseline, candidate) {
    const left = scoreBlind(cases, baseline)
    const right = scoreBlind(cases, candidate)
    if (left.missing || right.missing) throw new TypeError('INCOMPLETE_RUN')
    const pair = pairedScores(cases, baseline, candidate)
    return { ...pair, accuracyDelta: (pair.improved - pair.regressed) / pair.total }
  }

  function scoreShards(shards) {
    const rows = parseShards(shards)
    return scoreBlind(sealedCases(), rows)
  }

  return { sealedCases, parseShards, scoreBlind, compareRuns, scoreShards }
}

export function runReport(scoreShards) {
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

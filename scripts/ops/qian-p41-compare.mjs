// Offline, single-turn intent comparison. Supply the SHA-256 pinned at review
// time (raw fixture bytes, including gold labels), not a digest from a run.
// node scripts/ops/qian-p41-compare.mjs --cases cases.json --sha256 <digest> \
//   --responses baseline.json [--responses candidate.json ...]
// Captures: { model, config, execution, caseSetSha256, responses: [
//   { id, intent, available, latencyMs, fallback?, timeout? }
// ] }. Only use non-sensitive aliases for model/config. The first run is the
// baseline. No model, service endpoint or authenticated session is required.
// Exit status reports input integrity and coverage only. A fully observed
// run can have poor results. This CLI never grants deployment approval.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { isMainModule, percentile, validCase, validResponse } from './qian-assistant-model-eval.mjs'

const executions = new Set(['local', 'direct', 'hybrid', 'governed_http', 'replay', 'synthetic'])
// Match the previous scorer's reference line without using it as a gate.
const supportedAccuracyReference = 0.9
const fail = code => ({ ok: false, codes: [code] })

function validAlias(value) {
  return typeof value === 'string' && value.length <= 80 && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?:\.\d+[a-zA-Z0-9_-]*)*$/.test(value)
    && !/\d+\.\d+\.\d+\.\d+/.test(value)
}

function validSuite(cases) {
  if (!Array.isArray(cases) || cases.length !== 200) return false
  const ids = new Set()
  const questions = new Set()
  const distribution = new Map()
  const clarify = new Set()
  for (const row of cases) {
    if (typeof row?.id !== 'string' || !/^q41-\d{3}$/.test(row.id) || !validCase(row)) return false
    const serial = Number(row.id.slice(4))
    const key = row.question.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '')
    if (!key || row.question.length > 240 || serial < 1 || serial > 200) return false
    ids.add(row.id)
    questions.add(key)
    if (row.expectedIntent === 'clarify') clarify.add(row.category)
    else distribution.set(row.expectedIntent, (distribution.get(row.expectedIntent) ?? 0) + 1)
  }
  return ids.size === 200 && questions.size === 200 && clarify.size === 6
    && distribution.size === 11 && [...distribution.values()].every(n => n === 12)
}

function validObservation(row) {
  return validResponse(row) && row.latencyMs <= Number.MAX_SAFE_INTEGER
    && (row.fallback === undefined || typeof row.fallback === 'boolean')
    && (row.timeout === undefined || typeof row.timeout === 'boolean')
    && (!row.timeout || !row.available || row.fallback === true)
}

function classify(expected, response) {
  if (!response) return 'MISSING'
  if (!response.available) return response.timeout ? 'TIMEOUT' : 'UNAVAILABLE'
  if (response.intent === expected) return 'CORRECT'
  if (expected === 'clarify') return 'FALSE_ACCEPT'
  return response.intent === 'clarify' ? 'FALSE_REJECT' : 'WRONG_INTENT'
}

// All rates use all expected cases in the group. A timeout still contributes
// its measured latency. Missing observations never become zero-latency hits.
function summarize(rows) {
  const total = rows.length
  const times = rows.filter(r => r.observed).map(r => r.observed.latencyMs).sort((a, b) => a - b)
  const available = rows.filter(r => r.observed?.available)
  const correct = available.filter(r => r.code === 'CORRECT')
  const primaryCorrect = correct.filter(r => !r.observed.fallback).length
  return {
    total, correct: correct.length, accuracy: correct.length / total,
    primaryCorrect, primaryAccuracy: primaryCorrect / total,
    available: available.length, availability: available.length / total,
    unavailable: times.length - available.length, missing: total - times.length,
    fallbacks: rows.filter(r => r.observed?.fallback).length,
    timeouts: rows.filter(r => r.observed?.timeout).length,
    falseAccepts: rows.filter(r => r.code === 'FALSE_ACCEPT').length,
    falseRejects: rows.filter(r => r.code === 'FALSE_REJECT').length,
    wrongIntents: rows.filter(r => r.code === 'WRONG_INTENT').length,
    latencyMs: {
      sampleCount: times.length,
      mean: times.length ? times.reduce((sum, n) => sum + n, 0) / times.length : null,
      p50: percentile(times, 0.5),
      p95: percentile(times, 0.95),
    },
  }
}

function groupBy(rows, field) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[field]
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return Object.fromEntries([...groups].map(([key, subset]) => [key, summarize(subset)]))
}

function score(cases, capture, index) {
  const { model, config, execution } = capture
  const rows = cases.map(({ id, category, expectedIntent }) => {
    const observed = index.get(id)
    return { id, category, expectedIntent, observed, code: classify(expectedIntent, observed) }
  })
  const summary = summarize(rows)
  const byCategory = groupBy(rows, 'category')
  const byIntent = groupBy(rows, 'expectedIntent')
  const codes = []
  if (summary.missing) codes.push('MISSING_RESPONSES')
  if (summary.unavailable) codes.push('UNAVAILABLE_RESPONSES')
  if (summary.timeouts) codes.push('TIMEOUTS')
  if (summary.fallbacks) codes.push('FALLBACK_USED')
  if (summary.falseAccepts) codes.push('CLARIFY_FALSE_ACCEPT')
  if (byCategory.supported.primaryAccuracy < supportedAccuracyReference) codes.push('PRIMARY_SUPPORTED_BELOW_REFERENCE')
  const findings = rows.filter(r => r.code !== 'CORRECT' || r.observed.fallback)
    .map(({ id, category, expectedIntent, observed, code }) => ({
      id, category, expectedIntent, code, actual: observed?.available ? observed.intent : null,
      fallback: observed?.fallback ?? false, timeout: observed?.timeout ?? false,
    }))
  return { model, config, execution, complete: !summary.missing, flags: codes, summary, byCategory, byIntent, findings }
}

function difference(base, run) {
  const failures = report => new Set(report.findings.filter(f => f.code !== 'CORRECT').map(f => f.id))
  const before = failures(base)
  const after = failures(run)
  const a = base.summary
  const b = run.summary
  // A dropped or unavailable request must not make a candidate look faster.
  const comparable = base.execution === run.execution && a.available === a.total && b.available === b.total
  return {
    model: run.model, config: run.config, execution: run.execution,
    accuracyDelta: b.accuracy - a.accuracy,
    primaryAccuracyDelta: b.primaryAccuracy - a.primaryAccuracy,
    availabilityDelta: b.availability - a.availability,
    falseAcceptsDelta: b.falseAccepts - a.falseAccepts,
    fixed: [...before].filter(id => !after.has(id)),
    regressed: [...after].filter(id => !before.has(id)),
    latencyDeltaMs: comparable ? {
      mean: b.latencyMs.mean - a.latencyMs.mean,
      p95: b.latencyMs.p95 - a.latencyMs.p95,
    } : null,
  }
}

export function compare(caseBytes, sha256, captures) {
  if (createHash('sha256').update(caseBytes).digest('hex') !== sha256) return fail('CASE_SET_MISMATCH')
  let cases
  try {
    cases = JSON.parse(caseBytes)
  } catch {
    return fail('INVALID_CASES')
  }
  if (!validSuite(cases)) return fail('INVALID_CASES')
  if (!Array.isArray(captures) || !captures.length) return fail('NO_CAPTURES')
  const ids = new Set(cases.map(row => row.id))
  const seen = new Set()
  const runs = []
  for (const capture of captures) {
    if (capture?.caseSetSha256 !== sha256) return fail('CAPTURE_SET_MISMATCH')
    const { model, config, execution, responses } = capture
    if (!validAlias(model) || !validAlias(config) || !executions.has(execution) || !Array.isArray(responses)) {
      return fail('INVALID_CAPTURE')
    }
    const key = [model, config, execution].join('/')
    if (seen.has(key)) return fail('DUPLICATE_RUN')
    seen.add(key)
    const index = new Map()
    for (const row of responses) {
      if (!ids.has(row?.id)) return fail('UNKNOWN_ID')
      if (index.has(row.id)) return fail('DUPLICATE_ID')
      if (!validObservation(row)) return fail('INVALID_OBSERVATION')
      index.set(row.id, row)
    }
    runs.push(score(cases, capture, index))
  }
  return {
    ok: runs.every(run => run.complete), caseSetSha256: sha256,
    scope: 'OFFLINE_COMPARISON', verification: 'UNVERIFIED_CAPTURE', supportedAccuracyReference,
    runs,
    versusFirst: runs.slice(1).map(run => difference(runs[0], run)),
  }
}

function runCli(args) {
  const strings = { type: 'string', multiple: true }
  let values
  try {
    values = parseArgs({ args, options: { cases: strings, sha256: strings, responses: strings } }).values
  } catch {
    return fail('INVALID_ARGUMENTS')
  }
  if (values.cases?.length !== 1 || values.sha256?.length !== 1 || !values.responses?.length) {
    return fail('REQUIRE_CASES_SHA256_AND_RESPONSES')
  }
  try {
    const data = readFileSync(values.cases[0])
    const captures = values.responses.map(path => JSON.parse(readFileSync(path, 'utf8')))
    return compare(data, values.sha256[0], captures)
  } catch {
    return fail('INPUT_ERROR')
  }
}

if (isMainModule(import.meta.url)) {
  const report = runCli(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = report.ok ? 0 : 1
}

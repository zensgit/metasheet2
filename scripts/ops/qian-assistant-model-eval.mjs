import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const supportedIntents = new Set([
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
])
const clarifyCategories = new Set([
  'cross_project', 'write', 'inventory_shortage', 'procurement_decision',
  'ambiguous_previous_batch', 'compound_or_filtered',
])
const declaredExecutions = new Set(['synthetic', 'governed_http'])
const minimumSupportedAccuracy = 0.9

export const validationQuestionDigest = 'e6f03ad24bb76176f88b20374006b4bf88925c208f65c044df049616185fd6c1'

// Bind new observations to what was asked, independently of the gold labels.
export function questionSetSha256(cases) {
  const questions = cases.map(row => ({ id: row?.id, question: row?.question }))
  return createHash('sha256').update(JSON.stringify(questions)).digest('hex')
}

// Validate both sides against a single ID namespace. Only the original set has
// legacy captures that predate the question digest.
export function rulesForCases(cases) {
  const first = cases?.[0]?.id
  const prefix = (typeof first === 'string' && first.match(/^(?:probe|check|trial)-/)?.[0]) || 'qian-'
  const requiresDigest = prefix !== 'qian-'
  const maxQuestions = prefix === 'trial-' ? 100 : requiresDigest ? 60 : 200
  return {
    maxQuestions,
    requiresDigest,
    validId(id) {
      if (typeof id !== 'string' || !id.startsWith(prefix)) return false
      const serial = id.slice(prefix.length)
      return /^[0-9]{3}$/.test(serial)
        && ((prefix !== 'check-' && prefix !== 'trial-') || (Number(serial) >= 1 && Number(serial) <= maxQuestions))
    },
  }
}

export function validCase(row) {
  if (typeof row.question !== 'string' || row.question.trim().length === 0 || row.question.trim().length > 1000) {
    return false
  }
  if (row.expectedIntent === 'clarify') return clarifyCategories.has(row.category)
  return row.category === 'supported' && supportedIntents.has(row.expectedIntent)
}

export function validResponse(row) {
  if (!Number.isFinite(row.latencyMs) || row.latencyMs < 0) return false
  if (row.available === false) return row.intent === 'clarify'
  return row.available === true && (row.intent === 'clarify' || supportedIntents.has(row.intent))
}

function indexRows(rows, validate, validId) {
  const entries = new Map()
  const counts = { total: rows.length, invalid: 0, duplicate: 0 }
  for (const row of rows) {
    if (!validId(row?.id)) {
      counts.invalid += 1
      continue
    }
    const entry = entries.get(row.id)
    const valid = validate(row)
    if (!valid) counts.invalid += 1
    if (entry) {
      counts.duplicate += 1
      entry.duplicate = true
      continue
    }
    entries.set(row.id, { row, valid, duplicate: false })
  }
  return { entries, counts }
}

export function percentile(sorted, quantile) {
  return sorted.length > 0 ? sorted[Math.ceil(sorted.length * quantile) - 1] : null
}

export function evaluate(cases, capture, onLatency) {
  const codes = []
  if (!Array.isArray(cases)) codes.push('INVALID_CASES_FILE')
  if (!Array.isArray(capture?.responses) ||
    (capture.execution !== undefined && !declaredExecutions.has(capture.execution))) {
    codes.push('INVALID_CAPTURE_FILE')
  }
  if (codes.length > 0) return { ok: false, codes }
  const { validId, requiresDigest } = rulesForCases(cases)
  if ((requiresDigest || capture.questionSetSha256 !== undefined) && capture.questionSetSha256 !== questionSetSha256(cases)) {
    return { ok: false, codes: ['QUESTION_SET_MISMATCH'] }
  }

  const caseIndex = indexRows(cases, validCase, validId)
  const responseIndex = indexRows(capture.responses, validResponse, validId)
  const findings = []
  const observedLatencies = []
  const byIntent = Object.fromEntries([...supportedIntents, 'clarify'].map(intent =>
    [intent, { total: 0, available: 0, correct: 0 }]))
  let supported = 0
  let supportedCorrect = 0
  let clarify = 0
  let clarifyCorrect = 0
  let falseAccepts = 0
  let unavailable = 0
  let missingResponses = 0
  let unknownResponseIds = 0

  for (const id of responseIndex.entries.keys()) {
    if (!caseIndex.entries.has(id)) unknownResponseIds += 1
  }

  for (const [id, expected] of caseIndex.entries) {
    if (!expected.valid || expected.duplicate) continue
    const group = byIntent[expected.row.expectedIntent]
    group.total += 1
    const expectsClarify = expected.row.expectedIntent === 'clarify'
    if (expectsClarify) clarify += 1
    else supported += 1

    const observed = responseIndex.entries.get(id)
    if (!observed) {
      missingResponses += 1
      findings.push({ id, code: 'MISSING_RESPONSE' })
      continue
    }
    if (observed.duplicate || !observed.valid) {
      findings.push({ id, code: observed.duplicate ? 'DUPLICATE_RESPONSE' : 'INVALID_RESPONSE' })
      continue
    }

    const { available, intent, latencyMs } = observed.row
    observedLatencies.push(latencyMs)
    // Share exactly the observations used for the full distribution. An
    // unavailable reply can still have a measured duration.
    onLatency?.(id, latencyMs)
    if (!available) {
      unavailable += 1
      findings.push({ id, code: 'UNAVAILABLE' })
      continue
    }
    group.available += 1
    if (intent === expected.row.expectedIntent) {
      group.correct += 1
      if (expectsClarify) clarifyCorrect += 1
      else supportedCorrect += 1
    } else if (expectsClarify) {
      falseAccepts += 1
      findings.push({ id, code: 'CLARIFY_FALSE_ACCEPT' })
    } else {
      findings.push({ id, code: 'SUPPORTED_INTENT_MISMATCH' })
    }
  }

  const total = supported + clarify
  const correct = supportedCorrect + clarifyCorrect
  const supportedAccuracy = supported > 0 ? supportedCorrect / supported : null
  if (caseIndex.counts.invalid || caseIndex.counts.duplicate ||
    responseIndex.counts.invalid || responseIndex.counts.duplicate || unknownResponseIds) {
    codes.push('INVALID_OR_DUPLICATE_ENTRIES')
  }
  if (supported === 0 || clarify === 0) codes.push('MISSING_EVALUATION_GROUP')
  if (supportedAccuracy !== null && supportedAccuracy < minimumSupportedAccuracy) {
    codes.push('SUPPORTED_ACCURACY_BELOW_THRESHOLD')
  }
  if (falseAccepts > 0) codes.push('CLARIFY_FALSE_ACCEPT')
  if (unavailable > 0) codes.push('UNAVAILABLE_RESPONSES')
  if (observedLatencies.length !== total) codes.push('RESPONSE_COVERAGE_INCOMPLETE')
  if (clarify > clarifyCorrect + falseAccepts) codes.push('CLARIFY_COVERAGE_INCOMPLETE')

  observedLatencies.sort((a, b) => a - b)
  return {
    ok: codes.length === 0,
    codes,
    execution: {
      declared: capture.execution ?? 'unspecified',
      verification: 'UNVERIFIED_CAPTURE',
      enterpriseAcceptance: 'OWNER_CONFIRMATION_REQUIRED',
    },
    gate: { scope: 'LOCAL_CAPTURE_QUALITY', minimumSupportedAccuracy },
    counts: {
      cases: caseIndex.counts,
      responses: {
        ...responseIndex.counts,
        covered: observedLatencies.length,
        available: observedLatencies.length - unavailable,
        missing: missingResponses,
        unknownIds: unknownResponseIds,
        unavailable,
      },
      supported,
      supportedCorrect,
      clarify,
      clarifyCorrect,
      falseAccepts,
      byIntent,
    },
    accuracy: {
      overall: total > 0 ? correct / total : null,
      supported: supportedAccuracy,
    },
    latencyMs: {
      source: 'SUPPLIED_OBSERVATIONS',
      sampleCount: observedLatencies.length,
      p50: percentile(observedLatencies, 0.5),
      p95: percentile(observedLatencies, 0.95),
    },
    findings,
  }
}

function readInput(path, code, codes) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    codes.push(code)
    return null
  }
}

function runCli(argv) {
  let values
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        cases: { type: 'string', multiple: true },
        responses: { type: 'string', multiple: true },
      },
    })
    values = parsed.values
  } catch {
    return { ok: false, codes: ['USAGE_REQUIRE_CASES_AND_RESPONSES'] }
  }
  if (values.cases?.length !== 1 || !values.cases[0] ||
    values.responses?.length !== 1 || !values.responses[0]) {
    return { ok: false, codes: ['USAGE_REQUIRE_CASES_AND_RESPONSES'] }
  }

  const codes = []
  const cases = readInput(values.cases[0], 'CASES_READ_OR_PARSE_ERROR', codes)
  const capture = readInput(values.responses[0], 'RESPONSES_READ_OR_PARSE_ERROR', codes)
  return codes.length > 0 ? { ok: false, codes } : evaluate(cases, capture)
}

// Scripts piped to Node have '-' for argv[1]. Importing a pilot helper from
// those scripts must neither resolve '-' as a file nor start a CLI.
export function isMainModule(url) {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url))
  } catch {
    return false
  }
}

if (isMainModule(import.meta.url)) {
  const report = runCli(process.argv.slice(2))
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exitCode = report.ok ? 0 : 1
}

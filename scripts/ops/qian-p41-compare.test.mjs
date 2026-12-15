import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compare } from './qian-p41-compare.mjs'

// Exercise the schema without opening the independent question set.
const intents = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]
const limits = [
  'write', 'cross_project', 'inventory_shortage', 'procurement_decision', 'ambiguous_previous_batch', 'compound_or_filtered',
]
const cases = Array.from({ length: 200 }, (_, i) => ({
  id: 'q41-' + String(i + 1).padStart(3, '0'),
  question: 'PRIVATE_TEST_QUESTION_' + i,
  expectedIntent: i < 132 ? intents[i % intents.length] : 'clarify',
  category: i < 132 ? 'supported' : limits[i % limits.length],
}))
const raw = Buffer.from(JSON.stringify(cases) + '\n')
const hash = data => createHash('sha256').update(data).digest('hex')
const digest = hash(raw)
const run = (...captures) => compare(raw, digest, captures)

function capture(model = 'reference') {
  return {
    model, config: 'routing-v1.2', execution: 'synthetic', caseSetSha256: digest,
    responses: cases.map(({ id, expectedIntent }, i) => ({
      id, intent: expectedIntent, available: true, latencyMs: i + 1,
    })),
  }
}

test('matches by ID, reports category and intent totals, and uses nearest rank P95', () => {
  const checked = capture()
  checked.responses.reverse()
  const report = run(checked)
  assert.equal(report.ok, true)
  assert.equal(report.verification, 'UNVERIFIED_CAPTURE')
  assert.deepEqual(report.versusFirst, [])
  const [{ summary, byCategory, byIntent, findings }] = report.runs
  assert.equal(summary.total, 200)
  assert.equal(summary.accuracy, 1)
  assert.equal(summary.primaryAccuracy, 1)
  assert.equal(summary.availability, 1)
  assert.deepEqual(summary.latencyMs, { sampleCount: 200, mean: 100.5, p50: 100, p95: 190 })
  assert.equal(byCategory.supported.correct, 132)
  assert.equal(byIntent.active_rows.correct, 12)
  assert.equal(byIntent.clarify.correct, 68)
  assert.deepEqual(findings, [])
})

test('shows wrong route, unsafe acceptance, rejected reads and paired deltas without a quality exit gate', () => {
  const base = capture()
  const candidate = capture('alternative')
  base.responses[10].intent = 'active_rows'
  candidate.responses[0].intent = 'live_changes'
  candidate.responses[1].intent = 'clarify'
  candidate.responses[132].intent = 'active_rows'
  for (const r of candidate.responses) r.latencyMs += 3
  const alternate = capture('offline')
  alternate.execution = 'replay'
  const result = run(base, candidate, alternate)
  assert.equal(result.ok, true)
  const { flags, findings, summary, byCategory } = result.runs[1]
  assert.deepEqual(flags, ['CLARIFY_FALSE_ACCEPT'])
  assert.deepEqual(findings.map(f => f.code), ['WRONG_INTENT', 'FALSE_REJECT', 'FALSE_ACCEPT'])
  assert.equal(byCategory.write.falseAccepts, 1)
  assert.equal(summary.correct, 197)
  assert.equal(summary.falseRejects, 1)
  assert.equal(summary.wrongIntents, 1)
  const [delta, other] = result.versusFirst
  assert.deepEqual(delta.fixed, ['q41-011'])
  assert.deepEqual(delta.regressed, ['q41-001', 'q41-002', 'q41-133'])
  assert.equal(delta.falseAcceptsDelta, 1)
  assert.deepEqual(delta.latencyDeltaMs, { mean: 3, p95: 3 })
  assert.equal(other.latencyDeltaMs, null)
})

test('unavailable clarification cannot pass, timeouts count in latency, fallback is separate from primary', () => {
  const sample = capture()
  Object.assign(sample.responses[132], { available: false })
  Object.assign(sample.responses[133], { available: false, timeout: true, latencyMs: 65000 })
  Object.assign(sample.responses[134], { fallback: true, timeout: true })
  sample.responses[0].fallback = true
  const report = run(capture('baseline'), sample)
  assert.equal(report.versusFirst[0].latencyDeltaMs, null)
  const { summary, flags, byIntent } = report.runs[1]
  assert.equal(summary.unavailable, 2)
  assert.equal(summary.timeouts, 2)
  assert.equal(summary.fallbacks, 2)
  assert.equal(summary.availability, 198 / 200)
  assert.equal(summary.accuracy, 198 / 200)
  assert.equal(summary.primaryAccuracy, 196 / 200)
  assert.equal(byIntent.clarify.primaryCorrect, 65)
  assert.equal(summary.latencyMs.mean, (20100 - 134 + 65000) / 200)
  assert.deepEqual(flags, ['UNAVAILABLE_RESPONSES', 'TIMEOUTS', 'FALLBACK_USED'])
})

test('partial and empty captures keep all 200 cases in the denominator and suppress latency deltas', () => {
  const partial = capture('partial')
  partial.responses.pop()
  const empty = capture('empty')
  empty.responses = []
  const report = run(capture(), partial, empty)
  assert.equal(report.ok, false)
  assert.equal(report.runs[1].complete, false)
  assert.equal(report.runs[1].summary.accuracy, 199 / 200)
  assert.equal(report.runs[1].summary.availability, 199 / 200)
  assert.equal(report.runs[1].summary.missing, 1)
  assert.equal(report.runs[1].findings[0].id, 'q41-200')
  assert.equal(report.versusFirst[0].latencyDeltaMs, null)
  assert.equal(report.runs[2].summary.accuracy, 0)
  assert.equal(report.runs[2].summary.latencyMs.mean, null)
  assert.equal(report.runs[2].summary.latencyMs.p95, null)
  assert.equal(report.runs[2].summary.missing, 200)
  assert(report.runs[2].flags.includes('PRIMARY_SUPPORTED_BELOW_REFERENCE'))
})

test('binds the reviewed raw file including labels and rejects invalid IDs and suite structure', () => {
  const changed = raw.toString().replace('active_rows', 'live_changes')
  assert.deepEqual(compare(changed, digest, [capture()]).codes, ['CASE_SET_MISMATCH'])
  assert.deepEqual(run({ ...capture(), caseSetSha256: '0'.repeat(64) }).codes, ['CAPTURE_SET_MISMATCH'])
  assert.deepEqual(run().codes, ['NO_CAPTURES'])
  for (const invalid of [
    cases.slice(1),
    [{ ...cases[0], id: 'q41-000' }, ...cases.slice(1)],
    [{ ...cases[0], id: cases[1].id }, ...cases.slice(1)],
    [{ ...cases[0], question: cases[1].question + '？' }, ...cases.slice(1)],
    [{ ...cases[0], expectedIntent: 'live_changes' }, ...cases.slice(1)],
    cases.map(row => row.category === 'write' ? { ...row, category: 'cross_project' } : row),
  ]) {
    const bytes = JSON.stringify(invalid)
    assert.deepEqual(compare(bytes, hash(bytes), [capture()]).codes, ['INVALID_CASES'])
  }
})

test('rejects malformed, duplicated or foreign measurements', () => {
  for (const changes of [
    { latencyMs: -1 }, { latencyMs: null }, { latencyMs: Infinity }, { available: false },
    { intent: 'unknown' }, { fallback: 'true' }, { timeout: true }, { timeout: 1 },
  ]) {
    const sample = capture()
    Object.assign(sample.responses[0], changes)
    assert.deepEqual(run(sample).codes, ['INVALID_OBSERVATION'])
  }
  const duplicate = capture()
  duplicate.responses.push(duplicate.responses[0])
  assert.deepEqual(run(duplicate).codes, ['DUPLICATE_ID'])
  const foreign = capture()
  foreign.responses[0].id = 'trial-001'
  assert.deepEqual(run(foreign).codes, ['UNKNOWN_ID'])
  assert.deepEqual(run(capture(), capture()).codes, ['DUPLICATE_RUN'])
  for (const changes of [{ model: '' }, { config: 'host.example' }, { execution: 'unknown' }]) {
    assert.deepEqual(run({ ...capture(), ...changes }).codes, ['INVALID_CAPTURE'])
  }
})

test('CLI supports repeatable responses, rejects ambiguous options and never echoes raw input or paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'qian-p41-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('./qian-p41-compare.mjs', import.meta.url))
  const args = ['--cases', join(dir, 'suite.json'), '--sha256', digest]
  writeFileSync(args[1], raw)
  for (const model of ['base', 'candidate']) {
    const path = join(dir, model + '.json')
    const data = capture(model)
    data.responses[0].extra = 'DO_NOT_ECHO'
    writeFileSync(path, JSON.stringify(data))
    args.push('--responses', path)
  }
  function cli(extra, status) {
    const proc = spawnSync(process.execPath, [script, ...args, ...extra], { encoding: 'utf8' })
    assert.ifError(proc.error)
    assert.equal(proc.status, status)
    assert.equal(proc.stderr, '')
    assert(!proc.stdout.includes(dir))
    assert(!proc.stdout.includes('DO_NOT_ECHO'))
    assert(!proc.stdout.includes(cases[0].question))
    return JSON.parse(proc.stdout)
  }
  assert.equal(cli([], 0).runs.length, 2)
  assert.deepEqual(cli(['--sha256', digest], 1).codes, ['REQUIRE_CASES_SHA256_AND_RESPONSES'])
  assert.deepEqual(cli(['--responses', join(dir, 'missing')], 1).codes, ['INPUT_ERROR'])
  const partial = capture('partial')
  partial.responses.pop()
  writeFileSync(args.at(-1), JSON.stringify(partial))
  assert.equal(cli([], 1).runs[1].summary.missing, 1)
})

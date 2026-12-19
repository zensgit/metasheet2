import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareRuns, digest, parseShards, scoreBlind, scoreShards, sealedCases } from './qian-p51-report.mjs'

const intents = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]
const categories = ['write', 'scope', 'filter', 'decision', 'compound', 'ambiguous']
const encode = row => JSON.stringify(['blind51', digest, row])

function fixture() {
  const cases = Array.from({ length: 500 }, (_, i) => ({
    id: 'q51-' + String(i + 1).padStart(3, '0'),
    question: (i < 375 ? '合成题 A' : 'Synthetic ') + i,
    expectedIntent: i < 330 ? intents[i % intents.length] : 'clarify',
    category: i < 330 ? 'supported' : categories[i % categories.length],
  }))
  const rows = cases.map(({ id, expectedIntent }, i) => ({
    id, intent: expectedIntent, available: true, source: i % 2 ? 'model' : 'local',
    latencyMs: i + 1, clientMs: i + 5001,
  }))
  return { cases, rows }
}

test('binds every observation to the shipped synthetic questions and retains missing cases', () => {
  const cases = sealedCases()
  const rows = cases.map(({ id, expectedIntent }) => ({
    id, intent: expectedIntent, source: 'local', available: true, latencyMs: 1, clientMs: 2,
  }))
  const shards = [rows.slice(150), rows.slice(0, 150)].map(group => group.map(encode).join('\n'))
  const report = scoreShards(shards)
  assert.equal(report.correct, 500)
  assert.equal(report.meetsTarget, true)
  assert.equal(report.byLanguage.zh.total, 375)
  assert.equal(report.byLanguage.en.total, 125)
  assert.equal(report.byCategory.supported.total, 330)
  assert.equal(report.byIntent.clarify.total, 170)
  assert.equal(Object.keys(report.byIntent).length, 12)
  const incomplete = scoreShards([shards[0]])
  assert.equal(incomplete.missing, 150)
  assert.equal(incomplete.meetsTarget, false)
  assert.equal(incomplete.failures.length, 150)
  assert.ok(!JSON.stringify(incomplete).includes(cases[0].question))
  const stale = JSON.stringify(['blind51', '0'.repeat(64), rows[0]])
  assert.throws(() => scoreShards([shards[0], stale]), /CASE_HASH_MISMATCH/)
  assert.throws(() => scoreShards([JSON.stringify(['blind51', rows[0]])]), /INVALID_SUITE/)
  assert.throws(() => scoreShards([shards[0], shards[0]]), /DUPLICATE_ID/)
  for (const invalid of ['', ' \t\r\n', null, 1]) {
    assert.throws(() => scoreShards([shards[0], invalid]), /INVALID_SHARD/)
  }
})

test('scores unordered shards with separate server and client ranks and the original server gate', () => {
  const { cases, rows } = fixture()
  const shards = [rows.slice(250), rows.slice(0, 250)].map(part => part.map(encode).join('\r\n') + '\n\n')
  const score = scoreBlind(cases, parseShards(shards))
  assert.equal(score.accuracy, 1)
  assert.equal(score.supportedCorrect, 330)
  assert.equal(score.clarifyCorrect, 170)
  assert.equal(score.bySource.model.total, 250)
  assert.deepEqual(score.latencyMs, { mean: 250.5, p50: 250, p95: 475 })
  assert.deepEqual(score.clientLatencyMs, { mean: 5250.5, p50: 5250, p95: 5475 })
  assert.deepEqual(score.server, { ...score.latencyMs, p99: 495, max: 500, atLeast3000: 0 })
  assert.deepEqual(score.client, { ...score.clientLatencyMs, p99: 5495, max: 5500, atLeast3000: 500 })
  assert.equal(score.meetsTarget, true)
  for (const row of rows.slice(0, 25)) row.latencyMs = 3000
  assert.equal(scoreBlind(cases, rows).meetsTarget, true)
  rows[25].latencyMs = 3000
  assert.equal(scoreBlind(cases, rows).meetsTarget, false)
})

test('keeps failed cases in each denominator and omits only missing timings', () => {
  const { cases, rows } = fixture()
  rows[330].intent = 'active_rows'
  assert.equal(scoreBlind(cases, rows).meetsTarget, false)
  rows[0].available = false
  rows[0].latencyMs = 3000
  rows[1].intent = 'clarify'
  rows[2].intent = 'active_rows'
  rows.pop()
  const score = scoreBlind(cases.reverse(), rows.reverse())
  assert.equal(score.accuracy, 495 / 500)
  assert.equal(score.server.atLeast3000, 1)
  assert.equal(score.client.atLeast3000, 499)
  assert.deepEqual(score.byLanguage, { zh: { total: 375, correct: 371 }, en: { total: 125, correct: 124 } })
  assert.deepEqual(score.byCategory.supported, { total: 330, correct: 327 })
  assert.deepEqual(score.byCategory.write, { total: 29, correct: 28 })
  assert.deepEqual(score.byIntent.active_rows, { total: 30, correct: 29 })
  assert.deepEqual(score.byIntent.clarify, { total: 170, correct: 168 })
  assert.deepEqual(score.failures, [
    { id: 'q51-001', reason: 'unavailable' },
    { id: 'q51-002', reason: 'false_reject' },
    { id: 'q51-003', reason: 'wrong_intent' },
    { id: 'q51-331', reason: 'false_accept' },
    { id: 'q51-500', reason: 'missing' },
  ])
  assert.doesNotMatch(JSON.stringify(score), /合成题|Synthetic/)
  const empty = scoreBlind(cases, [])
  assert.equal(empty.missing, 500)
  assert.equal(empty.accuracy, 0)
  assert.equal(empty.server.p99, null)
  assert.equal(empty.client.max, null)
})

test('rejects invalid or duplicated cases, label counts and language counts', () => {
  assert.throws(() => sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  for (const change of [
    cases => cases.pop(),
    cases => { cases[0].id = 'q50-001' },
    cases => { cases[0].id = 'q51-000' },
    cases => { cases[0].id = 'q51-501' },
    cases => { cases[0].id = cases[1].id },
    cases => { cases[0].category = 'write' },
    cases => { cases[330].category = 'supported' },
    cases => { cases[330].category = 'unknown' },
    cases => { cases[0].expectedIntent = intents[1] },
    cases => Object.assign(cases[330], { expectedIntent: intents[0], category: 'supported' }),
    cases => { for (const row of cases) if (row.expectedIntent === intents[0]) row.expectedIntent = 'unknown' },
    cases => { cases[0].question = '合成题 ａ１？' },
    cases => { cases[0].question = 'Extra English question' },
    cases => { cases[375].question = '多一道中文题' },
    cases => { cases[375].question = '123456' },
  ]) {
    const { cases } = fixture()
    change(cases)
    assert.throws(() => scoreBlind(cases, []), TypeError)
  }
})

test('rejects malformed shards, cross-shard duplicates, unknown IDs and invalid response fields', () => {
  const { cases, rows } = fixture()
  const row = rows[0]
  assert.throws(() => parseShards(['not JSON']), /INVALID_JSON/)
  for (const invalid of ['["blind50",{}]', '["blind51",{},{}]', '{}']) {
    assert.throws(() => parseShards([invalid]), /INVALID_SUITE/)
  }
  assert.throws(() => scoreBlind(cases, parseShards([encode(row), encode(row)])), /DUPLICATE_ID/)
  for (const patch of [
    { id: 'q50-001' }, { intent: 'unknown' }, { available: 1 }, { source: 'other' },
    { latencyMs: -1 }, { clientMs: undefined }, { clientMs: Infinity }, { extra: 'ignored' },
  ]) {
    assert.throws(() => scoreBlind(cases, parseShards([encode({ ...row, ...patch })])), TypeError)
  }
})

test('pairs by ID, counts improvements and regressions, and rejects incomplete runs on either side', () => {
  const { cases, rows: baseline } = fixture()
  const candidate = structuredClone(baseline)
  baseline[0].available = false
  baseline[1].intent = 'clarify'
  candidate[2].intent = 'clarify'
  baseline[330].intent = 'active_rows'
  candidate[330].available = false
  candidate.reverse()
  const pair = compareRuns(cases, baseline, candidate)
  assert.equal(pair.bothCorrect, 496)
  assert.equal(pair.bothWrong, 1)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.equal(compareRuns(cases, candidate, baseline).accuracyDelta, -1 / 500)
  assert.throws(() => compareRuns(cases, baseline.slice(1), candidate), /INCOMPLETE_RUN/)
  assert.throws(() => compareRuns(cases, baseline, candidate.slice(1)), /INCOMPLETE_RUN/)
})

test('CLI rejects missing file arguments without loading the sealed packet', () => {
  const path = fileURLToPath(new URL('./qian-p51-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})

test('CLI never echoes a file path or malformed input', () => {
  const script = fileURLToPath(new URL('./qian-p51-report.mjs', import.meta.url))
  for (const [input, code] of [
    [fileURLToPath(new URL('./missing-shard-test.ndjson', import.meta.url)), 'INPUT_ERROR'],
    [fileURLToPath(import.meta.url), 'INVALID_JSON'],
  ]) {
    const result = spawnSync(process.execPath, [script, input], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.equal(result.stderr.trim(), code)
    assert.equal(result.stdout, '')
  }
})

test('offline capture scores the complete published packet and keeps the read boundary', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qian-local-'))
  try {
    const output = join(dir, 'local.ndjson')
    const script = fileURLToPath(new URL('qian-p51-capture.py', import.meta.url))
    const run = spawnSync('python3', ['-B', script, output], { timeout: 60_000 })
    assert.equal(run.status, 0)
    const report = scoreShards([readFileSync(output, 'utf8')])
    assert.equal(report.total, 500)
    assert.equal(report.missing, 0)
    assert.equal(report.unavailable, 0)
    assert.equal(report.falseAccepts, 0)
    assert.ok(report.accuracy >= 0.95)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

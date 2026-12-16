import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { compareDirect } from './qian-p50-compare.mjs'

const intents = [
  'unanswered_purchases', 'unfinished_purchases', 'active_rows', 'pending_decisions',
  'archive_batches', 'bom_review_candidates', 'live_changes', 'archive_changes',
  'missing_components', 'handoff_status', 'warehouse_status',
]
const cases = Array.from({ length: 500 }, (_, i) => ({
  id: 'q50-' + String(i + 1).padStart(3, '0'),
  question: (i < 375 ? '样本 "甲"\n' : 'sample \\ ') + i,
  expectedIntent: intents[Math.floor(i / 30)] ?? 'clarify',
  category: i < 330 ? 'supported' : 'ambiguous',
}))
const packet = Buffer.from(JSON.stringify(cases))
const digest = createHash('sha256').update(packet).digest('hex')

// Use the capture script's real planner as the serialization oracle. Do not
// call inputs(), instantiate a provider, or read any real cases or captures.
const plans = JSON.parse(execFileSync('python3', ['-B', '-c', `
import json, runpy, sys
plan = runpy.run_path('qian-p50-direct.py')['plan']
rows = json.load(sys.stdin)
print(json.dumps({size: [identity for identity, _ in plan(rows, size, '495')] for size in [1, 10]}))
`], {
  cwd: new URL('.', import.meta.url),
  input: JSON.stringify(cases.map(row => [row.id, row.question])),
}))

function captures(size = 10) {
  return Object.fromEntries(['495', 'qwen25', 'qwen3'].map((model, i) => [
    model, plans[size].map((identity, j) => ({
      ...identity, model, packet: digest, ids: [...identity.ids],
      intents: cases.slice(j * size, j * size + size).map(row => row.expectedIntent),
      available: true, usage: { prompt_tokens: 103, completion_tokens: Math.min(6, size) },
      batchMs: (i + 1) * (j + 1),
    })),
  ]))
}

function encode(runs) {
  return Object.fromEntries(Object.entries(runs).map(([model, rows]) => [
    model, rows.map(row => JSON.stringify(row)).join('\r\n') + '\r\n',
  ]))
}

function markUnavailable(row) {
  delete row.usage
  row.available = false
  row.intents.fill('clarify')
  row.error = 'TimeoutError'
}

test('full captures from Python plans, failure accounting and all three paired deltas', () => {
  const rows = captures()
  rows.qwen25[0].intents[0] = 'clarify'
  rows.qwen25[0].intents[1] = 'unfinished_purchases'
  rows.qwen25[33].intents[0] = 'active_rows'
  markUnavailable(rows.qwen25[34]) // Ten expected clarifications, none correct.
  rows.qwen3[0].intents[0] = 'clarify'
  rows.qwen3[0].intents[2] = 'unfinished_purchases'
  rows.qwen3[33].intents[0] = 'active_rows'

  const report = compareDirect(packet, encode(rows), digest)
  assert.equal(report.packet, digest)
  assert.equal(report.batchSize, 10)
  assert.equal(report.runs['495'].correct, 500)
  assert.equal(report.runs.qwen3.correct, 497)
  assert.deepEqual(report.runs.qwen25, {
    total: 500, correct: 487, accuracy: 487 / 500, supportedCorrect: 328, clarifyCorrect: 159,
    unavailable: 10, falseAccepts: 1, falseRejects: 1, wrongIntents: 1,
    batches: 50, failedBatches: 1, totalBatchMs: 2550, amortizedMs: 5.1,
    batchMs: { mean: 51, p50: 50, p95: 96, p99: 100, max: 100, atLeast3000: 0 },
  })
  assert.equal(report.pairs.length, 3)
  assert.equal(report.pairs[0].falseAcceptsDelta, 1)
  assert.equal(report.pairs[1].accuracyDelta, -3 / 500)
  assert.deepEqual(report.pairs[2], {
    left: 'qwen25', right: 'qwen3', total: 500, bothCorrect: 486, bothWrong: 2,
    agreed: 488, leftOnlyCorrect: 1, rightOnlyCorrect: 11, accuracyDelta: 10 / 500,
    falseAcceptsDelta: 0, medianBatchDeltaMs: 25.5,
  })
  assert.doesNotMatch(JSON.stringify(report), /样本|q50-|active_rows|TimeoutError/)
})

test('single-question calls must have their own prompt, timing and token budget', () => {
  const rows = captures(1)
  const report = compareDirect(packet, encode(rows), digest, 1)
  assert.equal(report.runs['495'].batchMs.p95, 475)
  assert.equal(report.runs.qwen25.amortizedMs, 501)
  assert.throws(() => compareDirect(packet, encode(rows), digest), /INCOMPLETE_RUN/)
  assert.throws(() => compareDirect(packet, encode(rows), digest, 2), /INVALID_BATCH_SIZE/)
  rows.qwen3[20].usage.completion_tokens = 2
  assert.throws(() => compareDirect(packet, encode(rows), digest, 1), /INVALID_USAGE/)
})

test('rejects packet drift, including identical prompt tampering across all three models', () => {
  const rows = captures()
  assert.throws(() => compareDirect(packet, encode(rows)), /PACKET_MISMATCH/)
  assert.throws(() => compareDirect(packet + '\n', encode(rows), digest), /PACKET_MISMATCH/)
  for (const batches of Object.values(rows)) batches[3].promptSha256 = 'a'.repeat(64)
  assert.throws(() => compareDirect(packet, encode(rows), digest), /BATCH_IDENTITY_MISMATCH/)
})

test('rejects incomplete, reordered, duplicated or mislabeled raw records', () => {
  for (const change of [
    rows => rows.pop(),
    rows => rows.push(rows[0]),
    rows => rows.reverse(),
    rows => { rows[2] = rows[1] },
    rows => rows[4].ids.reverse(),
    rows => { rows[5].model = 'qwen25' },
    rows => { rows[6].packet = 'a'.repeat(64) },
  ]) {
    const rows = captures()
    change(rows.qwen3)
    assert.throws(() => compareDirect(packet, encode(rows), digest), /INCOMPLETE_RUN|BATCH_IDENTITY_MISMATCH/)
  }
  const raw = encode(captures())
  delete raw.qwen25
  assert.throws(() => compareDirect(packet, raw, digest), /MISSING_RUN/)
  raw.qwen25 = raw['495'].replace(/^.*?\r\n/, 'private-data\n')
  assert.throws(() => compareDirect(packet, raw, digest), { message: 'INVALID_JSON' })
})

test('invalid payloads cannot pass as predictions or measured failures', () => {
  for (const change of [
    row => { row.batchMs = -1 },
    row => { row.batchMs = null },
    row => { row.usage.completion_tokens = 0 },
    row => { row.usage.prompt_tokens = 1.5 },
    row => { row.available = 1 },
    row => { row.available = false },
    row => { row.extra = 'unexpected' },
    row => row.intents.pop(),
    row => { row.intents[0] = 'unsupported' },
    row => {
      markUnavailable(row)
      row.intents[0] = 'active_rows'
    },
  ]) {
    const rows = captures()
    change(rows['495'][0])
    assert.throws(() => compareDirect(packet, encode(rows), digest), TypeError)
  }
})

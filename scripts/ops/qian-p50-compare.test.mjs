import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareDirect } from './qian-p50-compare.mjs'

const intents = [
  'unanswered_purchases', 'unfinished_purchases', 'active_rows', 'pending_decisions',
  'archive_batches', 'bom_review_candidates', 'live_changes', 'archive_changes',
  'missing_components', 'handoff_status', 'warehouse_status',
]
const cases = Array.from({ length: 500 }, (_, i) => ({
  id: 'q50-' + String(i + 1).padStart(3, '0'),
  question: (i < 375 ? '合成样例 "甲"\n' : 'sample \\ ') + i,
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
print(json.dumps({size: [identity for identity, _ in plan(rows, size, 'baseline')] for size in [1, 10]}))
`], {
  cwd: new URL('.', import.meta.url),
  input: JSON.stringify(cases.map(row => [row.id, row.question])),
}))

function captures(size = 10) {
  return Object.fromEntries(['baseline', 'candidate-a', 'candidate-b'].map((model, i) => [
    model, plans[size].map((identity, j) => ({
      ...identity, model, packet: digest, ids: [...identity.ids], binding: String(i + 1).repeat(96),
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

test('scores Python captures of the shipped synthetic packet with the default digest', () => {
  const bytes = readFileSync(new URL('./fixtures/qian-p50-blind.json', import.meta.url))
  const runs = JSON.parse(execFileSync('python3', ['-B', '-c', `
import contextlib, io, json, runpy
from unittest.mock import Mock
direct = runpy.run_path('qian-p50-direct.py')
results = {}
for i, key in enumerate(direct['MODELS'], 1):
    engine = Mock(checkpoint_digest=str(i) * 64)
    engine.infer.side_effect = lambda _, n: ('Z' * n, {'prompt_tokens': 10, 'completion_tokens': n})
    out, stream = Mock(), io.StringIO()
    out.open.return_value = contextlib.nullcontext(stream)
    out.with_suffix.return_value.exists.return_value = False
    with contextlib.redirect_stdout(io.StringIO()):
        direct['capture'](key, engine, out)
    results[key] = stream.getvalue()
print(json.dumps(results))
`], { cwd: new URL('.', import.meta.url) }))
  const result = compareDirect(bytes, runs)
  assert.equal(result.packet, createHash('sha256').update(bytes).digest('hex'))
  assert.equal(result.runs.baseline.correct, 170)
  assert.equal(result.runs['candidate-a'].batches, 50)
  assert.equal(result.runs['candidate-b'].unavailable, 0)
  assert.doesNotMatch(JSON.stringify(result), /binding|[a-f0-9]{96}/)
})

test('rejects missing, malformed or mixed provider bindings', () => {
  for (const replacement of [undefined, 'invalid', '9'.repeat(96)]) {
    const rows = captures()
    rows.baseline[1].binding = replacement
    assert.throws(() => compareDirect(packet, encode(rows), digest), /RUN_BINDING_MISMATCH/)
  }
})

test('full captures from Python plans, failure accounting and all three paired deltas', () => {
  const rows = captures()
  rows['candidate-a'][0].intents[0] = 'clarify'
  rows['candidate-a'][0].intents[1] = 'unfinished_purchases'
  rows['candidate-a'][33].intents[0] = 'active_rows'
  markUnavailable(rows['candidate-a'][34]) // Ten expected clarifications, none correct.
  rows['candidate-b'][0].intents[0] = 'clarify'
  rows['candidate-b'][0].intents[2] = 'unfinished_purchases'
  rows['candidate-b'][33].intents[0] = 'active_rows'

  const report = compareDirect(packet, encode(rows), digest)
  assert.equal(report.packet, digest)
  assert.equal(report.batchSize, 10)
  assert.equal(report.runs.baseline.correct, 500)
  assert.equal(report.runs['candidate-b'].correct, 497)
  assert.deepEqual(report.runs['candidate-a'], {
    total: 500, correct: 487, accuracy: 487 / 500, supportedCorrect: 328, clarifyCorrect: 159,
    unavailable: 10, falseAccepts: 1, falseRejects: 1, wrongIntents: 1,
    batches: 50, failedBatches: 1, totalBatchMs: 2550, amortizedMs: 5.1,
    batchMs: { mean: 51, p50: 50, p95: 96, p99: 100, max: 100, atLeast3000: 0 },
  })
  assert.equal(report.pairs.length, 3)
  assert.equal(report.pairs[0].falseAcceptsDelta, 1)
  assert.equal(report.pairs[1].accuracyDelta, -3 / 500)
  assert.deepEqual(report.pairs[2], {
    left: 'candidate-a', right: 'candidate-b', total: 500, bothCorrect: 486, bothWrong: 2,
    agreed: 488, leftOnlyCorrect: 1, rightOnlyCorrect: 11, accuracyDelta: 10 / 500,
    falseAcceptsDelta: 0, medianBatchDeltaMs: 25.5,
  })
  assert.doesNotMatch(JSON.stringify(report), /合成样例|q50-|active_rows|TimeoutError/)
})

test('single-question calls must have their own prompt, timing and token budget', () => {
  const rows = captures(1)
  const report = compareDirect(packet, encode(rows), digest, 1)
  assert.equal(report.runs.baseline.batchMs.p95, 475)
  assert.equal(report.runs['candidate-a'].amortizedMs, 501)
  assert.throws(() => compareDirect(packet, encode(rows), digest), /INCOMPLETE_RUN/)
  assert.throws(() => compareDirect(packet, encode(rows), digest, 2), /INVALID_BATCH_SIZE/)
  rows['candidate-b'][20].usage.completion_tokens = 2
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
    rows => { rows[5].model = 'candidate-a' },
    rows => { rows[6].packet = 'a'.repeat(64) },
  ]) {
    const rows = captures()
    change(rows['candidate-b'])
    assert.throws(() => compareDirect(packet, encode(rows), digest), /INCOMPLETE_RUN|BATCH_IDENTITY_MISMATCH/)
  }
  const raw = encode(captures())
  delete raw['candidate-a']
  assert.throws(() => compareDirect(packet, raw, digest), /MISSING_RUN/)
  raw['candidate-a'] = raw.baseline.replace(/^.*?\r\n/, 'synthetic-invalid-record\n')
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
    change(rows.baseline[0])
    assert.throws(() => compareDirect(packet, encode(rows), digest), TypeError)
  }
})

test('CLI does not expose file paths or raw records on errors', () => {
  const script = fileURLToPath(new URL('./qian-p50-compare.mjs', import.meta.url))
  const missing = fileURLToPath(new URL('./missing-qa-sample.ndjson', import.meta.url))
  for (const input of [missing, fileURLToPath(import.meta.url)]) {
    const run = spawnSync(process.execPath, [script, input, input, input], { encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.equal(run.stdout, '')
    assert.match(run.stderr.trim(), /^P50_COMPARISON_(INPUT_ERROR|INCOMPLETE_RUN|INVALID_JSON)$/)
  }
})

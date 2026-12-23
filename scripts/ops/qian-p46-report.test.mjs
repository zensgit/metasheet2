import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { digest, scoreBlind, scoreShards, sealedCases } from './qian-p46-report.mjs'

const cases = sealedCases()
const rows = cases.map(({ id, expectedIntent }, index) => ({
  id, intent: expectedIntent, source: index % 2 === 0 ? 'local' : 'model',
  available: true, latencyMs: index + 1, clientMs: 5001 + index,
}))
const encode = row => JSON.stringify(['blind46', digest, row])

test('sealed input, unique IDs and both language counts', () => {
  assert.equal(cases.length, 500)
  assert.equal(cases.filter(row => /\p{Script=Han}/u.test(row.question)).length, 375)
  assert.throws(() => sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  for (const changes of [{ id: 'q46-000' }, { category: 'other' }, { question: cases[1].question + '？' }]) {
    const copy = structuredClone(cases)
    Object.assign(copy[0], changes)
    assert.throws(() => scoreBlind(copy, []), TypeError)
  }
})

test('uses provider nearest rank 475 across shards and separate client and model timings', () => {
  const score = scoreShards([rows.slice(250), rows.slice(0, 250)].map(part => part.map(encode).join('\r\n')))
  assert.equal(score.latencyMs.p95, 475)
  assert.equal(score.clientLatencyMs.p95, 5475)
  assert.equal(score.supportedCorrect, 330)
  assert.equal(score.clarifyCorrect, 170)
  assert.equal(score.bySource.model.total, 250)
  assert.equal(score.meetsTarget, true)
  assert.equal(scoreBlind(cases, rows.map(row => ({ ...row, latencyMs: 3000 }))).meetsTarget, false)
})

test('cannot hide unsafe suggestions or absent responses behind high aggregate accuracy', () => {
  const copy = structuredClone(rows)
  copy.find(row => row.intent === 'clarify').intent = 'pending_decisions'
  const first = scoreBlind(cases, copy)
  assert.equal(first.falseAccepts, 1)
  assert.equal(first.meetsTarget, false)
  const incomplete = scoreShards([encode({ ...rows[0], available: false })])
  assert.equal(incomplete.unavailable, 1)
  assert.equal(incomplete.missing, 499)
  assert.equal(incomplete.correct, 0)
  assert.equal(incomplete.meetsTarget, false)
})

test('reads Python capture envelopes and refuses old or mixed packets with the same IDs', () => {
  const shard = execFileSync('python3', ['-B', '-c', `
import contextlib, io, runpy
from unittest.mock import Mock
capture = runpy.run_path('qian-p46-capture.py')['capture']
out, stream = Mock(), io.StringIO()
out.open.return_value = contextlib.nullcontext(stream)
provider = Mock(model='simulated')
provider.infer.return_value = ('Z', {'prompt_tokens': 1, 'completion_tokens': 1})
with contextlib.redirect_stdout(io.StringIO()):
    capture(out, provider)
print(stream.getvalue(), end='')
`], { cwd: new URL('.', import.meta.url), encoding: 'utf8' })
  assert.equal(scoreShards([shard]).missing, 0)
  assert.throws(() => scoreShards([JSON.stringify(['blind46', rows[0]])]), /CASE_HASH_MISMATCH/)
  const wrong = JSON.stringify(['blind46', '0'.repeat(64), rows[1]])
  assert.throws(() => scoreShards([encode(rows[0]), wrong]), /CASE_HASH_MISMATCH/)
})

test('rejects mismatched, malformed, duplicate and unknown records', () => {
  assert.throws(() => scoreShards(['not json']), /INVALID_JSON/)
  assert.throws(() => scoreShards(['["blind45",{}]']), /INVALID_SUITE/)
  const line = encode(rows[0])
  assert.throws(() => scoreShards([line, line]), TypeError)
  assert.throws(() => scoreShards([encode({ ...rows[0], id: 'unknown' })]), TypeError)
})

test('CLI errors reveal neither file names nor malformed input', () => {
  const script = fileURLToPath(new URL('./qian-p46-report.mjs', import.meta.url))
  const missing = fileURLToPath(new URL('./missing-qa-sample.ndjson', import.meta.url))
  for (const [args, message] of [
    [[], 'P46_REPORT_EXPECTED_NDJSON_FILES'],
    [[missing], 'P46_REPORT_INPUT_ERROR'],
    [[fileURLToPath(import.meta.url)], 'P46_REPORT_INPUT_ERROR'],
  ]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
    assert.equal(run.status, 1)
    assert.equal(run.stdout, '')
    assert.equal(run.stderr.trim(), message)
  }
})

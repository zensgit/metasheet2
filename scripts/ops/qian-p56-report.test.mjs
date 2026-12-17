import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p55 from './qian-p55-report.mjs'
import * as p56 from './qian-p56-report.mjs'

const intents = [
  'active_rows', 'pending_decisions', 'archive_batches', 'unanswered_purchases', 'unfinished_purchases',
  'bom_review_candidates', 'live_changes', 'archive_changes', 'missing_components', 'handoff_status', 'warehouse_status',
]

function fixture(version) {
  const cases = Array.from({ length: 500 }, (_, i) => ({
    id: 'q' + version + '-' + String(i + 1).padStart(3, '0'),
    question: (i < 375 ? '合成' : 'Mock') + i,
    expectedIntent: i < 330 ? intents[i % intents.length] : 'clarify',
    category: i < 330 ? 'supported' : 'scope',
  }))
  const rows = cases.map(({ id, expectedIntent }, i) => ({
    id, intent: expectedIntent, available: true, source: 'local', latencyMs: i, clientMs: i + 100,
  }))
  return { cases, rows }
}

test('P5.6 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p56), Object.keys(p55))
  assert.equal(p56.digest, '99213bc1bf430319c8de58bcf6f66cc806996644145d29d9113c5b0794f175f7')
  assert.notEqual(p55.digest, p56.digest)
  assert.throws(() => p56.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p56.scoreShards(['["blind55",{}]']), /INVALID_SUITE/)
  assert.throws(() => p55.scoreShards(['["blind56",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(56)
  assert.throws(() => p55.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p56.scoreBlind(fixture(55).cases, rows), /INVALID_CASES/)
  assert.throws(() => p56.scoreBlind(cases, fixture(55).rows), TypeError)
})

test('P5.6 preserves P5.5 scoring and pairs complete runs by ID', () => {
  const previous = fixture(55)
  const { cases, rows } = fixture(56)
  const lines = rows.map(row => JSON.stringify(['blind56', row]))
  const baseline = p56.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p56.scoreBlind(cases, baseline), p55.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p56.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p56.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p56.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.6 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p56-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})

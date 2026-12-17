import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p56 from './qian-p56-report.mjs'
import * as p57 from './qian-p57-report.mjs'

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

test('P5.7 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p57), Object.keys(p56))
  assert.equal(p57.digest, 'dc8742ada6bf68033613b1dc0b9994fa2e600f9c423e02041b3f9a2b583fa8b4')
  assert.notEqual(p56.digest, p57.digest)
  assert.throws(() => p57.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p57.scoreShards(['["blind56",{}]']), /INVALID_SUITE/)
  assert.throws(() => p56.scoreShards(['["blind57",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(57)
  assert.throws(() => p56.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p57.scoreBlind(fixture(56).cases, rows), /INVALID_CASES/)
  assert.throws(() => p57.scoreBlind(cases, fixture(56).rows), TypeError)
})

test('P5.7 preserves P5.6 scoring and pairs complete runs by ID', () => {
  const previous = fixture(56)
  const { cases, rows } = fixture(57)
  const lines = rows.map(row => JSON.stringify(['blind57', row]))
  const baseline = p57.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p57.scoreBlind(cases, baseline), p56.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p57.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p57.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p57.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.7 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p57-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})

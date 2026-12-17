import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p58 from './qian-p58-report.mjs'
import * as p59 from './qian-p59-report.mjs'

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

test('P5.9 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p59), Object.keys(p58))
  assert.equal(p59.digest, '13a90b76508446704982c578da6ebc5b8765a460730deb108aaf58bd210ccd85')
  assert.notEqual(p58.digest, p59.digest)
  assert.throws(() => p59.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p59.scoreShards(['["blind58",{}]']), /INVALID_SUITE/)
  assert.throws(() => p58.scoreShards(['["blind59",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(59)
  assert.throws(() => p58.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p59.scoreBlind(fixture(58).cases, rows), /INVALID_CASES/)
  assert.throws(() => p59.scoreBlind(cases, fixture(58).rows), TypeError)
})

test('P5.9 preserves P5.8 scoring and pairs complete runs by ID', () => {
  const previous = fixture(58)
  const { cases, rows } = fixture(59)
  const lines = rows.map(row => JSON.stringify(['blind59', row]))
  const baseline = p59.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p59.scoreBlind(cases, baseline), p58.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p59.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p59.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p59.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.9 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p59-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})

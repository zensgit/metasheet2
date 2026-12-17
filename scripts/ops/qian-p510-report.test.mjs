import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p59 from './qian-p59-report.mjs'
import * as p510 from './qian-p510-report.mjs'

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

test('P5.10 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p510), Object.keys(p59))
  assert.equal(p510.digest, '3cd218d3e9a1e639a239c1026d65a4ba9e8817f0e04e224198928b75bdbe7169')
  assert.notEqual(p59.digest, p510.digest)
  assert.throws(() => p510.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p510.scoreShards(['["blind59",{}]']), /INVALID_SUITE/)
  assert.throws(() => p59.scoreShards(['["blind510",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(510)
  assert.throws(() => p59.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p510.scoreBlind(fixture(59).cases, rows), /INVALID_CASES/)
  assert.throws(() => p510.scoreBlind(cases, fixture(59).rows), TypeError)
})

test('P5.10 preserves P5.9 scoring and pairs complete runs by ID', () => {
  const previous = fixture(59)
  const { cases, rows } = fixture(510)
  const lines = rows.map(row => JSON.stringify(['blind510', row]))
  const baseline = p510.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p510.scoreBlind(cases, baseline), p59.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p510.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p510.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p510.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P5.10 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p510-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as p510 from './qian-p510-report.mjs'
import * as p60 from './qian-p60-report.mjs'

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

test('P6.0 enforces a separate seal, suite and ID space', () => {
  assert.deepEqual(Object.keys(p60), Object.keys(p510))
  assert.equal(p60.digest, '28cb366f8a97a3ad16224b974f6bd20424e2553855ed99d65e260fe13566db32')
  assert.notEqual(p510.digest, p60.digest)
  assert.throws(() => p60.sealedCases(Buffer.from('[]')), /CASE_HASH_MISMATCH/)
  assert.throws(() => p60.scoreShards(['["blind510",{}]']), /INVALID_SUITE/)
  assert.throws(() => p510.scoreShards(['["blind60",{}]']), /INVALID_SUITE/)
  const { cases, rows } = fixture(60)
  assert.throws(() => p510.scoreBlind(cases, rows), /INVALID_CASES/)
  assert.throws(() => p60.scoreBlind(fixture(510).cases, rows), /INVALID_CASES/)
  assert.throws(() => p60.scoreBlind(cases, fixture(510).rows), TypeError)
})

test('P6.0 preserves P5.10 scoring and pairs complete runs by ID', () => {
  const previous = fixture(510)
  const { cases, rows } = fixture(60)
  const lines = rows.map(row => JSON.stringify(['blind60', row]))
  const baseline = p60.parseShards([lines.slice(200).join('\n'), lines.slice(0, 200).join('\r\n')])
  assert.deepEqual(p60.scoreBlind(cases, baseline), p510.scoreBlind(previous.cases, previous.rows))
  baseline[0].intent = 'clarify'
  baseline[200].available = false
  rows[499].intent = 'active_rows'
  const result = p60.scoreBlind(cases, rows)
  assert.equal(result.accuracy, 499 / 500)
  assert.equal(result.falseAccepts, 1)
  assert.equal(result.meetsTarget, false)
  assert.equal(result.server.p95, 474)
  assert.equal(result.client.p95, 574)
  const pair = p60.compareRuns(cases, baseline, rows)
  assert.equal(pair.improved, 2)
  assert.equal(pair.regressed, 1)
  assert.equal(pair.accuracyDelta, 1 / 500)
  assert.throws(() => p60.compareRuns(cases, baseline, rows.slice(1)), /INCOMPLETE_RUN/)
})

test('P6.0 CLI requires shards before loading any questions', () => {
  const path = fileURLToPath(new URL('./qian-p60-report.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), 'EXPECTED_NDJSON_FILES')
  assert.equal(result.stdout, '')
})
